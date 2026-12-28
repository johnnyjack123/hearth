//! The proxy server: one thread per client connection.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::thread;
use std::time::Duration;

use crate::gateway::{Gateway, Verdict};
use crate::http::{self, HeadError, RequestHead, Target};
use crate::llm::{
    CREDENTIAL_HEADERS, DOCUMENTS_PATH, KNOWN_PATH, LLM_HOST, MEMORY_PATH, PROJECT_HEADER,
    SKILLS_PATH, URL_HEADER, WEB_FETCH_PATH, WEB_SEARCH_PATH, web_fetch_target,
};
use crate::pattern::{DomainPattern, Host};
use crate::policy::Reason;
use crate::upstream::Upstream;

/// Time a client gets to send its request head.
const HEAD_TIMEOUT: Duration = Duration::from_secs(30);

/// Time per address to establish the upstream connection.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Stack of connection threads. Enough for parsing and the system resolver,
/// much less than the 2 MiB default, so hundreds of tunnels stay cheap.
const THREAD_STACK: usize = 256 * 1024;

/// Accepts connections forever (until the listener fails).
pub fn serve(gateway: &Gateway, listener: TcpListener) -> io::Result<()> {
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(stream) => stream,
            Err(error) => {
                // E.g. out of file descriptors: back off instead of spinning.
                eprintln!("accept: {error}");
                thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        if !gateway.connection_opened() {
            let _ = http::write_response(
                &mut &stream,
                503,
                &[],
                "Zu viele gleichzeitige Verbindungen über das hearth-Gateway.\n",
            );
            continue;
        }
        let worker = gateway.clone();
        let spawned = thread::Builder::new()
            .name("connection".to_owned())
            .stack_size(THREAD_STACK)
            .spawn(move || {
                handle(&worker, stream);
                worker.connection_closed();
            });
        if spawned.is_err() {
            gateway.connection_closed();
        }
    }
    Ok(())
}

fn handle(gateway: &Gateway, client: TcpStream) {
    let _ = client.set_read_timeout(Some(HEAD_TIMEOUT));
    let _ = client.set_nodelay(true);
    let Ok(reader) = client.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(reader);
    let head = match http::read_head(&mut reader) {
        Ok(head) => head,
        Err(HeadError::Closed | HeadError::Io(_)) => return,
        Err(HeadError::TooLarge) => {
            let _ = http::write_response(&mut &client, 431, &[], "Anfrage zu groß.\n");
            return;
        }
        Err(HeadError::Bad(message)) => {
            let _ = http::write_response(&mut &client, 400, &[], &format!("{message}\n"));
            return;
        }
    };
    let (host, port) = head.target.host_port();
    if host.name() == Some(LLM_HOST) {
        forward_llm(gateway, &client, reader, &head);
        return;
    }

    let reason = match decide(gateway, host, port) {
        Ok(reason) => reason,
        Err(reason) => {
            gateway.record(false, host, port, reason);
            refuse(&client, host, port, reason, None);
            return;
        }
    };
    let socket = match connect(gateway, host, port) {
        Ok(socket) => socket,
        Err(failure) => {
            gateway.record(false, host, port, failure);
            refuse(&client, host, port, failure, None);
            return;
        }
    };
    let _ = socket.set_nodelay(true);
    let Ok(mut upstream) = Upstream::plain(socket) else {
        return;
    };
    gateway.record(true, host, port, reason);

    match &head.target {
        Target::Tunnel { .. } => {
            if (&client)
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .is_err()
            {
                return;
            }
            // The tunnel must go where the rules allowed: inside it, a TLS
            // name or an HTTP Host of another site on the same CDN reached
            // anything (review of 1.12., finding 9).
            let first = reader
                .fill_buf()
                .ok()
                .and_then(|bytes| bytes.first().copied());
            let tls = first == Some(0x16);
            // Anything printable may be an HTTP request to a lenient server
            // (`_GET` passed nginx; review of 3.12., finding 7) and is read
            // as one; only binary protocols (databases) pass as bytes.
            let http = first.is_some_and(|b| b.is_ascii_graphic() || b.is_ascii_whitespace());
            if tls {
                let hello = read_hello(&mut reader);
                let fits = hello.as_ref().is_ok_and(|(_, hello)| hello.fits(host));
                let Ok((raw, _)) = hello else {
                    return;
                };
                if !fits || upstream.writer.write_all(&raw).is_err() {
                    let _ = client.shutdown(Shutdown::Both);
                    return;
                }
                let _ = client.set_read_timeout(None);
                relay(&client, reader, upstream);
            } else if http {
                let _ = client.set_read_timeout(None);
                relay_http(&client, reader, upstream, host, port, None);
            } else {
                let _ = client.set_read_timeout(None);
                relay(&client, reader, upstream);
            }
        }
        Target::Forward { .. } => {
            let _ = client.set_read_timeout(None);
            let checked = host.clone();
            relay_http(&client, reader, upstream, &checked, port, Some(head));
        }
    }
}

/// The server name of a TLS ClientHello and whether it hides it.
#[derive(Debug, Default, PartialEq, Eq)]
struct Hello {
    /// The `server_name` extension, lower case, without a trailing dot.
    name: Option<String>,
    /// Encrypted Client Hello (or its draft): the real name is hidden.
    encrypted: bool,
}

impl Hello {
    /// Whether the TLS session goes to `host`: the same name, or no name
    /// for an IP address.
    fn fits(&self, host: &Host) -> bool {
        if self.encrypted {
            return false;
        }
        match (host, &self.name) {
            (Host::Name(allowed), Some(name)) => allowed.trim_end_matches('.') == name,
            (Host::Ip(_), None) => true,
            _ => false,
        }
    }
}

/// Largest ClientHello read; real ones are a few KB, with post-quantum
/// key shares under 2 KB.
const MAX_HELLO: usize = 64 * 1024;

/// Reads the ClientHello at the start of a tunnel, which may span several
/// records. Returns the bytes read (to forward as they are) and what the
/// hello says.
fn read_hello(reader: &mut impl Read) -> io::Result<(Vec<u8>, Hello)> {
    let invalid = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_owned());
    let mut raw = Vec::new();
    let mut handshake = Vec::new();
    loop {
        let mut header = [0u8; 5];
        reader.read_exact(&mut header)?;
        if header[0] != 0x16 {
            return Err(invalid("no TLS handshake"));
        }
        let length = usize::from(u16::from_be_bytes([header[3], header[4]]));
        raw.extend_from_slice(&header);
        let start = raw.len();
        raw.resize(start + length, 0);
        reader.read_exact(&mut raw[start..])?;
        handshake.extend_from_slice(&raw[start..]);
        if raw.len() > MAX_HELLO {
            return Err(invalid("ClientHello too large"));
        }
        if handshake.len() < 4 {
            continue;
        }
        if handshake[0] != 1 {
            return Err(invalid("no ClientHello"));
        }
        let needed = 4
            + (usize::from(handshake[1]) << 16
                | usize::from(handshake[2]) << 8
                | usize::from(handshake[3]));
        if needed > MAX_HELLO {
            return Err(invalid("ClientHello too large"));
        }
        if handshake.len() >= needed {
            let hello =
                parse_hello(&handshake[4..needed]).ok_or_else(|| invalid("bad ClientHello"))?;
            return Ok((raw, hello));
        }
    }
}

/// Bytes of a message, read front to back.
struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.0.len() < n {
            return None;
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Some(head)
    }

    fn u8(&mut self) -> Option<usize> {
        self.take(1).map(|b| usize::from(b[0]))
    }

    fn u16(&mut self) -> Option<usize> {
        self.take(2)
            .map(|b| usize::from(u16::from_be_bytes([b[0], b[1]])))
    }
}

/// The server name of a ClientHello body (RFC 8446, 4.1.2; RFC 6066, 3).
fn parse_hello(body: &[u8]) -> Option<Hello> {
    let mut hello = Hello::default();
    let mut bytes = Bytes(body);
    bytes.take(2 + 32)?;
    let session = bytes.u8()?;
    bytes.take(session)?;
    let suites = bytes.u16()?;
    bytes.take(suites)?;
    let compression = bytes.u8()?;
    bytes.take(compression)?;
    if bytes.0.is_empty() {
        return Some(hello);
    }
    let length = bytes.u16()?;
    let mut extensions = Bytes(bytes.take(length)?);
    while !extensions.0.is_empty() {
        let kind = extensions.u16()?;
        let length = extensions.u16()?;
        let mut data = Bytes(extensions.take(length)?);
        match kind {
            0x0000 => {
                let length = data.u16()?;
                let mut names = Bytes(data.take(length)?);
                while !names.0.is_empty() {
                    let name_type = names.u8()?;
                    let length = names.u16()?;
                    let name = names.take(length)?;
                    if name_type == 0 {
                        // One host name only; a second is a trick.
                        if hello.name.is_some() {
                            return None;
                        }
                        let name = std::str::from_utf8(name).ok()?;
                        hello.name = Some(name.trim_end_matches('.').to_ascii_lowercase());
                    }
                }
            }
            0xfe0d | 0xffce => hello.encrypted = true,
            _ => {}
        }
    }
    Some(hello)
}

/// Relays plain HTTP request by request: each one goes to the checked host,
/// whatever Host it named, so keep-alive cannot switch to another site
/// behind the same address (review of 1.12., finding 9). After an upgrade
/// (WebSocket) the bytes pass as they are.
fn relay_http(
    client: &TcpStream,
    mut from_client: BufReader<TcpStream>,
    upstream: Upstream,
    host: &Host,
    port: u16,
    first: Option<RequestHead>,
) {
    let Upstream {
        mut writer,
        mut reader,
        socket,
    } = upstream;
    let host = host.clone();
    let uploader = thread::Builder::new()
        .name("upload".to_owned())
        .stack_size(THREAD_STACK)
        .spawn(move || {
            let tunnel = first.is_none();
            let mut next = first;
            loop {
                let head = match next.take() {
                    Some(head) => head,
                    // In a tunnel requests name a path and go to the
                    // checked host; forwarded ones name a URL.
                    None if tunnel => match http::read_tunneled_head(&mut from_client, &host, port)
                    {
                        Ok(head) => head,
                        Err(_) => break,
                    },
                    None => match http::read_head(&mut from_client) {
                        Ok(head) => head,
                        Err(_) => break,
                    },
                };
                let same = matches!(
                    &head.target,
                    Target::Forward { host: named, port: named_port, .. }
                        if *named == host && *named_port == port
                );
                if !same {
                    break;
                }
                let Some(text) = http::forward_head(&head) else {
                    break;
                };
                if writer.write_all(text.as_bytes()).is_err() {
                    break;
                }
                let upgrade = header(&head, "upgrade").is_some();
                if copy_body(&head, &mut from_client, &mut writer).is_err() {
                    break;
                }
                if upgrade {
                    let _ = io::copy(&mut from_client, &mut writer);
                    break;
                }
            }
            writer.finish();
        });
    let _ = io::copy(&mut reader, &mut &*client);
    let _ = client.shutdown(Shutdown::Both);
    let _ = socket.shutdown(Shutdown::Both);
    if let Ok(uploader) = uploader {
        let _ = uploader.join();
    }
}

fn header<'a>(head: &'a RequestHead, name: &str) -> Option<&'a str> {
    head.headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

/// Copies the body of `head` (by `Content-Length` or chunked) and nothing
/// after it.
fn copy_body(
    head: &RequestHead,
    from: &mut BufReader<TcpStream>,
    to: &mut impl Write,
) -> io::Result<()> {
    let invalid = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_owned());
    if let Some(encoding) = header(head, "transfer-encoding") {
        if !encoding.eq_ignore_ascii_case("chunked") {
            return Err(invalid("unsupported transfer encoding"));
        }
        loop {
            let mut line = Vec::new();
            from.by_ref().take(4096).read_until(b'\n', &mut line)?;
            if !line.ends_with(b"\n") {
                return Err(invalid("bad chunk"));
            }
            to.write_all(&line)?;
            let text = std::str::from_utf8(&line).map_err(|_| invalid("bad chunk"))?;
            let size = text.trim().split(';').next().unwrap_or_default();
            let size = u64::from_str_radix(size, 16).map_err(|_| invalid("bad chunk"))?;
            if size == 0 {
                // Trailer fields up to the empty line.
                loop {
                    let mut line = Vec::new();
                    from.by_ref().take(8192).read_until(b'\n', &mut line)?;
                    to.write_all(&line)?;
                    if line == b"\r\n" || line == b"\n" || line.is_empty() {
                        return Ok(());
                    }
                }
            }
            // The data and its CRLF.
            let copied = io::copy(&mut from.by_ref().take(size + 2), to)?;
            if copied != size + 2 {
                return Err(invalid("short chunk"));
            }
        }
    }
    let length = match header(head, "content-length") {
        Some(value) => value
            .trim()
            .parse::<u64>()
            .map_err(|_| invalid("bad length"))?,
        None => 0,
    };
    let copied = io::copy(&mut from.by_ref().take(length), to)?;
    if copied == length {
        Ok(())
    } else {
        Err(invalid("short body"))
    }
}

/// What the project's rules say about `host`, asking the user if they
/// say so.
fn decide(gateway: &Gateway, host: &Host, port: u16) -> Result<Reason, Reason> {
    match gateway.check(host, port) {
        Verdict::Allow(reason) => Ok(reason),
        Verdict::Deny(reason) => Err(reason),
        Verdict::Ask(pending) => match gateway.await_decision(&pending) {
            (true, reason) => Ok(reason),
            (false, reason) => Err(reason),
        },
    }
}

/// `web_fetch` of an agent: the server loads the page, but only for a host
/// that passed the project's rules here, exactly like a direct connection.
/// Returns that host, or answers the client itself and returns `None`.
fn check_web_fetch(gateway: &Gateway, client: &TcpStream, head: &RequestHead) -> Option<Host> {
    let mut urls = urls_of(head);
    let target = match (urls.next(), urls.next()) {
        (Some(url), None) => web_fetch_target(url),
        _ => Err(format!("web_fetch braucht genau einen Header {URL_HEADER}")),
    };
    let (host, port) = match target {
        Ok(target) => target,
        Err(message) => {
            let _ = http::write_response(&mut &*client, 400, &[], &format!("{message}\n"));
            return None;
        }
    };
    // A page a search of a research reply found loads without a question,
    // as in the web chat; the deny list and the rules still come first.
    let url = urls_of(head).next().unwrap_or_default();
    let decided = match gateway.check_quietly(&host, port) {
        Some(decided) => decided,
        None if research_hit(gateway, url) => Ok(Reason::Research),
        None => decide(gateway, &host, port),
    };
    match decided {
        Ok(reason) => {
            gateway.record(true, &host, port, reason);
            Some(host)
        }
        Err(reason) => {
            gateway.record(false, &host, port, reason);
            refuse(client, &host, port, reason, None);
            None
        }
    }
}

fn urls_of(head: &RequestHead) -> impl Iterator<Item = &str> {
    head.headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(URL_HEADER))
        .map(|(_, value)| value.as_str())
}

/// How long the server may take to say whether a page is a research hit.
const KNOWN_TIMEOUT: Duration = Duration::from_secs(5);

/// Asks the server whether `url` is a hit of a research reply running on
/// this computer ([`KNOWN_PATH`], 204 for yes). Any failure counts as no,
/// and the user is asked as before.
fn research_hit(gateway: &Gateway, url: &str) -> bool {
    let Some((upstream, connector)) = gateway.llm() else {
        return false;
    };
    let Some(path) = upstream.path(KNOWN_PATH) else {
        return false;
    };
    let options = gateway.options();
    let addresses = match upstream.host() {
        Host::Ip(ip) => Ok(vec![SocketAddr::new(*ip, upstream.port())]),
        Host::Name(name) => (options.resolve)(name, upstream.port()),
    };
    let Some(socket) = addresses.ok().and_then(|addresses| {
        addresses
            .iter()
            .find_map(|address| TcpStream::connect_timeout(address, CONNECT_TIMEOUT).ok())
    }) else {
        return false;
    };
    let _ = socket.set_read_timeout(Some(KNOWN_TIMEOUT));
    let _ = socket.set_write_timeout(Some(KNOWN_TIMEOUT));
    let Ok(mut server) = connector.open(upstream.host(), socket) else {
        return false;
    };
    // The URL passed `web_fetch_target`: printable ASCII; quotes and
    // backslashes are escaped all the same.
    let escaped = url.replace('\\', "\\\\").replace('"', "\\\"");
    let body = format!("{{\"url\":\"{escaped}\"}}");
    // Only hits of the project's own replies count; the name was checked.
    let project = gateway
        .project()
        .map(|name| format!("{PROJECT_HEADER}: {name}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\n{project}\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        upstream.host_header(),
        upstream.token(),
        body.len()
    );
    if server.writer.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut status = [0u8; 12];
    let answered = server.reader.read_exact(&mut status).is_ok();
    let _ = server.socket.shutdown(Shutdown::Both);
    answered && status.starts_with(b"HTTP/1.") && &status[9..12] == b"204"
}

/// A request to `llm.hearth`: forwarded to the server's LLM endpoint with
/// the device token instead of whatever credentials the client sent.
///
/// The upstream is the one target outside the address filter (on a local
/// server it is the VM's route to Windows' localhost). That is safe because
/// the host sets it; the agent only picks the path below its prefix. Clients
/// always speak plain HTTP here; for an `https://` server the gateway
/// encrypts itself, which is the only way the token stays out of the
/// instance.
///
/// [`WEB_FETCH_PATH`] is the one path that names another target, the page
/// the server should load; its host has to pass the project's rules first.
fn forward_llm(
    gateway: &Gateway,
    client: &TcpStream,
    mut reader: BufReader<TcpStream>,
    head: &RequestHead,
) {
    let (host, port) = head.target.host_port();
    let tunneled;
    let head = match &head.target {
        Target::Forward { .. } => head,
        // undici's proxy agent (pi) tunnels even plain http:// URLs. Inside
        // the tunnel comes ordinary HTTP, which the gateway reads itself.
        Target::Tunnel { port: 80, .. } => {
            if (&*client)
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .is_err()
            {
                return;
            }
            tunneled = match http::read_tunneled_head(&mut reader, host, port) {
                Ok(head) => head,
                Err(HeadError::Bad(message)) => {
                    let _ = http::write_response(&mut &*client, 400, &[], &format!("{message}\n"));
                    return;
                }
                Err(_) => return,
            };
            &tunneled
        }
        Target::Tunnel { .. } => {
            // TLS to a name only the gateway knows cannot work.
            let _ = http::write_response(
                &mut &*client,
                400,
                &[],
                "llm.hearth nur per http:// (das Gateway verschlüsselt selbst).\n",
            );
            return;
        }
    };
    let Target::Forward { path, .. } = &head.target else {
        return;
    };
    // Paths below `/_` belong to hearth, not to a credential.
    let is_web_fetch = path == WEB_FETCH_PATH;
    let passes =
        [WEB_SEARCH_PATH, MEMORY_PATH, DOCUMENTS_PATH, SKILLS_PATH].contains(&path.as_str());
    if path.starts_with("/_") && !is_web_fetch && !passes {
        let _ = http::write_response(&mut &*client, 404, &[], "Unbekannter Pfad.\n");
        return;
    }
    let Some((upstream, connector)) = gateway.llm() else {
        gateway.record(false, host, port, Reason::NoLlm);
        refuse(client, host, port, Reason::NoLlm, None);
        return;
    };
    let Some(upstream_path) = upstream.path(path) else {
        let _ = http::write_response(&mut &*client, 400, &[], "Pfad nicht erlaubt.\n");
        return;
    };
    // Asks only once the request could go through otherwise.
    let web_fetch = if is_web_fetch {
        match check_web_fetch(gateway, client, head) {
            Some(host) => Some(host.to_string()),
            None => return,
        }
    } else {
        None
    };
    let options = gateway.options();
    let addresses = match upstream.host() {
        Host::Ip(ip) => Ok(vec![SocketAddr::new(*ip, upstream.port())]),
        Host::Name(name) => (options.resolve)(name, upstream.port()),
    };
    let server = addresses.ok().and_then(|addresses| {
        addresses
            .iter()
            .find_map(|address| TcpStream::connect_timeout(address, CONNECT_TIMEOUT).ok())
    });
    let Some(server) = server else {
        gateway.record(false, host, port, Reason::ConnectFailed);
        refuse(client, host, port, Reason::ConnectFailed, None);
        return;
    };
    let _ = server.set_nodelay(true);
    let mut server = match connector.open(upstream.host(), server) {
        Ok(server) => server,
        Err((reason, detail)) => {
            if options.print_log {
                println!("{LLM_HOST} → {}: {detail}", upstream.url());
            }
            gateway.record(false, host, port, reason);
            refuse(client, host, port, reason, Some(&detail));
            return;
        }
    };
    gateway.record(true, host, port, Reason::Llm);

    let bearer = format!("Bearer {}", upstream.token());
    let mut add = vec![("Authorization", bearer.as_str())];
    if let Some(host) = &web_fetch {
        add.push(("X-Hearth-Approved-Host", host));
    }
    // Replaces whatever the agent sent (it is in `CREDENTIAL_HEADERS`).
    let project = gateway.project();
    if let Some(name) = &project {
        add.push(("X-Hearth-Project", name));
    }
    let text = http::rewrite_head(
        head,
        &upstream_path,
        &upstream.host_header(),
        CREDENTIAL_HEADERS,
        &add,
    );
    let _ = client.set_read_timeout(None);
    if server.writer.write_all(text.as_bytes()).is_ok() {
        relay(client, reader, server);
    }
}

/// Resolves `host` and connects to the first public address that answers.
/// The checked address is the one connected to, so a second DNS answer
/// cannot sneak in a private address (DNS rebinding).
fn connect(gateway: &Gateway, host: &Host, port: u16) -> Result<TcpStream, Reason> {
    let options = gateway.options();
    let addresses: Vec<SocketAddr> = match host {
        Host::Ip(ip) => vec![SocketAddr::new(*ip, port)],
        Host::Name(name) => (options.resolve)(name, port).map_err(|_| Reason::ResolveFailed)?,
    };
    let filter = options.address_filter;
    let allowed: Vec<&SocketAddr> = addresses.iter().filter(|a| filter(a.ip())).collect();
    if allowed.is_empty() {
        return Err(if addresses.is_empty() {
            Reason::ResolveFailed
        } else {
            Reason::PrivateAddress
        });
    }
    allowed
        .into_iter()
        .find_map(|address| TcpStream::connect_timeout(address, CONNECT_TIMEOUT).ok())
        .ok_or(Reason::ConnectFailed)
}

/// Error page for a refused connection. CONNECT clients often hide the body,
/// so the reason is also in a header. `detail` explains failures in depth
/// (TLS errors); it never contains secrets.
fn refuse(client: &TcpStream, host: &Host, port: u16, reason: Reason, detail: Option<&str>) {
    let status = match reason {
        Reason::ResolveFailed | Reason::ConnectFailed | Reason::TlsFailed => 502,
        Reason::NoLlm => 503,
        Reason::Unanswered => 504,
        _ => 403,
    };
    let mut body = format!(
        "hearth-Gateway: Verbindung zu {host} blockiert ({}).\n\
         hearth gateway: connection to {host} blocked ({}).\n",
        reason.describe(),
        reason.describe_en()
    );
    if matches!(reason, Reason::NotAllowed | Reason::Unanswered)
        && let Some(pattern) = host
            .name()
            .and_then(|name| DomainPattern::for_request(name, port))
    {
        body.push_str(&format!(
            "Freigeben auf dem Host / to allow it, the user runs: hearth net allow {pattern}\n"
        ));
    }
    if let Some(detail) = detail {
        body.push_str(detail);
        body.push('\n');
    }
    let _ = http::write_response(
        &mut &*client,
        status,
        &[("X-Hearth-Gateway", reason.as_str())],
        &body,
    );
}

/// Copies bytes both ways until the server is done, then closes both sides.
/// No idle timeout: a streamed LLM answer can pause for minutes while the
/// client sends nothing.
fn relay(client: &TcpStream, mut from_client: BufReader<TcpStream>, upstream: Upstream) {
    let Upstream {
        mut writer,
        mut reader,
        socket,
    } = upstream;
    let uploader = thread::Builder::new()
        .name("upload".to_owned())
        .stack_size(THREAD_STACK)
        .spawn(move || {
            // The BufReader first hands over what it already buffered.
            let _ = io::copy(&mut from_client, &mut writer);
            writer.finish();
        });
    let _ = io::copy(&mut reader, &mut &*client);
    // Server finished: end the client side too, which also unblocks the
    // uploader if the client keeps its half open.
    let _ = client.shutdown(Shutdown::Both);
    let _ = socket.shutdown(Shutdown::Both);
    if let Ok(uploader) = uploader {
        let _ = uploader.join();
    }
}
