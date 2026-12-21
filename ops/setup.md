# Configure your Worker from the app

See [Connect Tweetbox to your Worker](production-setup.md) for initial setup, selecting notification types, adding devices, and disconnecting. See [Deploy to Cloudflare](../README.md#use-the-deploy-to-cloudflare-button) for deployment and the [operations guide](README.md) for monitoring. Development builds follow the same pairing procedure. Match `RELAY_URL` to the relay where the build registered the device.

We retired the CLI that stored user OAuth tokens locally, the CLI for time-limited and ongoing subscriptions, and manual issuance of pairing codes. The [initial setup CLI verification record](../docs/verification/2026-11-05-user-setup-cli.md) preserves historical test results. Do not direct current users to those commands.

## Rotate keys or remove the integration

- Rotate the relay credential from the app. The old credential becomes invalid immediately. Check the update result for each connected Worker and verify notifications on every device.
- When changing the app-only bearer token, check other Workers using the same X app. Keep the value out of chat, logs, and repositories. Obtain the user's token during each connection and never store it locally.
- For permanent removal, disconnect all devices for every account and confirm that no Worker-created subscriptions remain. The owner should check manual subscriptions separately. Then delete only approved, dedicated webhooks, Workers, queues, and local secrets that are no longer needed.

## Rotate the X client secret

1. List Workers, webhooks, and accounts using the same X app. Obtain owner approval for the scope of the pause and the conditions for resuming.
2. For a planned rotation, disconnect each device and wait for cleanup of Worker-owned subscriptions. Follow the [shutdown and recovery procedure](manual-subscription-cleanup.md) for manual subscriptions and verify the target subscriptions are gone.
3. Confirm that the user's Worker queue has drained. Disable the X and mock endpoints in an approved deployment. Check for 200 on `/health`, 404 on both webhook endpoints, and zero messages and bytes in the queue.
4. Have the owner regenerate the X client secret. Update `X_OAUTH2_CLIENT_SECRET` on every affected Worker through an approved channel. Never display the value. Leave `X_EVENT_ID_SECRET` unchanged. Do not resume receiving events with the old secret.
5. Enable the X endpoint and recheck the webhook CRC through `/setup`. If verification fails, keep connections paused, maintain the shutdown configuration, and check the new secret against the target app.
6. Reconnect each account and device and verify delivery of a test notification through the Worker and a live event. In the app, select any types still needed from previous manual subscriptions. Restore unrelated subscriptions using their owners' procedures.

If a secret leaks, revoke it and disable the endpoints immediately, even if this means missing notifications. Do not wait for the queue to drain. Obtain owner approval to resume. Never blindly restore old secrets or queued jobs.

## Notification previews

1. Verify the operator is running a relay API version that supports previews. Update your Worker to a compatible version and add `ENABLE_X_NOTIFICATION_PREVIEW="true"` to `vars` in your Wrangler configuration. The repository's `wrangler.jsonc` and `wrangler.example.jsonc` omit this setting, so previews stay off until you add it.
2. To display author information missing from events, check X usage charges first, then set the Worker's `X_PREVIEW_BEARER_TOKEN` secret to the app-only bearer token for the same X app. The Worker attempts one [X User Lookup](https://docs.x.com/x-api/users/get-user-by-id) only when information is missing. Never pass the token to the operator or GitHub. Add `ENABLE_X_POST_PREVIEW_LOOKUP="true"` to look up the original tweet when missing from a like or retweet event. Omitting this setting disables Post Lookup. For devices with DM text previews enabled, the Worker includes sender information in the payload encrypted with the device's key. It uses webhook `users` for regular DMs and performs one lookup per sender only for X Chat and regular DMs missing the sender in `users` (#73).
3. Send one mention and one direct reply. On each device, verify that the notification shows the @username and excerpt and that tapping opens the correct post. If the author cannot be verified, the notification uses generic text.

Before rolling back to a version without preview support, apply `ENABLE_X_NOTIFICATION_PREVIEW="false"` on the compatible version. Check that both the user's Worker queue and the operator's API queue have no pending or delayed jobs. Only then roll back. Older versions reject requests and pending jobs containing previews. If the Worker sends display names and avatars (`author_name`, `author_image`) to an incompatible relay, it rejects the entire notification. Never roll back the relay past the version supporting these fields (notification-service #80, see #79).

For follow notifications, the Worker passes a valid follower @username to the relay and APNs regardless of preview settings or account visibility. To display names and profile photos, deploy the [compatible relay (notification-service #119)](https://github.com/twitter-studio/notification-service/issues/119) first. Then update the Worker and set `ENABLE_X_NOTIFICATION_PREVIEW="true"`. Disabling previews strips display names and images even from notifications already waiting in the Worker's queue. Follow notifications use only webhook data. The Worker performs no additional lookups even when `X_PREVIEW_BEARER_TOKEN` is set.

When you receive a follow notification, verify that the available display name and image match the @username in the body. Visibility restrictions leave only the @username. If the username also cannot be verified, expect generic text. On a relay 422, the Worker retries with the same event ID, first omitting the name and image. On another 422, it also omits the @username. Drain pending and delayed follow jobs on both the user's Worker and the operator's API before rolling back.

If a preview falls back to generic text, check `x_preview_lookup` in the Worker logs for lookup results and HTTP status. Never log the user ID, URL, body, or credentials used in the lookup. If no lookup log appears, check preview settings, the lookup secret, and whether the event contains text. When expanded author data suffices to generate a preview, there is no lookup log.

If the X webhook returns 422, check `x_webhook_validation_rejected` in the Worker logs for the validation stage and field. The Worker logs only allowlisted field names, marking array indices as `*`. It never records input values or raw validation errors.

For top-level format failures, also check `shape`. The Worker records the types of the top-level value and `data` and the presence of predefined markers. It omits marker values and unlisted keys.
