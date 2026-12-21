# Stop manual subscriptions and verify failed deletions

Disconnecting the app automatically removes only subscriptions created by this Worker. The owner must stop manual subscriptions separately using this procedure. For normal pairing and subscription creation, see [app setup](production-setup.md).

## Identify the subscriptions

1. In protected storage, prepare the app-only bearer token for the same X app, the account owner's X user ID, the target webhook, the notification types to stop, and existing subscription records. Obtain owner approval for the scope of changes and conditions for resuming delivery.
2. In the owner's HTTP client, pin the destination to `https://api.x.com`. Supply the bearer token through protected authentication settings. Keep it out of URLs, command arguments, and history. Disable redirects and automatic request and response logging. Save lists and deletion results in files readable only by the owner.
3. Call [`GET /2/activity/subscriptions`](https://docs.x.com/x-api/activity/get-x-activity-subscriptions) with `user_id` and `max_results=100`. If the response contains `meta.next_token`, pass it as `pagination_token` and continue through the last page. Stop if authentication fails or any page is missing.
4. Match each entry's `filter.user_id`, `webhook_id`, `event_type`, `tag`, and `subscription_id` to the records. Check `expires_at` as well. Expiration alone does not prove deletion. Never bulk-delete subscriptions tagged by Workers or used for other purposes.
5. Have the owner confirm the count and types of the deletion candidates. Keep IDs and secrets out of chats, issues, and logs. Leave any subscription untouched if you cannot verify the account, app, webhook, or purpose.

## Delete only confirmed subscriptions

1. During an approved downtime window where missed notifications are acceptable, use the same authentication settings to send [`DELETE /2/activity/subscriptions/{subscription_id}`](https://docs.x.com/x-api/activity/deletes-x-activity-subscription) for each target ID. Check for 200 and `data.deleted=true`.
2. A lost response, timeout, or 5xx leaves the outcome unknown. A 404 can mean the bearer token lacks visibility, so it cannot confirm successful deletion either. Do not create a replacement or extend the expiration to resolve an unknown result.
3. Retrieve all pages again and verify that none of the saved target IDs remain. Retry any remaining deletions within the same target set, approval scope, and usage limits. Shutdown remains incomplete until authentication and listing both work.
4. Separately verify zero remaining targets, the Worker endpoint and queue, and X usage. Once subscription absence is confirmed, remove unused dedicated resources. Preserve shared apps and webhooks.

If connectivity or authentication fails, keep the records and credentials in protected storage until you can verify the outcome. Get renewed approval if additional requests would exceed the authorized scope.

In [#67](https://github.com/twitter-studio/notification-worker/issues/67), Worker-owned subscriptions remained listed while a second device was connected and disappeared after the last device disconnected. The test did not capture individual DELETE responses or inspect Worker logs. Attributing retention to scheduled cleanup and removal to the final disconnection assumes Cron ran on time. [#92](https://github.com/twitter-studio/notification-worker/issues/92) tracks how to verify those responses.

## Resume delivery

After a planned pause, get owner approval to resume, then select the required types in Tweetbox and reconnect. The Worker creates the required subscriptions. Verify delivery with a test notification and a live event. The owner of each other use case decides separately whether to restore its manual subscriptions.
