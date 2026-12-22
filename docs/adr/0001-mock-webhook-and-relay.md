# ADR-0001 — Mock webhook and delivery to the relay API

Status: Accepted / 2026-11-04

## Context

Section 6 of the v1.1 design in notification-docs calls for a Worker users deploy in their own Cloudflare accounts. X integration (X-001) must wait for the decision on X's terms (LEGAL-001). Until then, accept mock events, normalize them, and forward them to the operator's relay API (`POST /v1/notifications` in notification-service, ADR-0009).

## Decision

### Endpoints

- `GET /health` returns only `{"status":"ok"}`. Never expose the version, configuration, or presence of secrets.
- `POST /webhooks/mock` accepts mock events only if `ENABLE_MOCK_EVENTS` is `"true"`. Otherwise, return 404 for every method to hide the endpoint's existence.
- Disable per-version URLs (`preview_urls`) so a version with the mock endpoint enabled does not remain accessible through its own URL.
- `POST /webhooks/x` returns 404 unless `ENABLE_X_ACTIVITY` is `"true"` (default `"false"`). ADR-0002 added ingestion and queue handling for X-001.
- Skip Hono. With so few endpoints, small handlers suffice as specified in section 6.

### Mock webhook signature

- As with X webhooks, verify the signature and timestamp before parsing the raw body.
- Use `X-Mock-Signature: sha256=<hex>`. Compute HMAC-SHA256 over `<X-Mock-Timestamp value>.<raw body>` with `MOCK_WEBHOOK_SECRET` (at least 32 characters).
- `X-Mock-Timestamp` is in Unix seconds. To prevent replay of old signatures, reject requests more than five minutes from receipt time in either direction. Accept repeated requests within five minutes. The relay API deduplicates events.
- Return 401 for a missing or incorrect signature and 500 for a missing or short key (configuration error). Check `RELAY_URL` and `RELAY_TOKEN` only after signature verification so unsigned requests cannot trigger configuration error logs.
- Limit bodies to 16 KiB. Return 413 for larger bodies.

### Mock event format and normalization

- Use `{"events":[{"id":"test-1","kind":"mention","route_id":"12345678-1234-4234-8234-123456789abc","post_id":"42","created_at":"2026-11-04T09:00:00+09:00"}]}` for testing. See [ADR-0002](0002-x-activity-webhook.md) for X events.
  - `id` contains 1 to 100 characters matching `[A-Za-z0-9._:-]`. `kind` comes from the relay allowlist (`mention`, `reply`, `quote`, `retweet`, `like`, `follow`). `post_id` contains at most 19 decimal digits. `created_at` uses RFC 3339 with a time zone offset.
  - Each event requires a `route_id` UUID identifying the account on the destination device. The relay credential selects the destination device.
  - Accept up to 20 events per request. Reject the entire request with 422 for a missing or invalid UUID or any extra keys.
- Convert each event into the relay format.
  - Set `event_id` to `mock:<id>` to avoid collisions with X event IDs.
  - Forward each signed `route_id` in lowercase, including for follows.
  - Set `occurred_at` to the event time in UTC with a trailing Z.
- Count and return the following cases without forwarding them.
  - Events older than one day. The relay API keeps acceptance records for seven days and rejects older events. The sender must finish delivery within one day.
  - Events more than five minutes in the future.
  - Events whose type conflicts with `post_id` (a `follow` with `post_id` or any other type missing `post_id`).

### Delivery to the relay API

- Send only to `/v1/notifications` at the configured `RELAY_URL`, an HTTPS origin without a path, query, or credentials. Requests cannot override it. Use the secret `RELAY_TOKEN` only for mock delivery. It must have the `tsr_` prefix. On malformed configuration, return 500 and log only the setting's name, never its value.
  - Do not pin the host yet. The “validated operator API host” requirement in section 6 does not currently include a host allowlist. The operator's API URL remains undecided pending owner approval for deployment. Tell users in the README to copy the URL shown in the app and warn that a different URL receives the credential. Once the URL is known, consider making it the example configuration's default.
- Disable redirect following (`redirect: "manual"`) to prevent misconfiguration from sending events elsewhere. Redirects, 404, or 405 indicate a destination other than the relay. Stop sending and log an error.
- Allow 70 seconds per attempt. This exceeds the relay's 60-second device delivery timeout. Timing out first could produce a 409 on retry.
- Send one event at a time and apply the response rules from notification-service ADR-0009.
  - 202 means newly accepted (`accepted`) or previously accepted (`duplicate`).
  - For 409, 429, any 5xx, any 2xx other than 202, or connection failure, wait and retry for a `Retry-After` of up to five seconds, with at most three attempts per event. For a longer delay or after three failed attempts, stop and return 503 to the webhook sender with the relay's requested `Retry-After`. Shortening it would prompt premature retries. The relay deduplicates events already delivered.
  - 401 and 403 indicate unusable credentials. Skip remaining events, stop, and log an error. The user must rotate `RELAY_TOKEN`. Events in the interim will not arrive.
  - A redirect, 404, or 405 indicates an incorrect `RELAY_URL`. Skip remaining events, stop, and log an error.
  - For other 4xx responses (e.g. 413, 415, or 422), skip retries for that event and proceed to the next.
  - Count remaining events as unsent when stopping. Further attempts would receive the same response or consume the relay's rate limit and the D1 quota shared by all accounts.
  - Allow up to 45 outbound calls per request including retries, below the Workers Free plan's limit of 50. At the limit, skip remaining events and return 503.
  - Cap the returned `Retry-After` at one day because the Worker skips events older than one day.
- Discard relay API error bodies without reading them. Log only response counts. Keep credentials, keys, and event contents out of logs.

### Deferred to X-001

The relay relies on senders to make `event_id` unpredictable (notification-service ADR-0009). Mock scripts supply unpredictable UUIDs, though the input format permits any valid `id`. For X events, derive `event_id` from an HMAC of the X ID using a secret held only by the Worker. This prevents someone with a leaked relay credential from preemptively submitting a likely `event_id` to suppress a legitimate notification as a duplicate.

## Alternatives considered

- **Hono** would add a dependency for just three endpoints with no middleware requirements.
- **Unsigned mock endpoint** would let anyone trigger notifications on the user's device.
- **Queue-based retries** require checking costs and free quotas. For now, the Worker handles short delays internally and leaves longer retries to the webhook sender. X-001 later adopted a queue for the 10-second response requirement (ADR-0002). That decision applies only to the X endpoint.

## Consequences

- X-001 will add X signature verification, CRC checks, and X event normalization to `POST /webhooks/x`. Delivery to the relay API will reuse this flow.
- Under IOS-001 in tweetbox, the app's settings screen displays the relay credential once. Users then configure their Worker according to this repository's README.
