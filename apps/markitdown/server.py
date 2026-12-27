"""Converts documents to Markdown for the hearth server.

The server sends the bytes of an uploaded file (PDF, Word, Excel,
PowerPoint, HTML, EPUB ...) and gets Markdown back, which the model reads
instead of the file: it costs fewer tokens than the provider's own PDF
reading, and text-only models such as DeepSeek can read documents at all.

Parsers of office formats are attack surface, so this runs apart from the
server: in its own container without network (compose network `documents`,
internal), read-only, as an unprivileged user. Each conversion runs in a
process of its own with a time limit, so a file that hangs or crashes the
parser takes nothing else down.

API:
  GET  /health                     -> 200 "ok"
  POST /convert                    body: the file, header X-File-Name (URL-encoded)
       -> 200 {"markdown": "...", "truncated": false}
       -> 413 too large, 415 unsupported type, 422 not convertible, 504 timeout

Scanned PDFs are read with OCR (tesseract), see convert.py.

Every file access goes through fsguard's Guard (make_guard): this process
reaches nothing but a private temp root, and convert.py has a guard of its
own.
"""

import http.server
import json
import os
import resource
import secrets
import subprocess
import sys
import threading
import urllib.parse

from fsguard import FsGuardError, Guard, safe_join

PORT = int(os.environ.get("PORT", "8080"))
# The server's own limit is the same; this one guards the container.
MAX_BYTES = 20 * 1024 * 1024
# Markdown returned at most; the server keeps far less for the model.
MAX_OUTPUT = 8 * 1024 * 1024
# Scanned PDFs take the longest: a few seconds per page for OCR.
TIMEOUT_SECONDS = 240
# Two conversions at a time; a third waits, so memory stays bounded.
SLOTS = threading.BoundedSemaphore(2)
SUFFIXES = {
    ".pdf",
    ".docx",
    ".pptx",
    ".xlsx",
    ".xls",
    ".epub",
    ".html",
    ".htm",
    ".csv",
    ".json",
    ".xml",
    ".txt",
    ".md",
}
CONVERT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "convert.py")
# Never touched in any root, as in the hearth server: version control,
# environment files, keys.
DENY = [".git", ".env", ".env.*", "*.key", "*.pem", "*.p12", "*.pfx"]


def make_guard() -> Guard:
    """The guard of this process: a private temp root (0700) and nothing else.

    Each conversion gets a folder in it, created with fsguard's marker; deleting
    a folder without the marker is refused (require_marker).
    """
    guard = Guard(require_marker=True, deny=DENY)
    guard.enable_temp()
    return guard


def limit_cpu() -> None:
    """Runs in the child before markitdown: CPU seconds as a second fence."""
    resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT_SECONDS, TIMEOUT_SECONDS))


def convert(guard: Guard, data: bytes, suffix: str) -> tuple[int, dict]:
    with SLOTS:
        # A folder of its own per conversion: the child writes its scratch
        # files there (HOME, TMPDIR), and whatever it leaves behind, also after
        # a timeout, goes with the folder.
        work = guard.join("temp", f"convert-{secrets.token_hex(8)}")
        guard.create_dir(work, marker=True)
        try:
            return run_converter(guard, work, data, suffix)
        finally:
            remove(guard, work)


def run_converter(guard: Guard, work: str, data: bytes, suffix: str) -> tuple[int, dict]:
    # The suffix is one of SUFFIXES, never the client's file name.
    path = safe_join(work, "input" + suffix)
    guard.write(path, data, overwrite=False)
    try:
        run = subprocess.run(
            [sys.executable, "-I", CONVERT, path],
            capture_output=True,
            timeout=TIMEOUT_SECONDS,
            preexec_fn=limit_cpu,
            cwd=work,
            env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": work, "TMPDIR": work},
        )
    except subprocess.TimeoutExpired:
        return 504, {"error": f"conversion took longer than {TIMEOUT_SECONDS} s"}
    if run.returncode != 0:
        lines = run.stderr.decode("utf-8", "replace").strip().splitlines()
        reason = lines[-1] if lines else f"exit code {run.returncode}"
        return 422, {"error": reason[:500]}
    output = run.stdout[:MAX_OUTPUT]
    return 200, {
        "markdown": output.decode("utf-8", "replace"),
        "truncated": len(run.stdout) > MAX_OUTPUT,
    }


def remove(guard: Guard, work: str) -> None:
    """Deletes the folder of a conversion; the answer stands even if that fails."""
    try:
        guard.delete_tree(work)
    except FsGuardError as error:
        # Only a misbehaving converter gets here (a denied name, more than the
        # circuit breaker allows, the folder gone); what is left stays in the
        # temp root until the guard is closed. No path in the log, as for
        # requests.
        sys.stderr.write(f"cleanup of a conversion failed: {error.code}\n")


class Server(http.server.ThreadingHTTPServer):
    """The HTTP server, holding the guard its requests write through."""

    daemon_threads = True

    def __init__(self, address: tuple[str, int], guard: Guard) -> None:
        super().__init__(address, Handler)
        self.guard = guard


class Handler(http.server.BaseHTTPRequestHandler):
    server: Server
    server_version = "hearth-markitdown"
    sys_version = ""

    def reply(self, status: int, body: dict | str) -> None:
        data = (body if isinstance(body, str) else json.dumps(body)).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "text/plain" if isinstance(body, str) else "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/health":
            self.reply(200, "ok")
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/convert":
            self.reply(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("content-length", "-1"))
        except ValueError:
            length = -1
        if length < 0:
            self.reply(411, {"error": "content-length required"})
            return
        if length > MAX_BYTES:
            self.reply(413, {"error": f"larger than {MAX_BYTES} bytes"})
            return
        name = urllib.parse.unquote(self.headers.get("x-file-name", ""))
        suffix = os.path.splitext(name)[1].lower()
        data = self.rfile.read(length)
        if suffix not in SUFFIXES:
            self.reply(415, {"error": f"unsupported file type {suffix or '(none)'}"})
            return
        status, body = convert(self.server.guard, data, suffix)
        self.reply(status, body)

    def log_message(self, format: str, *args) -> None:
        # One line per request on stderr, without file names (they may be private).
        sys.stderr.write(f"{self.command} {self.path} {args[1] if len(args) > 1 else ''}\n")


def main() -> None:
    with make_guard() as guard:
        server = Server(("0.0.0.0", PORT), guard)
        sys.stderr.write(f"markitdown listening on {PORT}\n")
        server.serve_forever()


if __name__ == "__main__":
    main()
