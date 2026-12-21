# Connect Tweetbox to your Worker to receive notifications

For a first deployment, start with [step 1](#1-register-for-notifications-in-the-app). See the [operations guide](README.md) for monitoring. The setup flow follows [ADR-0008](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0008-app-driven-notification-setup.md).

## Before updating a Tweetbot Worker

The update changes subscription tags. The new Worker cannot use those tags to identify subscriptions created by the old Worker. **Keep the old Worker and its connection records intact until you finish the following checks.**

1. On every device that used Tweetbot, go to **Settings → Notifications** and disconnect each account from the Worker. Turning off notifications alone leaves connections and subscriptions in place. If you cannot open the old app or confirm disconnection, ask the administrator to [check and remove the affected connections using the old procedure](https://github.com/twitter-studio/notification-worker/blob/79cc654d1af7e6b068b56888f6bd36cfda0774cb/ops/production-setup.md#%E6%8E%A5%E7%B6%9A%E3%82%92%E8%A7%A3%E9%99%A4%E5%81%9C%E6%AD%A2%E3%81%99%E3%82%8B).
2. The administrator must confirm that no connections remain and check the [X subscription list](manual-subscription-cleanup.md#identify-the-subscriptions) to verify deletion of the subscriptions created by the old Worker. Leave manual subscriptions and those created by other Workers intact. Check that both the message count and the byte count of the queue are zero.
3. In Tweetbot on each device, go to **Settings → Notifications → Advanced → Delete This Device's Registration** and verify success. If you cannot open the old app or confirm deletion, ask the administrator how to handle the old registration.

Once the checks pass, the administrator updates the existing Worker for Tweetbox. Skip the button for new deployments. In Tweetbox, [register each device again](#1-register-for-notifications-in-the-app), [connect each device and account](#3-connect-each-device-and-account), and verify that a test notification arrives.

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

See the [README](../README.md#use-the-deploy-to-cloudflare-button) for how to generate `PAIRING_ADMIN_TOKEN` and `X_EVENT_ID_SECRET`. Keep secrets out of logs and chat. Leave `X_RELAY_ROUTES`, `X_USER_ID`, `RELAY_TOKEN`, and `X_NOTIFICATION_TYPES` unset for new notification connections. Set the optional `X_WEBHOOK_ID` variable only to select an existing webhook explicitly. Normally the Worker uses the record from `/setup`.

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

## Migrate legacy settings

We retired the old CLI and pairing code issuance instructions. The Worker can still read existing manual destinations and connected devices. Updating the code alone does not migrate them.

1. Back up the current configuration to protected storage. Define the migration scope across all devices and accounts. A new connection returns 409 if it duplicates a destination ID or uses the same relay credential for the same account.
2. Get owner approval for changes to manual settings and the scope of the temporary delivery pause. If a manual destination conflicts, remove only that entry, preserve other destinations, and connect from the app.
3. Verify delivery of a test notification through the Worker and of a live event. For changes to existing configuration values, update the source of truth to prevent redeploying the old configuration.

When removing the final manual destination, unset or clear **all four** of `X_RELAY_ROUTES`, `X_USER_ID`, `RELAY_TOKEN`, and `X_NOTIFICATION_TYPES` in the same production update. Leaving `{}` in `X_RELAY_ROUTES` causes a configuration error. Removing just that secret while keeping the old single-destination `X_USER_ID` and `RELAY_TOKEN` reactivates legacy delivery and causes a 409 when connecting with the same credential. While other manual destinations remain, keep a valid list of them. Once all have moved to the app, keep a canonical configuration that does not restore the four settings.

Manual X subscriptions persist until explicitly deleted. Follow [Stop manual subscriptions and verify failed deletions](manual-subscription-cleanup.md) to identify and delete the intended subscriptions. The owner should check expiring subscriptions, unused types, and subscriptions used elsewhere. Filtering notifications in the app does not stop X delivery or billing for those subscriptions.

## Set up a webhook with `/setup`

You can set up a webhook from the Worker's page without setting `X_WEBHOOK_ID` (step 4 of [ADR-0008](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0008-app-driven-notification-setup.md)). Once configured, open `https://<worker-domain>/setup`, click **Log In with Twitter**, and sign in with an account in `ALLOWED_X_USER_IDS`. **Any allowlisted account can complete setup**, including a non-owner. If registration fails, that account can also see the developer app's other webhook URLs.

1. Opening the page alone never initiates sign-in. The Worker checks the submitted form against a `SameSite=Strict` cookie in the browser that opened the page. This prevents direct submissions from other pages. Other sites cannot frame the page. The Worker counts requests per source both on the button press and on return from X before requesting tokens. It uses `CONNECT_LIMITER` with a separate key from `/connect`, doubling the combined per-source allowance across the two flows.
2. The Worker verifies identity with X OAuth 2.0 (PKCE), requesting only `tweet.read` and `users.read`. It leaves webhooks untouched if the callback arrives in another browser or the account is absent from `ALLOWED_X_USER_IDS`. It stores no token. Unlike `/connect`, setup cannot identify the account before sign-in, so even disallowed accounts can reach the X app's consent page. The Worker performs one token exchange and one `GET /2/users/me` call.
3. The Worker uses the app-only bearer token to list the developer app's webhooks. It compares normalized URLs. If it finds `https://<worker-domain>/webhooks/x`, it asks X to run CRC again. Otherwise, it registers the webhook, which also triggers verification by X.
4. The Worker saves only the ID of a webhook verified by X in the Durable Object and shows its status on the page. Subscribing to an unverifiable webhook can incur charges without delivering events. If reverification of the same stored webhook fails, the Worker removes the stored ID and blocks connections until verification succeeds. An explicit `X_WEBHOOK_ID` takes precedence for connections. The page indicates a mismatch or an invalid ID format.

If the developer app has reached its webhook limit or X reports a duplicate webhook URL, the page lists URLs of the app's other webhooks. On 2026-11-08, creating a second webhook on a Pay Per Use app returned `WebhookLimitExceeded`. Remove only unused webhooks in the developer console and reopen the page. Deletion stops delivery to that webhook. If this Worker already uses the matching webhook, keep it and set `X_WEBHOOK_ID` to the ID on the page. The Worker never deletes other webhooks because this could interrupt delivery to other Workers. If X cannot verify your webhook, check that `X_OAUTH2_CLIENT_SECRET` matches the developer app's client secret. A 429, 5xx, or similar reverification failure leaves the outcome unknown. The page asks you to reopen it later.

A `/setup` sign-in expires after 10 minutes. The Worker keeps up to 16 pending sign-ins and replaces the oldest first. Repeated external button presses could displace the owner's sign-in and force a restart on return from X. Rejecting new sign-ins at capacity would let someone else block the owner simply by filling all slots. A callback for a displaced sign-in is no longer recognizable as `/setup`. The Worker treats it as a pairing callback and displays `Not Found` or `Start again from Tweetbox.` Reopen `/setup` in this case. Opening `/setup` in a second tab of the same browser disables the button in the first tab.

## How pairing works

Tweetbox starts sign-in when `GET /v1/pairing` returns a `version` of 4 or higher and `tweetbox_login` is `true`. The response omits the older `x_login` field to prevent older apps from starting a connection. The admin connection list still uses `x_login` to indicate whether a connection used X sign-in.

When you enter the URL, select notification types, and connect in Tweetbox, the Worker handles the following steps.

1. It sends you directly to X's consent screen. The owner removed the intermediate confirmation page on 2026-11-12. Anyone can construct a `/connect` URL. If someone persuades you to open and authorize a URL initiated with their management key, they could receive the code. ADR-0008 explains the conditions and why the owner accepted this risk. X displays the app name and permissions on every consent screen.
2. It rate-limits each source, counting a visit to `/connect` and a return from X separately. Opening `/connect` starts sign-in, so link previews and similar visits for the same account may add pending sign-ins. Each account can have three. New sign-ins displace the oldest. A callback for a displaced sign-in displays “Start again from Tweetbox.” Reconnect from Tweetbox. If a request exceeds the rate limit or has invalid parameters (e.g. an app version requests a type the Worker does not recognize), the Worker redirects to the app with `rate_limited` or `invalid_request` without contacting X. If it cannot identify the initiating app, it returns a plain-text rejection. X accounts outside `ALLOWED_X_USER_IDS` cannot reach the owner's X app consent screen. This difference in responses reveals which IDs are allowed. The check after sign-in verifies actual ownership.
3. It sets a cookie in the initiating browser and checks it on return from X. If you open and authorize a sign-in link started in another browser, no subscription or code is created.
4. It verifies identity through X OAuth 2.0 (PKCE) and rejects any account other than the one selected in the app. To renew webhook authorization before expiry, the Worker requests `offline.access` and stores the refresh token in the Durable Object on the user's Worker. It never persists access tokens.
5. Using the account owner's token, it creates missing subscriptions for the selected types without an expiration and records each immediately. The `tag` is `tweetbox-worker-connect-<worker-marker>-<attempt-marker>`. The Worker marker is a random value initialized once in the Worker's Durable Object. The 49-character tag fits within X's 200-character limit. The Worker reuses owner-created manual subscriptions without recording them. It reuses and records subscriptions created by other connections on the same Worker. If creation is uncertain (missing or unreadable response, or 5xx), the Worker fetches the list again to verify. On a conflict (409), it uses the listed subscription. If an intermediate step fails, it removes the subscriptions created by this attempt and reports failure to the app. The process from subscription creation through code issuance has a four-minute deadline.
6. It issues a pairing code for the account and returns to the app via `tweetbox-worker://connect`. Only the management key from the initiating app can redeem the code. Reissuing a code from the same app for the same account invalidates the previous code but preserves codes for other devices. Each account can hold up to four codes. Additional codes invalidate the oldest first. The selection defines the connected destination's notification types. Reconnecting replaces the previous set, so Tweetbox sends every type you want to receive.

The Worker deletes its own subscriptions using the app-only bearer token once the account has no connected destinations, valid unused codes, or verified sign-ins in progress. Starting sign-in or returning from X alone does not count. Manual destinations for the same account prevent deletion.

Scheduled cleanup (`triggers.crons`) retries failed deletions and removes subscriptions left by incomplete connections. Repeated failures for an account double the retry interval from five minutes up to one day. For accounts where creation began, cleanup searches the subscription list for this Worker's tag and records matches. This finds subscriptions left by an interrupted operation. The search spans all webhooks so it can recover subscriptions after a webhook change. A distinct Worker marker protects other Workers' subscriptions on the same X app. Because X may take time to list a new subscription, the Worker repeats the search for up to one hour from the start of creation.

Cleanup on disconnection stops after 20 seconds to keep the request responsive. Scheduled cleanup handles the rest. If cleanup is deleting the account's subscriptions or another device is connecting to that account, the app receives `busy` and should retry shortly. Serializing connections per account prevents rollback of a failed connection from deleting a subscription already used by a later one. Enabling more types on the device does not add subscriptions. Select the new types and reconnect.

### Operational cautions

- If an existing subscription of the same type expires, the Worker reuses it until expiry. Delivery then stops. The owner should check the existing subscriptions. After expiry, reconnect from the app to create the required subscriptions.
- Keep `CONNECT_LIMITER`'s `namespace_id` unique among Workers in the same Cloudflare account. Bindings with the same value share a counter. Cloudflare counts separately per location, so the limit is approximate globally.
- Starting a second connection in the same browser overwrites the first connection's cookie and causes the first connection to fail.

### Open questions

- Whether the Workers Free plan supports the rate limiting binding.
- Whether an app-only bearer token can delete subscriptions created with user authorization. If deletion fails, the Worker retains the record and keeps retrying on schedule until the subscription disappears from the list.
- The direction of like and new follower subscriptions (`inbound`) goes in `filter.direction` per X's OpenAPI definition. We assume it corresponds to `filter.qualifiers.direction` in the overview.
- Which scopes are required for new follower subscriptions. A [device test](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/2026-11-08-worker-x-login-device-test.md) confirmed that X accepts a workers.dev host for its callback URL and that cookies persist in ASWebAuthenticationSession. Successful pairing demonstrates this because the Worker rejects a callback with a mismatched cookie.
- Whether revoking a token after use also removes subscriptions created with the user's authorization. Do not revoke it until you establish that the subscriptions survive.
- Whether `valid` in the `/setup` reverification response (`PUT /2/webhooks/:id`) reports the result or just the start of verification. X's documentation describes both interpretations. The Worker treats it as the result. The documentation also leaves failure status codes and body formats unspecified. The Worker checks the body for `WebhookLimitExceeded`, `CrcValidationFailed`, `UrlValidationFailed`, or `DuplicateUrlFailed`. On 2026-11-09, a live X test confirmed `WebhookLimitExceeded` in the response body at the limit. We have not verified the other names.
- Whether X normalizes webhook URLs before storing them. The Worker normalizes URLs before comparison.
- Whether X charges for `GET /2/users/me` during a `/setup` sign-in by a disallowed account.
