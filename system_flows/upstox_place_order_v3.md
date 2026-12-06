# Upstox Place Order V3: Payload Reference

This is the body `placeorder` sends to Upstox when a LIVE deployment places an order.
The code that builds it is `buildUpstoxOrder()` in
`MicroServices/Orders/placeOrders/brokers/upstox.js`. Keep the two in step: if Upstox adds or
changes a field, update the table below and the allowlist in that function together.

- **Source:** [Upstox Place Order V3](https://upstox.com/developer/api-documentation/v3/place-order)
- **Last checked:** 2026-11-28

## Endpoint

```
POST https://api-hft.upstox.com/v3/order/place
Content-Type: application/json
Accept: application/json
Authorization: Bearer <access_token>
```

- There are no query parameters.
- `X-Algo-Name` is an optional header. Upstox says it is "only required if you have an exchange-approved algo strategy". We don't send it.
- V2 (`/v2/order/place`) is deprecated. It has the same fields except `slice`, and returns a single `order_id`.

## Request body

| Field | Required | Type | Allowed values / rule | What `placeorder` sends |
|---|---|---|---|---|
| `quantity` | Yes | int32 | Units for equity and F&O; lots for commodity | Positive integer, otherwise 400 |
| `product` | Yes | string | `I`, `D`, `MTF` | Uppercased and validated |
| `validity` | Yes | string | `DAY`, `IOC` | Uppercased and validated |
| `price` | Yes | float | Order price | Always `0`: only `MARKET` orders are supported for now |
| `instrument_token` | Yes | string | Instrument key, e.g. `NSE_FO\|43919` | Trimmed and must not be empty |
| `order_type` | Yes | string | `MARKET`, `LIMIT`, `SL`, `SL-M` | Only `MARKET` is sent; placeorder refuses the others with 400 |
| `transaction_type` | Yes | string | `BUY`, `SELL` | Uppercased and validated |
| `disclosed_quantity` | Yes | int32 | Quantity shown in market depth | Integer from 0 to `quantity` (default 0) |
| `trigger_price` | Yes | float | Stop-loss trigger | Always `0` (MARKET only) |
| `is_amo` | No | boolean | After-market order flag. Upstox ignores it and infers it from the market session. | `true` only for `true` / `"true"` |
| `slice` | No | boolean | Auto-split above the freeze quantity (default `false`) | `true` only for `true` / `"true"` |
| `tag` | No | string | Free text; retrievable via Order History. No documented length limit. | The broker reference: 16 base32 characters derived from `client_order_id` (`brokerRef.js`), so an order whose outcome is unknown can be found in Order History |
| `market_protection` | No | int32 | `-1` auto (default), `1`–`25` percent, `0` none. With `0`, Upstox rejects MARKET orders. | **Not sent**, so Upstox applies `-1` |

**Never sent:** `strategy_details`, `client_order_id`, `ltp`, `Symbol_Name`, latency data, or any other internal field.

## Response (200)

```json
{
  "status": "success",
  "data": { "order_ids": ["1644490272000", "1644490272001"] },
  "metadata": { "latency": 30 }
}
```

- `data.order_ids` is an array with one id per slice.
- `placeorder` keeps `data.order_ids` on the order record; the order tracker books the fills on the ledger trade as `broker_order_ids`, with `broker` and `broker_ref` (see `broker_adapters.md`).
- Outcomes (`placeOrderResult` in `brokers/common.js`): `status: "success"` = accepted; any 4XX = rejected (nothing placed); connection refused or DNS failure = not sent; a timeout (`BROKER_ORDER_TIMEOUT_MS`, default 3000), a reset, a 5XX or an unreadable body = **unknown**: the order may exist and is never resent.
- Upstox doesn't document an error body shape for 4XX responses.

## Things Upstox does not provide

- **No idempotency key.** Upstox has no client order id or dedup header, so a retried request places a second order. placeorder therefore calls Upstox at most once per `client_order_id`: the first request claims `live_order:<client_order_id>` in Redis (`liveOrderGate.js`); a resend gets the recorded result (accepted) or a 409 (in flight or unknown). The claim is released only when Upstox certainly holds no order (rejected, not sent, token missing). Error responses carry `X-Order-Retry-Safe: true|false`, and strategies resend only on `true`.
- The docs don't say whether Upstox rejects unknown body fields. We avoid the question by sending only the fields above.
