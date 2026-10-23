use crate::protocol::{ClientMessage, ServerMessage, write_message, read_handshake_line};
use anyhow::{Result, Context};
use std::collections::HashSet;
use std::env;
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing::{info, warn};

/// Cookie issued to browsers that present a valid tunnel token. All
/// subsequent requests from that browser (ES module imports, API fetches)
/// carry this cookie and are proxied without needing the token again.
const SESSION_COOKIE_NAME: &str = "uj_tunnel_session";

pub async fn run(
    control_port: u16,
    backend_port: u16,
    allowed_device_ids: Vec<String>,
    http_port: u16,
    http_token: Option<String>,
) -> Result<()> {
    let secret = env::var("UJ_TUNNEL_SECRET")
        .context("UJ_TUNNEL_SECRET environment variable not set")?;

    let allowed: HashSet<String> = allowed_device_ids.into_iter().collect();
    // Per-run random session value: rotates whenever the proxy restarts.
    let session_cookie = format!("ujt-{}", uuid::Uuid::new_v4());
    let shared = Arc::new(Shared {
        secret: secret.clone(),
        allowed_device_ids: allowed,
        backend_port,
        http_token,
        session_cookie,
    });

    // Start private tunnel listener (for tablet clients)
    let tunnel_listener = TcpListener::bind(("0.0.0.0", control_port))
        .await
        .with_context(|| format!("failed to bind control port {}", control_port))?;
    info!("Private tunnel listening on 0.0.0.0:{}", control_port);

    let shared_tunnel = shared.clone();
    tokio::spawn(async move {
        loop {
            let (stream, addr) = tunnel_listener.accept().await.unwrap();
            let shared = shared_tunnel.clone();
            tokio::spawn(async move {
                if let Err(e) = handle_tunnel_connection(stream, shared).await {
                    warn!("error handling tunnel connection from {}: {}", addr, e);
                }
            });
        }
    });

    // Start HTTP proxy if http_port > 0
    if http_port > 0 {
        let http_listener = TcpListener::bind(("0.0.0.0", http_port))
            .await
            .with_context(|| format!("failed to bind HTTP port {}", http_port))?;
        info!("HTTP proxy listening on 0.0.0.0:{} (token required)", http_port);

        let shared_http = shared.clone();
        tokio::spawn(async move {
            loop {
                let (stream, addr) = http_listener.accept().await.unwrap();
                let shared = shared_http.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_http_connection(stream, shared).await {
                        warn!("HTTP connection error from {}: {}", addr, e);
                    }
                });
            }
        });
    }

    // Keep server alive
    tokio::signal::ctrl_c().await?;
    Ok(())
}

struct Shared {
    secret: String,
    allowed_device_ids: HashSet<String>,
    backend_port: u16,
    http_token: Option<String>,
    session_cookie: String,
}

// Original tunnel handshake + data forwarding (unchanged except names)
async fn handle_tunnel_connection(mut stream: TcpStream, shared: Arc<Shared>) -> Result<()> {
    let line = read_handshake_line(&mut stream).await?;
    let msg: ClientMessage = serde_json::from_str(&line)?;

    match msg {
        ClientMessage::Hello { secret, device_id } => {
            if secret != shared.secret {
                write_message(&mut stream, &ServerMessage::Error("invalid secret".into())).await?;
                return Ok(());
            }
            if !shared.allowed_device_ids.contains(&device_id) {
                write_message(&mut stream, &ServerMessage::Error("device not allowed".into())).await?;
                return Ok(());
            }
            write_message(&mut stream, &ServerMessage::HelloOk).await?;
            info!("Device '{}' authenticated", device_id);
            // Keep connection open but ignore further data
            let mut buf = [0u8; 1024];
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            Ok(())
        }
        ClientMessage::Connect => {
            info!("Data connection received, connecting to backend port {}", shared.backend_port);
            let backend = TcpStream::connect(("127.0.0.1", shared.backend_port))
                .await
                .with_context(|| format!("failed to connect to backend port {}", shared.backend_port))?;
            let mut client = stream;
            let mut backend = backend;
            tokio::io::copy_bidirectional(&mut client, &mut backend).await?;
            Ok(())
        }
    }
}

// Handle HTTP proxy with token + browser session-cookie support.
//
// A request is proxied when it is authenticated by ANY of:
//   1. A valid session cookie (issued on the first token-authenticated HTML
//      response), or
//   2. The tunnel token in the query string (`?token=...`), or
//   3. The tunnel token as `Authorization: Bearer <token>`.
//
// Otherwise the connection is rejected with 403.
async fn handle_http_connection(mut stream: TcpStream, shared: Arc<Shared>) -> Result<()> {
    let token = match &shared.http_token {
        Some(t) => t.clone(),
        None => {
            // No token configured, deny all
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n").await;
            return Ok(());
        }
    };

    // Read HTTP request until end of headers
    let mut buffer = Vec::new();
    let mut tmp = [0u8; 1024];
    let mut header_end = None;
    loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 { return Ok(()); }
        buffer.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_header_end(&buffer) {
            header_end = Some(pos);
            break;
        }
        if buffer.len() > 8192 {
            // Too large, reject
            let _ = stream.write_all(b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\n\r\n").await;
            return Ok(());
        }
    }

    let header_end = header_end.unwrap();
    let request_str = String::from_utf8_lossy(&buffer[..header_end]).to_string();

    // 1. Already authenticated via session cookie?
    if has_valid_session(&request_str, &shared.session_cookie) {
        return proxy_request(stream, shared.backend_port, buffer, header_end, None).await;
    }

    // 2. Authenticated via tunnel token (query param or Bearer header)?
    if check_token(&request_str, &token) {
        // Issue a session cookie on the response so the browser can
        // authenticate subsequent requests that cannot carry the token
        // themselves (ES module imports send the importing module's URL as
        // Referer; API fetches send the app's own JWT instead).
        return proxy_request(stream, shared.backend_port, buffer, header_end, Some(&shared.session_cookie)).await;
    }

    let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n").await;
    Ok(())
}

/// Forward the request to the backend. When `session_cookie` is given and the
/// backend responds with an HTML page, a `Set-Cookie` header is injected into
/// the response headers so the browser's later requests authenticate.
async fn proxy_request(
    mut stream: TcpStream,
    backend_port: u16,
    buffer: Vec<u8>,
    header_end: usize,
    session_cookie: Option<&str>,
) -> Result<()> {
    let mut backend = TcpStream::connect(("127.0.0.1", backend_port)).await?;
    // Send the original request (headers + any initial body bytes) to backend
    backend.write_all(&buffer).await?;

    // If there is a Content-Length, ensure the remaining request body is forwarded
    // before waiting for the backend response headers.
    let request_str = String::from_utf8_lossy(&buffer[..header_end]);
    let content_length = get_content_length(&request_str).unwrap_or(0);
    let mut body_read = buffer.len().saturating_sub(header_end);

    while body_read < content_length {
        let mut tmp = [0u8; 4096];
        let to_read = (content_length - body_read).min(tmp.len());
        let n = stream.read(&mut tmp[..to_read]).await?;
        if n == 0 { break; }
        backend.write_all(&tmp[..n]).await?;
        body_read += n;
    }

    if let Some(cookie) = session_cookie {
        // Read the backend's response headers so we can (optionally) inject a
        // Set-Cookie before relaying everything to the client.
        let mut resp = Vec::new();
        let mut tmp = [0u8; 4096];
        let resp_header_end = loop {
            let n = backend.read(&mut tmp).await?;
            if n == 0 { break 0; }
            resp.extend_from_slice(&tmp[..n]);
            if let Some(pos) = find_header_end(&resp) {
                break pos;
            }
            if resp.len() > 65536 {
                // Give up on injection, relay raw
                break 0;
            }
        };

        if resp_header_end >= 2 {
            let lower = String::from_utf8_lossy(&resp[..resp_header_end]).to_lowercase();
            if lower.contains("content-type: text/html") {
                // Insert the Set-Cookie header before the header block's
                // terminating empty line: keep everything up to and including
                // the last header's CRLF (block minus final "\r\n"), then
                // append the new header line plus the blank line.
                let set_cookie = format!(
                    "Set-Cookie: {}={}; Path=/; HttpOnly; SameSite=Lax\r\n\r\n",
                    SESSION_COOKIE_NAME, cookie
                );
                let mut modified = Vec::with_capacity(resp.len() + set_cookie.len());
                modified.extend_from_slice(&resp[..resp_header_end - 2]);
                modified.extend_from_slice(set_cookie.as_bytes());
                modified.extend_from_slice(&resp[resp_header_end..]);
                resp = modified;
            }
        }

        stream.write_all(&resp).await?;
    }

    // Now copy bidirectionally between client and backend
    let mut client = stream;
    tokio::io::copy_bidirectional(&mut client, &mut backend).await?;
    Ok(())
}

fn get_content_length(headers: &str) -> Option<usize> {
    for line in headers.split("\r\n") {
        let lower = line.to_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            if let Ok(len) = rest.trim().parse::<usize>() {
                return Some(len);
            }
        }
    }
    None
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|w| w == b"\r\n\r\n").map(|pos| pos + 4)
}

/// Check the `Cookie` header for a valid proxy session.
fn has_valid_session(request: &str, session: &str) -> bool {
    for line in request.split("\r\n") {
        let lower = line.to_lowercase();
        if let Some(rest) = lower.strip_prefix("cookie:") {
            // to_lowercase preserves char count for ASCII header lines, so we
            // can slice the original line to get the case-preserved value.
            let orig_rest = &line[line.len() - rest.len()..];
            for kv in orig_rest.split(';') {
                let mut it = kv.splitn(2, '=');
                let name = it.next().unwrap_or("").trim();
                let value = it.next().unwrap_or("").trim();
                if name.eq_ignore_ascii_case(SESSION_COOKIE_NAME) && value == session {
                    return true;
                }
            }
        }
    }
    false
}

fn check_token(request: &str, expected: &str) -> bool {
    // Check query parameter "token"
    if let Some(pos) = request.find("token=") {
        let after = &request[pos + 6..];
        let token = after.split(|c| c == '&' || c == ' ' || c == '\r' || c == '\n').next().unwrap_or("");
        if token == expected {
            return true;
        }
    }
    // Check header "Authorization: Bearer <token>"
    if let Some(pos) = request.to_lowercase().find("authorization:") {
        let line_end = request[pos..].find("\r\n").map(|i| pos + i).unwrap_or(request.len());
        let line = &request[pos..line_end];
        if let Some(bearer) = line.strip_prefix("Authorization: Bearer ") {
            if bearer.trim() == expected {
                return true;
            }
        }
    }
    false
}