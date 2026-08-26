use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use anyhow::{Result, Context};

#[derive(Debug, Serialize, Deserialize)]
pub enum ClientMessage {
    Hello {
        secret: String,
        device_id: String,
    },

    Connect,
}

#[derive(Debug, Serialize, Deserialize)]
pub enum ServerMessage {
    HelloOk,

    Error(String),
}

pub async fn write_message<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    msg: &impl Serialize,
) -> Result<()> {
    let mut line = serde_json::to_string(msg)?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

pub async fn read_handshake_line<R: AsyncReadExt + Unpin> (
    reader: &mut R,
) -> Result<String> {
    let mut line = Vec::new();
    let mut buf = [0u8; 1];

    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            return Err(anyhow::anyhow!("connection closed during handshake"));
        }
        if buf[0] == b'\n' {
            break;
        }
        line.push(buf[0]);
        if line.len() > 4096 {
            return Err(anyhow::anyhow!("handshake line too long"));
        }
    }
    String::from_utf8(line).context("handshake not valid UTF-8")
}