# ADR-0004 — One notification for a mention and reply on the same post

Status: Accepted / 2026-11-05. Applies to [X-002 #16](https://github.com/twitter-studio/notification-worker/issues/16). Updates the deduplication key in ADR-0002.

## Context

A single post can trigger both a mention and a reply for the same account. Including the event type in the deduplication key lets both reach the device as separate notifications that open the same post.

## Decision

For the currently supported mentions and direct replies, treat a new post addressed to the account owner as one notification. Use `X_EVENT_ID_SECRET` to compute an HMAC over `twitter-studio/x-post/v2`, the owner ID, and the post ID. Exclude event type, delivery UUID, and time. Format the result as `x2_` followed by 43 canonical Base64URL characters. Different owners, posts, or keys produce different IDs.

Preserve the incoming type and relay payload. The first type accepted by the relay generates a notification. Any later event for the same post stops at the existing API's `duplicate` response. No database or waiting window is needed for prioritizing types. Both types display the same APNs text and open the same post, so arrival order has no visible effect.

The operator's API deduplicates by account and event ID. A different type alone cannot trigger a second delivery. Preserve the user Worker's signature verification, identity checks, destination binding, retry deadline, and attempt limit. Keep post IDs and correlation keys out of logs.

## Verification

Use signed synthetic webhooks to test mention-first and reply-first ordering and redelivery of the same type. Both types share a notification ID. Verify that the Worker handles the relay's accepted and duplicate outcomes and acknowledges each job. Verify separation by owner, post, and key, rejection of invalid jobs without delivery, and exclusion of secrets from logs.
