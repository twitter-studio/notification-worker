# ADR-0003 — User Worker metrics and queue monitoring

Status: Accepted / 2026-11-04. Applies to [OPS-002 #12](https://github.com/twitter-studio/notification-worker/issues/12) and [QA-002 #11](https://github.com/twitter-studio/notification-worker/issues/11).

## Decision

Run `X_EVENTS.metrics()` on the existing binding from a five-minute cron job. Record the backlog count, bytes, and age of the oldest message without adding a management token, database, or queue. Alert on a backlog aged 15 minutes, a backlog of unknown age, or a metrics failure. Detect monitoring outages when the last 10 minutes contain no heartbeat.

Record webhook storage successes and failures, relay outcomes, and queue discards using predefined categories and numbers. Count mentions and replies without retaining post IDs or HMAC correlation keys. Keep the current deduplication behavior.

Consolidate alerts into one Cloudflare Monitors SQL query scoped to the account and Worker. Keep it disabled until recipients, quotas, permissions, and costs are verified. Configure it separately from monitoring for the operator's notification relay.

## Alternatives considered

The existing binding supplies the metrics, so placing a Cloudflare management token on the Worker is unnecessary. Adding post identifiers to logs would collect personal data beyond what notification monitoring requires. Incident detection here needs no new persistent ledger. Treat log aggregates as estimates.

## Verification and limitations

Use the queue binding in workerd with synthetic data to verify counts, thresholds, failures, timeouts, and exclusion of secrets. Sampling and delays in log ingestion and cron scheduling prevent guarantees about precise delivery counts or timing. The original unidentified notification remains unresolved. Any new live X test requires separate approval. See the [operations guide](../../ops/README.md) for deployment, alert, and device checks.
