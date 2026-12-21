# ADR-0002 — XAA ingestion, recipient-specific normalization, and a durable queue

Status: Accepted / 2026-11-04. See [notification-docs ADR-0002](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0002-x-integration-eligibility.md) for the terms assessment.

## Context

The owner closed LEGAL-001 by deciding to proceed without contacting X. This decision does not establish individual permission from X. The initial implementation covers only mentions and direct replies addressed to the account owner. Live API access, subscriptions, charges, deployment, activation, and publication require separate approval.

XAA signatures and CRC differ from the mock webhook's custom format. X requires a response within 10 seconds. Relay API delivery can take 60 seconds and the existing client waits up to 70 seconds. Delivery must run outside the HTTP request handler.

## Decision

- Handle CRC at `GET /webhooks/x` and a single XAA event at `POST /webhooks/x`. Enable only when `ENABLE_X_ACTIVITY` is exactly `"true"`. It defaults to false. When disabled, return 404 for every method.
- Verify only the official OAuth 2.0 client secret header using HMAC-SHA256 with `X_OAUTH2_CLIENT_SECRET`. Never fall back to a legacy header or bearer token. Use WebCrypto to verify the canonical Base64 MAC over the raw body before decoding UTF-8 and parsing JSON. Limit bodies to 16 KiB. For CRC, accept one nonempty `crc_token` up to 1,024 characters and return the HMAC with no-store. Restrict tokens to ASCII alphanumeric characters and `_+/=-`, excluding JSON structural characters and whitespace. CRC uses the same key and HMAC format, so this restriction prevents issuing a POST signature for arbitrary JSON through CRC. The official documentation leaves the character set unspecified. This is a service restriction, and compatibility with actual X challenges requires live verification. Require at least 32 characters for the secret.
- Initially forward only events whose `data.event_type` is `post.mention.create` or `post.reply.create`. Require the configured `X_USER_ID` to match `data.filter.user_id`, the author to differ from the owner, and the mention recipient or reply's `in_reply_to_user_id` to match the owner. Return 422 for missing required fields. For unknown types, events addressed elsewhere, or self-authored events, only count them and return 200.
- Handle the [legacy Account Activity API replay completion message](https://docs.x.com/x-api/account-activity/quickstart#job-completed-messages) separately from post events. Return HTTP 200 for a signed message containing only `replay_job_status` with status `Complete` or `Incomplete`. Record only the status and skip the queue. [#35](https://github.com/twitter-studio/notification-worker/issues/35) tracks whether generic webhook replay sends the same format.
- Configure additional notification types per destination. Limit signed events to the account owner. For likes and follows, verify the recipient in the payload as well. Recheck current settings on queue retries. Preserve existing deduplication for mentions and direct replies. For additional types, deduplicate per account using the event type and original event identifier.
- For [follow events](https://docs.x.com/x-api/activity/event-payloads#follow-events), send a valid `username` from `payload.source.data` as `follower_username` regardless of account visibility. When previews are enabled, supplement it with `includes.users` entries for the same ID. For matching @usernames, validate the display name (`follower_name`) and image URL (`follower_image`) using the post notification rules before passing them to the queue and relay. Omit profile information without a username. If any record with that ID has `withheld`, send only the username. If `includes.users` is missing, use the follower data. If the array is malformed or has more than 100 entries, restrictions cannot be checked, so send only the username. Recheck preview settings at queue delivery and strip the name and image when disabled. Make no additional follow lookups ([#121](https://github.com/twitter-studio/notification-worker/issues/121)).
- For older relays, if a follow request with a username returns 422, omit the display name and image and retry. On another 422, omit the username too. Reuse the event ID for each form. If no extra fields remain, discard on 422 as usual ([relay ADR-0009](https://github.com/twitter-studio/notification-service/blob/main/docs/adr/0009-relay-notifications.md)).
- Require a device account route for DMs. Use generic notifications for regular DM and X Chat messages. Keep message text, ciphertext, and conversation tokens out of the queue and relay. When the user opens a notification, show the recipient's inbox on that device.
- Use the signed `data.created_at` timestamp. Skip events older than one day or more than five minutes in the future. Do not require X to provide a custom signed timestamp header.
- Use `x2_…` with a canonical Base64URL-encoded HMAC under an independent `X_EVENT_ID_SECRET` as the deduplication ID. Bind the purpose, owner, and tweet ID. Exclude event type, delivery UUID, and time. The original `x1_` included the type and caused two notifications for the same post. [ADR-0004](0004-post-notification-dedup.md) changed the format. Keep the same ID when a post creation event is redelivered. The sender retries for one day, within the relay's seven-day per-account deduplication window. Keep the two secrets separate so signing key rotation cannot change deduplication IDs.
- Store the minimal authenticated event and any available public post preview in the user's `notification-x-events` queue. Keep full post text, numeric X user IDs, X credentials, and raw webhooks out of the queue and the operator's systems. Bind a purpose-specific hash of the owner, destination, and relay credential to the job to prevent credential mix-ups. Never log the value.
- Acknowledge an event with HTTP 200 only after a successful queue write. Return 503 if the write fails or takes more than eight seconds. Reuse the same ID for deduplication in case the write completes after timeout. Never fetch from the relay or sleep in the HTTP handler.
- Set queue batch size and concurrency to one. Acknowledge on relay `accepted` or `duplicate`. Honor Retry-After without shortening it up to a one-day cap. Retry configuration errors such as a wrong destination or failed connection. Discard a rejected credential (401) immediately. We originally retried authentication failures, then aligned with the relay contract on 2026-11-09 ([notification-service ADR-0007](https://github.com/twitter-studio/notification-service/blob/main/docs/adr/0007-relay-credentials.md), [ADR-0009](https://github.com/twitter-studio/notification-service/blob/main/docs/adr/0009-relay-notifications.md), #48). Continue retrying 403 because the relay does not return it and Cloudflare edge protection can return it temporarily. Discard other non-retryable 4xx responses (413, 415, 422, etc.), except 409, 429, and the exceptions above. Retry all 5xx and 2xx other than 202 as `retry_later` (2026-11-10, #55). Discard after at most six attempts and log only a predefined reason. Acknowledge and stop on disabled processing, malformed jobs, or expiry. If the owner ID, relay credential, or destination changed, discard the job to prevent cross-account delivery.
- Set queue retention to one day at deployment. The Free plan fixes retention at one day. Enforce the event age limit in the consumer as well. Record discards on expiry and retry exhaustion without a DLQ. This design does not guarantee lossless delivery.
- Set `global_fetch_strictly_public` on global `fetch` to the relay so it follows the public Internet path. Even for Workers in the same account, requests go through the Worker mapped to the URL and Cloudflare's security settings. Continue using `RELAY_URL` and disable redirects. Keep the operator and user free to run separate accounts without a service binding to the operator's Worker.
- Regenerate types with Wrangler. Verification of this implementation excludes queue creation, secret issuance, and actual deployment.

## Alternatives considered

- **Complete relay delivery in the request handler.** The relay's maximum wait exceeds the 10-second response requirement.
- **Return HTTP 200 using only `waitUntil`.** Failures after the response lack durable retries.
- **In-memory deduplication.** State is lost on restart and unavailable across isolates.
- **Use the tweet ID directly as the event ID.** This fails the protection against preemptive duplicate submissions in ADR-0001.
- **Deduplicate solely on the delivery UUID.** The same creation event needs deduplication even when its delivery ID changes.
- **Support older AAA or legacy signatures.** The scope here is XAA with OAuth 2.0.

## Consequences and outstanding live checks

Mock webhook behavior and retries remain unchanged. XAA needs one queue in the user's account. Before a live connection, check the account, X app, owner ID, OAuth consent, spending limit, monitoring, and deletion procedures. Provisioning the queue and secrets and enabling the flag require separate approval. Signature tests used synthetic keys. Delivery from X and live responses within 10 seconds remain unverified.

## Official references reviewed on 2026-11-04

- [XAA envelope and mention/reply payloads](https://docs.x.com/x-api/activity/event-payloads)
- [XAA OAuth authorization](https://docs.x.com/x-api/activity/introduction#event-privacy-and-authentication)
- [Webhook response requirements and signatures](https://docs.x.com/x-api/webhooks/introduction)
- [CRC and signing procedures](https://docs.x.com/x-api/webhooks/quickstart)
- [Cloudflare Queues configuration](https://developers.cloudflare.com/queues/configuration/configure-queues/)
- [Queue acknowledgments and retries](https://developers.cloudflare.com/queues/configuration/javascript-apis/)
- [Queue retention and delay limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Fetch between Workers](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
- [Public routing for global fetch](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)

## Destinations per account and device

At the owner's request for multiple accounts and devices, support the optional `X_RELAY_ROUTES` secret for regular delivery. Select only destinations configured for the signed recipient and create an independent queue message per device. See [Migrate legacy settings](../../ops/production-setup.md#migrate-legacy-settings) for destination configuration.

The destination ID is a UUID tied to an account on a device. Add only that ID to the relay event. Keep the recipient's X ID and relay credential out of queue messages and event bodies. Include the destination ID in the queue binding check to stop old messages reaching another device after a destination changes or is removed. If queue writes succeed on some devices and fail on others, use webhook redelivery and deduplicate per device with the same event ID.

Without multi-destination configuration, retain the old single-destination and queue format. We removed the time-limited public trial configuration (`PUBLIC_RELAY_TRIAL_*`) on 2026-11-12 because its workflow had been retired (#82).

For a legacy message, attach the destination ID and proceed if exactly one remaining destination matches the owner, URL, and credential. This preserves pending notifications across configuration changes. Before rolling back to an older Worker, unsubscribe, process all new-format messages, and drain the queue.
