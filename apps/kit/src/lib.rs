//! What every template app needs: its image config, log lines in one format, the two ways a
//! container process ends (exit, or serve until killed), and the network: `serve` answers
//! requests on a TCP port and `ask` makes one, both speaking a minimal HTTP/1.1 (so `wget` and
//! probes get real answers). Apps are Linux programs (`aarch64-unknown-linux-musl`) packed as
//! container images for the case's cluster (vm/lib/oci.ts).

use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde::de::DeserializeOwned;

/// The image's `config` from the scenario, passed as the first argument (JSON). An app that
/// cannot read its config exits with code 2, like a CLI given bad flags.
pub fn config<T: DeserializeOwned>() -> T {
    let raw = std::env::args().nth(1).unwrap_or_else(|| "{}".into());
    serde_json::from_str(&raw).unwrap_or_else(|e| {
        log("FATAL", &format!("invalid image config: {e}"));
        std::process::exit(2)
    })
}

/// One log line: `INFO  message`, `ERROR message`, ... (level padded to five characters).
pub fn log(level: &str, message: &str) {
    println!("{level:<5} {message}");
}

pub fn info(message: &str) {
    log("INFO", message);
}

pub fn warn(message: &str) {
    log("WARN", message);
}

pub fn error(message: &str) {
    log("ERROR", message);
}

/// Why a file operation failed, worded as the C library would.
pub fn io_reason(error: &std::io::Error) -> String {
    let reason = match error.kind() {
        ErrorKind::NotFound => "No such file or directory",
        ErrorKind::PermissionDenied => "Permission denied",
        ErrorKind::AlreadyExists => "File exists",
        ErrorKind::NotADirectory => "Not a directory",
        ErrorKind::IsADirectory => "Is a directory",
        ErrorKind::ReadOnlyFilesystem => "Read-only file system",
        ErrorKind::DirectoryNotEmpty => "Directory not empty",
        _ => return error.to_string(),
    };
    reason.into()
}

/// Log a fatal error and exit with code 1.
pub fn fatal(message: &str) -> ! {
    log("FATAL", message);
    std::process::exit(1)
}

pub fn sleep(seconds: u64) {
    std::thread::sleep(Duration::from_secs(seconds));
}

/// Keep the process alive, as a server does.
pub fn serve_forever() -> ! {
    loop {
        sleep(3600);
    }
}

/// A request to a server app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub method: String,
    pub path: String,
}

/// What a server app answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: String,
}

impl Response {
    pub fn new(status: u16, body: &str) -> Self {
        Response {
            status,
            body: body.to_string(),
        }
    }
}

/// Why a connection to another service was not made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetError {
    /// The name does not resolve.
    NxDomain,
    /// The connection was refused.
    Refused,
    /// Nobody answered.
    Timeout,
}

/// What a server answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub body: String,
}

/// How long a connection may take to open, and a request to be answered.
const TIMEOUT: Duration = Duration::from_secs(3);

/// Run as a server: listen on `port` and answer each request with `handler`, until killed. A port
/// of 0 means no port: the process just stays up.
pub fn serve(port: u16, handler: impl Fn(&Request) -> Response + Send + Sync + 'static) -> ! {
    if port == 0 {
        serve_forever()
    }
    let listener = match TcpListener::bind(("0.0.0.0", port)) {
        Ok(listener) => listener,
        Err(e) => fatal(&format!("could not listen on :{port}: {e}")),
    };
    serve_on(listener, handler);
    serve_forever()
}

/// Answer the connections `listener` accepts, each on its own thread: a client that connects and
/// says nothing must not hold up the next one (a probe, with its one-second timeout).
fn serve_on(listener: TcpListener, handler: impl Fn(&Request) -> Response + Send + Sync + 'static) {
    let handler = std::sync::Arc::new(handler);
    for stream in listener.incoming().flatten() {
        let handler = std::sync::Arc::clone(&handler);
        std::thread::spawn(move || {
            let _ = answer(stream, &*handler);
        });
    }
}

/// Read one request, write the handler's response, close.
fn answer(stream: TcpStream, handler: &impl Fn(&Request) -> Response) -> std::io::Result<()> {
    stream.set_read_timeout(Some(TIMEOUT))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut first = String::new();
    reader.read_line(&mut first)?;
    let mut words = first.split_whitespace();
    let request = Request {
        method: words.next().unwrap_or("GET").to_string(),
        path: words.next().unwrap_or("/").to_string(),
    };
    // Skip the headers; nothing here reads them or a body.
    let mut line = String::new();
    while reader.read_line(&mut line)? > 0 && line.trim_end() != "" {
        line.clear();
    }
    let response = handler(&request);
    let mut stream = stream;
    write!(
        stream,
        "HTTP/1.1 {} {}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        response.status,
        reason(response.status),
        response.body.len() + 1,
        response.body
    )?;
    writeln!(stream)?;
    stream.flush()
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

/// Send one request to `host:port` (a name the cluster's DNS resolves) and read the answer.
pub fn ask(host: &str, port: u16, method: &str, path: &str) -> Result<Reply, NetError> {
    let addrs: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|_| NetError::NxDomain)?
        .collect();
    let addr = addrs.first().ok_or(NetError::NxDomain)?;
    let mut stream = TcpStream::connect_timeout(addr, TIMEOUT).map_err(|e| match e.kind() {
        ErrorKind::TimedOut | ErrorKind::WouldBlock => NetError::Timeout,
        _ => NetError::Refused,
    })?;
    let io = |_| NetError::Timeout;
    stream.set_read_timeout(Some(TIMEOUT)).map_err(io)?;
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )
    .map_err(io)?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).map_err(|e| match e.kind() {
        ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted => NetError::Refused,
        _ => NetError::Timeout,
    })?;
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw.as_str(), ""));
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or(NetError::Refused)?;
    Ok(Reply {
        status,
        body: body.strip_suffix('\n').unwrap_or(body).to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_round_trips_over_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let stream = listener.incoming().next().unwrap().unwrap();
            answer(stream, &|r: &Request| {
                Response::new(201, &format!("{} {}", r.method, r.path))
            })
            .unwrap();
        });
        let reply = ask("127.0.0.1", port, "STARTUP", "user=a&database=b").unwrap();
        assert_eq!(
            reply,
            Reply {
                status: 201,
                body: "STARTUP user=a&database=b".into()
            }
        );
    }

    #[test]
    fn a_silent_client_does_not_hold_up_the_next_one() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || serve_on(listener, |_: &Request| Response::new(200, "ok")));
        // Connected, and says nothing: the server waits up to TIMEOUT for its request.
        let _idle = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let started = std::time::Instant::now();
        assert_eq!(ask("127.0.0.1", port, "GET", "/").unwrap().status, 200);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "answered after {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn nobody_listening_is_refused_and_no_name_is_nxdomain() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(ask("127.0.0.1", port, "GET", "/"), Err(NetError::Refused));
        assert_eq!(ask("no-such-host.invalid", 80, "GET", "/"), Err(NetError::NxDomain));
    }
}
