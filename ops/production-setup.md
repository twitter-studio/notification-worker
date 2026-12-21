# Connect Tweetbox to your Worker to receive notifications

Start with [device registration](#1-register-for-notifications-in-the-app). See the [operations guide](README.md) for monitoring.

## 1. Register for notifications in the app

1. In Tweetbox, go to **Settings → Notifications**, turn on notifications, grant permission, and complete device registration and verification.
2. Match the Worker's `RELAY_URL` to the origin of the app's relay. TestFlight uses `https://notification-service-production.zunda-dev.workers.dev` for production notifications. Standard Debug builds use the sandbox relay. The relay rejects credentials for a different environment. **A third-party URL sends your credentials to that third party.**

## 2. Deploy the Worker

Prepare an X developer app. Use [Deploy to Cloudflare](../README.md#use-the-deploy-to-cloudflare-button) to set up the Worker, queue, Durable Object, and per-source rate limit. Get owner approval before deploying, creating resources, or using the X API.

| Setting                  | Storage        | Purpose                                                                                                                 |
| ------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `RELAY_URL`              | vars           | HTTPS origin of the relay where the app registered the device                                                           |
| `ENABLE_X_ACTIVITY`      | vars           | Set to `true` for `/setup` and incoming notifications                                                                   |
| `X_OAUTH2_CLIENT_ID`     | vars           | Client ID of your X app                                                                                                 |
| `ALLOWED_X_USER_IDS`     | vars           | Comma-separated numeric IDs of the X users allowed to connect                                                           |
| `X_OAUTH2_CLIENT_SECRET` | secret         | Client secret of that X app, also used for CRC and signature verification                                               |
| `X_APP_BEARER_TOKEN`     | secret         | App-only bearer token of that X app for listing and deleting subscriptions and managing webhooks                        |
| `X_EVENT_ID_SECRET`      | secret         | Independent random value of at least 32 characters for deduplication, distinct from the signing secret                  |
| `PAIRING_ADMIN_TOKEN`    | secret         | `tpa_` followed by 32 random bytes encoded as Base64URL, used by administrators to list and forcibly disconnect devices |
| `PAIRING_ROUTES`         | Durable Object | Records of app-connected destinations and webhooks                                                                      |
| `CONNECT_LIMITER`        | Rate Limiting  | Per-source rate limit with a namespace separate from other Workers                                                      |

See the [README](../README.md#use-the-deploy-to-cloudflare-button) for how to generate `PAIRING_ADMIN_TOKEN` and `X_EVENT_ID_SECRET`. Keep secrets out of logs and chat. Set the optional `X_WEBHOOK_ID` variable only to select an existing webhook explicitly. Normally the Worker uses the record from `/setup`.

Add `https://<worker-domain>/oauth/callback` to the callback URLs for the X app. Open `https://<worker-domain>/setup` in your browser to set up the webhook.

For manual CLI deployment, copy `wrangler.jsonc` to the Git-ignored `wrangler.local.jsonc`. Preserve the bindings, migrations, and cron schedule for device pairing. Keep `wrangler.example.jsonc` for types, tests, and builds only. It lacks device pairing and cannot serve as the deployment configuration for this Worker.

## 3. Connect each device and account

1. In Tweetbox, go to **Settings → Notifications** and choose the Twitter account.
2. Enter `https://<worker-domain>` in **Notification Server URL** and tap **Connect**. Select the notification types and tap **Connect** again.
3. On Twitter's consent screen, grant access for the same account. Always start from Tweetbox. Never authorize a connection from a link you opened elsewhere.
4. Once connected, tap **Send Test Notification** and check Notification Center.
5. Receive a real mention or reply, tap the notification, and confirm that the corresponding tweet opens in the detail view.

If the device has no stored relay token, the app prompts you to rotate the credential. Rotation invalidates the old credential. Check existing destinations and get owner approval first. The app sends the new value to connected Workers. There is no need to copy credentials or destination IDs by hand.

## Choose notification types

Repeat the connection steps on other devices and accounts. The limit is eight accounts and four devices per account. Manage notification types and DM previews in the app. To add an X subscription for a new notification type, select it and reconnect. Turning off a type alone leaves the X subscription in place.

## Disconnect or stop notifications

To remove one account from one device, select the account in **Settings → Notifications**, check **Connected To**, then tap **Disconnect**. If a warning indicates a key has yet to take effect or the server needs an update, have an administrator check the connections first and disconnect the affected one using the CLI below. Other connected devices for the same account continue to receive notifications. When the last connection is removed, the Worker starts cleaning up the subscriptions it created. It leaves existing manual subscriptions and other Workers' subscriptions intact.

To stop all notifications, disconnect each account on every device. Confirm that subscription cleanup has finished and the queue is empty before disabling the endpoint. Until deletion completes, do not remove or replace the Durable Object. Doing so loses the record of Worker-created subscriptions. Treat an unknown deletion result as an incomplete shutdown. Check subscriptions through an owner-approved channel such as the X console.

If the app is inaccessible, an administrator can use the CLI to list connections and forcibly remove just the intended one. Load `PAIRING_ADMIN_TOKEN` into the environment from protected storage without displaying or logging its value. Keep the list private because it contains X user IDs and destination IDs.

On the Mac running the admin CLI, install Git and [mise](https://mise.jdx.dev), clone the repository, and install Node.js. This preparation is required even if you deployed only through the button.

```sh
git clone https://github.com/twitter-studio/notification-worker.git
cd notification-worker
mise install
```

```sh
node scripts/pair-device.mjs list https://<worker-domain>
node scripts/pair-device.mjs revoke https://<worker-domain> <destination-id>
```

Use the CLI from the same revision as the deployed Worker. Each row shows the X user ID, destination ID, selected notification types, DM preview status, sign-in method and connection time. A dash means no selected types or disabled previews. The sign-in method and time are required. If a response omits a field or contains invalid data, `list` exits with an error and prints no rows. Check the deployed revision before trying again.

## Upgrade from manual destinations

X delivery now uses only connections stored by the Worker. New connections require X sign-in from Tweetbox. Existing app connections require a stored event selection, sign-in method and connection time. An empty selection keeps notifications off. Restart any unfinished sign-in that reports an expired session.

Before upgrading, check each app connection on the previous Worker. Older versions could show mentions and replies even when no selection was stored. If the sign-in method or time is missing, or you cannot confirm the selection, reconnect from Tweetbox with the intended types. The new Worker skips incomplete destinations and returns HTTP 503 for the entire admin list if any record is incomplete. You can still disconnect the affected device from Tweetbox or revoke it by its known destination ID.

1. On the previous version, inventory manual destinations, notification types and X subscriptions privately. Confirm that the relay accepts follower usernames, names and images. The Worker treats a relay 422 as a permanent rejection.
2. Pause new events at the source and leave the old queue consumer running. Check that the queue has no pending or delayed deliveries and no messages in flight. Jobs without a route ID cannot be delivered after the upgrade.
3. Remove the manual destinations on the previous version. Clear `X_RELAY_ROUTES`, `X_USER_ID`, `X_NOTIFICATION_TYPES` and the old delivery `RELAY_TOKEN` together to avoid reactivating a single destination. Only mock tests use `RELAY_TOKEN` now.
4. Connect each affected account and device from Tweetbox. Verify its notification types, DM preview settings and test delivery. Recheck queue drain before upgrading. Resume events and verify delivery for each device. Without a connection, unused authorizations and Worker-owned subscriptions can be removed by scheduled cleanup.

Manual X subscriptions can continue to deliver events and incur charges even if you filter notifications in the app. Follow [Stop manual subscriptions and verify failed deletions](manual-subscription-cleanup.md) to identify and remove only the intended subscriptions.

## Set up a webhook with `/setup`

To register or verify a webhook, open `https://<worker-domain>/setup`, click **Log In with Twitter**, and sign in with an account in `ALLOWED_X_USER_IDS`. **Any allowlisted account can complete setup**, including a non-owner. If registration fails, that account can also see the developer app's other webhook URLs.

1. Opening the page alone never initiates sign-in. The Worker checks the submitted form against a `SameSite=Strict` cookie in the browser that opened the page. This prevents direct submissions from other pages. Other sites cannot frame the page. The Worker counts requests per source both on the button press and on return from X before requesting tokens. It uses `CONNECT_LIMITER` with a separate key from `/connect`, doubling the combined per-source allowance across the two flows.
2. The Worker verifies identity with X OAuth 2.0 (PKCE), requesting only `tweet.read` and `users.read`. It leaves webhooks untouched if the callback arrives in another browser or the account is absent from `ALLOWED_X_USER_IDS`. It stores no token. Unlike `/connect`, setup cannot identify the account before sign-in, so even disallowed accounts can reach the X app's consent page. The Worker performs one token exchange and one `GET /2/users/me` call.
3. The Worker uses the app-only bearer token to list the developer app's webhooks. It compares normalized URLs. If it finds `https://<worker-domain>/webhooks/x`, it asks X to run CRC again. Otherwise, it registers the webhook, which also triggers verification by X.
4. The Worker saves only the ID of a webhook verified by X in the Durable Object and shows its status on the page. Subscribing to an unverifiable webhook can incur charges without delivering events. If reverification of the same stored webhook fails, the Worker removes the stored ID and blocks connections until verification succeeds. An explicit `X_WEBHOOK_ID` takes precedence for connections. The page indicates a mismatch or an invalid ID format.

If the developer app has reached its webhook limit or X reports a duplicate webhook URL, the page lists URLs of the app's other webhooks. Remove only unused webhooks in the developer console and reopen the page. Deletion stops delivery to that webhook. If this Worker already uses the matching webhook, keep it and set `X_WEBHOOK_ID` to the ID on the page. The Worker never deletes other webhooks because this could interrupt delivery to other Workers. If X cannot verify your webhook, check that `X_OAUTH2_CLIENT_SECRET` matches the developer app's client secret. A 429, 5xx, or similar reverification failure leaves the outcome unknown. The page asks you to reopen it later.

A `/setup` sign-in expires after 10 minutes. The Worker keeps up to 16 pending sign-ins and replaces the oldest first. Repeated external button presses could displace the owner's sign-in and force a restart on return from X. Rejecting new sign-ins at capacity would let someone else block the owner simply by filling all slots. A callback for a displaced sign-in is no longer recognizable as `/setup`. The Worker treats it as a pairing callback and displays `Not Found` or `Start again from Tweetbox.` Reopen `/setup` in this case. Opening `/setup` in a second tab of the same browser disables the button in the first tab.

## How pairing works

Tweetbox starts sign-in when `GET /v1/pairing` returns a `version` of 4 or higher and `tweetbox_login` is `true`. The admin connection list uses `x_login` to indicate whether a connection used X sign-in.

When you enter the URL, select notification types, and connect in Tweetbox, the Worker handles the following steps.

1. It sends you directly to X's consent screen. Anyone can construct a `/connect` URL. If you authorize a connection initiated with someone else's management key, they could receive the code. Start sign-in only from Tweetbox and check the app name and permissions on X's consent screen.
2. It rate-limits each source, counting a visit to `/connect` and a return from X separately. Opening `/connect` starts sign-in, so link previews and similar visits for the same account may add pending sign-ins. Each account can have three. New sign-ins displace the oldest. A callback for a displaced sign-in displays “Start again from Tweetbox.” Reconnect from Tweetbox. If a request exceeds the rate limit or has invalid parameters (e.g. an app version requests a type the Worker does not recognize), the Worker redirects to the app with `rate_limited` or `invalid_request` without contacting X. If it cannot identify the initiating app, it returns a plain-text rejection. X accounts outside `ALLOWED_X_USER_IDS` cannot reach the owner's X app consent screen. This difference in responses reveals which IDs are allowed. The check after sign-in verifies actual ownership.
3. It sets a cookie in the initiating browser and checks it on return from X. If you open and authorize a sign-in link started in another browser, no subscription or code is created.
4. It verifies identity through X OAuth 2.0 (PKCE) and rejects any account other than the one selected in the app. To renew webhook authorization before expiry, the Worker requests `offline.access` and stores the refresh token in the Durable Object on the user's Worker. It never persists access tokens. See [Renew X authorization before expiry](../README.md#renew-x-authorization-before-expiry) for refresh and reauthorization behavior.
5. Using the account owner's token, it creates missing subscriptions for the selected types without an expiration and records each immediately. The `tag` is `tweetbox-worker-connect-<worker-marker>-<attempt-marker>`. The Worker marker is a random value initialized once in the Worker's Durable Object. The 49-character tag fits within X's 200-character limit. The Worker reuses owner-created manual subscriptions without recording them. It reuses and records subscriptions created by other connections on the same Worker. If creation is uncertain (missing or unreadable response, or 5xx), the Worker fetches the list again to verify. On a conflict (409), it uses the listed subscription. If an intermediate step fails, it removes the subscriptions created by this attempt and reports failure to the app. The process from subscription creation through code issuance has a four-minute deadline.
6. It issues a pairing code for the account and returns to the app via `tweetbox-worker://connect`. Only the management key from the initiating app can redeem the code. Reissuing a code from the same app for the same account invalidates the previous code but preserves codes for other devices. Each account can hold up to four codes. Additional codes invalidate the oldest first. The selection defines the connected destination's notification types. Reconnecting replaces the previous set, so Tweetbox sends every type you want to receive.

The Worker deletes its own subscriptions using the app-only bearer token once the account has no connected destinations, valid unused codes, or verified sign-ins in progress. Starting sign-in or returning from X alone does not count.

Scheduled cleanup (`triggers.crons`) retries unconfirmed deletions and removes subscriptions left by incomplete connections. [Verify removal in the subscription list](manual-subscription-cleanup.md#identify-the-subscriptions) before shutting down. Repeated failures for an account double the retry interval from five minutes up to one day. For accounts where creation began, cleanup searches the subscription list for this Worker's tag and records matches. This finds subscriptions left by an interrupted operation. The search spans all webhooks so it can recover subscriptions after a webhook change. A distinct Worker marker protects other Workers' subscriptions on the same X app. Because X may take time to list a new subscription, the Worker repeats the search for up to one hour from the start of creation.

Cleanup on disconnection stops after 20 seconds to keep the request responsive. Scheduled cleanup handles the rest. If cleanup is deleting the account's subscriptions or another device is connecting to that account, the app receives `busy` and should retry shortly. Serializing connections per account prevents rollback of a failed connection from deleting a subscription already used by a later one. Enabling more types on the device does not add subscriptions. Select the new types and reconnect.

### Operational cautions

- If an existing subscription of the same type expires, the Worker reuses it until expiry. Delivery then stops. The owner should check the existing subscriptions. After expiry, reconnect from the app to create the required subscriptions.
- Keep `CONNECT_LIMITER`'s `namespace_id` unique among Workers in the same Cloudflare account. Bindings with the same value share a counter. Cloudflare counts separately per location, so the limit is approximate globally.
- Starting a second connection in the same browser overwrites the first connection's cookie and causes the first connection to fail.

### Open questions

- Whether the Workers Free plan supports the rate limiting binding.
- The direction of like and new follower subscriptions (`inbound`) goes in `filter.direction` per X's OpenAPI definition. We assume it corresponds to `filter.qualifiers.direction` in the overview.
- Which scopes are required for new follower subscriptions.
- Whether revoking a token after use also removes subscriptions created with the user's authorization. Do not revoke it until you establish that the subscriptions survive.
- Whether `valid` in the `/setup` reverification response (`PUT /2/webhooks/:id`) reports the result or just the start of verification. X's documentation describes both interpretations. The Worker treats it as the result. The documentation also leaves failure status codes and body formats unspecified. The Worker checks the body for `WebhookLimitExceeded`, `CrcValidationFailed`, `UrlValidationFailed`, or `DuplicateUrlFailed`. Only `WebhookLimitExceeded` has been confirmed in a live response.
- Whether X normalizes webhook URLs before storing them. The Worker normalizes URLs before comparison.
- Whether X charges for `GET /2/users/me` during a `/setup` sign-in by a disallowed account.
