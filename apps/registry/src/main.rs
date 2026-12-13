//! The case's container registry. It runs on the guest's node (not in a container; see
//! `vm/guest/boot.sh`) and containerd uses it as the mirror of every registry, so the node pulls
//! the case's images as from a real one: a tag that does not exist is `manifest unknown`, a
//! repository that wants a login answers 401 until the pod's pull secret gives the right one.
//!
//! It serves the Registry API's read side (`/v2/`, manifests and blobs, GET and HEAD) from an OCI
//! image layout (the case's `images.tar`, unpacked): `index.json` names each image
//! (`io.containerd.image.name`), `blobs/sha256/` holds the rest.
//!
//! Config, the first argument (JSON):
//! `{"root": "/var/lib/kubenoire/registry", "port": 5000, "auth": {"<registry>/<repo>": "user:password"}}`.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

const OCI_MANIFEST: &str = "application/vnd.oci.image.manifest.v1+json";

/// What the registry serves.
struct Registry {
    root: PathBuf,
    /// `(repository, tag)` → manifest digest, repositories named in full (`docker.io/library/nginx`).
    tags: HashMap<(String, String), String>,
    /// Repository → the `user:password` it wants (Basic auth).
    auth: HashMap<String, String>,
}

/// One request, as far as the registry reads it.
#[derive(Debug, PartialEq, Eq)]
struct Request {
    method: String,
    path: String,
    /// The registry the request is for: the `ns` query parameter containerd adds when it asks a
    /// mirror under another name, else the `Host` it asked (a registry reached under its own name).
    ns: Option<String>,
    authorization: Option<String>,
}

/// What a request asks for.
#[derive(Debug, PartialEq, Eq)]
enum Route {
    Base,
    Manifest { repo: String, reference: String },
    Blob { repo: String, digest: String },
    Other,
}

struct Response {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
}

impl Response {
    fn error(status: u16, code: &str, message: &str) -> Self {
        let body = serde_json::json!({"errors": [{"code": code, "message": message}]}).to_string();
        Response {
            status,
            headers: vec![("Content-Type", "application/json".into())],
            body: body.into_bytes(),
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Status",
    }
}

/// `docker.io/library/nginx:1.27` → (`docker.io/library/nginx`, `1.27`).
fn split_name(name: &str) -> Option<(String, String)> {
    let slash = name.rfind('/').unwrap_or(0);
    let colon = name.rfind(':').filter(|c| *c > slash)?;
    Some((name[..colon].to_string(), name[colon + 1..].to_string()))
}

/// The repository a request means, in full: containerd says which registry it mirrors in `ns`.
fn full_repo(repo: &str, ns: Option<&str>) -> String {
    match ns {
        Some(ns) => format!("{ns}/{repo}"),
        None => {
            let first = repo.split('/').next().unwrap_or_default();
            if repo.contains('/') && (first.contains('.') || first.contains(':') || first == "localhost") {
                repo.to_string()
            } else {
                format!("docker.io/{repo}")
            }
        }
    }
}

fn route(path: &str) -> Route {
    let Some(rest) = path.strip_prefix("/v2/") else {
        return Route::Other;
    };
    if rest.is_empty() {
        return Route::Base;
    }
    if let Some(at) = rest.rfind("/manifests/") {
        return Route::Manifest {
            repo: rest[..at].to_string(),
            reference: rest[at + "/manifests/".len()..].to_string(),
        };
    }
    if let Some(at) = rest.rfind("/blobs/") {
        return Route::Blob {
            repo: rest[..at].to_string(),
            digest: rest[at + "/blobs/".len()..].to_string(),
        };
    }
    Route::Other
}

fn base64(input: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

impl Registry {
    fn load(root: PathBuf, auth: HashMap<String, String>) -> Result<Self, String> {
        let index = fs::read_to_string(root.join("index.json")).map_err(|e| format!("index.json: {e}"))?;
        let index: Value = serde_json::from_str(&index).map_err(|e| format!("index.json: {e}"))?;
        let mut tags = HashMap::new();
        for m in index["manifests"].as_array().into_iter().flatten() {
            let (Some(name), Some(digest)) = (
                m["annotations"]["io.containerd.image.name"].as_str(),
                m["digest"].as_str(),
            ) else {
                continue;
            };
            if let Some(key) = split_name(name) {
                tags.insert(key, digest.to_string());
            }
        }
        Ok(Registry { root, tags, auth })
    }

    fn blob(&self, digest: &str) -> Option<Vec<u8>> {
        let hex = digest.strip_prefix("sha256:")?;
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        fs::read(self.root.join("blobs/sha256").join(hex)).ok()
    }

    fn authorized(&self, repo: &str, authorization: Option<&str>) -> bool {
        match self.auth.get(repo) {
            None => true,
            Some(login) => authorization == Some(format!("Basic {}", base64(login.as_bytes())).as_str()),
        }
    }

    fn answer(&self, request: &Request) -> Response {
        if request.method != "GET" && request.method != "HEAD" {
            return Response::error(405, "UNSUPPORTED", "this registry only serves pulls");
        }
        let (repo, found) = match route(&request.path) {
            Route::Base => {
                return Response {
                    status: 200,
                    headers: vec![("Content-Type", "application/json".into())],
                    body: b"{}".to_vec(),
                }
            }
            Route::Other => return Response::error(404, "NOT_FOUND", "not a registry path"),
            Route::Manifest { repo, reference } => {
                let repo = full_repo(&repo, request.ns.as_deref());
                let digest = if reference.starts_with("sha256:") {
                    Some(reference)
                } else {
                    self.tags.get(&(repo.clone(), reference)).cloned()
                };
                let found = digest.and_then(|d| self.blob(&d).map(|b| (d, b, true)));
                (repo, found)
            }
            Route::Blob { repo, digest } => {
                let repo = full_repo(&repo, request.ns.as_deref());
                let found = self.blob(&digest).map(|b| (digest, b, false));
                (repo, found)
            }
        };
        if !self.authorized(&repo, request.authorization.as_deref()) {
            let mut r = Response::error(401, "UNAUTHORIZED", "authentication required");
            r.headers
                .push(("WWW-Authenticate", "Basic realm=\"Kubenoire registry\"".into()));
            return r;
        }
        match found {
            None if matches!(route(&request.path), Route::Manifest { .. }) => {
                Response::error(404, "MANIFEST_UNKNOWN", "manifest unknown")
            }
            None => Response::error(404, "BLOB_UNKNOWN", "blob unknown to registry"),
            Some((digest, body, manifest)) => {
                let content_type = if manifest {
                    serde_json::from_slice::<Value>(&body)
                        .ok()
                        .and_then(|v| v["mediaType"].as_str().map(String::from))
                        .unwrap_or_else(|| OCI_MANIFEST.into())
                } else {
                    "application/octet-stream".into()
                };
                Response {
                    status: 200,
                    headers: vec![("Content-Type", content_type), ("Docker-Content-Digest", digest)],
                    body,
                }
            }
        }
    }
}

/// The registry a `Host` header names: none for the node's own address (the catch-all mirror).
fn registry_of_host(host: &str) -> Option<String> {
    let name = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.bytes().all(|b| b.is_ascii_digit()) {
            name
        } else {
            host
        }
    });
    (name != "127.0.0.1" && name != "localhost").then(|| name.to_string())
}

fn read_request(stream: &TcpStream) -> std::io::Result<Request> {
    let mut reader = BufReader::new(stream);
    let mut first = String::new();
    reader.read_line(&mut first)?;
    let mut words = first.split_whitespace();
    let method = words.next().unwrap_or_default().to_string();
    let target = words.next().unwrap_or_default();
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let ns = query
        .split('&')
        .filter_map(|p| p.split_once('='))
        .find(|(k, _)| *k == "ns")
        .map(|(_, v)| v.to_string());
    let mut authorization = None;
    let mut host = None;
    let mut line = String::new();
    while reader.read_line(&mut line)? > 0 && !line.trim_end().is_empty() {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("authorization") {
                authorization = Some(value.trim().to_string());
            } else if name.eq_ignore_ascii_case("host") {
                host = Some(value.trim().to_string());
            }
        }
        line.clear();
    }
    Ok(Request {
        method,
        path: path.to_string(),
        ns: ns.or_else(|| host.as_deref().and_then(registry_of_host)),
        authorization,
    })
}

fn serve_one(registry: &Registry, mut stream: TcpStream) -> std::io::Result<()> {
    let request = read_request(&stream)?;
    let response = registry.answer(&request);
    println!(
        "{} {}{} -> {}",
        request.method,
        request.ns.as_deref().map(|n| format!("[{n}] ")).unwrap_or_default(),
        request.path,
        response.status
    );
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status,
        reason(response.status),
        response.body.len()
    );
    for (name, value) in &response.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    if request.method != "HEAD" {
        stream.write_all(&response.body)?;
    }
    stream.flush()
}

fn main() {
    let config: Value = std::env::args()
        .nth(1)
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default();
    let root = PathBuf::from(config["root"].as_str().unwrap_or("/var/lib/kubenoire/registry"));
    let port = config["port"].as_u64().unwrap_or(5000);
    let auth = config["auth"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let registry = match Registry::load(root, auth) {
        Ok(r) => Arc::new(r),
        Err(e) => {
            eprintln!("registry: {e}");
            std::process::exit(1)
        }
    };
    let listener = TcpListener::bind(("127.0.0.1", port as u16)).unwrap_or_else(|e| {
        eprintln!("registry: cannot listen on :{port}: {e}");
        std::process::exit(1)
    });
    println!("registry: serving {} images on :{port}", registry.tags.len());
    for stream in listener.incoming().flatten() {
        let registry = Arc::clone(&registry);
        std::thread::spawn(move || {
            let _ = serve_one(&registry, stream);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Registry {
        // One folder per call: tests run in parallel.
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!("kubenoire-registry-{}-{n}", std::process::id()));
        let blobs = root.join("blobs/sha256");
        fs::create_dir_all(&blobs).unwrap();
        let manifest = br#"{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}"#;
        let digest = "a".repeat(64);
        fs::write(blobs.join(&digest), manifest).unwrap();
        fs::write(
            root.join("index.json"),
            serde_json::json!({"manifests": [
                {"digest": format!("sha256:{digest}"), "annotations": {"io.containerd.image.name": "docker.io/library/nginx:1.27"}},
                {"digest": format!("sha256:{digest}"), "annotations": {"io.containerd.image.name": "registry.example.com/scanner:1.0"}}
            ]})
            .to_string(),
        )
        .unwrap();
        let auth = HashMap::from([("registry.example.com/scanner".to_string(), "scanner:s3cr3t".to_string())]);
        Registry::load(root, auth).unwrap()
    }

    fn get(path: &str, ns: Option<&str>, authorization: Option<&str>) -> Request {
        Request {
            method: "GET".into(),
            path: path.into(),
            ns: ns.map(String::from),
            authorization: authorization.map(String::from),
        }
    }

    #[test]
    fn tags_and_digests_resolve_from_the_mirrored_registry() {
        let r = registry();
        let ok = r.answer(&get("/v2/library/nginx/manifests/1.27", Some("docker.io"), None));
        assert_eq!(ok.status, 200);
        assert!(ok.headers.contains(&("Content-Type", OCI_MANIFEST.into())));
        assert_eq!(
            r.answer(&get("/v2/library/nginx/manifests/1.28", Some("docker.io"), None))
                .status,
            404
        );
        let digest = format!("/v2/library/nginx/blobs/sha256:{}", "a".repeat(64));
        assert_eq!(r.answer(&get(&digest, Some("docker.io"), None)).status, 200);
        let missing = format!("/v2/library/nginx/blobs/sha256:{}", "b".repeat(64));
        assert_eq!(r.answer(&get(&missing, None, None)).status, 404);
        assert_eq!(r.answer(&get("/v2/", None, None)).status, 200);
    }

    #[test]
    fn a_protected_repository_wants_its_login() {
        let r = registry();
        let path = "/v2/scanner/manifests/1.0";
        let denied = r.answer(&get(path, Some("registry.example.com"), None));
        assert_eq!(denied.status, 401);
        assert!(denied.headers.iter().any(|(k, _)| *k == "WWW-Authenticate"));
        let wrong = format!("Basic {}", base64(b"scanner:nope"));
        assert_eq!(
            r.answer(&get(path, Some("registry.example.com"), Some(&wrong))).status,
            401
        );
        let right = format!("Basic {}", base64(b"scanner:s3cr3t"));
        assert_eq!(
            r.answer(&get(path, Some("registry.example.com"), Some(&right))).status,
            200
        );
    }

    #[test]
    fn names_and_routes() {
        assert_eq!(
            split_name("docker.io/library/nginx:1.27"),
            Some(("docker.io/library/nginx".into(), "1.27".into()))
        );
        assert_eq!(split_name("localhost:5000/app"), None);
        assert_eq!(full_repo("library/nginx", Some("docker.io")), "docker.io/library/nginx");
        assert_eq!(full_repo("registry.example.com/a", None), "registry.example.com/a");
        assert_eq!(full_repo("nginx", None), "docker.io/nginx");
        assert_eq!(
            route("/v2/a/b/manifests/1.0"),
            Route::Manifest {
                repo: "a/b".into(),
                reference: "1.0".into()
            }
        );
        assert_eq!(base64(b"scanner:s3cr3t-badge"), "c2Nhbm5lcjpzM2NyM3QtYmFkZ2U=");
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(
            registry_of_host("registry.example.com"),
            Some("registry.example.com".into())
        );
        assert_eq!(
            registry_of_host("registry.example.com:80"),
            Some("registry.example.com".into())
        );
        assert_eq!(registry_of_host("127.0.0.1"), None);
        assert_eq!(registry_of_host("localhost:5000"), None);
    }
}
