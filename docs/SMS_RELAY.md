# SMS relay API

The websites (ggnHome, Shine One Estate, …) do not talk to the phones. They hand each SMS to this server, and the
SMS Service phones send it from their SIM. Everything goes through Stashr.

```
ggnHome / Shine One  ──POST /api/sms-relay/send──▶  Stashr  ◀──GET /api/sms-gateway/next?wait=25──  SMS Service phone
```

## Setup (once)

On the Stashr server (Render service `we-three-api`) set **`SMS_RELAY_KEYS`**:

```
SMS_RELAY_KEYS=ggnhome=<long random string>,shine=<another long random string>
```

Each website keeps only **its own** key. A key is a name plus a secret: the name says which website a message came from
and decides which phones may send it (a phone set to "GGN Home only" never sends Shine One messages, and the other way
round). Unset in production = the relay refuses everyone.

## Endpoints

All requests carry `Authorization: Bearer <that website's key>`.

### `POST /api/sms-relay/send`

```json
{ "phoneNumber": "9876543210", "message": "Your code is 4321", "mode": "sms", "ttlSec": 240, "ref": "otp-123" }
```

| field | |
|---|---|
| `phoneNumber` | required, Indian mobile (10 digits, `+91`/`91`/`0` prefixes are fine) |
| `message` | required, up to 600 characters |
| `mode` | `"sms"` (default): the phone sends it. `"display"`: the phone only shows it as a notification (OTP preview) |
| `ttlSec` | 30–900, default 240: if no phone sends it in this time it is dropped (an OTP stops being useful) |
| `ref` | optional text of yours (up to 64 characters), kept with the message |

Answers `202 { "id", "status": "queued", "expiresAt" }`. `400` bad input, `401` bad key, `429` more than 120 requests a minute.

### `GET /api/sms-relay/:id`

`{ "id", "status", "delivery", "error", "sentAt", "createdAt" }`. `status` is `pending`, `sending`, `sent`, `failed` or
`expired`; `delivery` becomes `delivered` / `undelivered` when the carrier reports. A website can read only its own messages.

### `GET /api/sms-relay/health`

`{ "phones", "pending" }`: how many phones for this website were seen in the last 15 minutes, and how many of its
messages are waiting. Useful for a website that wants to fall back to something else when `phones` is 0.

## Behaviour

* Website messages are urgent: they go out at any hour and ignore the sending windows, the daily/hourly limits, Pause and
  the random gap (those are for the Shine One lead campaign only). The message text is erased as soon as it is sent.
* A message that fails on one phone is offered again (up to 3 tries in all) while it is still within `ttlSec`.
* The phone reads the queue with `GET /api/sms-gateway/next?wait=25` (long poll: the server answers the moment a message
  arrives, or with `204` after 25 seconds), and `GET /api/sms-gateway/status` tells it whether it should stay awake
  (`work`) or when to wake next (`wakeInSec`).

## Example (Node)

```js
await fetch(`${process.env.STASHR_SMS_URL}/api/sms-relay/send`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.STASHR_SMS_KEY}` },
  body: JSON.stringify({ phoneNumber, message, ttlSec: 240 }),
});
```
