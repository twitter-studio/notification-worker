# ADR-0006 — Rate-limit the pairing API before accessing the Durable Object

Status: Accepted / 2026-11-16. Applies to #93.

## Context

The unauthenticated `/v1/pairing/challenge` endpoint invoked transactions on the Durable Object shared with delivery even for nonexistent pairing codes. Other management endpoints could also reach storage with credentials that merely matched the expected format.

## Decision

Apply the existing `CONNECT_LIMITER` to all requests under `/v1/pairing`, including the GET version check because it also reads storage. Use `pairing:` and the source IP as the key. Limit all pairing endpoints combined to 10 requests per 60 seconds. Group IPv6 by /64 using the existing `sourceKey`. Use separate keys for `/connect`, `/setup`, and OAuth. Return 429 with `Retry-After: 60` on excess requests and 503 when the binding is missing. In both cases, skip all storage methods.

## Alternatives considered

A process-local Map would allow requests through other isolates to bypass the limit. A new Durable Object would increase storage work before the protection took effect. Reuse the existing Rate Limiting binding.

## Consequences and outstanding checks

We reviewed the [Cloudflare specification](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) on 2026-11-16. Limits are approximate per location. They impose no strict cap on total requests or cost across distributed sources. Users sharing an IP also share the allowance. Manual deployment configurations must include `CONNECT_LIMITER`. This creates no new billable resources. Before deploying, verify availability on the user's plan, the live binding and namespace, and whether a WAF is in place under #93 and notification-docs#66. A local dry run alone cannot confirm the live configuration.
