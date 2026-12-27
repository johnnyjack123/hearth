//! The hearth server as seen from this computer: pairing (`hearth login`),
//! the device token, and where gateways send LLM requests.
//!
//! The server is the only place that holds the user's API keys
//! (ARCHITECTURE.md §6.4). A paired computer gets a device token that is only
//! good for the server's LLM pass-through; it lives in the OS credential
//! store and reaches the VM only inside the gateway, never an instance.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use hearth_gateway::{LlmUpstream, pem};
use hmac::{Hmac, KeyInit, Mac};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ureq::Agent;
use ureq::tls::{Certificate, RootCerts, TlsConfig, TlsProvider};

use crate::config::ServerConfig;
use crate::files::{self, OpenMode};
use crate::lang::tr;
use crate::{Error, Result, tr};

/// Name of the credential store entries ("service" in keyring terms).
const KEYRING_SERVICE: &str = "hearth";

/// Path of the LLM pass-through on the server; `llm.hearth/<rest>` maps to
/// `<server><prefix>/<rest>`.
pub const LLM_PROXY_PATH: &str = "/api/llm/proxy";

/// Server address used when neither the command line nor `config.toml` names
/// one: the development server on this machine.
pub const DEFAULT_SERVER_URL: &str = "http://localhost:8080";

const TIMEOUT: Duration = Duration::from_secs(15);

/// Time limit for Jev's assessment of a diff (several calls on the server).
const ASSESS_TIMEOUT: Duration = Duration::from_secs(60);

/// Most text of added lines per file Jev reads (server limit, characters).
pub const MAX_ASSESSED_CHARS: usize = 12_000;

/// Most files Jev assesses per merge (server limit).
pub const MAX_ASSESSED_FILES: usize = 60;

/// Largest file the device downloads from a linked chat: the server's
/// upload limit (20 MiB) plus room for the response.
pub const MAX_DEVICE_FILE_BYTES: u64 = 21 * 1024 * 1024;

/// Added lines of one changed file, for Jev.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiffFile {
    /// File in the repository.
    pub path: String,
    /// `A`, `M` or `T`.
    pub status: String,
    /// The added lines, shortened to [`MAX_ASSESSED_CHARS`].
    pub added: String,
}

/// How dangerous Jev finds one file's change.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FileDanger {
    /// File in the repository.
    pub path: String,
    /// From 0 (harmless) to 1 (malicious).
    pub danger: f64,
}

/// Jev's answer for a merge check.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DiffAssessment {
    /// Jev's model, if Jev was asked.
    pub model: Option<String>,
    /// Danger per file; `None` if Jev was not asked or failed.
    pub files: Option<Vec<FileDanger>>,
    /// Cost in US dollars.
    pub cost: Option<f64>,
    /// `no_helpers` (no OpenRouter key on the server), `disabled` (switched
    /// off for this device in the web app) or `failed`.
    #[serde(default)]
    pub reason: Option<String>,
}

/// Answer to a pairing start (`POST /api/pairing`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStart {
    /// Secret this device polls with.
    pub device_code: String,
    /// Code the user confirms, `ABCD-EFGH`.
    pub user_code: String,
    /// Confirmation page.
    pub verification_uri: String,
    /// Confirmation page with the code filled in.
    pub verification_uri_complete: String,
    /// Seconds until the pairing expires.
    pub expires_in: u64,
    /// Seconds between polls.
    pub interval: u64,
}

/// State of a pairing (`POST /api/pairing/token`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum PairingPoll {
    /// Not confirmed yet.
    Pending,
    /// The user refused.
    Denied,
    /// Timed out, or the token was already picked up.
    Expired,
    /// Confirmed; the token is handed out once.
    Approved {
        /// The new device's id.
        #[serde(rename = "deviceId")]
        device_id: String,
        /// The device token.
        token: String,
    },
}

/// The paired device and its account (`GET /api/device`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DeviceSelf {
    /// The device.
    pub device: DeviceInfo,
    /// The account.
    pub user: UserInfo,
}

/// A paired device.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// Device id.
    pub id: String,
    /// Name it was paired under.
    pub name: String,
}

/// The account a device acts for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UserInfo {
    /// Email.
    pub email: String,
    /// Display name.
    pub name: String,
}

/// A credential of the account, without its key (`GET /api/llm/providers`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCredential {
    /// Credential id; part of the pass-through path.
    pub id: String,
    /// Provider kind, e.g. `anthropic` or `openai-compatible`.
    pub kind: String,
    /// User-chosen name.
    pub label: String,
    /// Custom endpoint, if any.
    pub base_url: Option<String>,
    /// Models of user-run endpoints; `None` for providers with a known catalog.
    pub models: Option<Vec<ModelInfo>>,
}

/// A model offered by a credential.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ModelInfo {
    /// Provider-specific id.
    pub id: String,
    /// Display name.
    pub name: String,
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    code: String,
    message: String,
}

/// The server's answer to [`ServerClient::prove_device`].
#[derive(Deserialize)]
struct SignedProof {
    origins: Vec<String>,
    signature: String,
}

/// Prefix of the text a device proof signs; the server's is the same.
const DEVICE_PROOF_CONTEXT: &str = "hearth-device-proof";

/// Addresses of a server shown at most, e.g. in a refusal.
const MAX_ORIGINS: usize = 10;

/// What [`ServerClient::prove_device`] found out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceProof {
    /// The server does not hold this device (or predates bound proofs).
    NotHeld,
    /// The server holds it and answers under the address dialled.
    Held,
    /// A server holding it answered, but names other addresses as its own:
    /// the address dialled only relays to it, or is missing from the
    /// server's `TRUSTED_ORIGINS`. The token must not go there.
    Elsewhere {
        /// The server's own addresses (sanitized, at most [`MAX_ORIGINS`]).
        origins: Vec<String>,
    },
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What a device proof is built from: the hash the server stores for
/// `token` (its key) and the hash of that, which names the device.
fn device_lookup(token: &str) -> (String, String) {
    let stored = hex(&Sha256::digest(token.as_bytes()));
    let lookup = hex(&Sha256::digest(stored.as_bytes()));
    (stored, lookup)
}

/// The signature a server holding the device gives to `nonce` together with
/// its `origins`, in hex.
fn device_proof(stored: &str, nonce: &str, origins: &[String]) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(stored.as_bytes())
        .expect("HMAC takes keys of any length");
    let mut parts = vec![DEVICE_PROOF_CONTEXT, nonce];
    parts.extend(origins.iter().map(String::as_str));
    mac.update(parts.join("\n").as_bytes());
    hex(&mac.finalize().into_bytes())
}

/// Whether a server URL is safe to use without TLS: `https://`, or `http://`
/// to this computer or the home network (private and Tailscale addresses,
/// names without a dot, `.local`, `.lan`, `.home.arpa`, `.ts.net`). Over
/// the internet a plain connection hands the device token to anyone who
/// reads along (client review of 10.11., finding 10).
pub fn private_or_encrypted(url: &str) -> bool {
    let Some(rest) = url.trim().strip_prefix("http://") else {
        return true;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => authority
            .rsplit_once(':')
            .map_or(authority, |(host, _)| host),
    }
    .to_lowercase();
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    // Tailscale and other carrier-grade NAT (100.64.0.0/10).
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64)
            }
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
    }
    !host.contains('.')
        || [".local", ".lan", ".home.arpa", ".ts.net", ".internal"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
}

/// Whether two URLs have the same scheme, host and port; paths do not count.
pub fn same_origin(a: &str, b: &str) -> bool {
    fn base(url: &str) -> String {
        let (scheme, rest) = url.trim().split_once("://").unwrap_or(("", url));
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        origin_of(&format!("{scheme}://{authority}"))
    }
    base(a) == base(b)
}

/// `url` as the origin a browser would form: scheme and host in lower case,
/// without the default port, so it compares with the server's addresses.
fn origin_of(url: &str) -> String {
    let url = url.trim().trim_end_matches('/').to_lowercase();
    for (scheme, port) in [("http://", ":80"), ("https://", ":443")] {
        if let Some(rest) = url.strip_prefix(scheme)
            && let Some(host) = rest.strip_suffix(port)
        {
            return format!("{scheme}{host}");
        }
    }
    url
}

/// HTTP client for one harness server.
pub struct ServerClient {
    url: String,
    agent: Agent,
}

/// TLS through Windows (SChannel) with the system's trusted roots. ureq
/// otherwise hands native-tls its own root list, which is empty without
/// the bundled Mozilla roots, and every https connection fails.
pub(crate) fn tls_config() -> TlsConfig {
    TlsConfig::builder()
        .provider(TlsProvider::NativeTls)
        .root_certs(RootCerts::PlatformVerifier)
        .build()
}

/// Largest CA file read; a root certificate is a few KiB.
const MAX_CA_FILE: u64 = 256 * 1024;

/// Root certificates of a server with its own CA (`[server] ca`), trusted
/// for that server instead of the public CAs: by [`ServerClient`] on this
/// computer and by the gateway, which gets them with the LLM upstream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerCa {
    path: PathBuf,
    certificates: Vec<Vec<u8>>,
}

impl ServerCa {
    /// Reads the certificates from a PEM file, or a single certificate in
    /// DER form (what Windows exports as `.cer`).
    pub fn load(path: &Path) -> Result<ServerCa> {
        let invalid = |message: String| {
            Error::Server(tr!(
                "CA-Datei {} (server.ca): {message}",
                "CA file {} (server.ca): {message}",
                path.display()
            ))
        };
        let mut bytes = Vec::new();
        // The configuration names the file; it is readable while it loads.
        let _grant = files::readable(path).map_err(|e| invalid(e.to_string()))?;
        files::guard()
            .open(path, OpenMode::Read)
            .map_err(std::io::Error::from)
            .and_then(|file| file.take(MAX_CA_FILE + 1).read_to_end(&mut bytes))
            .map_err(|e| invalid(e.to_string()))?;
        if bytes.len() as u64 > MAX_CA_FILE {
            return Err(invalid(
                tr(
                    "zu groß für ein Wurzelzertifikat",
                    "too large for a root certificate",
                )
                .to_owned(),
            ));
        }
        // One DER structure spanning the whole file is never PEM text.
        let der = vec![bytes];
        let certificates = if pem::check_certificates(&der).is_ok() {
            der
        } else {
            let text = String::from_utf8(der.into_iter().next().unwrap_or_default())
                .map_err(|_| invalid(tr("weder PEM noch DER", "neither PEM nor DER").to_owned()))?;
            pem::certificates(&text).map_err(invalid)?
        };
        Ok(ServerCa {
            path: path.to_owned(),
            certificates,
        })
    }

    /// The CA configured in `[server]`, if any.
    pub fn from_config(server: &ServerConfig) -> Result<Option<ServerCa>> {
        server.ca.as_deref().map(ServerCa::load).transpose()
    }

    /// The file the certificates came from.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The certificates (DER).
    pub fn certificates(&self) -> &[Vec<u8>] {
        &self.certificates
    }
}

impl ServerClient {
    /// A client for `url` (`http://` or `https://`, no path). With `ca`, an
    /// `https://` server must present a certificate from that CA; the
    /// system's roots then do not count for it.
    pub fn new(url: &str, ca: Option<&ServerCa>) -> Result<ServerClient> {
        let url = normalize_url(url)?;
        let tls = match ca {
            Some(ca) if url.starts_with("https://") => {
                let roots: Vec<Certificate<'static>> = ca
                    .certificates()
                    .iter()
                    .map(|der| Certificate::from_der(der).to_owned())
                    .collect();
                TlsConfig::builder()
                    .provider(TlsProvider::NativeTls)
                    .root_certs(RootCerts::Specific(Arc::new(roots)))
                    .build()
            }
            _ => tls_config(),
        };
        let https = url.starts_with("https://");
        let config = Agent::config_builder()
            .tls_config(tls)
            // Error bodies carry the reason; they are read below.
            .http_status_as_error(false)
            .timeout_global(Some(TIMEOUT))
            // A redirect from the server led the device to localhost or the
            // home network, and the answer into the sandbox (review of 1.12.,
            // finding 19): the server's answers count as they are.
            .max_redirects(0)
            .https_only(https)
            .build();
        Ok(ServerClient {
            url,
            agent: Agent::new_with_config(config),
        })
    }

    /// The server's base URL.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// Starts a pairing under `name`.
    pub fn start_pairing(&self, name: &str) -> Result<PairingStart> {
        let response = self
            .agent
            .post(format!("{}/api/pairing", self.url))
            .send_json(serde_json::json!({ "name": name }));
        self.read(response)
    }

    /// Asks whether the user has confirmed the pairing yet.
    pub fn poll_pairing(&self, device_code: &str) -> Result<PairingPoll> {
        let response = self
            .agent
            .post(format!("{}/api/pairing/token", self.url))
            .send_json(serde_json::json!({ "deviceCode": device_code }));
        self.read(response)
    }

    /// Whether this server holds the device of `token`, proved without
    /// sending the token: `hearth login` keeps the device when the same
    /// server moves to a new address, and a mistyped address learns nothing.
    /// The server answers a random challenge with an HMAC keyed with the
    /// token's hash, which only it stores, over the challenge and the
    /// addresses it answers under. A server that only relays the challenge to
    /// the real one thus shows up as [`DeviceProof::Elsewhere`].
    pub fn prove_device(&self, token: &str) -> Result<DeviceProof> {
        let (stored, lookup) = device_lookup(token);
        let mut challenge = [0u8; 32];
        getrandom::fill(&mut challenge).map_err(|e| Error::Server(e.to_string()))?;
        let nonce = hex(&challenge);
        let response = self
            .agent
            .post(format!("{}/api/pairing/prove", self.url))
            .send_json(serde_json::json!({ "lookup": lookup, "nonce": nonce }));
        // Another server, or one from before bound proofs, knows no such
        // device.
        let Ok(SignedProof { origins, signature }) = self.read::<SignedProof>(response) else {
            return Ok(DeviceProof::NotHeld);
        };
        if signature != device_proof(&stored, &nonce, &origins) {
            return Ok(DeviceProof::NotHeld);
        }
        let dialled = origin_of(&self.url);
        if origins.iter().any(|origin| origin_of(origin) == dialled) {
            return Ok(DeviceProof::Held);
        }
        Ok(DeviceProof::Elsewhere {
            origins: origins
                .iter()
                .take(MAX_ORIGINS)
                .map(|origin| crate::sync::sanitize(origin).chars().take(200).collect())
                .collect(),
        })
    }

    /// The device a token belongs to; fails for revoked tokens.
    pub fn device(&self, token: &str) -> Result<DeviceSelf> {
        let response = self
            .agent
            .get(format!("{}/api/device", self.url))
            .header("authorization", format!("Bearer {token}"))
            .call();
        self.read(response)
    }

    /// The account's credentials, as harnesses need them.
    pub fn credentials(&self, token: &str) -> Result<Vec<DeviceCredential>> {
        let response = self
            .agent
            .get(format!("{}/api/llm/providers", self.url))
            .header("authorization", format!("Bearer {token}"))
            .call();
        self.read(response)
    }

    /// Tells the server which projects this computer offers to web chats,
    /// so they show up in the account even while it is offline.
    pub fn set_projects(
        &self,
        token: &str,
        projects: &[crate::tunnel::RemoteProject],
    ) -> Result<()> {
        let response = self
            .agent
            .put(format!("{}/api/device/projects", self.url))
            .header("authorization", format!("Bearer {token}"))
            .send_json(serde_json::json!({ "projects": projects }));
        match response {
            Ok(response) if response.status().is_success() => Ok(()),
            other => self.read::<serde_json::Value>(other).map(drop),
        }
    }

    /// Asks Jev, through the server and with the user's OpenRouter key, how
    /// dangerous each changed file is. Jev's calls can take a while, hence
    /// the longer time limit.
    pub fn assess_diff(&self, token: &str, files: &[DiffFile]) -> Result<DiffAssessment> {
        let response = self
            .agent
            .post(format!("{}/api/device/assessments/diff", self.url))
            .config()
            .timeout_global(Some(ASSESS_TIMEOUT))
            .build()
            .header("authorization", format!("Bearer {token}"))
            .send_json(serde_json::json!({ "files": files }));
        self.read(response)
    }

    /// Downloads a file attached in a linked chat (protocol 9): its bytes,
    /// or with `text` the Markdown the model would read. At most
    /// [`MAX_DEVICE_FILE_BYTES`].
    pub fn device_file(&self, token: &str, id: &str, text: bool) -> Result<Vec<u8>> {
        // The id goes into the path; the server makes them, but checked anyway.
        let valid = id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
        if !valid {
            return Err(Error::Server(tr!(
                "unerwartete Datei-ID {id:?}",
                "unexpected file ID {id:?}"
            )));
        }
        let suffix = if text { "/text" } else { "" };
        let response = self
            .agent
            .get(format!("{}/api/device/files/{id}{suffix}", self.url))
            .header("authorization", format!("Bearer {token}"))
            .call();
        match response {
            Ok(mut response) if response.status().is_success() => response
                .body_mut()
                .with_config()
                .limit(MAX_DEVICE_FILE_BYTES)
                .read_to_vec()
                .map_err(|e| {
                    Error::Server(tr!(
                        "Datei vom Server unvollständig: {e}",
                        "file from the server incomplete: {e}"
                    ))
                }),
            other => self.read::<serde_json::Value>(other).map(|_| Vec::new()),
        }
    }

    /// Revokes the token on the server.
    pub fn revoke(&self, token: &str) -> Result<()> {
        let response = self
            .agent
            .delete(format!("{}/api/device", self.url))
            .header("authorization", format!("Bearer {token}"))
            .call();
        match response {
            Ok(response) if response.status().is_success() => Ok(()),
            other => self.read::<serde_json::Value>(other).map(drop),
        }
    }

    fn read<T: DeserializeOwned>(
        &self,
        response: std::result::Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<T> {
        let mut response = response.map_err(|e| {
            Error::Server(tr!(
                "{} nicht erreichbar: {e}",
                "{} unreachable: {e}",
                self.url
            ))
        })?;
        let status = response.status();
        if status.is_success() {
            return response.body_mut().read_json::<T>().map_err(|e| {
                Error::Server(tr!(
                    "unerwartete Antwort von {}: {e}",
                    "unexpected answer from {}: {e}",
                    self.url
                ))
            });
        }
        let detail = response
            .body_mut()
            .read_json::<ErrorBody>()
            .map(|body| format!("{} ({})", body.error.message, body.error.code))
            .unwrap_or_else(|_| status.to_string());
        Err(if status.as_u16() == 401 {
            Error::Server(
                tr(
                    "Gerät nicht (mehr) angemeldet. `hearth login` koppelt es neu",
                    "Device not signed in (any more). `hearth login` pairs it again",
                )
                .to_owned(),
            )
        } else {
            Error::Server(tr!(
                "{} antwortet mit {status}: {detail}",
                "{} answers with {status}: {detail}",
                self.url
            ))
        })
    }
}

/// `http(s)://host[:port]` without trailing slash; paths are not allowed,
/// because the API lives at the root.
fn normalize_url(url: &str) -> Result<String> {
    let trimmed = url.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"));
    let valid = rest.is_some_and(|rest| {
        !rest.is_empty()
            && !rest.contains(['/', '?', '#', '@', ' '])
            && rest.chars().all(|c| !c.is_control())
    });
    if valid {
        Ok(trimmed.to_owned())
    } else {
        Err(Error::Server(tr!(
            "ungültige Server-Adresse {url:?}, erwartet z. B. http://localhost:8080",
            "invalid server address {url:?}, expected e.g. http://localhost:8080"
        )))
    }
}

/// The device token for `server_url`, if this computer is paired. A token
/// stored before the rename (0.2.0) moves to the new entry on first use, so
/// the device stays paired.
pub fn load_token(server_url: &str) -> Result<Option<String>> {
    if TOKEN_FILE {
        return token_file::load(&normalize_url(server_url)?);
    }
    match entry(server_url)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => {
            let old = keyring::Entry::new(
                crate::legacy::OLD_KEYRING_SERVICE,
                &normalize_url(server_url)?,
            )
            .and_then(|entry| entry.get_password());
            match old {
                Ok(token) => {
                    save_token(server_url, &token)?;
                    Ok(Some(token))
                }
                Err(_) => Ok(None),
            }
        }
        Err(e) => Err(credential_error(e)),
    }
}

/// Stores the device token for `server_url`.
pub fn save_token(server_url: &str, token: &str) -> Result<()> {
    if TOKEN_FILE {
        return token_file::save(&normalize_url(server_url)?, token);
    }
    entry(server_url)?
        .set_password(token)
        .map_err(credential_error)
}

/// Forgets the device token for `server_url`; no error if there is none.
pub fn delete_token(server_url: &str) -> Result<()> {
    if TOKEN_FILE {
        return token_file::delete(&normalize_url(server_url)?);
    }
    match entry(server_url)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(credential_error(e)),
    }
}

fn entry(server_url: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, &normalize_url(server_url)?).map_err(credential_error)
}

/// Whether device tokens live in a file instead of the system's credential
/// store: on Linux, where the kernel keyring of `keyring` forgets them at
/// the next sign-in and a Secret Service is not always there (servers,
/// minimal desktops).
const TOKEN_FILE: bool = cfg!(all(unix, not(target_os = "macos")));

/// Device tokens in `tokens.json` of the configuration folder, readable by
/// the user only, like the tokens of `gh` or `docker` (see [`TOKEN_FILE`]).
mod token_file {
    use std::collections::BTreeMap;
    use std::io::Write as _;
    use std::path::PathBuf;

    use crate::config::ConfigDir;
    use crate::files::{self, MoveOptions, Op, OpenMode};
    use crate::{Error, Result, tr};

    fn path() -> Result<PathBuf> {
        Ok(ConfigDir::default_root()?.join("tokens.json"))
    }

    fn failed(error: impl std::fmt::Display) -> Error {
        Error::Server(tr!("Token-Datei: {error}", "Token file: {error}"))
    }

    fn read() -> Result<BTreeMap<String, String>> {
        match files::read_optional(&path()?) {
            Ok(Some(text)) => serde_json::from_str(&text).map_err(failed),
            Ok(None) => Ok(BTreeMap::new()),
            Err(error) => Err(failed(error)),
        }
    }

    /// Opens the new file outside the guard, because only `OpenOptions` can
    /// create it readable by the user alone; the guard decides first whether
    /// it may be created there, and it renames it into place.
    #[allow(clippy::disallowed_types, clippy::disallowed_methods)] // fsguard: allow(the token file must be created with mode 0600, which the guard cannot set)
    fn write(tokens: &BTreeMap<String, String>) -> Result<()> {
        let path = path()?;
        if let Some(dir) = path.parent() {
            files::ensure_dir(dir).map_err(failed)?;
        }
        let temporary = path.with_extension("tmp");
        let _ = files::guard().delete_file(&temporary);
        let temporary = files::guard()
            .check(Op::Open(OpenMode::CreateNew), &temporary, None)
            .map_err(failed)?;
        let mut options = std::fs::OpenOptions::new(); // fsguard: allow(the token file must be created with mode 0600, which the guard cannot set)
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(failed)?;
        file.write_all(
            serde_json::to_string_pretty(tokens)
                .map_err(failed)?
                .as_bytes(),
        )
        .map_err(failed)?;
        drop(file);
        let replace = MoveOptions { overwrite: true };
        files::guard()
            .rename_with(&temporary, &path, replace)
            .map_err(failed)
    }

    pub fn load(url: &str) -> Result<Option<String>> {
        Ok(read()?.remove(url))
    }

    pub fn save(url: &str, token: &str) -> Result<()> {
        let mut tokens = read()?;
        tokens.insert(url.to_owned(), token.to_owned());
        write(&tokens)
    }

    pub fn delete(url: &str) -> Result<()> {
        let mut tokens = read()?;
        if tokens.remove(url).is_some() {
            write(&tokens)?;
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests;
}

fn credential_error(error: keyring::Error) -> Error {
    Error::Server(tr!(
        "Anmeldeinformationsspeicher: {error}",
        "Credential Manager: {error}"
    ))
}

/// Where a gateway sends `llm.hearth` requests for `server_url`.
///
/// A server on this machine's loopback is reached from the VM through
/// `host_address` (gvproxy's mapping of the host's 127.0.0.1); only plain
/// HTTP works there, because the certificate would name `localhost`, not
/// that address. An `https://` server gets `ca` along, if set.
pub fn llm_upstream(
    server_url: &str,
    host_address: Option<&str>,
    token: &str,
    ca: Option<&ServerCa>,
) -> Result<LlmUpstream> {
    let url = normalize_url(server_url)?;
    let (scheme, authority) = url.split_once("://").unwrap_or(("http", &url));
    let (host, port) = if authority.starts_with('[') {
        match authority.split_once("]:") {
            Some((host, port)) => (&authority[..=host.len()], Some(port)),
            None => (authority, None),
        }
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        }
    };
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    let host = match (loopback, host_address) {
        (true, _) if scheme == "https" => {
            return Err(Error::Unsupported(tr!(
                "Einen Server auf diesem Rechner erreicht das Gateway nur per http:// \
                 (http://localhost:{}), nicht per https://",
                "The gateway reaches a server on this computer only by http:// \
                 (http://localhost:{}), not by https://",
                port.unwrap_or("8080")
            )));
        }
        (true, Some(address)) => address,
        (true, None) => {
            return Err(Error::Unsupported(
                // Rootless Podman without a VM (Linux): no gvproxy forwards
                // to this computer's loopback.
                tr(
                    "Der Server läuft auf diesem Rechner unter localhost, und die Sandbox hat keinen Weg dorthin; \
                     Agents in der Sandbox brauchen einen Server unter einer anderen Adresse",
                    "The server runs on this computer under localhost, and the sandbox has no way there; \
                     agents in the sandbox need a server at another address",
                )
                .to_owned(),
            ));
        }
        (false, _) => host,
    };
    let base = match port {
        Some(port) => format!("{scheme}://{host}:{port}{LLM_PROXY_PATH}"),
        None => format!("{scheme}://{host}{LLM_PROXY_PATH}"),
    };
    let upstream = LlmUpstream::new(&base, token).map_err(Error::Server)?;
    match ca {
        Some(ca) if scheme == "https" => upstream
            .with_ca(ca.certificates().to_vec())
            .map_err(|e| Error::Server(format!("{}: {e}", ca.path().display()))),
        _ => Ok(upstream),
    }
}

#[cfg(test)]
mod tests;
