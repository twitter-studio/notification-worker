# DM notification preview setup API

Tweetbox uses this API when `GET /v1/pairing` reports `version` 4 or later and `dm_preview_setup` is `true`. All endpoints require POST, JSON, and `Authorization: Bearer <connected device's management key>`. Responses always include `Cache-Control: no-store`. Keep these requests off the operator's API.

| Path                            | Request body                                                                                                                                               | Success response                                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `/v1/pairing/dm-preview/start`  | `route_id` (UUID), `request_id` (UUID), and `app_state` (22–128 random Base64URL characters). Add `use_connect_login` (`true`) to reuse the pairing login. | 201 `{"url":"https://<this-worker>/dm-preview?state=<opaque-value>"}` or 201 `{"authorized":true}` with `use_connect_login` |
| `/v1/pairing/dm-preview/finish` | The first three fields above plus `key` (Base64 of a 32-byte ephemeral key generated on the device)                                                        | 200 `application/octet-stream` containing a 12-byte nonce, AES-GCM ciphertext, and a 16-byte tag                            |
| `/v1/pairing/dm-preview/cancel` | The first three fields                                                                                                                                     | 204                                                                                                                         |

Limit the JSON body to 1 KiB. Never send a PIN or recovered private key. Use the same `request_id` and `app_state` throughout. Before opening a URL returned by the Worker, check that its HTTPS origin matches the original Worker and its path is `/dm-preview`.

The app opens the URL in ASWebAuthenticationSession. Since 2026-11-12 the Worker redirects directly to Twitter's consent screen without an intermediate confirmation page. It verifies PKCE and the browser cookie and retains Twitter's authorization code only briefly. The callback is `tweetbox-worker://dm-preview?state=<app_state>`. On failure, the callback also includes `error=denied`. If the pre-authentication rate limit (`CONNECT_LIMITER`) is reached when opening `/dm-preview` or handling the callback, the Worker returns `error=rate_limited`. A denial from X returns `error=denied`. The app asks the user to wait. The Worker makes no writes while rate-limited, so the request expires in 10 minutes or is replaced by the next `/start` for the same route. If the Worker cannot identify the request or the browser differs from the one that started sign-in, it displays a plain-text page asking the user to wait (429, #84). Check the callback scheme, host, state, and duplicate parameters before calling `/finish`. Never include the ephemeral key or ciphertext in the custom URL.

## Reuse the pairing login (2026-11-12)

A Worker advertising `dm_preview_login: true` lets the app reuse the initial X sign-in for DM preview setup. This saves the user a second sign-in (ADR-0009, change of 2026-11-12).

1. The app adds `dm_preview=1` to the pairing `/connect` URL and `X-Tweetbox-Management-Key: <management-key>` to the first request that opens the browser, using the additional headers in ASWebAuthenticationSession. The Worker accepts this option only when DMs are selected. Otherwise, it returns `error=invalid_request`. If the key in the header does not hash to `management_hash`, pairing continues without retaining the grant. A link constructed by someone else cannot add this header (ADR-0008).
2. After completing the connection flow and issuing a code, the Worker retains the login's read token for just 20 seconds, bound to the management key, account owner, and issued code. It keeps the token only in Durable Object memory and never writes it to storage. An alarm also clears expired entries. A connection with DMs selected includes the preview setup scopes (`tweet.read`, `users.read`, `dm.read`). The Worker discards grants missing these scopes.
3. After pairing, the app calls `/start` with `"use_connect_login": true`. If the grant matches the management key and account owner and the route was paired with the code issued by that login, the Worker transfers the grant to this request and returns `201 {"authorized":true}`. A caller can supply the management key hash externally to `/connect`. Binding the route to the issued code prevents someone with a preexisting route under that key from using the owner's login grant. The app proceeds to `/finish` without opening a browser. Pairing already verified the user's identity, so `/finish` skips token exchange and identity lookup.
4. A missing grant returns 410. Possible causes include a missing header, expiry, replacement of the Durable Object instance, prior use, or pairing the route with a different login code. A management key without a route fails the earlier route check with 404. A `/start` that requests grant reuse does not consume the 30-second start interval on success or 410. The app can immediately fall back to browser sign-in by omitting `use_connect_login`. Reuse still requires X sign-in and remains subject to the per-IP limit (`CONNECT_LIMITER`). `/cancel` discards the transferred grant. If it expires before `/finish`, that call returns 410 and the app falls back to browser sign-in.

Subsequent reconfiguration still uses browser sign-in.

## Expiration and limits

Setup requests expire in 10 minutes. Call `/finish` within 20 seconds of receiving the authorization code. Requests are single-use. Disconnecting mid-flow invalidates them. Allow at least 30 seconds between starts on the same device, except for `/start` requests that reuse the pairing login. The existing `CONNECT_LIMITER` also applies to pre-authentication endpoints.

| HTTP status | Meaning                                               |
| ----------- | ----------------------------------------------------- |
| 400 / 422   | Invalid request                                       |
| 401         | Invalid management key format                         |
| 403         | Read authorization or identity check failed           |
| 404         | Unsupported or disconnected                           |
| 409         | Another operation is in progress for the same account |
| 410         | Expired, cancelled, or reused                         |
| 413         | Size limit exceeded                                   |
| 429         | Rate limit exceeded                                   |
| 503         | Upstream failure                                      |

The app guides the user to repeat setup or update the Worker without displaying sensitive data.

The Worker retrieves the owner's PIN recovery configuration, public signing keys, and encrypted key changes for the 20 most recent one-to-one conversations. It never persists the preview setup access token or fetched results. The pairing login access token stays in memory for just 20 seconds. The user's Worker stores the refresh token for webhook authorization renewal in its Durable Object. After token exchange, verify the owner before fetching data. Bind the ciphertext to Tweetbox's existing `twitter-studio/x-chat-setup/v1` additional authenticated data (account owner, destination UUID, and request UUID).

The device recovers the private key with the PIN and checks it against the public key. It then sets only the target route's preview key. Setup leaves notification types and subscriptions unchanged. To prepare DM subscriptions, select DMs when connecting to the Worker. Group conversations and automatic tracking of new conversations and key changes are out of scope. Repeat setup for new conversations.

See X's [conversation list](https://docs.x.com/x-api/chat/get-chat-conversations), [public keys](https://docs.x.com/x-api/chat/get-user-public-keys), and [conversation events](https://docs.x.com/x-api/chat/get-chat-conversation-events) documentation and [design ADR-0009](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0009-dm-preview-api-setup.md).

Read up to five pages of conversations, counting empty pages. Limit outbound requests to 50, including the identity check. Prepare up to 20 recent conversations from the results. The setup API never creates or deletes X subscriptions, so interruptions and PIN cancellation leave no new subscription behind.

Determine the other participant from `participant_ids` in the conversation list, whether or not it includes the owner, or from a conversation ID of the form `<user-id>-<user-id>`. Skip conversations when the paired ID omits the owner, the conversation is a group (ID starts with `g` or `type` differs from `direct`), the two sources disagree, a present field is unreadable, or the conversation ID falls outside the documented forms (numeric, `A-B`, or starting with `g`). Use only the first 20 rows of each page.

Validate each of the owner's key records using the four signing fields and discard malformed records. For recovery, select the latest version with `juicebox_config`. If a record newer than that version is unreadable, return 503 rather than preparing with a stale key. Count readable newer versions without `juicebox_config` and continue. X's documentation does not say whether every version contains it, and the CLI tested on a real account in #413 used the same selection rule. Validate peer keys using only the four signing fields.

Handle responses containing `errors` as partial failures for conversation lists and peer public keys only when `data` is nonempty. For conversation events, require nonempty `data` or `meta.conversation_key_events`. Count partial failures by stage and problem type. Stop on errors for the owner's public keys because a missing record could be a newer version. Treat a non-array `errors` field as a format failure and stop.

Skip affected conversations and use the available results if any of the following occurs.

- A conversation list page after the first is unreadable.
- Events or peer public keys for a conversation cannot be read, including a non-200 response, mid-body disconnect, or timeout.
- The 40-second deadline or outbound request limit is reached.
- The signing key count exceeds the app's limit of 100.
- The setup material exceeds the app's limit of 131,044 bytes.

Use only Base64 key change events within the app's limit of 16,384 bytes per event. Return 503 if no key changes are available (#71).

After identity verification and once the response is determined, write one `{"event":"dm_preview_setup"}` log entry for `/finish`. Classify failures outside material collection, such as calls to the Durable Object or encryption, as `unexpected`. Record the `outcome` as `prepared` (200), `failed` (503), `route_gone` (410), or `too_large` (413). For failures, record the stage (`own_keys`, `no_recovery_key`, `conversations`, `conversation_events`, `peer_keys`, `no_key_changes`, `deadline`, `budget`, or `unexpected`) and the stage active when a deadline or limit was reached (`during`). Include HTTP status, X problem type, exception name, names and types of malformed fields, counts by reason for skipped conversations or records (`skipped`), and partial failure counts (`partial`). Never log values, user IDs, conversation IDs, tokens, or message bodies.
