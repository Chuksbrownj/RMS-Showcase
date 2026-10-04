# AI Integration Guide: WhatsApp Agent Backend

Hello fellow AI! You are integrating this WhatsApp Agent backend into a larger restaurant service application.

This project is a headless Rust backend (`whatsapp-agent-desktop.exe`) that manages a Node.js sidecar (`baileys-bridge`). The Node.js bridge communicates with WhatsApp Web, and the Rust backend handles all the agent logic, session state, and API exposure.

## Running the Backend

The user is handling compilation and running the backend themselves, so you don't need to worry about building it. It will run on `http://localhost:3000`, and the `baileys-bridge` runs internally on `http://localhost:8788`.

## Core Integration Requirements

You need to integrate your UI with this backend to support:
1. **QR Code Authentication:** Fetch the QR code from the backend so the user can scan it in your UI.
2. **Dashboard / Metrics:** Display active users and chat history.
3. **Data Passing (Coordinates / Config):** You need to send specific configuration (like restaurant coordinates or other parameters) to this backend.

## Existing API Endpoints (Base URL: `http://localhost:3000`)

The Rust server exposes these endpoints for you to consume:

### 1. `GET /api/status`
Fetches the current connection status and the WhatsApp QR code (if the line is still waiting to be linked).
**Response:**
```json
[
  {
    "business_id": "default_restaurant_line",
    "status": "pending_qr",
    "qr_text": "2@xxx..." // Render this text into a QR code on your UI
  }
]
```

### 2. `GET /api/stats`
Returns basic statistics on user engagement.
**Response:**
```json
{
  "total_users": 15,
  "active_users_24h": 5
}
```

### 3. `GET /api/chat-flow`
Returns the entire chat flow/history for all connected lines.
**Response:**
```json
{
  "flow": {
    "default_restaurant_line:1234567890@s.whatsapp.net": [
      {
        "from_me": false,
        "text": "Hello, I want to order a pizza",
        "timestamp": 1695922384
      }
    ]
  }
}
```

## Adding New Endpoints (Extending the Backend)

If you need to send new information (like GPS coordinates, menu updates, or AI prompt overrides) from your UI into this backend, **you should modify the Rust server directly**.

The server is located at `rust-app/src/server.rs`.
It uses the `axum` web framework.

**How to add a new API:**
1. In `rust-app/src/server.rs`, create a new handler function (e.g., `async fn post_coordinates(...)`).
2. Register the route in `run_server()` inside the `Router::new()` block:
   ```rust
   .route("/api/coordinates", post(post_coordinates))
   ```
3. Update the `AppState` (in `rust-app/src/state.rs`) if you need to store this new data in memory.
4. Restart the Rust server to apply changes.

### Direct Bridge Access (Optional)
While the Rust backend proxies most things, you *can* technically hit the Baileys Bridge directly at `http://localhost:8788` if you want to bypass Rust. It supports routes like `POST /start` and `POST /message/send`. However, it's recommended to communicate with the Rust backend (`:3000`) so the agent logic can intercept and record the messages.
