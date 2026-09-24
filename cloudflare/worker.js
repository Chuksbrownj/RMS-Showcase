/**
 * Cloudflare Worker for D1 Database Synchronization
 * 
 * Industry-standard offline-first sync endpoint:
 * - Supports UPSERT (INSERT OR REPLACE) for idempotent operations
 * - Batch endpoint for multiple records in one request
 * - Structured error responses
 * - Rate limiting via SYNC_TOKEN
 * 
 * Instructions:
 * 1. Go to Cloudflare Dashboard -> Workers & Pages
 * 2. Click "Create application" -> "Create Worker"
 * 3. Give it a name (e.g., "rms-sync-worker") and deploy it.
 * 4. Click "Edit code" or "Quick Edit", paste this entire script, and "Save and deploy".
 * 5. Go to the worker's Settings -> Variables:
 *    - Add a Secret called `SYNC_TOKEN` with a secure random string.
 * 6. Go to the worker's Settings -> Bindings:
 *    - Add a D1 Database binding. Variable name MUST be `DB`, and select your created database.
 */

// Allowed tables and their primary keys for UPSERT
const TABLE_CONFIG = {
  orders: {
    primaryKey: "order_id",
    columns: ["order_id", "source", "table_id", "subtotal", "tax", "total", "status", "server_notes", "items_json", "sub_tickets_json", "created_at", "updated_at"],
  },
  order_items: {
    primaryKey: "id",
    columns: ["id", "order_id", "item_id", "quantity", "unit_price_cents", "notes", "created_at", "updated_at"],
  },
  users: {
    primaryKey: "id",
    columns: ["id", "entity_id", "username", "password_hash", "pin_hash", "role", "is_active", "created_at", "updated_at"],
  },
      inventory: {
      primaryKey: "item_id",
      columns: ["item_id", "entity_id", "product_group", "name", "quantity", "unit", "low_stock_threshold", "sku", "cost_price_cents", "selling_price_cents", "image", "is_raw_ingredient", "recipe_json", "workspace_id", "last_restocked", "updated_at"],
    },
      staff: {
      primaryKey: "id",
      columns: ["id", "name", "role", "pin_hash", "pin_plain", "email", "phone", "pay_type", "hourly_wage", "start_date", "date_of_birth", "address", "emergency_contact_name", "emergency_contact_phone", "avatar", "status", "fingerprint_id", "created_at", "updated_at"],
    },
  settings: {
    primaryKey: "key",
    columns: ["key", "value", "updated_at"],
  },
  transactions: {
    primaryKey: "id",
    columns: ["id", "order_id", "timestamp", "items_json", "subtotal", "tax", "total", "amount_paid", "calculated_tip", "payment_method", "order_type", "table_name", "receipt_printed", "waiter", "server_staff_id", "server_role", "status", "refunded_amount", "refund_logs", "payer_label", "payer_index", "payment_batch_id", "updated_at"],
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const authHeader = request.headers.get("Authorization");

    // Require Bearer token authentication
    if (!env.SYNC_TOKEN || authHeader !== `Bearer ${env.SYNC_TOKEN}`) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    // Health check endpoint
    if (url.pathname === "/health") {
      return jsonResponse({ status: "ok", timestamp: Date.now() }, 200);
    }

    // ─── Pull records: /sync/pull?since=<timestamp> ───
    if (url.pathname === "/sync/pull" && request.method === "GET") {
      const sinceStr = url.searchParams.get("since") || "0";
      const since = parseInt(sinceStr, 10);
      if (isNaN(since)) {
        return jsonResponse({ error: "Invalid since parameter" }, 400);
      }
      return handlePull(env, since);
    }

    // --- Danger Zone: Scoped Workspace Wipe ---
    if (url.pathname === "/sync/wipe_workspace_data" && request.method === "POST") {
      return handleWipeWorkspaceData(request, env);
    }

    // --- Danger Zone: Global wipe disabled ---
    if (url.pathname === "/sync/wipe_operational_data" && request.method === "POST") {
      return jsonResponse({ error: "Global wipes are disabled. Use /sync/wipe_workspace_data with a specific workspace_id." }, 400);
    }

    // ─── Single record sync: /sync/<table_name> ───
    const singleMatch = url.pathname.match(/^\/sync\/([a-zA-Z0-9_]+)$/);
    if (singleMatch) {
      return handleSingleSync(request, env, singleMatch[1]);
    }

    // ─── Batch sync: /sync/<table_name>/batch ───
    const batchMatch = url.pathname.match(/^\/sync\/([a-zA-Z0-9_]+)\/batch$/);
    if (batchMatch) {
      return handleBatchSync(request, env, batchMatch[1]);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};

/**
 * DEPRECATED: Global wipe is disabled to prevent accidental total data loss.
 */
async function handleWipeOperationalData(env) {
  return jsonResponse({ error: "Global wipes are disabled. Use /sync/wipe_workspace_data." }, 400);
}

/**
 * Scoped workspace wipe: deletes all operational data for a specific workspace only.
 * Requires { workspace_id: "RESTAURANT" | "BAR_GRILL" } in the request body.
 * Rejects requests where workspace_id is missing or equals "ALL".
 */
async function handleWipeWorkspaceData(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const workspaceId = (body.workspace_id || '').toUpperCase().trim();
  if (!workspaceId || workspaceId === 'ALL') {
    return jsonResponse({
      error: "workspace_id is required and must be a specific workspace (e.g. RESTAURANT or BAR_GRILL)."
    }, 400);
  }

  try {
    const scopedStatements = [
      env.DB.prepare(`DELETE FROM orders WHERE workspace_id = ?`).bind(workspaceId),
      env.DB.prepare(`DELETE FROM transactions WHERE workspace_id = ?`).bind(workspaceId),
    ];
    await env.DB.batch(scopedStatements);
    return jsonResponse({
      status: "ok",
      message: `Operational data for workspace '${workspaceId}' wiped from cloud database`,
      workspace: workspaceId
    }, 200);
  } catch (error) {
    return jsonResponse({ error: "Failed to wipe workspace data", details: error.message }, 500);
  }
}

/**
 * Handle single record sync (INSERT or UPSERT).
 * Uses INSERT OR REPLACE for idempotent operations —
 * if the record already exists (same primary key), it's updated.
 */
async function handleSingleSync(request, env, tableName) {
  const config = TABLE_CONFIG[tableName];
  if (!config) {
    return jsonResponse({ error: `Unsupported table: ${tableName}` }, 404);
  }

  // DELETE: remove a record by primary key
  if (request.method === "DELETE") {
    try {
      const data = await request.json();
      const pkValue = data[config.primaryKey];
      if (!pkValue) {
        return jsonResponse({ error: `Missing primary key: ${config.primaryKey}` }, 400);
      }
      const sql = `DELETE FROM ${tableName} WHERE ${config.primaryKey} = ?`;
      const stmt = env.DB.prepare(sql).bind(pkValue);
      const result = await stmt.run();
      if (result.error) {
        return jsonResponse({ error: result.error }, 500);
      }
      return jsonResponse({ success: true, meta: result.meta }, 200);
    } catch (e) {
      return jsonResponse({ error: e.message }, 500);
    }
  }

  if (request.method !== "POST" && request.method !== "PATCH") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const data = await request.json();
    return await upsertRecord(env.DB, config, data);
  } catch (e) {
    return jsonResponse({ error: e.message }, 500);
  }
}

/**
 * Handle batch sync: accepts an array of records.
 * Each record is upserted individually within a batch D1 execution.
 * Returns per-record results.
 */
async function handleBatchSync(request, env, tableName) {
  const config = TABLE_CONFIG[tableName];
  if (!config) {
    return jsonResponse({ error: `Unsupported table: ${tableName}` }, 404);
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const records = await request.json();
    if (!Array.isArray(records) || records.length === 0) {
      return jsonResponse({ error: "Request body must be a non-empty array" }, 400);
    }

    if (records.length > 100) {
      return jsonResponse({ error: "Batch size limited to 100 records" }, 400);
    }

    const results = [];
    // D1 batch execution for atomicity
    const statements = records.map((data) => buildUpsertStatement(config, data));
    const batchResult = await env.DB.batch(statements);

    for (let i = 0; i < batchResult.length; i++) {
      results.push({
        success: !batchResult[i].error,
        error: batchResult[i].error || null,
      });
    }

    return jsonResponse({
      success: true,
      processed: records.length,
      results,
    }, 200);
  } catch (e) {
    return jsonResponse({ error: e.message }, 500);
  }
}

/**
 * Build an INSERT OR REPLACE statement for idempotent upsert.
 * This is the industry standard for offline-first sync —
 * the client is the source of truth, so we overwrite on conflict.
 */
function buildUpsertStatement(config, data) {
  const keys = Object.keys(data).filter((k) => config.columns.includes(k));
  if (keys.length === 0) {
    throw new Error("No valid columns in payload");
  }

  const placeholders = keys.map(() => "?").join(", ");
  const columns = keys.join(", ");
  const values = keys.map((k) => data[k]);

  const sql = `INSERT OR REPLACE INTO ${getTableName(config)} (${columns}) VALUES (${placeholders})`;
  return { sql, args: values };
}

/**
 * Find the table name for a given config.
 */
function getTableName(config) {
  for (const [name, cfg] of Object.entries(TABLE_CONFIG)) {
    if (cfg === config) return name;
  }
  return "unknown";
}

/**
 * Upsert a single record using INSERT OR REPLACE.
 */
async function upsertRecord(db, config, data) {
  const keys = Object.keys(data).filter((k) => config.columns.includes(k));
  if (keys.length === 0) {
    return jsonResponse({ error: "No valid columns in payload" }, 400);
  }

  const placeholders = keys.map(() => "?").join(", ");
  const columns = keys.join(", ");
  const values = keys.map((k) => data[k]);

  const sql = `INSERT OR REPLACE INTO ${getTableName(config)} (${columns}) VALUES (${placeholders})`;
  const stmt = db.prepare(sql).bind(...values);
  const result = await stmt.run();

  if (result.error) {
    return jsonResponse({ error: result.error }, 500);
  }

  return jsonResponse({ success: true, meta: result.meta }, 200);
}

/**
 * Helper: JSON response with CORS headers.
 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}

/**
 * Handle pull sync: returns all records modified after the "since" timestamp.
 */
async function handlePull(env, since) {
  try {
    const results = {};
    const statements = [];
    const tables = Object.keys(TABLE_CONFIG);
    
    // Prepare batched SELECT queries for all tables
    for (const tableName of tables) {
      statements.push(env.DB.prepare(`SELECT * FROM ${tableName} WHERE updated_at > ?`).bind(since));
    }
    
    const batchResult = await env.DB.batch(statements);
    let maxTimestamp = since;

    for (let i = 0; i < tables.length; i++) {
      const tableName = tables[i];
      const res = batchResult[i];
      if (res.error) {
        throw new Error(res.error);
      }
      results[tableName] = res.results;

      // Calculate the maximum updated_at to return as last_sync
      for (const record of res.results) {
        if (record.updated_at && record.updated_at > maxTimestamp) {
          maxTimestamp = record.updated_at;
        }
      }
    }

    return jsonResponse({
      success: true,
      data: results,
      last_sync: maxTimestamp
    }, 200);
  } catch (error) {
    return jsonResponse({ error: "Failed to pull data", details: error.message }, 500);
  }
}
