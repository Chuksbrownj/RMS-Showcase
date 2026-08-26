mod protocol;
mod server;
mod client;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Server {
        #[arg(long, default_value_t = 7000)]
        control_port: u16,
        #[arg(long, default_value_t = 3000)]
        backend_port: u16,
        #[arg(long)]
        allowed_devices: String,
        #[arg(long, default_value_t= 8080)]
        http_port: u16,

        #[arg(long)]
        http_token:Option<String>,
    },
    Client {
        #[arg(long)]
        server: String,

        #[arg(long)]
        device_id: String,

        #[arg(long, default_value_t = 8080)]
        local_port: u16,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt::init();
    let cli = Cli::parse();
    match cli.command {
        Commands::Server {control_port, backend_port, allowed_devices, http_port, http_token} => {
            let allowed: Vec<String> = allowed_devices.split(',').map(|s|s.trim().to_string()).collect();
            server::run(control_port, backend_port, allowed, http_port, http_token).await
        }
       Commands::Client {server, device_id, local_port} => {
         client::run(server, device_id, local_port).await
       } 
    }
}