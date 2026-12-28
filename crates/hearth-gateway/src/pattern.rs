//! Host names of requests and the domain patterns rules are written in.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

/// The ports of the web, which an entry without a port allows.
pub const WEB_PORTS: [u16; 2] = [80, 443];

/// Which ports a [`DomainPattern`] covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Ports {
    /// No port named (`example.com`): allows the ports of the web
    /// ([`WEB_PORTS`]), blocks every port. Entries written before ports
    /// existed keep this meaning.
    Unnamed,
    /// One port (`example.com:8443`).
    One(u16),
    /// Every port (`example.com:*`).
    All,
}

/// A domain in an allow or deny list: `example.com` or `*.example.com`
/// (subdomains only), optionally with a port (`example.com:8443`) or all
/// of them (`example.com:*`). Stored lowercase.
///
/// Until 0.5 an approval held for every port of a host, though the user
/// only saw the port of the first request (review of 1.12., finding 51).
/// A pattern without a port now allows only [`WEB_PORTS`]; in a deny list
/// it still blocks every port.
///
/// IP literals are rejected on purpose: rules name domains, and the gateway
/// decides about addresses itself after resolving names.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DomainPattern {
    wildcard: bool,
    domain: String,
    ports: Ports,
}

impl DomainPattern {
    /// Whether `host` is covered by this pattern, whatever the port. Case
    /// and a trailing dot are ignored.
    pub fn matches(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        if self.wildcard {
            host.strip_suffix(&self.domain)
                .is_some_and(|rest| rest.len() > 1 && rest.ends_with('.'))
        } else {
            host == self.domain
        }
    }

    /// Whether this pattern in an allow list (or an approval) lets a
    /// connection to `host` on `port` through.
    pub fn allows(&self, host: &str, port: u16) -> bool {
        self.matches(host)
            && match self.ports {
                Ports::Unnamed => WEB_PORTS.contains(&port),
                Ports::One(own) => own == port,
                Ports::All => true,
            }
    }

    /// Whether this pattern in a deny list (or a refusal) stops a
    /// connection to `host` on `port`.
    pub fn blocks(&self, host: &str, port: u16) -> bool {
        self.matches(host)
            && match self.ports {
                Ports::Unnamed | Ports::All => true,
                Ports::One(own) => own == port,
            }
    }

    /// Whether this pattern in a deny list stops part of what `allowed`
    /// in an allow list lets through.
    pub fn blocks_pattern(&self, allowed: &DomainPattern) -> bool {
        let names = if allowed.wildcard {
            self.wildcard
                && (allowed.domain == self.domain
                    || allowed
                        .domain
                        .strip_suffix(&self.domain)
                        .is_some_and(|rest| rest.ends_with('.')))
        } else {
            self.matches(&allowed.domain)
        };
        names
            && match (self.ports, allowed.ports) {
                (Ports::Unnamed | Ports::All, _) | (Ports::One(_), Ports::All) => true,
                (Ports::One(own), Ports::One(other)) => own == other,
                (Ports::One(own), Ports::Unnamed) => WEB_PORTS.contains(&own),
            }
    }

    /// The pattern an answer to a question about `host` on `port` is
    /// stored as: the host alone for the ports of the web, which belong
    /// together, else with its port. `None` for hosts that are no domain.
    pub fn for_request(host: &str, port: u16) -> Option<DomainPattern> {
        let mut pattern = host.parse::<DomainPattern>().ok()?;
        if pattern.wildcard {
            return None;
        }
        if !WEB_PORTS.contains(&port) {
            pattern.ports = Ports::One(port);
        }
        Some(pattern)
    }

    /// Whether this is a `*.` pattern.
    pub fn is_wildcard(&self) -> bool {
        self.wildcard
    }

    /// The ports this pattern covers.
    pub fn ports(&self) -> Ports {
        self.ports
    }
}

/// Whether requests to `a` and `b` share one question: both ports of the
/// web are one answer (see [`DomainPattern::for_request`]), others each
/// their own.
pub fn same_question(a: u16, b: u16) -> bool {
    a == b || (WEB_PORTS.contains(&a) && WEB_PORTS.contains(&b))
}

impl FromStr for DomainPattern {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, String> {
        let lower = text.trim().to_ascii_lowercase();
        let invalid = || {
            format!(
                "ungültige Domain {text:?}, erwartet z. B. \"api.example.com\", \"*.example.com\" oder \"example.com:8443\""
            )
        };
        let (lower, ports) = match lower.rsplit_once(':') {
            Some((name, "*")) => (name.to_owned(), Ports::All),
            Some((name, port)) => {
                // Digits only: no sign, no spaces, no leading zero.
                if port.is_empty()
                    || port.starts_with('0')
                    || !port.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(invalid());
                }
                let port = port.parse::<u16>().map_err(|_| invalid())?;
                (name.to_owned(), Ports::One(port))
            }
            None => (lower, Ports::Unnamed),
        };
        let (wildcard, domain) = match lower.strip_prefix("*.") {
            Some(rest) => (true, rest.to_owned()),
            None => (false, lower),
        };
        let labels: Vec<&str> = domain.split('.').collect();
        let label_ok = |l: &&str| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        };
        let tld_ok = labels
            .last()
            .is_some_and(|tld| tld.chars().any(|c| c.is_ascii_alphabetic()));
        if labels.len() < 2 || !labels.iter().all(label_ok) || !tld_ok || domain.len() > 253 {
            return Err(invalid());
        }
        Ok(DomainPattern {
            wildcard,
            domain,
            ports,
        })
    }
}

impl fmt::Display for DomainPattern {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.wildcard {
            write!(f, "*.{}", self.domain)?;
        } else {
            f.write_str(&self.domain)?;
        }
        match self.ports {
            Ports::Unnamed => Ok(()),
            Ports::One(port) => write!(f, ":{port}"),
            Ports::All => f.write_str(":*"),
        }
    }
}

/// Target of a request: a host name or an IP literal.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Host {
    /// Lowercase host name without trailing dot.
    Name(String),
    /// IP literal.
    Ip(IpAddr),
}

impl Host {
    /// Parses the host part of a request target; IPv6 literals in brackets.
    ///
    /// Names are restricted to letters, digits, `-` and `_`, and the last
    /// label must start with a letter. That rules out the legacy numeric
    /// forms the system resolver would turn into addresses (`127.1`,
    /// `0x7f000001`, `2130706433`), so an address always arrives as
    /// [`Host::Ip`] and never hides behind something that looks like a name.
    pub fn parse(text: &str) -> Result<Host, String> {
        let invalid = || format!("ungültiger Host {text:?}");
        if let Some(inner) = text.strip_prefix('[').and_then(|t| t.strip_suffix(']')) {
            return inner
                .parse::<Ipv6Addr>()
                .map(|ip| Host::Ip(IpAddr::V6(ip)))
                .map_err(|_| invalid());
        }
        if let Ok(ip) = text.parse::<Ipv4Addr>() {
            return Ok(Host::Ip(IpAddr::V4(ip)));
        }
        let name = text.strip_suffix('.').unwrap_or(text).to_ascii_lowercase();
        let labels: Vec<&str> = name.split('.').collect();
        let label_ok = |l: &&str| {
            !l.is_empty()
                && l.len() <= 63
                && l.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        let last_ok = labels
            .last()
            .is_some_and(|l| l.starts_with(|c: char| c.is_ascii_alphabetic()));
        if name.len() > 253 || !labels.iter().all(label_ok) || !last_ok {
            return Err(invalid());
        }
        Ok(Host::Name(name))
    }

    /// The name, or `None` for an IP literal.
    pub fn name(&self) -> Option<&str> {
        match self {
            Host::Name(name) => Some(name),
            Host::Ip(_) => None,
        }
    }
}

impl fmt::Display for Host {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Host::Name(name) => f.write_str(name),
            Host::Ip(IpAddr::V4(ip)) => write!(f, "{ip}"),
            Host::Ip(IpAddr::V6(ip)) => write!(f, "[{ip}]"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_patterns() {
        let exact: DomainPattern = "API.DeepSeek.com".parse().unwrap();
        assert_eq!(exact.to_string(), "api.deepseek.com");
        assert!(exact.matches("api.deepseek.com"));
        assert!(exact.matches("API.deepseek.com."));
        assert!(!exact.matches("x.api.deepseek.com"));
        assert!(!exact.is_wildcard());

        let wildcard: DomainPattern = "*.githubusercontent.com".parse().unwrap();
        assert!(wildcard.matches("objects.githubusercontent.com"));
        assert!(wildcard.matches("a.b.githubusercontent.com"));
        assert!(!wildcard.matches("githubusercontent.com"));
        assert!(!wildcard.matches("evilgithubusercontent.com"));
        assert!(wildcard.is_wildcard());

        for bad in [
            "",
            "localhost",
            "1.2.3.4",
            "*.com.",
            "a..b",
            "-a.com",
            "a.com:",
            "a.com:0",
            "a.com:08443",
            "a.com:+443",
            "a.com:65536",
            "a.com: 443",
            "a.com:443:443",
            "a.com:**",
            ":443",
            "https://a.com",
            "*",
            "a.*.com",
            "ex ample.com",
        ] {
            assert!(bad.parse::<DomainPattern>().is_err(), "{bad:?} accepted");
        }
    }

    #[test]
    fn ports_of_patterns() {
        let pattern = |text: &str| text.parse::<DomainPattern>().unwrap();
        // Without a port: the web in allow lists, every port in deny lists.
        let plain = pattern("example.com");
        assert!(plain.allows("example.com", 443) && plain.allows("example.com", 80));
        assert!(!plain.allows("example.com", 22));
        assert!(plain.blocks("example.com", 22));
        assert_eq!(plain.ports(), Ports::Unnamed);

        let one = pattern("Example.com:8443");
        assert_eq!(one.to_string(), "example.com:8443");
        assert!(one.allows("example.com", 8443) && one.blocks("example.com", 8443));
        assert!(!one.allows("example.com", 443) && !one.blocks("example.com", 443));
        assert!(one.matches("example.com"));

        let all = pattern("*.example.com:*");
        assert_eq!(all.to_string(), "*.example.com:*");
        assert!(all.allows("a.example.com", 22) && all.blocks("a.example.com", 1));
        assert!(!all.allows("example.com", 22));

        // Deny entries that overlap an allow entry.
        assert!(plain.blocks_pattern(&one));
        assert!(one.blocks_pattern(&pattern("example.com:*")));
        assert!(!one.blocks_pattern(&plain));
        assert!(pattern("example.com:443").blocks_pattern(&plain));
        assert!(!pattern("example.com:8443").blocks_pattern(&pattern("example.com:9000")));
        assert!(pattern("*.example.com").blocks_pattern(&pattern("*.a.example.com")));
        assert!(pattern("*.example.com").blocks_pattern(&pattern("a.example.com:22")));
        assert!(!pattern("a.example.com").blocks_pattern(&pattern("*.example.com")));
        assert!(!pattern("*.example.com").blocks_pattern(&pattern("example.com")));

        // Answers to questions: the web as one, other ports alone.
        assert_eq!(
            DomainPattern::for_request("example.com", 443),
            Some(pattern("example.com"))
        );
        assert_eq!(
            DomainPattern::for_request("example.com", 80),
            Some(pattern("example.com"))
        );
        assert_eq!(
            DomainPattern::for_request("example.com", 8443),
            Some(pattern("example.com:8443"))
        );
        assert_eq!(DomainPattern::for_request("gateway", 443), None);
        assert!(same_question(80, 443) && same_question(22, 22));
        assert!(!same_question(443, 8443) && !same_question(22, 2222));
    }

    #[test]
    fn hosts() {
        assert_eq!(
            Host::parse("Example.COM.").unwrap(),
            Host::Name("example.com".into())
        );
        assert_eq!(
            Host::parse("gateway").unwrap(),
            Host::Name("gateway".into())
        );
        assert_eq!(
            Host::parse("_srv.example.com").unwrap().to_string(),
            "_srv.example.com"
        );
        assert_eq!(
            Host::parse("10.0.0.1").unwrap(),
            Host::Ip("10.0.0.1".parse().unwrap())
        );
        let v6 = Host::parse("[::1]").unwrap();
        assert_eq!(v6, Host::Ip("::1".parse().unwrap()));
        assert_eq!(v6.to_string(), "[::1]");
        assert_eq!(v6.name(), None);

        // Legacy numeric forms the resolver would accept as addresses.
        for bad in [
            "",
            "127.1",
            "0x7f000001",
            "2130706433",
            "0177.0.0.1",
            "a..b",
            "a b",
            "::1",
            "[127.0.0.1]",
            "exa\u{0}mple.com",
            "ex%61mple.com",
        ] {
            assert!(Host::parse(bad).is_err(), "{bad:?} accepted");
        }
    }
}
