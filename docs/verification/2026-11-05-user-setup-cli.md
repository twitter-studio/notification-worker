# USER-003 — Initial setup CLI live connection and shutdown

[USER-003 #20](https://github.com/twitter-studio/notification-worker/issues/20) covers implementation [PR #19](https://github.com/twitter-studio/notification-worker/pull/19). We ran revision `3af479797dc627e306cc198217bc94b63c36aa0f` in the existing sandbox on 2026-11-05 after owner approval of the scope.

## Approval and prerequisites

The test used only the existing Tweetbot Studio app, authorized account owner, user Worker, queue, and webhook. It involved no new resources, secret issuance, permission or plan changes, additional purchases, automatic top-ups, posts, or synthetic events. We obtained a new user token under the same `tweet.read users.read` scopes and stored it in a mode 0600 file in a dedicated mode 0700 directory on the Mac. The previous token file remained intact.

The pricing page stayed blank after reload. The owner used another screen to confirm a USD 9.97 balance, a USD 1 billing cycle spending limit, and automatic top-up off. Before subscribing, the CLI independently verified that at least USD 1 remained. This record confirms the billing settings and connection test only. Actual charges remain unconfirmed.

The one-time CLI deployment exception covered temporary activation of the existing Worker and restoration to its disabled state. Before deployment we checked the target account, Worker, source HEAD, working tree, destination, account owner, queue, cron schedule, public fetch, and disabled previews against the existing configuration. The helper script received independent code and security reviews. We fixed a path that could skip deactivation after a failed record write before restoration. We ran the script after a clean follow-up review.

## Results

The test began at 10:38 JST. We set subscription expiry to 11:08 but stopped early after confirming creation and verified that both subscriptions were gone.

| Check                  | Result                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| plan                   | Zero network requests or live operations                                                                     |
| OAuth                  | One token exchange, minimal scopes, saved successfully with client ID                                        |
| Identity               | ID and username matched the configuration                                                                    |
| Existing webhook       | ID, URL, and valid CRC state matched the configuration                                                       |
| Before subscription    | No subscription for the target owner and no further pages                                                    |
| Creation               | One mention and one reply subscription, checked against this run's tag, owner, webhook, and 30-minute expiry |
| Early stop             | Sent SIGINT after CLI ready, deleted both subscriptions, confirmed absence in the list                       |
| CLI ledger             | finished / cleaned, two deletions, 12 requests in total                                                      |
| Live X API total       | One OAuth exchange + 12 CLI requests = 13, within the approved maximum of 21                                 |
| Worker restoration     | X/mock settings false, health 200, X GET/POST and mock POST all 404                                          |
| Queue                  | Zero messages and bytes                                                                                      |
| Retained configuration | Five-minute cron job, names of three existing secrets, and one existing enabled alert verified               |
| Monitoring aggregates  | Three heartbeats, zero attention, no new enqueued records in a window including 15 minutes before testing    |

We deployed once to enable and once to disable. Direct Cloudflare management API checks totaled 13 requests (all 200). Public endpoint checks totaled five requests (GET for health and both paths, POST for X and mock). The 13-request ledger excludes internal Wrangler management requests during deployment. The test finished within two hours. After restoration, disabled version `678c32b3-edce-4391-ab5e-621f4bb3c50b` received 100% of traffic.

We verified live X GET, POST, and DELETE operations and the flow from creating time-limited subscriptions to removing them on SIGINT. We explicitly deployed the disabled configuration instead of relying on rollback alone and compared management settings with public endpoint behavior. Existing monitoring, queue, webhook, and secrets remain intact.

## Outside the test

- PUT reverification after invalid CRC. The existing registration was valid.
- Delivery from new posts, APNs acceptance, OS display, or notification taps. No one posted manually or triggered APNs sends during this test.
- Natural termination after 30 minutes, forced termination or power loss, live API failures, or live recovery with recover. Synthetic recovery tests provide separate evidence.
- Another user's first Cloudflare deployment, the GitHub Environment deployment workflow, indefinite subscriptions, production APNs/App Attest, and confirmed costs under normal load.

This record omits secrets, user IDs, webhook IDs, subscription IDs, tags, and API response bodies. Individual ledgers and credentials remain in protected storage on the Mac. See the [setup guide](../../ops/setup.md) and [ADR-0005](../adr/0005-bounded-user-setup.md).
