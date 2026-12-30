# Broker adapters: Upstox, Zerodha (Kite Connect), Groww

**Only MARKET orders are supported for now** (decision 2026-12-06), in every mode: placeorder refuses `LIMIT`, `SL` and `SL-M` with 400 before anything is held or sent, so PAPER and BACKTEST results match what LIVE can do.

Market data stays on the admin Upstox feed. Only order placement is broker specific: `placeorder` picks an adapter by the account broker's `external_broker_id` (`strategy_details.external_broker_id`).

Code: `MicroServices/Orders/placeOrders/brokers/` (one file per broker, `registry.js`, `common.js`), `orderFlow.js`, `orderTracker.js`, `reconciler.js`, `maintenance.js`.

## LIVE order lifecycle

```mermaid
sequenceDiagram
    participant S as Strategy
    participant G as placeorder
    participant R as Redis
    participant B as Broker
    participant L as BackTestApp ledger

    S->>G: POST / (client_order_id)
    G->>G: adapter.buildOrder (validate, map instrument) – 400/409 before anything is held
    G->>R: SET NX live_order:<id> (state SUBMITTING)
    alt id already claimed
        G-->>S: success duplicate (broker holds it) or 409 (in flight / unknown)
    end
    G->>R: session + entry freeze (parallel), rate limit (Lua), reserve cash for entry BUY (Lua)
    G->>B: place order once (3 s deadline), tag = broker ref
    alt accepted
        G->>R: state ACCEPTED, queue in broker_orders:tracking
        G-->>S: 200 { broker, broker_ref, order_ids }
        loop tracker (every pod, one owner per order)
            G->>B: order status
        end
        G->>L: book filled qty at average price (idempotent on client_order_id)
        G->>R: balance refresh, release reservation, state FILLED/CANCELLED/REJECTED
    else rejected / not sent
        G->>R: release id + reservation
        G-->>S: 4xx/503 (X-Order-Retry-Safe true only for not sent)
    else unknown (timeout, 5xx)
        G->>R: state UNKNOWN, queue for resolution
        G-->>S: 504 (X-Order-Retry-Safe: false)
        G->>B: look up by broker ref at ~1 s, 3 s, 10 s; adopt if found; after 30 s release the cash and keep the record as NOT_PLACED
    end
```

Rules that keep the ledger clean:

- **Fills, not intents, write the ledger.** The request answers on broker acceptance; the tracker books what actually filled, at the broker's average price, with `broker`, `broker_ref` and `broker_order_ids` on the trade. A broker fill skips the ledger's balance check (the money already moved at the broker); only the gateway can set `broker` (service auth).
- **One broker call per `client_order_id`.** The Redis gate (`live_order:<id>`, 3 days) answers every resend from the stored state.
- **Broker reference.** 16 base32 characters from SHA-256 of `client_order_id` (`brokerRef.js`). Sent as the Upstox `tag`, Kite `tag` (max 20) and Groww `order_reference_id` (8 to 20). Lets an unknown outcome be looked up and reconciliation match broker orders to ours.
- **Cash reservations.** `account_reserved:<account_id>` (hash of `client_order_id` → amount). Entry BUYs (not exits, not `force_close`) reserve `qty × price + commission` in one Lua script against `account_balance:<account_id>`; two deployments on one account can never spend the same rupee. Strategies size from balance minus reservations (`shared/Accounts/account_utils.js`). Released when the fill is booked, or when the order is rejected or proved never placed.
- **Entry freeze.** `account_entries_frozen:<account_id>` stops new entry BUYs (423) on that account; exits still go out. Set when a fill is short of the order, an accepted order is later rejected, the ledger refuses a fill after about a minute of retries, or end-of-day reconciliation finds a mismatch. After checking the account and the ledger, clear it with `DEL account_entries_frozen:<account_id>`.
- **Rate limits.** Sliding one-second window per broker user (`ratelimit:<broker>:<userId>`), kept at 70% of each broker's documented limit (7 orders/s). Over the limit: 429, retry-safe.

## Background work (every placeorder pod)

| What | When | Redis |
| --- | --- | --- |
| Order tracker | every 250 ms; due orders leased to one pod (Lua) | `broker_orders:tracking` (ZSET) |
| Sweep: re-queue open orders, stale SUBMITTING (> 60 s) → UNKNOWN | every minute | `broker_orders:open` |
| Instrument lists (Zerodha, Groww) | daily after 08:15 IST, and at startup if missing; one pod | `instruments:<broker>`, lock `maint_lock:instruments:*` |
| End-of-day reconciliation | weekdays after 15:45 IST; one pod | report `broker_reconciliation:<date>` (7 days), lock `maint_lock:eod:<date>` |

End-of-day compares every order of the day with the broker's order book: filled quantity differs, broker has no such order, still open, or the broker holds an order we marked NOT_PLACED → mismatch (account frozen). Broker orders without our reference (placed in the broker's own app) are listed as `external`, not booked.

The durable journal is BackTestApp `broker_orders` (`POST /api/broker-orders`, service token only; `GET /api/broker-orders?date=YYYY-MM-DD` for the user). States only move forward.

## Instrument mapping

Orders arrive with the Upstox instrument key (`NSE_EQ|<ISIN>`, `NSE_FO|<exchange_token>`, ...).

| Broker | Equities | Derivatives | Not supported |
| --- | --- | --- | --- |
| Upstox | key as is | key as is | |
| Zerodha | `sym:<NSE/BSE>:<deployment symbol>` (Kite's list has no ISIN) | `tok:<NFO/BFO/MCX/CDS/BCD>:<exchange_token>` | |
| Groww | `isin:<NSE/BSE>_CASH:<ISIN>` | `tok:<NSE/BSE>_FNO:<exchange_token>` | MCX, currency |

An instrument missing from today's list is refused (409), never guessed.

## Zerodha (Kite Connect v3)

- Place: `POST https://api.kite.trade/orders/regular` (form), headers `X-Kite-Version: 3`, `Authorization: token api_key:access_token`.
- Fields: `tradingsymbol, exchange, transaction_type, order_type, quantity, product, validity, market_protection=-1 (always: every order is MARKET), disclosed_quantity? (equity), autoslice? (slice), tag`.
- Products: `D` → `CNC` (equity) / `NRML` (F&O), `I` → `MIS`, `MTF` → `MTF` (equity only). Validity `DAY`/`IOC` (no IOC on MCX).
- Status: `GET /orders/:id` (last history entry), order book `GET /orders`, funds `GET /user/margins/equity` → `available.live_balance`.
- Limits: 10 orders/s (hard sliding window), 400/min, 5,000/day.
- **Static IP:** since 1 Apr 2025 Kite accepts order calls only from the static IP registered on the API key. Register the cluster's NAT gateway EIP (ap-south-1) on every user's Kite Connect app.
- Login: the Brokers page calls `GET /api/brokers/:id/kite/login-url` (one-time `state` nonce, 10 min). Kite redirects to `GET /backtestapp/api/brokers/kite/callback?request_token=…&state=…`, which exchanges the token at `POST /session/token` with `checksum = sha256(api_key + request_token + api_secret)` and writes `broker_session:zerodha:<userId>`. Register that callback as the app's redirect URL. Sessions end at 06:00 IST; users log in once per trading day.

## Groww (Trade API v1)

- Place: `POST https://api.groww.in/v1/order/create` (JSON), headers `Authorization: Bearer <token>`, `X-API-VERSION: 1.0`.
- Body: `trading_symbol, quantity, validity (DAY only), exchange, segment (CASH/FNO), product (CNC/MIS/NRML), order_type (MARKET), transaction_type, order_reference_id`. No MTF.
- A duplicate `order_reference_id` (GA007) means Groww already holds our order: treated as an unknown outcome and adopted by reference.
- Status: `GET /order/detail/{id}?segment=`, by reference `GET /order/status/reference/{ref}?segment=`, list `GET /order/list?segment=&page=&page_size=100`, funds `GET /margins/detail/user` → `clear_cash`.
- Limits: 10 orders/s, 250/min.
- Login: `POST /api/brokers/:id/groww/connect` buys a token at `POST /v1/token/api/access` with `{key_type: 'totp', totp}` (from the saved `totp_secret`, or a code typed in) or `{key_type: 'approval', checksum: sha256(api_secret + timestamp), timestamp}`. With a `totp_secret`, BackTestApp renews every Groww session between 07:30 and 09:15 IST. Tokens end at 06:00 IST.

## Upstox

Unchanged payload (`upstox_place_order_v3.md`); the token still comes from the Upstox OAuth flow. Reads: `GET /v2/order/details`, `GET /v2/order/retrieve-all`, funds via the FundsAndMargin service.

## Connecting a broker (Brokers page)

**Connect a broker** opens a four-step wizard: pick Upstox, Zerodha or Groww (only those an admin enabled under API Gateways), follow the console steps with a copyable redirect URL and static IP, paste the keys (checked as you type), then log in and run **Test connection**. "Custom setup" keeps the old key/value form.

| Endpoint (BackTestApp, JWT) | What |
| --- | --- |
| `GET /api/brokers/setup-info` | fields, console link, redirect path per broker, and `BROKER_STATIC_IPS` |
| `GET /api/brokers/status` | the user's brokers with today's session: `valid`, `expiring`, `expired`, `missing`, `unknown`; `needs_login` when a LIVE account trades through it and the session is missing or expired |
| `POST /api/brokers/:id/test` | funds call with today's session (Kite `/user/margins/equity`, Groww `/margins/detail/user`, Upstox `get-funds-and-margin`); places no order; returns available cash |

The app shows a banner on every screen when `needs_login` is true, with a button to the Brokers page.

**After a broker login** the browser returns to the UI with `?broker=<id>&broker_login=connected|failed&reason=` (Upstox from UpstoxLogin at `/logedin`, Kite from `/backtestapp/api/brokers/kite/callback`). The default return is `/backtest-ui/` (override with `BROKER_LOGIN_RETURN_URL`); it must not be `/`, because nginx answers `/` with a 301 that drops the query. A login tab opened from the Brokers page (Upstox) posts the result to the tab that opened it and closes; otherwise (Kite logs in within the same tab) the app opens on the Brokers page and shows the result.

**Secrets never reach the browser.** Broker responses blank every secret field and the access token, and list saved secrets in `secrets_set` (plus `connected`, `token_status`, and for Zerodha/Groww `session`). A blank secret on update keeps the stored value. Zerodha and Groww secrets (`api_secret`, Groww `api_key`, `totp_secret`) are AES-256-GCM encrypted at rest with `BROKER_CREDENTIALS_KEY` (32 bytes, base64 or hex; stored as `enc:v1:...`). Without the key they are stored plain and a warning is logged. Upstox secrets stay plain because UpstoxLogin reads them from Mongo. Losing or changing the key means users re-enter their keys.

Set `BROKER_STATIC_IPS` (configmap `common-env`) to the NAT gateway EIP and `BROKER_CREDENTIALS_KEY` (secret `moneymaker-secrets`, e.g. `openssl rand -base64 32`) before going live; both are optional in the manifest.

## Still to verify with live accounts

- Groww: which margin field is "available cash" (`clear_cash` assumed) and the token response field (`token` assumed; `access_token` and `payload.token` also accepted).
- Upstox: order-book response shape (bare array and `data[]` both accepted).
- Kite: whether `GET /instruments` needs auth headers from the cluster (sent without a token today).
- Broker websocket order streams would cut fill latency below the tracker's 1 s poll; not built yet.
