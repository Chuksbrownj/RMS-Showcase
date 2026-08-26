use crate::protocol::{ClientMessage, ServerMessage, write_message, read_handshake_line};
use anyhow::{Result, Context};
use std::collections::HashSet;
use std::env;
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing::{info, warn};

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
    let shared = Arc::new(Shared {
        secret: secret.clone(),
        allowed_device_ids: allowed,
        backend_port,
        http_token,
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

// New: handle HTTP proxy with token check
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
    let request_str = String::from_utf8_lossy(&buffer[..header_end]);

    // Check token in query string or header
    let token_valid = check_token(&request_str, &token);
    if !token_valid {
        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n").await;
        return Ok(());
    }

    // Connect to backend
    let backend = TcpStream::connect(("127.0.0.1", shared.backend_port)).await?;
    let mut backend = backend;
    // Send the original request to backend
    backend.write_all(&buffer[..header_end]).await?;
    // If there was any body bytes already read (unlikely), send them too
    if buffer.len() > header_end {
        backend.write_all(&buffer[header_end..]).await?;
    }
    // Now copy bidirectionally between client and backend
    let mut client = stream;
    tokio::io::copy_bidirectional(&mut client, &mut backend).await?;
    Ok(())
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|w| w == b"\r\n\r\n").map(|pos| pos + 4)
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