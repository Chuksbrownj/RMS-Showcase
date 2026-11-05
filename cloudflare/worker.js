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
    columns: ["order_id", "order_number", "order_type", "workspace_id", "source", "table_id", "table_label", "guests", "waiter_name", "subtotal", "tax", "total", "status", "server_notes", "items_json", "sub_tickets_json", "created_at", "updated_at"],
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
    columns: ["id", "name", "role", "pin_hash", "pin_plain", "email", "phone", "pay_type", "hourly_wage", "start_date", "date_of_birth", "address", "emergency_contact_name", "emergency_contact_phone", "avatar", "status", "fingerprint_id", "workspace_id", "created_at", "updated_at"],
  },
  settings: {
    primaryKey: "key",
    columns: ["key", "value", "updated_at"],
  },
  transactions: {
    primaryKey: "id",
    columns: ["id", "order_id", "workspace_id", "timestamp", "items_json", "subtotal", "tax", "total", "amount_paid", "calculated_tip", "payment_method", "order_type", "table_name", "receipt_printed", "waiter", "server_staff_id", "server_role", "status", "refunded_amount", "refund_logs", "payer_label", "payer_index", "payment_batch_id", "gross_allocation", "discount_amount", "discount_type", "net_amount", "updated_at"],
  },
  table_zones: {
    primaryKey: "id",
    columns: ["id", "workspace_id", "name", "created_at", "updated_at"],
  },
  tables: {
    primaryKey: "id",
    columns: ["id", "workspace_id", "zone_id", "name", "table_number", "capacity", "status", "shape", "x", "y", "width", "height", "rotation", "enabled", "created_at", "updated_at"],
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

    // ─── D1 Schema Auto-Migration: /sync/migrate ───
    if (url.pathname === "/sync/migrate" && (request.method === "POST" || request.method === "GET")) {
      return handleMigrate(env);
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
    const ghostOrWs = `UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL')`;
    const scopedStatements = [
      env.DB.prepare(`DELETE FROM orders WHERE ${ghostOrWs}`).bind(workspaceId),
      env.DB.prepare(`DELETE FROM transactions WHERE ${ghostOrWs}`).bind(workspaceId),
      env.DB.prepare(`UPDATE tables SET status = 'AVAILABLE' WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = ''`).bind(workspaceId),
    ];
    await env.DB.batch(scopedStatements);

    // Best-effort cleanup for other optional tables if present in D1
    try {
      await env.DB.prepare(`DELETE FROM order_items WHERE order_id NOT IN (SELECT order_id FROM orders)`).run();
    } catch (_) {}
    try {
      await env.DB.prepare(`DELETE FROM notifications WHERE ${ghostOrWs}`).bind(workspaceId).run();
    } catch (_) {}
    try {
      await env.DB.prepare(`DELETE FROM shifts WHERE staff_id IN (SELECT id FROM staff WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL'))`).bind(workspaceId).run();
    } catch (_) {}
    try {
      await env.DB.prepare(`DELETE FROM roster WHERE staff_id IN (SELECT id FROM staff WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL'))`).bind(workspaceId).run();
    } catch (_) {}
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
    // PATCH means "this local row changed" (including partial deltas). An
    // INSERT OR REPLACE would reject partial inventory payloads before the
    // conflict target can fire, so PATCH must be UPDATE-first.
    return await upsertRecord(env.DB, config, data, request.method === "PATCH");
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
 * Normalize and auto-populate payloads before inserting into D1.
 * Ensures items -> items_json conversion and assigns updated_at if missing.
 */
function normalizePayload(tableName, data) {
  const normalized = { ...data };

  // For orders: auto-convert items -> items_json and sub_tickets -> sub_tickets_json
  if (tableName === "orders") {
    if (normalized.items !== undefined && normalized.items_json === undefined) {
      normalized.items_json = typeof normalized.items === "string" 
        ? normalized.items 
        : JSON.stringify(normalized.items);
    }
    if (normalized.sub_tickets !== undefined && normalized.sub_tickets_json === undefined) {
      normalized.sub_tickets_json = typeof normalized.sub_tickets === "string" 
        ? normalized.sub_tickets 
        : JSON.stringify(normalized.sub_tickets);
    }
  }

  // For transactions: ensure items_json is stringified
  if (tableName === "transactions" && normalized.items !== undefined && normalized.items_json === undefined) {
    normalized.items_json = typeof normalized.items === "string" 
      ? normalized.items 
      : JSON.stringify(normalized.items);
  }

  // SQLite D1 does not support binding boolean types natively. Convert them to 1 or 0.
  for (const key of Object.keys(normalized)) {
    if (typeof normalized[key] === 'boolean') {
      normalized[key] = normalized[key] ? 1 : 0;
    }
  }

  // Ensure updated_at is always present (unix seconds)
  if (!normalized.updated_at || normalized.updated_at === 0) {
    normalized.updated_at = Math.floor(Date.now() / 1000);
  }

  return normalized;
}

/**
 * Build an INSERT OR REPLACE statement for idempotent upsert.
 * This is the industry standard for offline-first sync —
 * the client is the source of truth, so we overwrite on conflict.
 */
function buildUpsertStatement(config, rawData, updateOnly = false) {
  const tableName = getTableName(config);
  const data = normalizePayload(tableName, rawData);
  const pk = config.primaryKey;
  const pkValue = data[pk] !== undefined ? data[pk] : rawData[pk];

  if (pkValue === undefined || pkValue === null || pkValue === "") {
    throw new Error(`Missing primary key: ${pk}`);
  }

  let deltaQuantity;
  if (data.delta_quantity !== undefined) {
    deltaQuantity = Number(data.delta_quantity);
    if (!Number.isFinite(deltaQuantity)) {
      throw new Error("Invalid delta_quantity");
    }
    delete data.delta_quantity;
    // A delta is relative to the cloud row; never write it as a literal value.
    delete data.quantity;
  }

  const keys = Object.keys(data).filter((k) => config.columns.includes(k));

  // PATCH is the sync protocol's update path. Delta rows are partial by
  // definition. Both must use UPDATE, because INSERT OR REPLACE validates
  // NOT NULL columns (inventory.name) before the ON CONFLICT clause can fire.
  if (updateOnly || deltaQuantity !== undefined) {
    const setClauses = [];
    const args = [];

    if (deltaQuantity !== undefined) {
      setClauses.push("quantity = COALESCE(quantity, 0) + ?");
      args.push(deltaQuantity);
    }

    for (const k of keys) {
      if (k === pk) continue;
      if (deltaQuantity !== undefined && k === "quantity") continue;
      setClauses.push(`${k} = ?`);
      args.push(data[k]);
    }

    if (setClauses.length === 0) {
      throw new Error("No valid columns in update payload");
    }

    args.push(pkValue);
    return {
      sql: `UPDATE ${tableName} SET ${setClauses.join(", ")} WHERE ${pk} = ?`,
      args,
    };
  }

  if (keys.length === 0) {
    throw new Error("No valid columns in payload");
  }

  const placeholders = keys.map(() => "?").join(", ");
  const columns = keys.join(", ");
  const values = keys.map((k) => data[k]);

  let sql = `INSERT INTO ${tableName} (${columns}) VALUES (${placeholders}) ON CONFLICT(${pk}) DO UPDATE SET `;
  const updateSet = [];
  for (const k of keys) {
    if (k !== pk) {
      updateSet.push(`${k} = excluded.${k}`);
    }
  }

  if (updateSet.length === 0) {
    sql = `INSERT OR IGNORE INTO ${tableName} (${columns}) VALUES (${placeholders})`;
  } else {
    sql += updateSet.join(", ");
  }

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
async function upsertRecord(db, config, rawData, updateOnly = false) {
  try {
    const { sql, args } = buildUpsertStatement(config, rawData, updateOnly);
    const stmt = db.prepare(sql).bind(...args);
    const result = await stmt.run();

    if (result.error) {
      return jsonResponse({ error: result.error }, 500);
    }

    return jsonResponse({ success: true, meta: result.meta }, 200);
  } catch (err) {
    return jsonResponse({ error: err.message }, 400);
  }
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
    const tables = Object.keys(TABLE_CONFIG);
    let maxTimestamp = since;

    for (const tableName of tables) {
      try {
        let stmt;
        if (since === 0) {
          // Fresh install / initial pull: pull everything including legacy rows where updated_at is NULL or 0
          stmt = env.DB.prepare(`SELECT * FROM ${tableName} WHERE updated_at > 0 OR updated_at IS NULL OR updated_at = 0 ORDER BY updated_at ASC`);
        } else {
          // >= deliberately re-reads rows at the cursor second. A row can be
          // written in the same second after the previous pull snapshot; with
          // > that write would be lost forever at one-second resolution.
          stmt = env.DB.prepare(`SELECT * FROM ${tableName} WHERE updated_at >= ? ORDER BY updated_at ASC`).bind(since);
        }
        const res = await stmt.all();
        if (res.error) {
          results[tableName] = [];
          continue;
        }
        const rows = res.results || [];
        results[tableName] = rows;

        for (const record of rows) {
          if (record.updated_at && record.updated_at > maxTimestamp) {
            maxTimestamp = record.updated_at;
          }
        }
      } catch (tableErr) {
        // Table may not exist yet in D1 — skip gracefully without failing the entire sync pull
        results[tableName] = [];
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

/**
 * Run safe D1 database migrations to ensure all required tables and columns exist.
 */
async function handleMigrate(env) {
  const migrations = [
    // Orders columns
    `ALTER TABLE orders ADD COLUMN workspace_id TEXT;`,
    `ALTER TABLE orders ADD COLUMN order_number INTEGER;`,
    `ALTER TABLE orders ADD COLUMN order_type TEXT;`,
    // Inventory columns
    `ALTER TABLE inventory ADD COLUMN product_group TEXT;`,
    `UPDATE inventory SET product_group = 'STANDARD' WHERE entity_id = 'KITCHEN' OR item_id IN ('exclusive_nkwobi', 'exclusive_peppersoup') OR sku LIKE 'EXCL-%';`,
    // Transactions columns
    `ALTER TABLE transactions ADD COLUMN workspace_id TEXT;`,
    `ALTER TABLE transactions ADD COLUMN gross_allocation REAL;`,
    `ALTER TABLE transactions ADD COLUMN discount_amount REAL;`,
    `ALTER TABLE transactions ADD COLUMN discount_type TEXT;`,
    `ALTER TABLE transactions ADD COLUMN net_amount REAL;`,
    // Staff table
    `CREATE TABLE IF NOT EXISTS staff (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      pin_hash TEXT,
      pin_plain TEXT,
      email TEXT,
      phone TEXT,
      pay_type TEXT,
      hourly_wage REAL,
      start_date TEXT,
      date_of_birth TEXT,
      address TEXT,
      emergency_contact_name TEXT,
      emergency_contact_phone TEXT,
      avatar TEXT,
      status TEXT,
      fingerprint_id TEXT,
      workspace_id TEXT,
      created_at INTEGER,
      updated_at INTEGER
    );`,
    `ALTER TABLE staff ADD COLUMN workspace_id TEXT;`,
    // Table zones & tables
    `CREATE TABLE IF NOT EXISTS table_zones (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER,
      updated_at INTEGER
    );`,
    `CREATE TABLE IF NOT EXISTS tables (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      zone_id TEXT,
      name TEXT,
      table_number INTEGER,
      capacity INTEGER,
      status TEXT,
      shape TEXT,
      x INTEGER,
      y INTEGER,
      width INTEGER,
      height INTEGER,
      rotation INTEGER,
      enabled INTEGER,
      created_at INTEGER,
      updated_at INTEGER
    );`,
    // Backfill updated_at on existing records if NULL or 0
    `UPDATE orders SET updated_at = unixepoch() WHERE updated_at IS NULL OR updated_at = 0;`,
    `UPDATE transactions SET updated_at = unixepoch() WHERE updated_at IS NULL OR updated_at = 0;`,
    `UPDATE inventory SET updated_at = unixepoch() WHERE updated_at IS NULL OR updated_at = 0;`,
    `UPDATE staff SET updated_at = unixepoch() WHERE updated_at IS NULL OR updated_at = 0;`
  ];

  const results = [];
  for (const sql of migrations) {
    try {
      await env.DB.prepare(sql).run();
      results.push({ sql: sql.slice(0, 45) + "...", status: "applied" });
    } catch (err) {
      results.push({ sql: sql.slice(0, 45) + "...", status: "info", message: err.message });
    }
  }

  return jsonResponse({ success: true, message: "D1 schema migration completed", results }, 200);
}
