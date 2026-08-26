use crate::protocol::{ClientMessage, ServerMessage, write_message, read_handshake_line};
use anyhow::{Result, Context};
use std::env;
use tokio::net::{TcpListener, TcpStream};
use tracing::{info, error};

pub async fn run(
    server_addr: String,
    device_id: String,
    local_port: u16,
) -> Result<()> {
    let secret = env::var("UJ_TUNNEL_SECRET")
        .context("UJ_TUNNEL_SECRET environment variable not set")?;
    
    let mut control = TcpStream::connect(&server_addr)
        .await
        .with_context(|| format!("failed to connect to server {}", server_addr))?;
    
    info!("Connected to server {}", server_addr);
    
    let hello = ClientMessage::Hello {
        secret: secret.clone(),
        device_id: device_id.clone(),
    };
    write_message(&mut control, &hello).await?;

    let line = read_handshake_line(&mut control).await?;

    let msg: ServerMessage = serde_json::from_str(&line)?;

    match msg {
        ServerMessage::HelloOk => {
            info!("Authenticated as device '{}'", device_id);
        }
        ServerMessage::Error(e) => {
            anyhow::bail!("server rejected: {}", e);
        }
    }
    drop(control);

    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .await
        .with_context(|| format!("failed to bind local port {}", local_port))?;

    info!("Listening locally on 127.0.0.1:{}", local_port);
    
    loop {
        let (local_socket, _) = listener.accept().await?;
        let server_addr = server_addr.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_local_connection(local_socket, server_addr).await {
                error!("error forwarding connection: {}", e);
            }
        });
    }
}

async fn handle_local_connection(local_socket: TcpStream, server_addr: String) -> Result<()> {
    let mut data_conn = TcpStream::connect(&server_addr)
        .await
        .with_context(|| format!("failed to connect to server for data"))?;
    write_message(&mut data_conn, &ClientMessage::Connect).await?;
    
    let mut local = local_socket;
    let mut remote = data_conn;
    tokio::io::copy_bidirectional(&mut local, &mut remote).await?;
    Ok(())
}

