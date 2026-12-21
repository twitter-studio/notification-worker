# notification-worker

Deploy this Worker template to your own Cloudflare account. The Worker normalizes incoming events and uses your relay credential to send them to the operator's notification relay API (notification-service). The relay delivers notifications to Tweetbox.

- The operator never collects your X API credentials. The X Activity API (XAA) integration supports mentions, direct replies, retweets, quote tweets, likes, new followers, and incoming DMs. It is off by default (`ENABLE_X_ACTIVITY=false`). See [Choose notification types](ops/production-setup.md#choose-notification-types).
- You can send mock events to `POST /webhooks/mock` for testing.
- See [ADR-0001](docs/adr/0001-mock-webhook-and-relay.md) for the protocol and [AGENTS.md](AGENTS.md) for development guidelines.

## Endpoints

| Endpoint                                  | Behavior                                                                                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                             | Returns `{"status":"ok"}` without exposing configuration.                                                                                                                         |
| `POST /webhooks/mock`                     | Accepts signed mock events and forwards them to the relay API only when `ENABLE_MOCK_EVENTS="true"`.                                                                              |
| `GET /webhooks/x`                         | Handles X's challenge-response check (CRC). Returns 404 by default.                                                                                                               |
| `POST /webhooks/x`                        | Verifies the XAA signature and queues only enabled notifications for the account owner. Returns 404 by default.                                                                   |
| `GET /setup`, `POST /setup`               | Signs in with an allowed X account to [register and verify this Worker's webhook](ops/production-setup.md#set-up-a-webhook-with-setup). Returns 404 if X sign-in is unconfigured. |
| `GET /connect`                            | Starts X sign-in from Tweetbox to connect a device without an intermediate confirmation page. Returns 404 if X sign-in is unconfigured.                                           |
| `GET /oauth/callback`                     | Handles the X sign-in callback for `/setup` and `/connect`.                                                                                                                       |
| `GET /v1/pairing`, `POST /v1/pairing/...` | Checks the pairing protocol version and handles pairing and settings. Returns 404 if pairing is unconfigured.                                                                     |

## Prerequisites

- Your own Cloudflare account. Check Workers and Queues quotas during initial setup.
- An iPhone or iPad with Tweetbox notifications registered and device ownership verified.
- Your own X developer app if you want X notifications.
- [mise](https://mise.jdx.dev) and Node.js to generate the admin token and run the CLI for listing and forcibly disconnecting devices. Development also requires pnpm.

## Deployment

### Use the Deploy to Cloudflare button

**This template is for Tweetbox only. The old Tweetbot app cannot connect.**

- **First deployment** — [Register your device for notifications](ops/production-setup.md#1-register-for-notifications-in-the-app) in Tweetbox, then follow the steps below to deploy the Worker with the button.
- **Updating a Tweetbot Worker** — [Check the old connections and subscriptions](ops/production-setup.md#before-updating-a-tweetbot-worker) first. Wait until every account on every device has disconnected, all X subscriptions created by the old Worker have been deleted, and the queue is empty.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/twitter-studio/notification-worker)

The button copies this repository to your GitHub account. Cloudflare creates and deploys the Worker, queue, and Durable Object according to `wrangler.jsonc` (step 5 of [ADR-0008](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0008-app-driven-notification-setup.md)). To receive X notifications through Tweetbox, follow these steps.

1. Prepare your X developer app. Have the OAuth 2.0 client ID and client secret and the app-only bearer token ready.
2. Generate `PAIRING_ADMIN_TOKEN`. Set this admin token only on the Worker. Keep it out of Tweetbox. Save it in a password manager or similar secure store for the CLI that lists and disconnects devices. On macOS, you can copy the token to the clipboard without printing or logging it.

   ```sh
   node -e 'process.stdout.write("tpa_" + require("node:crypto").randomBytes(32).toString("base64url"))' | pbcopy
   ```

   Generate `X_EVENT_ID_SECRET` the same way with `randomBytes(32).toString("base64url")`, omitting the `tpa_` prefix. The clipboard may retain a history or sync across devices. Copy unrelated text after you paste each value into the deployment form.

3. Click the button. The form describes each field. Enter the values without quotation marks.
   - Select **Create private Git repository**. Cloudflare writes variable values from this form into `wrangler.jsonc` in your copy.
   - Set `ENABLE_X_ACTIVITY` to `true` and supply `X_OAUTH2_CLIENT_ID`, `ALLOWED_X_USER_IDS` (your numeric X user ID), and `RELAY_URL`. The default is the production relay, `https://notification-service-production.zunda-dev.workers.dev`. Notifications will fail if the URL differs from the relay where Tweetbox registered the device. For development builds, use that build's relay. **Any other URL receives your device's relay credential.** Variables are stored in plaintext. Never use them for secrets.
   - Enter the secrets `X_OAUTH2_CLIENT_SECRET`, `X_APP_BEARER_TOKEN`, `X_EVENT_ID_SECRET`, and `PAIRING_ADMIN_TOKEN`. The form requires every variable and secret it shows. Set optional values after deployment ([#59](https://github.com/twitter-studio/notification-worker/issues/59)). Use the dashboard or `wrangler secret put` for optional secrets (`MOCK_WEBHOOK_SECRET`, `X_PREVIEW_BEARER_TOKEN`, and `RELAY_TOKEN` for mock event development). They persist across deployments. Add the optional variable `X_WEBHOOK_ID` to `vars` in your copy of `wrangler.jsonc` and push the change.
   - Under **Select Queue**, choose **+ Create new** and use a name that no other Worker in your Cloudflare account uses. Selecting an existing queue shares it with another Worker.
   - Turn off **Enable Preview builds**. This configuration does not create per-version URLs, so it needs no preview builds.
4. After deployment, add `https://<worker-domain>/oauth/callback` to the callback URLs for your X developer app.
5. Open `https://<worker-domain>/setup` in a browser and sign in with X to [set up the webhook](ops/production-setup.md#set-up-a-webhook-with-setup).
6. [Connect each device and account](ops/production-setup.md#3-connect-each-device-and-account) in Tweetbox and verify that a test notification arrives.

The button workflow sets `ENABLE_X_ACTIVITY` to `true` from the start so you can use `/setup`. This is an exception to the instructions in [Before enabling XAA](#before-enabling-xaa). The Worker creates no X subscriptions until you have configured the webhook via `/setup` and connected from Tweetbox.

We verified the following when deploying a test Worker with this button on 2026-11-09.

- Cloudflare created the queue (both producer and consumer), Durable Object, rate limiting binding, and Cron Triggers as configured. Workers Builds installed the dependencies and built the project. We specified Node 26 in `.node-version`. We did not inspect the build logs or record the account's Workers plan.
- The deployment form rejected empty values for every variable and secret it displayed. For this reason, the button configuration omits optional values.
- The form wrote variables as literal strings (e.g. `"true"`) into `wrangler.jsonc` in the copied repository. It did not write secret values. After the copy, that file is the source of truth for variables. According to the Wrangler documentation, unless you set `keep_vars`, the next deployment overwrites dashboard variable changes with values from `wrangler.jsonc`. We did not test this.
- We signed in to X through `/setup` and retrieved the webhook list. The developer app was at its webhook limit, so registration failed and the limit page listed other webhook URLs and IDs. We have yet to verify successful registration of a new webhook and X's CRC check in this test.

Keep these points in mind when deploying.

- To target a branch in the button URL, use a branch name without slashes. In `tree/feat/x`, the button cannot distinguish a branch named `feat/x` from a branch and a directory.
- Dependabot also runs in the copy. A push or merge to `main` in the copied repository redeploys the Worker.
- If the deployment form says “GitHub authorization has expired”, [reinstall the Cloudflare Workers and Pages app on GitHub](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/).
- The endpoints under `/v1/pairing` also require `CONNECT_LIMITER`. A missing binding returns 503. Exceeding the per-source limit returns 429 with `Retry-After: 60`. Pairing endpoints share a limit of 10 requests per minute under a key separate from `/connect` and other endpoints. IPv6 addresses count by /64. Cloudflare enforces this approximate limit per location. It cannot guarantee a spending cap.
- Change the `namespace_id` of `CONNECT_LIMITER` if another Worker in the same Cloudflare account uses it.

### Deploy manually

If you followed older instructions and created a local, Git-ignored `wrangler.jsonc`, rename it to `wrangler.local.jsonc` **before pulling this version**. The repository now tracks `wrangler.jsonc` for the button. Pulling it can silently overwrite your local file. Pass `--config wrangler.local.jsonc` to subsequent `wrangler` commands.

For production notifications in Tweetbox, start with [initial setup](ops/production-setup.md). See the [operations guide](ops/setup.md) for key rotation and shutdown. `wrangler.example.jsonc` supports type generation, tests, and builds. It lacks the Durable Object for device pairing, so do not deploy an app-connected Worker with it.

## Test with mock events

Keep the key only in your uncommitted `.dev.vars` file. Do not print it or include it on a command line, even as `MOCK_WEBHOOK_SECRET=… node …`. Your shell history could retain it.

1. Generate the signing key and write it to `.dev.vars` without displaying it. The script replaces any existing entry and restricts read access to the owner.

   ```sh
   node scripts/new-mock-secret.mjs
   ```

2. Store the same key as a secret on your Worker. Read it as the sender script would and pass it through standard input.

   ```sh
   node --env-file=.dev.vars -e 'process.stdout.write(process.env.MOCK_WEBHOOK_SECRET ?? "")' | pnpm wrangler secret put MOCK_WEBHOOK_SECRET --config wrangler.local.jsonc
   ```

3. Set `ENABLE_MOCK_EVENTS` to `"true"` in `wrangler.local.jsonc` and redeploy.
4. Send a mock event. The script reads the key from `.dev.vars`.

   ```sh
   node --env-file=.dev.vars scripts/send-mock-event.mjs https://<worker-domain> mention
   ```

   Expect `200 {"counts":{"accepted":1}}`. A registered and verified device should receive the notification.
5. After testing, set `ENABLE_MOCK_EVENTS` back to `"false"`, redeploy, and delete the secret.

   ```sh
   pnpm wrangler secret delete MOCK_WEBHOOK_SECRET --config wrangler.local.jsonc
   ```

   Both `wrangler.jsonc` and `wrangler.example.jsonc` disable per-version URLs (`preview_urls`). This prevents a version with the mock endpoint enabled from remaining accessible at its own URL.

## Before enabling XAA

[ADR-0002](docs/adr/0002-x-activity-webhook.md) covers signature verification, account checks, retries, and discard rules. The owner resolved LEGAL-001. Obtain separate approval for live API access, billable operations, and deployment. See [QA-002](docs/verification/2026-11-05-qa002.md) for live connection results and [USER-003](docs/verification/2026-11-05-user-setup-cli.md) for connection and shutdown tests with the former helper CLI.

Prepare the following before enabling the integration.

- Store the OAuth 2.0 client secret from your own X developer app in `X_OAUTH2_CLIENT_SECRET` on your Worker. An API bearer token or user access token cannot substitute for it.
- Store an independent random value of at least 32 characters in `X_EVENT_ID_SECRET`. Never reuse the signing secret. Keep the event ID secret stable during normal signing key rotation. Keep it out of command arguments, chat, and logs.
- Allow X accounts through `ALLOWED_X_USER_IDS` and connect devices from Tweetbox. The app sends relay credentials, destination IDs, and DM preview keys to the Worker. No one needs to enter destination JSON or pairing codes manually.
- Create one queue named `notification-x-events` in your account with one-day retention. Match the producer and consumer queue names in the example configuration. If you only use the existing mock events, you can remove `queues` from your configuration.
- Specify the accounts, app, spending limit, queue monitoring, deletion steps, and authorization revocation process. Get approval before deploying or subscribing. The owner decided against contacting X for clarification.
- Set `ENABLE_X_NOTIFICATION_PREVIEW=true` to display the @username and post excerpt available from X for mentions, direct replies, quote tweets, retweets, and likes, regardless of account visibility. The Worker also sends the author's display name and avatar URL to the relay. The app's notification extension uses Communication Notifications to identify the sender (relay ADR-0009). Likes and retweets use the original tweet's text. If the webhook lacks required details, the Worker uses X User Lookup only when `X_PREVIEW_BEARER_TOKEN` is set. To also look up the original post, set `ENABLE_X_POST_PREVIEW_LOOKUP=true`. X may charge for lookups. The notification uses generic text if the Worker cannot verify the content. Deploy a compatible relay API first. The [X Activity API specification](https://docs.x.com/x-api/activity/event-payloads#post-events) currently excludes post events from protected accounts.
- Devices with DM text previews enabled also receive the sender's name, @username, and avatar URL. For regular DMs, the Worker uses the webhook's `users` data when available. For X Chat and regular DMs without that data, it performs one lookup per sender if the same preview setting and `X_PREVIEW_BEARER_TOKEN` are present. These results go only into the payload encrypted with the device's key. The relay API never receives them in plaintext. The recipient already knows their DM correspondent, so protected accounts are included. To fit the APNs limit, the Worker drops the key change information, avatar URL, name, and sender, in that order. If a conversation key changes after setup, notifications use generic text until you configure previews again ([#73](https://github.com/twitter-studio/notification-worker/issues/73), [#77](https://github.com/twitter-studio/notification-worker/issues/77)).
- Follow notifications display the follower's @username regardless of account visibility. With `ENABLE_X_NOTIFICATION_PREVIEW=true`, the Worker also sends the display name and profile image URL available from the [follow event](https://docs.x.com/x-api/activity/event-payloads#follow-events) to the relay. Visibility restrictions limit this to the @username. The Worker makes no additional X requests for follow notifications. See [Notification previews](ops/setup.md#notification-previews).
- Keep `ENABLE_X_ACTIVITY` set to `"false"` until preparation and verification are complete, then set it to `"true"`. Never log raw webhook bodies or signatures.

A 200 response with `queued` confirms storage only. Verify APNs acceptance and device display separately. A queue write failure returns 503. The consumer acknowledges a job after `accepted` or `duplicate`. It discards a job immediately if the relay rejects the credential (401). For other failures, it discards the job at the six-attempt limit or event expiry. Monitor discard reasons, authentication failures, and queue backlog. Verify live delivery and monitoring before release.

Changing the account owner's ID, destination, or relay credential causes previously stored jobs to be discarded as `relay_changed`. This prevents delivery of older jobs to a different notification account. For a planned rotation, stop X subscriptions, drain the queue, update the configuration, and resume for the same account. In case of a leak, revoke immediately without waiting for the queue to drain.

## Rotate secrets

- **Relay credential** — Rotating it in the app's settings immediately invalidates the old value. The app sends the new value to connected Workers. Reconnect from the app if an update fails. Follow the [rotation and shutdown guide](ops/setup.md) because a credential change invalidates queued X jobs. Neither mock events nor queued X jobs retry a 401.
- **Suspected leak** — Revoke or rotate the relay credential in the app. Revocation pauses notifications until you rotate the credential.
- **Mock webhook signing key** — Repeat steps 1 and 2 of the mock event instructions. Step 1 replaces the entry in `.dev.vars`.

## Mock event retries

- When the relay API is busy (409, 429, 500, 502, 503, 504), the Worker waits and retries internally if `Retry-After` is at most five seconds. The current relay requests at least 30 seconds, so internal retries mostly cover connection failures. For longer waits, the Worker stops and returns 503 to the webhook sender with the relay's `Retry-After`.
- On credential failures (401, 403) or responses indicating the wrong `RELAY_URL` (redirects, 404, 405), the Worker stops, skips all remaining events, and logs an error.
- The Worker makes up to 45 outbound calls per request, within the Workers Free plan's limit of 50. At the limit, it skips remaining events and returns 503.
- On invalid event formats (e.g. 422), the Worker skips retries and continues with the next event.
- The Worker skips events over a day old. The relay API retains acceptance records for seven days and rejects old events.
- The Worker accepts repeats of the same signed mock request within five minutes. The relay API deduplicates the events.

## Operational cautions

- The Worker URL is public. Anyone can call endpoints such as `GET /health` and consume your free daily Workers request and log quotas.
- Set `RELAY_URL` to the relay where Tweetbox registered the device (`https://notification-service-production.zunda-dev.workers.dev` in production). If you set a different URL, your relay credential goes there.
- `wrangler login` leaves broad permissions on your machine. Run `pnpm wrangler logout` after deploying or use a narrowly scoped API token.

## Development

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build   # Dry run only (--dry-run)
```

## Monitor your Worker

See [Monitor queue backlog and relay failures](ops/README.md). A cron job runs every five minutes and produces counts by category without personal data. You must deploy the Worker, enable alerts, and configure recipients separately.

## Security and operations

See [SECURITY.md](SECURITY.md) for reporting, [initial setup](ops/production-setup.md) for deployment, and the [operations guide](ops/setup.md) for key rotation, shutdown, and deletion. Administrators with access to the private [notification-docs repository](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/recovery.md) can consult the detailed incident response, rotation, and deletion procedures there. Access to this public code alone does not authorize enrollment in the live service or production operation.

## Show message text in DM notifications

In Tweetbox, go to **Settings → Notifications**, choose an account, and turn on **Show Message Text in DM Notifications**. You can do this without exporting files or transferring them to a Mac. After granting Twitter read access, enter the PIN only in Tweetbox. The Worker never receives your PIN or recovered private key and handles the setup access token only in memory. Select DMs when you connect to the Worker to receive DM notifications. Enabling message text leaves notification types and subscriptions unchanged. Setup covers up to 20 recent one-to-one conversations. Repeat setup for new conversations or key changes.

Tweetbox calls `GET /v1/pairing` to check the pairing protocol (`version` 4 or later), sign-in support (`tweetbox_login`), DM preview setup (`dm_preview_setup`), and whether setup can reuse the pairing login (`dm_preview_login`). See the [API contract](docs/api/dm-preview-setup.md). Get owner approval before production deployment or testing with live accounts.

## Renew X authorization before expiry

`/connect` requests `offline.access` alongside the read scopes needed for notifications. The user's Worker stores the refresh token in its Durable Object. It never sends the refresh token to the app, relay API, or logs. Access tokens are never persisted. Reauthorization includes scopes already in use by existing connections to preserve permissions for other devices.

A cron job checks for renewals every five minutes. Normally it refreshes authorization 90 minutes after issuance, or at 75% of the lifetime for shorter expirations. It replaces the refresh token with the new one in the response. Before refreshing an account, the Worker writes a five-minute marker to prevent duplicate attempts. A stale refresh response cannot overwrite a new grant saved by reconnection.

For transient failures, the Worker waits 5 to 30 minutes and retries on a subsequent cron run. It deletes the refresh token and retains only the reauthorization flag and required scope names in these cases.

- HTTP 400 with `invalid_grant`
- `invalid_request` explicitly indicating an invalid token (#112)
- A malformed success response
- Insufficient scopes

Other `invalid_request` errors are retried. On the next cron run, the Worker removes grants with no active destinations, unused codes, or sign-ins in progress. It also removes grants for accounts removed from the allowlist. It retains grants for accounts with manual destinations.

`/setup` and standalone DM preview setup neither request `offline.access` nor store long-lived tokens.

When a connected device calls `POST /v1/pairing/settings` with its management key, the Worker returns `reauthorization_required: true` only for an account that needs it. Device connections and subscriptions remain in place. Once the Worker saves a grant from the account owner with the required scopes, the warning disappears on every device for that account the next time it fetches settings. Older versions lack this field.

Monitor `x_oauth_refresh_failed`, `x_oauth_refresh_run_failed`, and `x_oauth_reauthorization_required`. On failure, the Worker records the HTTP `status` (`null` if there was no response) and a predefined `reason`. An `invalid_request` that explicitly indicates an invalid token maps to `invalid_request_token`. Unrecognized errors map to `http_error`. Logs omit tokens, user IDs, response bodies, and exception messages. A stopped cron job or expired authorization can interrupt delivery. Reauthorize if failures persist. A lost refresh response can leave X with a rotated token that the Worker never received. If a retry returns `invalid_grant`, reauthorize.

This behavior follows the [X OAuth documentation](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code) and the [reply to a delivery interruption report](https://devcommunity.x.com/t/281564/2). Redelivery of events during an authorization lapse is not guaranteed. Production deployment, live account reauthorization, and verifying uninterrupted delivery for more than two hours are separate from implementation tests.
