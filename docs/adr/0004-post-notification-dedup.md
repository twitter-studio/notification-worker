# ADR-0004 — One notification for a mention and reply on the same post

Status: Accepted / 2026-11-05. Applies to [X-002 #16](https://github.com/twitter-studio/notification-worker/issues/16). Updates the deduplication key in ADR-0002.

## Context

During the [QA-002 live test](../verification/2026-11-05-qa002.md), one test post generated a mention and a reply. Both reached the relay and the device as separate notifications. We confirmed that both OS notifications opened the same post. The previous key included the event type, so the relay accepted both as distinct deliveries. Whether this also explains the original unidentified notification is unknown.

## Decision

For the currently supported mentions and direct replies, treat a new post addressed to the account owner as one notification. Use `X_EVENT_ID_SECRET` to compute an HMAC over `twitter-studio/x-post/v2`, the owner ID, and the post ID. Exclude event type, delivery UUID, and time. Format the result as `x2_` followed by 43 canonical Base64URL characters. Different owners, posts, or keys produce different IDs.

Preserve the incoming type and relay payload. The first type accepted by the relay generates a notification. Any later event for the same post stops at the existing API's `duplicate` response. No database or waiting window is needed for prioritizing types. Both types display the same APNs text and open the same post, so arrival order has no visible effect.

The operator's API deduplicates by account and event ID. A different type alone cannot trigger a second delivery. Preserve the user Worker's signature verification, identity checks, destination binding, retry deadline, and attempt limit. Keep post IDs and correlation keys out of logs.

## Cutover

This system has yet to ship, so provide no conversion for legacy `x1_` jobs. The new schema accepts only `x2_` and discards old jobs as invalid without sending them. Before deployment, unsubscribe, verify the subscriptions are gone, disable the X endpoint, and confirm that both queue count and bytes are zero. Do not deploy with old jobs pending. Do not request replay of older webhooks after reactivation.

The new scheme does not consult acceptance history under the old key. If an old event arrives after cutover, the relay may accept it under a new key. Verify this as a cutover with downtime in the invitation-only sandbox. A general migration for existing users would need a separate decision.

## Verification and outstanding checks

Use signed synthetic webhooks to test mention-first and reply-first ordering and redelivery of the same type. Both types share a notification ID. Verify that the Worker handles the relay's accepted and duplicate outcomes and acknowledges each job. Verify separation by owner, post, and key, rejection of legacy jobs without delivery, and exclusion of secrets from logs.

Actual deployment of the fix and further X testing require separate approval. For future types such as quotes and likes, define the notification unit before deciding whether to reuse this post creation key.
