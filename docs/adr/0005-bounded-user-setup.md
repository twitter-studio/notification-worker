# ADR-0005 — Initial pairing with expiring subscriptions and a recovery ledger

On 2026-11-10, [ADR-0008](https://github.com/twitter-studio/notification-docs/blob/main/docs/adr/0008-app-driven-notification-setup.md) and [in-app pairing](../../ops/production-setup.md) superseded the normal setup procedure described here. This ADR preserves the earlier decision. The old CLI has been removed.

Status: Accepted / 2026-11-05. Applies to [USER-002 #13](https://github.com/twitter-studio/notification-worker/issues/13). Specifies user authorization and the bring-your-own (BYO) configuration in the design. The notification API contract and event normalization remain unchanged.

## Context

Initial pairing involves the user's X, Cloudflare, and relay credentials. OAuth alone cannot verify account identity, CRC, or successful unsubscription. A lost creation response or interrupted process must not cause repeated creation attempts that leave subscriptions running indefinitely.

## Decision

Divide the local Node CLI into plan, run, and recover. Exclude Cloudflare provisioning, deployment, and secret storage. OPS-003 covers deployment through protected GitHub Environments and its permissions. Limit webhook management to matching existing webhooks and reverifying CRC. Leave app and webhook creation, billing configuration, and acceptance of terms to the owner.

The run step checks for a dedicated app, minimal scopes, tokens issued under the same client ID, matching account identity, available credit, and time-limited owner approval. Create one mention subscription and one reply subscription addressed to the owner, both with explicit 30-minute expirations. Recheck approval and token expiry before every normal request. Keep subscription expiry within both windows. Refuse to proceed if the owner already has subscriptions. Prevent concurrent management operations. The API cannot directly prove an app-only bearer token's client ID here. The owner supplies credentials from the same dedicated app, and webhook registration checks help detect mix-ups.

Before each request, atomically save the cumulative count in a mode `0600` ledger. Cap normal requests at 12 and all requests including cleanup at 20. Use an exclusive lock in a single directory. Record the plan and tag before creation. If the response is lost, match the tag, account, webhook, and type to identify subscriptions from this run. Recovery uses the remaining budget in the same ledger only for removal and verification of absence. It never creates or extends subscriptions. A ledger write failure must prevent additional network requests.

Unsubscribe on expiry, Ctrl-C, or ordinary failure. Forced termination or outages can prevent cleanup, so expiration and manual recovery remain necessary. More pages in a listing mean verification is incomplete. CLI success establishes only that this run's subscriptions are gone. Check Worker shutdown, APNs delivery, and spending limits separately. Include endpoint shutdown and queue drain checks in the operating procedure.

## Constraints and verification

The original design omitted offline.access from the user's token and provided neither indefinite operation nor automatic renewal. Never assume that expiration implies unsubscription. A credit balance does not reveal console spending caps or automatic top-up settings. The approval file documents the owner's confirmation and provides no independent access control. A request limit cannot bound the number of delivery events triggered by third parties.

Limit HTTP destinations, sizes, timeouts, and redirects. Restrict public output to fixed states, counts, and deadlines. Keep owner IDs, webhook IDs, secrets, and response bodies out of logs. Never reset the budget by deleting the ledger manually. The [setup guide](../../ops/setup.md) records procedures, primary sources, and recovery conditions. A live X connection requires separate scope approval.

## Ongoing subscription management

Issue #47 retired the CLI for time-limited and ongoing subscriptions. The app now authorizes the user through the Worker and sets up the selected subscriptions. On disconnection, the Worker cleans up only subscriptions it created and preserves preexisting manual subscriptions.

## Maintaining OAuth authorization

Following reports that webhook delivery still requires a valid user token after pairing, request `offline.access` at connection time. Store the refresh token in the user's Durable Object and use cron to renew it before expiry. See [Renew X authorization before expiry](../../README.md#renew-x-authorization-before-expiry) for storage, deletion, and failure handling. Never persist access tokens or pass credentials to the operator's relay. Maintain authorization without recreating subscriptions. This revises the earlier assumption that user tokens were needed only during pairing.

If a refresh token proves invalid, delete it. Keep a per-user reauthorization flag and the scope names required by existing destinations (#112). Return `reauthorization_required: true` to each device for that user only when necessary, in the settings response authenticated with the management key. Clear this state after saving a new grant or cleaning up an unused grant. Limit diagnostic logs to the HTTP status and predefined error classifications.
