"""Self-test of the converter, run in the built image without network:

    docker run --rm --network none <image> python -I /app/selftest.py

Builds a small file of each kind (Word by hand as a zip, Excel and
PowerPoint with the libraries markitdown brings, PDF by hand), sends them to
server.py over HTTP and checks the Markdown, plus the error answers.

Then it attacks the fsguard guards of server.py and convert.py: fsguard's
own probes against a mirror of each, and by hand nothing outside the roots,
not through "..", not through a link, no writing to the input, and no
recursive delete without the marker or past the circuit breaker. The
self-test's own files go through a guard as well.
"""

import io
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable

from fsguard import FsGuardError, Guard, safe_join
from fsguard.testing import ConfinementError, assert_confined

PORT = 18080
BASE = f"http://127.0.0.1:{PORT}"
HERE = os.path.dirname(os.path.abspath(__file__))


def docx(text: str) -> bytes:
    """A minimal Word document: one paragraph."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:  # noqa: TID251  fsguard: allow(an archive in memory, no file)
        archive.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            "</Types>",
        )
        archive.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="word/document.xml"/></Relationships>',
        )
        archive.writestr(
            "word/document.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>",
        )
    return buffer.getvalue()


def xlsx() -> bytes:
    from openpyxl import Workbook

    book = Workbook()
    sheet = book.active
    sheet.title = "Preise"
    sheet.append(["Sorte", "Preis"])
    sheet.append(["Arabica", 12])
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def pptx() -> bytes:
    from pptx import Presentation

    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[1])
    slide.shapes.title.text = "Röstplan"
    slide.placeholders[1].text = "Bohnen bei 200 Grad"
    buffer = io.BytesIO()
    deck.save(buffer)
    return buffer.getvalue()


def pdf(text: str) -> bytes:
    """A one-page PDF with a line of text, offsets computed for the xref table."""
    stream = f"BT /F1 24 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def jpeg_size(data: bytes) -> tuple[int, int]:
    """Width and height from the first start-of-frame marker of a JPEG."""
    position = 2
    while position < len(data):
        marker, length = data[position + 1], int.from_bytes(data[position + 2 : position + 4], "big")
        if marker in (0xC0, 0xC1, 0xC2):
            height = int.from_bytes(data[position + 5 : position + 7], "big")
            width = int.from_bytes(data[position + 7 : position + 9], "big")
            return width, height
        position += 2 + length
    raise ValueError("no frame in JPEG")


def scanned_pdf(files: Guard, *texts: str) -> bytes:
    """A PDF with one page per text, each as pdf(text) shows it but as a picture only, like a scan."""
    jpegs = []
    work = files.temp_dir("scan-")
    for index, text in enumerate(texts):
        source = safe_join(work, f"text-{index}.pdf")
        scan = safe_join(work, f"scan-{index}")
        files.write(source, pdf(text))
        # pdftoppm reads and writes by name: the guard decides first.
        files.check("read", source)
        files.check("write", scan + ".jpg")
        subprocess.run(["pdftoppm", "-r", "150", "-jpeg", "-singlefile", source, scan], check=True)
        jpegs.append(read(files, scan + ".jpg"))
    content = b"q 612 0 0 792 0 0 cm /Im1 Do Q"
    # Objects 1 and 2, then page, picture and contents of each page.
    kids = " ".join(f"{3 + 3 * index} 0 R" for index in range(len(jpegs)))
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{kids}] /Count {len(jpegs)} >>".encode(),
    ]
    for index, jpeg in enumerate(jpegs):
        page = 3 + 3 * index
        width, height = jpeg_size(jpeg)
        objects += [
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 {page + 1} 0 R >> >> "
            f"/Contents {page + 2} 0 R >>".encode(),
            f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB "
            f"/BitsPerComponent 8 /Filter /DCTDecode /Length {len(jpeg)} >>\nstream\n".encode() + jpeg + b"\nendstream",
            b"<< /Length " + str(len(content)).encode() + b" >>\nstream\n" + content + b"\nendstream",
        ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def post(name: str, data: bytes) -> tuple[int, dict]:
    request = urllib.request.Request(
        f"{BASE}/convert",
        data=data,
        method="POST",
        headers={"x-file-name": urllib.parse.quote(name), "content-type": "application/octet-stream"},
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def read(guard: Guard, path: str) -> bytes:
    """Guard.read_bytes, in one place: the bypass scanner takes the name for pathlib's."""
    return guard.read_bytes(path)  # fsguard: allow(Guard.read_bytes, not pathlib)


def exists(guard: Guard, path: str) -> bool:
    """Guard.exists, in one place: the bypass scanner takes the name for pathlib's."""
    return guard.exists(path)  # fsguard: allow(Guard.exists, not pathlib)


def code_of(action: Callable[[], object]) -> str | None:
    """The fsguard code an action fails with, or None if it succeeds."""
    try:
        action()
    except FsGuardError as error:
        return error.code
    return None


def probed(guard: Guard) -> tuple[bool, object]:
    """Whether fsguard's own probes find no way out of a mirror of the guard's roots."""
    try:
        assert_confined(guard)
    except ConfinementError as error:
        return False, error
    return True, ""


def confinement(files: Guard, expect: Callable[..., None]) -> None:
    """The guards of server.py and convert.py reach nothing outside their roots."""
    # -I leaves this folder out of sys.path; and no bytecode next to the code.
    sys.dont_write_bytecode = True
    sys.path.insert(0, HERE)
    import convert
    import server

    # A file neither guard may reach, in a folder of the self-test's own.
    outside = files.temp_dir("outside-")
    secret = safe_join(outside, "secret.txt")
    files.write(secret, "private")

    def unreachable(label: str, guard: Guard, inside: str) -> None:
        """The secret, from a folder in the guard's roots: directly, through "..", through a link."""
        code = code_of(lambda: read(guard, secret))
        expect(f"{label}: nothing outside its roots", code == "outside-roots", code)
        up = os.path.join(inside, os.path.relpath(secret, inside))
        code = code_of(lambda: read(guard, up))
        expect(f'{label}: not through ".."', ".." in up.split("/") and code == "outside-roots", (up, code))
        link = safe_join(inside, "link")
        os.symlink(outside, link)  # noqa: TID251  fsguard: allow(the self-test plants a link out of the root)
        code = code_of(lambda: read(guard, safe_join(link, "secret.txt")))
        expect(f"{label}: not through a link", code == "outside-roots", code)
        code = code_of(lambda: guard.write(safe_join(link, "new.txt"), "x"))
        expect(f"{label}: no writing through a link", code == "outside-roots", code)

    with server.make_guard() as guard:
        expect("server: fsguard's confinement probes", *probed(guard))
        temp = guard.enable_temp()
        unreachable("server", guard, temp)
        # A whole conversion through the guard; its folder is gone afterwards.
        status, body = server.convert(guard, b"Sorte,Preis\nArabica,12\n", ".csv")
        left = [entry.name for entry in guard.list_dir(temp) if entry.name.startswith("convert-")]
        expect(
            "server: a conversion leaves nothing behind",
            status == 200 and "Arabica" in body.get("markdown", "") and not left,
            (status, body, left),
        )
        # Recursive deletes need the marker and stop at the circuit breaker,
        # and a refused one deletes nothing.
        unmarked = guard.temp_dir("unmarked-")
        guard.write(safe_join(unmarked, "keep.txt"), "x")
        code = code_of(lambda: guard.delete_tree(unmarked))
        expect("server: no recursive delete without the marker", code == "marker-missing", code)
        expect("server: the unmarked folder is intact", exists(guard, safe_join(unmarked, "keep.txt")))
        marked = guard.join("temp", "marked")
        guard.create_dir(marked, marker=True)
        for name in ("a.txt", "b.txt"):
            guard.write(safe_join(marked, name), name)
        code = code_of(lambda: guard.delete_tree(marked, max_files=1))
        expect("server: the circuit breaker stops a large delete", code == "delete-limit-exceeded", code)
        expect("server: the large folder is intact", exists(guard, safe_join(marked, "a.txt")))

    sample = safe_join(files.temp_dir("input-"), "input.csv")
    files.write(sample, "Sorte,Preis\n")
    neighbour = safe_join(os.path.dirname(sample), "neighbour.csv")
    files.write(neighbour, "private")
    with convert.make_guard(sample) as guard:
        temp = guard.enable_temp()
        expect("converter: fsguard's confinement probes", *probed(guard))
        expect("converter: reads its input", read(guard, sample) == b"Sorte,Preis\n")
        code = code_of(lambda: guard.write(sample, "x"))
        expect("converter: never writes its input", code == "permission-missing", code)
        code = code_of(lambda: read(guard, neighbour))
        expect("converter: nothing next to its input", code == "outside-roots", code)
        # What markitdown, pdfinfo, pdftoppm and tesseract get, check() decides.
        code = code_of(lambda: guard.check("read", neighbour))
        expect("converter: no other file for the tools", code == "outside-roots", code)
        code = code_of(lambda: guard.check("write", sample))
        expect("converter: the tools never write the input", code == "permission-missing", code)
        unreachable("converter", guard, temp)


def main() -> None:
    # The self-test's own files: a temp root and nothing else.
    files = Guard()
    process = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "server.py")], env={**os.environ, "PORT": str(PORT)})
    try:
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"{BASE}/health", timeout=2) as response:
                    if response.read() == b"ok":
                        break
            except OSError:
                time.sleep(0.2)
        else:
            raise SystemExit("server did not start")

        failures = []

        def expect(label: str, ok: bool, detail: object = "") -> None:
            print(("ok   " if ok else "FAIL ") + label, "" if ok else detail)
            if not ok:
                failures.append(label)

        cases = [
            ("bericht.docx", docx("Kaffee wird bei 200 Grad geröstet."), ["Kaffee wird bei 200 Grad geröstet."]),
            ("preise.xlsx", xlsx(), ["Arabica", "12", "Preise"]),
            ("plan.pptx", pptx(), ["Röstplan", "Bohnen bei 200 Grad"]),
            ("seite.pdf", pdf("Kaffee roesten"), ["Kaffee roesten"]),
            # A scan has no text layer: OCR reads the pictures, page by page.
            (
                "scan.pdf",
                scanned_pdf(files, "Kaffee roesten bei 200 Grad", "Bohnen luftdicht lagern"),
                ["recognized by OCR", "Kaffee", "200", "## Page 2", "luftdicht"],
            ),
            ("seite.html", "<html><body><h1>Titel</h1><p>Absatz mit <b>fett</b></p></body></html>".encode(), ["# Titel", "**fett**"]),
            ("tabelle.csv", "Sorte,Preis\nArabica,12\n".encode(), ["Arabica", "|"]),
        ]
        for name, data, wanted in cases:
            status, body = post(name, data)
            markdown = body.get("markdown", "")
            expect(f"{name} -> Markdown", status == 200 and all(word in markdown for word in wanted), (status, body))

        # Out of time: the first page still comes, and the note says so.
        path = safe_join(files.temp_dir("lang-"), "lang.pdf")
        files.write(path, scanned_pdf(files, "Kaffee roesten bei 200 Grad", "Zweite Seite", "Dritte Seite"))
        run = subprocess.run(
            [sys.executable, "-I", os.path.join(HERE, "convert.py"), path],
            capture_output=True,
            env={**os.environ, "HEARTH_OCR_SECONDS": "0"},
        )
        markdown = run.stdout.decode("utf-8", "replace")
        expect(
            "OCR stops at its time limit",
            "only the first 1 of 3 pages (time limit)" in markdown and "Kaffee" in markdown and "## Page 2" not in markdown,
            (run.returncode, markdown[:300], run.stderr[-300:]),
        )

        status, body = post("programm.exe", b"MZ")
        expect("unknown type refused", status == 415, (status, body))
        status, body = post("kaputt.pdf", b"%PDF-1.4 not really")
        expect("broken file answered", status in (200, 422), (status, body))
        # The server answers before reading 20 MB it will not use, so the
        # client may see the refusal or a broken pipe while still sending.
        try:
            status, body = post("gross.pdf", b"0" * (20 * 1024 * 1024 + 1))
            expect("too large refused", status == 413, (status, body))
        except (urllib.error.URLError, ConnectionError) as error:
            expect("too large refused", "Broken pipe" in str(error) or "reset" in str(error), error)

        confinement(files, expect)
        if failures:
            raise SystemExit(f"{len(failures)} failed")
        print("all passed")
    finally:
        process.terminate()
        files.close()


if __name__ == "__main__":
    main()
