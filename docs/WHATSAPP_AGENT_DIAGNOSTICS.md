# WhatsApp AI Agent — Integration Diagnostics

**For:** the developer of `whatsapp-agent-desktop.exe`
**From:** RMS POS backend team
**Date:** 15 October 2026
**Agent build tested:** 9,685,245 bytes, 15 Oct 2026 00:02, `api.deepseek.com` / `deepseek-chat`
**Status:** menu retrieval works. **Ordering cannot work at all** — see section 5.0, a
schema/struct mismatch inside the binary that no server-side change can work around
permanently. Workaround live; three further defects remain open (section 5).

---

## 1. Summary

The assistant had three symptoms: it never returned the menu, it never asked which
table the customer was at, and it sometimes stopped replying.

**One of those was our bug, not yours.** We changed `price` in the menu payload from a
JSON number to a pre-formatted string. Your `MenuItem.price` is numeric, so the whole
array failed to deserialise, `get_menu` returned zero items, and the assistant told the
customers *"I can't load the menu"* — while the HTTP call returned `200`. Fixed on our
side; see section 3. It was worth an explicit note because the symptom looked exactly
like a tool-call failure and was not one.

Two of the three behaviours you needed were never possible, and the cause is described
in section 4.

---

## 2. The API contract, as verified against the running server

Base URL is handed to your process as `RESTAURANT_API_URL` (default
`http://127.0.0.1:8080`). Send `Authorization: Bearer demo-token` on every call.

All four tools are live and verified with that credential:

| Tool | Request | Verified |
|---|---|---|
| `get_menu` | `GET /api/v1/inventory` | `200`, 35 items |
| `create_order` | `POST /api/v1/orders` | `201` |
| `get_order_status` | `GET /api/v1/orders/{orderID}` | `200` / `404` for unknown |
| `add_kitchen_notes` | `POST /api/v1/orders/{orderID}/notes` | `200` |

### `GET /api/v1/inventory`

```json
[
  {
    "id": "bargrill_suya",
    "name": "Suya",
    "price": 12,
    "category": "BAR & GRILL | GRILL | all prices in NGN ₦ | ASK BEFORE ORDERING: (1) Restaurant or Bar & Grill? (2) if dining in, which TABLE NUMBER? Put both on the order.",
    "in_stock": true,
    "in_stock_note": "in stock (40)"
  }
]
```

Three things the backend guarantees, all of which your struct depends on:

1. **`price` is a JSON number, in major units (naira).** `2200` cents in the database is
   `22` here, matching what the order catalog bills. It is *not* a string and it is
   *not* cents. This is asserted by `TestAIMenuPriceIsNumeric` so it cannot regress
   again.
2. **Raw ingredients are excluded.** `Artisan Brioche Buns`, `Prime Beef Patty` and
   similar never appear — they are stock, not menu.
3. **`in_stock` is derived from `quantity > 0`.** Four items are currently sold out
   (Dark Chocolate Fondant, Reserve Pinot Noir, UJ Negroni, and one more) and are
   returned with `in_stock: false`.

Fields beyond your five-key struct are present in the response but **dropped by your
deserialiser** — this is why `in_stock_note` and the currency live inside `category`.

### `POST /api/v1/orders`

```json
{
  "items": [ { "itemID": "bargrill_suya", "quantity": 2 } ],
  "table": "2"
}
```

Two field names your struct uses, which we now accept as aliases:

- **`items[].itemID`** (camelCase) — accepted as well as `item_id`.
- **`table`** (not `table_id`) — accepted as well as `table_id`. This was previously
  dropped silently; your table numbers were being discarded.

`table` accepts every form a guest might say: `"2"`, `"02"`, `"tbl_02"`, `"table 2"`,
`"Table 12"`, `"T7"`. It is resolved against the real table rows in the caller's
workspace, and the created order comes back with `table_id` (a UUID) and
`table_label` (`"Table 02"`).

The response includes, for your benefit and not part of your struct:
`venue` (`"Bar & Grill"` / `"Restaurant"`, derived from the items' entity),
`payment_status: "AWAITING_STAFF"`, and display strings for the totals.

---

## 3. What changed on our side to fix the menu

`price` had been sent as `"NGN 700.00"`. Your `MenuItem.price` is numeric, so
deserialisation of the array failed, the tool yielded zero items, and the assistant
reported the menu as unavailable — with a `200` on the wire the whole time.

```diff
- "price":    money.FormatPricePlain(major),   // "NGN 700.00"  -> broke your parser
+ "price":    major,                           // 12.0          -> number again
```

The currency is still communicated, via `category`, which is the only free-text field
your struct preserves:

```
BAR & GRILL | GRILL | all prices in NGN ₦ | ASK BEFORE ORDERING: (1) Restaurant or Bar & Grill? (2) if dining in, which TABLE NUMBER? Put both on the order.
```

**This is a workaround, and it points at something we cannot fix from here.** Your
system prompt is compiled into the binary, so we cannot tell the model "quote in NGN,
ask for the side of the house, ask for a table number" the way it should be told. We
smuggle the instruction through the one free-text field that survives your
deserialisation. It works — the assistant is now asking both questions — but it is a
string on every menu item, it is visible to the model only as long as it fetches the
menu, and it will break the moment a future build adds a strict schema.

**The clean fix is yours:** put those instructions in the system prompt, and let the
menu carry only `id`, `name`, `price`, `category`, `in_stock`. If you add a
`currency_code` / `price_display` field to `MenuItem`, tell us and we will populate it.

---

## 4. Why the side-of-house and table questions were never asked

They were never *instructed*. The prompt in the binary tells the model to take an order;
it does not tell it to establish which side of the house the guest is on or which table
they are sitting at. Every workaround available to us — the menu `category` string,
field names — reaches the model only *after* it has decided to fetch the menu. On a
first message like *"I wanna make some orders"*, the model often goes straight to
ordering without fetching the menu, so it never sees the instruction at all.

Observed before the fix, from `bin/whatsapp_agent/ai_replies.log`:

```
"Let me pull up our menu for you right now! ⏳"
"Just a moment..."
"So sorry for the wait! 🙏 Let me grab that menu for you right now."
"Give me one second..."
```

That is the old build narrating an intent it never executes. Note that the failure is
**silent**: no error, no timeout, and in the old build not even an HTTP request — the
tool was never invoked at all.

### The old build's actual defect

The build dated 14 Oct 2026 17:41 (9,660,514 bytes) emitted tool calls as **literal
text** in the reply body rather than as structured calls:

```
<｜tool▁calls▁begin｜>
<｜tool▁call▁begin｜>get_menu<｜tool▁sep｜>{}<｜tool▁call▁end｜>
<｜tool▁calls▁end｜>
```

Those characters (`U+FF5C`, `U+2581`) are DeepSeek's DSML control tokens. Your binary
contains no structured-tool-call handling at all — only the string
`tool loop exceeded MAX_TOOL_HOPS without a final reply`. The customers were seeing this
markup rendered as text.

We added a sanitiser in the bridge (`whatsapp_agent/index.js`, `stripToolMarkup`) as a
safety net, so customers never see it again. **It only hides the symptom.** The tool
still did not run.

The 15 Oct build fixes this — it sends `tools` and `tool_choice` and parses
`finish_reason` / `tool_calls` correctly. Confirmed from `access.log`:

```
00:16:01  POST /api/v1/ai/incoming     (customer message)
00:16:03  GET  /api/v1/inventory   200
00:16:04  GET  /api/v1/inventory   200
00:16:05  GET  /api/v1/inventory   200
00:16:06  GET  /api/v1/inventory   200
00:16:08  POST /api/v1/ai/outgoing     (reply sent)
```

---

## 5. Open defects — all three are on your side

### 5.0 `create_order` can never succeed — your schema and your struct disagree

**This is the blocker. Until it is fixed the assistant cannot place a single order, and
it tells the customer the restaurant is down.**

The customer sees:

> Tried again — same error: **"bad items payload: missing field `itemID`"**. It's still
> failing on the system side, so I really can't get the order through right now.
> Please order that 1x chapman with the bartender at table 1 — it'll get to you way
> faster than waiting on me.

**No HTTP request is ever made.** Our access log for a full session of ordering attempts
shows exactly two calls per customer message — `POST /api/v1/ai/incoming` and
`POST /api/v1/ai/outgoing` — and not one `POST /api/v1/orders`. The argument is rejected
inside your process.

The cause, recovered from the shipped binary:

```
strings whatsapp-agent-desktop.exe
```

**What you tell the model** (the tool schema):

```
create_order  "Place a new order. Only call this once you've confirmed the exact
               items and quantities with the customer — this creates a real order
               on the POS."
  properties → items → array → item_id → string → "Menu item id from get_menu"
               table  → integer  → "Table number, if dine-in. Omit for takeout/delivery."
```

**What you actually deserialise with:**

```
struct OrderItemRequest with 2 elements → itemID, quantity
```

The model obeys the schema and sends `item_id`. Serde is looking for `itemID`. Every
order dies at `"bad items payload: "` + the serde error, before a socket is opened.

Serde ignores unrecognised fields — which is why the message reads *missing field* and
not *unknown field*. That is the detail that made this diagnosable at all.

**The fix is one line in the schema, or one `#[serde(alias)]`:**

```rust
#[derive(Deserialize)]
struct OrderItemRequest {
    #[serde(alias = "item_id")]
    itemID: String,
    quantity: i64,
}
```

Add `#[serde(alias = "item_id")]` to the existing field, or rename the schema property
to `itemID`. Please do both so the schema and the struct cannot drift apart again — the
whole failure was that nobody checked they matched.

We confirmed the identical defect in `whatsapp-agent-desktop.exe.deepseek-broken`
(9,660,514 bytes, 14 Oct 2026): same schema, same struct. Rolling back does not help.

**Interim workaround, live now.** Because unknown fields are ignored, we ship a menu
whose copyable order line carries both spellings with the same value:

```json
[{"itemID": "bargrill_bbq_chicken", "item_id": "bargrill_bbq_chicken", "quantity": 1}]
```

That satisfies your schema and your struct at once, and it rides on `MenuItem.category`
— the only free-text field your `MenuItem { id, name, price, category, in_stock }`
deserialisation preserves. **Once 5.0 is genuinely fixed, please tell us and we will
drop the duplicate key**; it is a workaround for your defect, not a contract.

### 5.1 Duplicate orders (highest severity — customers can be billed twice)

Three orders were created for one customer request, identical in every respect:

| Time | Order | Table | Total |
|---|---|---|---|
| 23:25:50 | `1J0WNF` | Table 02 | 1540 |
| 23:25:52 | `DDZZD2` | Table 02 | 1540 |
| 23:29:09 | `ESZHUP` | Table 02 | 1540 |

The access log shows `POST /api/v1/orders → 201` twice within two seconds, which
strongly suggests the tool call was retried inside your tool loop.

`CreateOrderRequest` has an `idempotency_key` field and the server honours it — the same
key returns the original order instead of creating a second one. It appears not to be
sent. **Please send a stable key per logical order** (a hash of session + table + items
is sufficient; it must be identical on retry).

If you would rather we defend against this server-side, we can collapse identical
requests from the same session within a short window — but that risks merging a genuine
second identical order, so we have not done it unilaterally. It is your call.

### 5.2 `get_order_status` called with an item id

```
GET /api/v1/orders/inv_1790108348259   → 404
```

`inv_1790108348259` is `7UP`'s **item** id. The endpoint expects the `order_id` returned
by `create_order` (e.g. `1J0WNF`). The 404 is correct behaviour; the caller is passing
the wrong identifier. Worth checking what you bind to that tool parameter — if it is
being populated from the last-seen item rather than from the created order, status
checks will keep failing after every order.

### 5.3 Redundant `get_menu` calls

Four consecutive `GET /api/v1/inventory` calls for a single customer message
(00:16:03 → 00:16:06). Functionally harmless, but it multiplies latency and cost. It
looks like the tool loop re-issuing the same call each hop. Caching the menu for the
lifetime of a turn would collapse this to one.

---

## 6. Data issues you will keep tripping over

These are inventory rows in our database, not agent bugs, but they will reach your
customers as wrong prices:

- **Prices entered 100× too high** — `BEER` ₦1,400, `chapman` ₦1,200,
  `chicken and chips` ₦1,000. Correct items are ₦22, ₦12, ₦10.
- **Test rows still in inventory** — `III`, `TTT`, `UUJ`, `Curs`, `hhh`, `spag`, `dd`.
  These have no SKU or product group and are almost certainly leftovers. We have not
  deleted them because they may be real; the owner is curating them.

The assistant did notice and said so unprompted:

> "The prices look a bit mixed between ₦ and dollar-style figures — just let me know what
> you'd like and I'll confirm the exact total."

That is the model being careful about data it cannot reconcile, not a code fault.

---

## 7. How to verify a fix

The access log is now mirrored to disk at `bin/access.log` (previously console-only, so
this was not answerable after the fact). One turn produces a clear signature:

```
POST /api/v1/ai/incoming     customer message arrives
GET  /api/v1/inventory   200 get_menu returns items
POST /api/v1/ai/outgoing     reply sent
```

For a successful dine-in order you should additionally see exactly **one**
`POST /api/v1/orders → 201`, and its response body should carry a non-empty `table_id`
and a `venue` of either `Restaurant` or `Bar & Grill`.

Server log: `bin/rms_server.log` (JSON). Access log: `bin/access.log`.
Reply transcript: `bin/whatsapp_agent/ai_replies.log`.
Live health: `GET :8788/health` (`agents: 1` means you are attached).

---

## 7a. Resolved: how the side of the house reaches the server

Earlier versions of this document listed "the agent cannot send a venue" as the
top open item. That is now handled, without any change to the agent.

`create_order` is still `{items, table}` — but `table` is free text, and it is
the one field that carries through. The server now reads the side of the house
out of the table label:

```
table: "Bar & Grill table 2"   ->  workspace BAR_GRILL, table 02
table: "Restaurant table 2"    ->  workspace RESTAURANT, table 02
```

The menu instructions the server sends (in the `category` field) now end with an
explicit instruction to write it that way, so **the model does the routing by
echoing the answer it has just collected**. This is why asking the guest which
side of the house they are on is not a courtesy — it is the routing mechanism.

Accepted spellings, all verified against the running server:

| label | routes to |
|---|---|
| `Bar & Grill table 2`, `bar-and-grill 3`, `BARGRILL`, `B&G table 1` | Bar & Grill |
| `at the bar, table 2`, `bar (table 4)`, `grill table 5`, `bar/grill 4` | Bar & Grill |
| `Restaurant table 2`, `restaurant - 4`, `REST table 7` | Restaurant |
| `BARBER table 3`, `bargain table 3` | *not a venue* — falls back to the table number |

When the label names no side, the server still resolves one, in this order:

1. an explicit `venue`/`workspace` field, if a future agent sends one;
2. decisive item entities (a Restaurant-only dish means Restaurant);
3. a table number that exists in only one workspace.

If none of those settle it the order is **refused**, with an instruction to ask
the guest which side they are on — never guessed.

Table numbers are read from the last run of digits in the label, so no spelling
of the venue phrase can swallow the number. A UUID (`table_id`) is recognised as
an identifier and refused rather than quietly reduced to a table number.

**Still worth doing on your side:** add a real `venue` field to
`CreateOrderRequest`. It is unambiguous, it survives a guest phrasing things
unusually, and it removes the dependency on the model formatting a label
correctly. The `table`-field route will keep working either way.

---

## 8. Summary of what we need from you

1. Add a `venue` field to `CreateOrderRequest`. The side of the house currently
   travels inside the `table` label (see 7a), which works but depends on the
   model formatting a string correctly.
2. Move the currency, side-of-house and table-number instructions **into the system
   prompt**. We are smuggling them through the menu's `category` field and it is fragile.
3. Send an `idempotency_key` on `create_order` — customers are currently being billed
   twice for one request. (Mitigated server-side for 60 s; the real fix is yours.)
4. Fix the `get_order_status` argument — it is being given an item id.
5. Cache the menu within a turn — four identical fetches per message.
6. Tell us if you add any field to `MenuItem`, so we can populate it rather than
   smuggling it through `category`.