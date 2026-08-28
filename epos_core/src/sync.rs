use crate::db::Db;
use crate::error::CoreError;
use log::{error, info, warn};
use rusqlite::params;
use std::time::Duration;

/// Check if we can reach the sync endpoint.
async fn is_online(sync_url: &str) -> bool {
    let client = reqwest::Client::new();
    let health_url = format!("{}/health", sync_url.trim_end_matches('/'));
    match client
        .get(&health_url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// Fetch all unsynced rows from sync_queue, attempt to POST to Cloudflare Worker API,
/// and mark as synced on success.
async fn sync_pending(db: &Db, sync_url: &str, sync_token: &str) -> Result<(), CoreError> {
    // Clone the data to avoid holding mutex during network call
    let pending = {
        let conn = db.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, table_name, operation, payload, retry_count FROM sync_queue WHERE synced = 0 ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i32>(4)?,
            ))
        })?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row?);
        }
        entries
    };

    if pending.is_empty() {
        return Ok(());
    }

    let client = reqwest::Client::new();
    for (id, table_name, operation, payload, retry_count) in pending {
        // Build endpoint: /sync/<table_name>
        let url = format!("{}/sync/{}", sync_url.trim_end_matches('/'), table_name);
        let method = match operation.as_str() {
            "INSERT" => reqwest::Method::POST,
            "UPDATE" => reqwest::Method::PATCH,
            _ => continue, // skip unsupported
        };

        // Parse payload to JSON
        let json_body: serde_json::Value = match serde_json::from_str(&payload) {
            Ok(v) => v,
            Err(e) => {
                warn!("Invalid JSON in sync_queue id {}: {}", id, e);
                continue;
            }
        };

        // For PATCH we need a query string to identify the row; we'll assume "id" column
        let req = client
            .request(method, &url)
            .header("Authorization", format!("Bearer {}", sync_token))
            .header("Content-Type", "application/json")
            .json(&json_body)
            .send()
            .await;

        match req {
            Ok(resp) if resp.status().is_success() => {
                // Mark as synced
                let conn = db.lock().unwrap();
                conn.execute(
                    "UPDATE sync_queue SET synced = 1 WHERE id = ?1",
                    params![id],
                )?;
                info!("Successfully synced row {}", id);
            }
            Ok(resp) => {
                // Increment retry count
                let status = resp.status();
                let conn = db.lock().unwrap();
                conn.execute(
                    "UPDATE sync_queue SET retry_count = retry_count + 1 WHERE id = ?1",
                    params![id],
                )?;
                warn!(
                    "Sync failed for {} (status {}), retry_count {}",
                    id,
                    status,
                    retry_count + 1
                );
            }
            Err(e) => {
                let conn = db.lock().unwrap();
                conn.execute(
                    "UPDATE sync_queue SET retry_count = retry_count + 1 WHERE id = ?1",
                    params![id],
                )?;
                error!("Network error for {}: {}", id, e);
            }
        }
    }
    Ok(())
}

/// Background sync worker. Runs indefinitely.
pub async fn run_sync_worker(db: Db, sync_url: String, sync_token: String) {
    let mut backoff = 1u64; // seconds
    loop {
        if is_online(&sync_url).await {
            if let Err(e) = sync_pending(&db, &sync_url, &sync_token).await {
                error!("Sync error: {}", e);
            }
            backoff = 1;
        } else {
            backoff = (backoff * 2).min(60);
            warn!("Offline, backing off {}s", backoff);
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
    }
}

/// Spawn the sync worker as a background task. Call this from an async context or via FFI.
pub fn spawn_sync_worker(db: Db, sync_url: String, sync_token: String) {
    std::thread::spawn(move || {
        if let Ok(rt) = tokio::runtime::Runtime::new() {
            rt.block_on(async {
                run_sync_worker(db, sync_url, sync_token).await;
            });
        }
    });
}
