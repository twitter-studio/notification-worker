# Monitor your Worker

Set up monitoring for `notification-worker` and its `X_EVENTS` queue independently of the operator's `notification-service` monitoring. Every five minutes, the Worker calls `metrics()` on the queue binding and records the backlog count, bytes, and age of the oldest message. It needs no management API token. Monitoring continues even when the X endpoint is disabled.

## Deploy and enable alerts

1. Review and verify the code. Obtain deployment approval for the target Cloudflare account. Copy `triggers` and `observability` from `wrangler.jsonc` into the deployment configuration (e.g. `wrangler.local.jsonc`). Local `wrangler.local.jsonc` files do not update automatically.
2. After deployment, verify the cron registration and look for `x_worker_observation` with `stage: queue_state` within 10 minutes. Enabling alerts before the first heartbeat triggers a missing-monitor alert.
3. Make a working copy of `worker-monitor.json`. Replace `ACCOUNT_ID` with the 32-character account ID, `WORKER_NAME` with your Worker's name, and `ALERT_EMAIL` with the approved recipient. Avoid SQL string values containing quotation marks or similar characters. Check that the query covers only your Worker.
4. Validate the SQL in Cloudflare under **Alerts → Monitors**. For API access, use credentials limited to Notifications Edit and Account Analytics Read for the target account. Keep these credentials off the Worker. Check dataset availability, monitor quotas, and costs. Stop if you would need to change plans or exceed the quota.
5. Check the validation results and recipient, set `enabled` to true, and register the alert. Confirm receipt of a test alert with the intended recipient. The template ships disabled for safety. Tests and builds in this repository never register or send alerts.

The template evaluates the preceding 10 minutes every five minutes. It returns 1 if any condition below is true. The alert threshold is 1 or higher, with a one-hour notification interval.

| Condition                                                                                           | Signal                                                         |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| No heartbeat for 10 minutes                                                                         | Sum of `heartbeat_count` is zero or there are no matching logs |
| Backlog aged at least 15 minutes, or backlog with unknown age                                       | `attention_count: 1` in `queue_state`                          |
| Metrics retrieval failure or 10-second timeout                                                      | `metrics_unavailable`                                          |
| Relay outcome other than accepted or duplicate                                                      | `attention_count: 1` in `delivery`                             |
| Queue write failure or discard due to retry limit, expiry, disabled endpoint, or destination change | `enqueue_failed` / `discarded`                                 |

A positive message count or byte count indicates a backlog. The initial operational threshold of 15 minutes does not guarantee delivery time. Cloudflare metrics are approximate. Cron, log ingestion, and alert evaluation can all lag. Mute the relevant alerts during a planned shutdown because intentional discards also trigger alerts. This monitor alone cannot confirm X subscription status or whether APNs displayed a notification on the device.

## Inspect counts by notification type

Logs contain only predefined stage, outcome, and reason names and numeric values. They exclude post IDs, X user IDs, text, event IDs, relay bindings, credentials, and response bodies. Deploy settings that redact URL query strings and disable invocation logs and traces. This cannot guarantee anonymity for all platform metadata.

Limit SQL API queries to your account and Worker. Adjust the time window to match the start and end of verification.

```sql
SELECT attributes['stage'] AS stage,
       attributes['outcome'] AS outcome,
       SUM(attributes['mention_count']) AS mention_count,
       SUM(attributes['reply_count']) AS reply_count,
       SUM(attributes['accepted_count']) AS accepted_count,
       SUM(attributes['duplicate_count']) AS duplicate_count
FROM logs.workersLogs
WHERE accountTag = 'ACCOUNT_ID'
  AND scriptName = 'WORKER_NAME'
  AND timestamp >= NOW() - INTERVAL '30' MINUTE
  AND attributes['event'] = 'x_worker_observation'
GROUP BY attributes['stage'], attributes['outcome']
LIMIT 30
```

Read `enqueued` for incoming events stored and `delivery` for relay outcomes. Counts by type reflect processing attempts at each stage, including incoming redeliveries and queue retries. Never sum stages to count notifications. The SQL API applies adaptive sampling weights to COUNT/SUM, so the results cannot serve as an exact delivery ledger. Group `discarded` events by reason to count jobs that reached the retry limit. Jobs dropped without retry because the relay rejected the credential (401) do not appear in `discarded`. Count `unauthorized` in `delivery` instead.

A mention and a reply for the same account and post share one notification ID. After the relay accepts the first, it treats the other as a duplicate. Each type still counts toward receipt and processing totals, so both can appear for a single notification. Synthetic tests cover the reverse arrival order and redelivery of the same type. These minimal aggregates retain no post correlation data, so logs alone cannot prove that two events concern the same post.

[QA-002 #11](https://github.com/twitter-studio/notification-worker/issues/11) tracks one unidentified notification in the original device test. These aggregates cannot be applied retroactively. Avoid attributing that notification to a duplicate, like, or other cause without evidence. Before another live X test, obtain separate approval covering API calls, event volume, cost, subscription expiry and removal, and the account owner's posts and taps.

## Verification record

During implementation, the alert SQL returned HTTP 200 and value=1 (no new heartbeat) against the live SQL API scoped to the account and Worker. See the [live verification record](../docs/verification/2026-11-05-user-worker-monitoring.md) for approved deployment, cron startup, healthy evaluation, alert activation, and test transmission. Verify email receipt and alerting during real incidents separately. Successful monitoring on the operator's side says nothing about the user's Worker.

## Verify shutdown and recovery

After testing, deploy the configuration with X and mock events disabled. Check the active version, management API settings, and public endpoints. Verify that `/health` returns 200, `/webhooks/x` and `/webhooks/mock` both return 404, and queue message and byte counts are zero. Confirm the cron schedule and alerts remain in place.

During QA-002, rolling back to a disabled version left the management API settings enabled even though the public endpoint returned 404. The cause is unknown. We explicitly redeployed the disabled configuration and confirmed that the settings and live endpoint agreed before ending the test. A successful rollback alone is insufficient evidence of shutdown. See the [verification record](../docs/verification/2026-11-05-qa002.md).

## Official references reviewed on 2026-11-04

- [Queue metrics and approximation limits](https://developers.cloudflare.com/queues/observability/metrics/)
- [Queue binding JavaScript API](https://developers.cloudflare.com/queues/configuration/javascript-apis/)
- [Cloudflare Monitors SQL and sampling](https://developers.cloudflare.com/notifications/monitors/)

Before switching from `x1_`, remove subscriptions, confirm their absence, disable the X endpoint, and verify zero messages and bytes in the queue. Do not reinterpret old jobs or replay past events. This change carries no history forward. See [ADR-0004](../docs/adr/0004-post-notification-dedup.md) and the [QA-002 live connection record](../docs/verification/2026-11-05-qa002.md).

For deployment, see [Connect Tweetbox to your Worker](production-setup.md). For key rotation, shutdown, and deletion, see the [setup guide](setup.md).
