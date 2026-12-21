# Initial X webhook connection verification

2026-11-04. Related issue [RELEASE-001](https://github.com/twitter-studio/notification-docs/issues/3). We deployed `1f15b7e7ebb2085ad931d880f39c8fa7b6bf0d8c`. Review and verification covered X ingestion in PR #5 and the user authorization CLI in PR #7.

## Approval and scope

The owner approved creation of a user Worker and queue, storage of three secrets, initial deployment by CLI, identity verification, webhook registration, and CRC verification. The owner granted a one-time exception to the protected GitHub Environment deployment rule. Limits were 10 X API requests, USD 1 of existing credit, 100 automated HTTP verification requests, and two hours. Event subscriptions, post retrieval, posting actions, new D1 databases, and Cloudflare plan changes were out of scope.

We paused when we could not verify billing terms in the old portal. With additional approval, we created `Tweetbot Notification Sandbox` in the new Console. The existing `Tweetbot Studio` app appeared there, and the owner moved it from the old Free project to Pay Per Use Development. The Console indicated that keys, tokens, and the app ID would remain unchanged. We created no new app.

With further approval, we set the billing cycle spending limit to USD 1 and confirmed both a successful save and `$1.00` on screen. The owner bought the minimum of USD 5. Immediately afterward, we verified a USD 5 balance, USD 0 spent that cycle, and automatic top-up unavailable. After verification, the credits API returned 200 with USD 5 prepaid and USD 5 free, for USD 10 total. We did not calculate charges from that balance because free credits and reporting delays could affect it. A conflict with manual browser activity prevented a final Console check of actual usage. The purchase amount and API spending cap are separate settings.

## Resources and configuration

| Item            | Setting                                                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| User Worker     | `notification-worker`                                                                  |
| Worker URL      | `https://notification-worker.zunda-dev.workers.dev`                                    |
| Queue           | `notification-x-events`                                                                |
| Queue retention | `86400` seconds specified at creation                                                  |
| Consumer        | Batch size 1, wait 1 second, concurrency 1, 5 retries                                  |
| Relay           | Existing sandbox at `notification-service.zunda-dev.workers.dev`                       |
| Secrets         | `X_OAUTH2_CLIENT_SECRET`, `RELAY_TOKEN`, and an independent random `X_EVENT_ID_SECRET` |
| Final state     | `ENABLE_X_ACTIVITY=false`, `ENABLE_MOCK_EVENTS=false`                                  |
| Observability   | Query redaction enabled, invocation logs and traces disabled                           |

Queue creation and `wrangler queues info notification-x-events` succeeded. We confirmed that `notification-worker` was the sole producer and sole consumer. The bulk secret operation saved all three secrets. The user token and app-only bearer token remained in owner-only files on the Mac, outside the Worker and the operator's D1 database. We used the relay credential the owner rotated in the app.

The observability settings above reflect the deployed configuration. We did not inspect the metadata Cloudflare actually includes in logs. This record omits credentials, the owner's ID, authorization codes, CRC tokens, webhook IDs, and response bodies.

## Results

We made only the four X API requests below. Before each request, we incremented a local counter containing no secrets. We disabled redirects and automatic retries and limited response bodies to 64 KiB. Tokens went from memory into HTTP headers, never through command arguments.

| Request                | Result                                         |
| ---------------------- | ---------------------------------------------- |
| `GET /2/users/me`      | 200. The account matched the authorized owner. |
| `GET /2/webhooks`      | 200. No existing webhooks.                     |
| `POST /2/webhooks`     | 200. The URL matched and `valid: true`.        |
| `GET /2/usage/credits` | 200. USD 5 prepaid, USD 5 free, USD 10 total.  |

We registered `/webhooks/x` and enabled it only for CRC. It accepted the actual X challenge. This confirms compatibility between the service's character restrictions and this particular CRC token. Future token formats may differ.

### Deployment and verification sequence

1. Ran `wrangler deploy --dry-run` with the dedicated configuration successfully.
2. Deployed the initial version `f2979d1e-fb41-4282-b305-234ef5c3c3df` with both endpoints disabled.
3. Saved the three secrets.
4. Verified that `/health` returned 200 and `/webhooks/x` and `/webhooks/mock` returned 404.
5. Enabled only the X endpoint in version `5a821329-d09e-4c16-8b6f-c9c4ebbca514`.
6. Registered one webhook with X and verified `valid: true`.
7. Disabled the endpoint again in `finally` and redeployed. The final version was `97ed5a2e-a7f5-4281-a09f-480a3b383448`.
8. Confirmed another 200 on `/health` and 404 on both endpoints.

Six direct HTTP checks against the app and four X API requests totaled 10 requests. CLI operations against the Cloudflare management API ran separately. Initial connection finished within two hours. We created no event subscription and did not verify live queue processing or APNs delivery in this test.

## Retained resources and next checks

We kept the Worker, queue, secrets, and registered webhook for the next test. The operator's API, D1, and device registrations remained unchanged.

The disabled X endpoint returns 404 to subsequent periodic CRC checks. The registration result `valid: true` may lapse. For the next approved test, enable the endpoint, read the webhook status, and reverify if needed before subscribing.

Remaining checks include the following.

- Recheck final usage, spending limit, and automatic top-up status.
- Check user token expiration. This authorization covered only `tweet.read users.read` with no refresh token.
- Get additional approval covering cost, duration, and removal for expiring subscriptions limited to the owner's mentions and direct replies.
- Check real event signatures, relay delivery through the queue, APNs delivery, and notification taps.
- Monitor backlog and discards. Exercise unsubscription, revocation, secret rotation, and resource cleanup in the live environment.
- Decide on production App Attest / APNs, invitation-only access, and public release.

## Repository checks

On the branch adding this record, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `git diff --check` succeeded. All 58 workerd tests and 19 OAuth CLI tests passed. The build ran in dry-run mode without deploying. The initial lint failed on Markdown table formatting. Formatting with Biome and rerunning resolved it.

This documentation-only PR left the existing code identical to what we deployed. Under the repository rules at the time, docs-only changes were outside the code review agent's scope.

## References

- [Webhook API](https://docs.x.com/x-api/webhooks/introduction) — app-only bearer token for management, client secret for signatures and CRC.
- [Webhook registration](https://docs.x.com/x-api/webhooks/create-webhook) — registration URL and `valid` in the response.
- [X pricing and credits](https://docs.x.com/x-api/getting-started/pricing) — balance, spending cap, and automatic top-up.
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) — free quota, retention, and extra operations from retries.
