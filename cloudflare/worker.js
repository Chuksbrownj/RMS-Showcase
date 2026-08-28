/**
 * Cloudflare Worker for D1 Database Synchronization
 * 
 * Instructions:
 * 1. Go to Cloudflare Dashboard -> Workers & Pages
 * 2. Click "Create application" -> "Create Worker"
 * 3. Give it a name (e.g., "rms-sync-worker") and deploy it.
 * 4. Click "Edit code" or "Quick Edit", paste this entire script, and "Save and deploy".
 * 5. Go to the worker's Settings -> Variables:
 *    - Add a Secret called `SYNC_TOKEN` with a secure random string (you'll use this in the POS backend).
 * 6. Go to the worker's Settings -> Bindings:
 *    - Add a D1 Database binding. Variable name MUST be `DB`, and select your created database.
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const authHeader = request.headers.get("Authorization");

    // Require Bearer token authentication
    if (!env.SYNC_TOKEN || authHeader !== `Bearer ${env.SYNC_TOKEN}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    // Health check endpoint
    if (url.pathname === "/health") {
        return new Response("OK", { status: 200 });
    }

    // Expecting /sync/<table_name>
    const match = url.pathname.match(/^\/sync\/([a-zA-Z0-9_]+)$/);
    if (!match) {
      return new Response("Not found", { status: 404 });
    }
    const tableName = match[1];
    const allowedColumns = {
      orders: new Set(["id", "entity_id", "table_number", "status", "total_cents", "created_by", "created_at", "updated_at"]),
      order_items: new Set(["id", "order_id", "item_id", "quantity", "unit_price_cents", "notes", "created_at"]),
      users: new Set(["id", "entity_id", "username", "password_hash", "pin_hash", "role", "is_active", "created_at"]),
    };
    if (!(tableName in allowedColumns)) {
      return new Response("Unsupported sync table", { status: 404 });
    }

    if (request.method !== "POST" && request.method !== "PATCH") {
      return new Response("Method not allowed", { status: 405 });
    }

    try {
      const data = await request.json();
      
      // Basic dynamic SQL generation
      const keys = Object.keys(data);
      const values = Object.values(data);
      if (keys.length === 0 || keys.some(key => !allowedColumns[tableName].has(key))) {
        return new Response("Invalid sync payload", { status: 400 });
      }
      
      let stmt;
      if (request.method === "POST") {
        // INSERT
        const placeholders = keys.map(() => '?').join(', ');
        const query = `INSERT INTO ${tableName} (${keys.join(', ')}) VALUES (${placeholders})`;
        stmt = env.DB.prepare(query).bind(...values);
      } else if (request.method === "PATCH") {
        // UPDATE (assuming 'id' is the primary key)
        if (!data.id) {
          return new Response("Missing ID for update", { status: 400 });
        }
        const setClause = keys.filter(k => k !== 'id').map(k => `${k} = ?`).join(', ');
        const bindValues = keys.filter(k => k !== 'id').map(k => data[k]);
        bindValues.push(data.id); // for WHERE id = ?
        
        const query = `UPDATE ${tableName} SET ${setClause} WHERE id = ?`;
        stmt = env.DB.prepare(query).bind(...bindValues);
      }

      const result = await stmt.run();
      if (result.error) {
        return new Response(JSON.stringify({ error: result.error }), { status: 500, headers: { "Content-Type": "application/json" } });
      }

      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  }
};
