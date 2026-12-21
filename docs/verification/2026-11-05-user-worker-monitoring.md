# OPS-002 — User Worker monitoring verification (2026-11-05 JST)

[OPS-002 #12](https://github.com/twitter-studio/notification-worker/issues/12) covers implementation [PR #14](https://github.com/twitter-studio/notification-worker/pull/14). Times below are UTC.

## Approval and scope

The owner approved updating the existing `notification-worker`, monitoring the existing queue every five minutes with cron, creating one alert limited to that Worker, sending one test email to the approved recipient, and retaining a successful configuration. CLI deployment was an exception to the GitHub Environment rule. Automated HTTP verification was limited to 100 requests within two hours. The scope excluded new databases, queues, secrets, permissions, plan changes, X API calls, subscriptions, posts, and APNs sends.

The failure plan was to remove the new alert and cron schedule and restore the previous disabled configuration. We saved the previous Worker settings, cron schedule, and active version in protected files on the Mac. This record contains no secrets or personal information.

## Before deployment

- Implementation on `main` was `327ce7766a10c402201e2b3da0eace3015212819`. We verified a clean working tree before deployment.
- Previous active version `0c240696-7da6-424c-8b37-ab8cb3cd832e` had no cron job and disabled X and mock endpoints.
- We retained the Workers `usage_model: standard`, three existing secrets, and variables.
- Cloudflare listed `custom_analytics` / `sql_api` as available alert types. Four custom monitors existed. None had the proposed user Worker alert name.
- We reviewed official pricing for Workers requests, CPU, logs, and Queues message operations. The additional cron job runs 288 times a day. It sends no new messages and needs no management token on the Worker. Approval covered possible usage charges depending on current consumption. The billing API returned 403 with existing permissions. We kept permissions unchanged and did not obtain total charges or remaining quota. GraphQL Analytics on the same account reported 339 requests and 2,856,547 μs total CPU since November 1. These are estimates only. Billing records may differ.

## After deployment

We deployed version `95ef5c05-28bd-49d8-bb35-7652077b0ebd` at 14:59:18.

| Check            | Result                                                                   |
| ---------------- | ------------------------------------------------------------------------ |
| Cron             | One `*/5 * * * *` schedule registered                                    |
| Queue            | Backlog count 0, bytes 0                                                 |
| Secrets          | All three existing secrets retained                                      |
| `/health`        | 200                                                                      |
| `/webhooks/x`    | 404                                                                      |
| `/webhooks/mock` | 404                                                                      |
| Observability    | Query redaction enabled, sampling 1, invocation logs and traces disabled |

We created the alert disabled and waited for the first heartbeat before enabling it. The SQL query targets the account, Worker, and event. It detects a backlog aged 15 minutes or of unknown age, storage, relay, or metrics failures, discarded jobs, and missing heartbeats for 10 minutes. Evaluation runs every five minutes with a one-hour renotification interval.

## Cron and alert checks

By 15:11:27 the SQL aggregate included a `queue_state` heartbeat. We observed one heartbeat, zero attention events, and zero backlog. Sampling and other factors make the aggregates approximate. The alert SQL returned `value: 0` (healthy).

We enabled “Tweetbot user worker critical” and used the API to verify that the SQL, threshold, window, and recipient matched the prepared configuration. Evaluation interval was five minutes, window 10 minutes, and renotification interval one hour. By 15:12:57 the API call for the one approved test send had succeeded. The owner later confirmed receipt of that email. An immediate query to the send history API returned zero matching entries, so recording in that history remains unverified. We sent no additional tests.

We rechecked the final active version, cron job, and disabled endpoints. We left all five existing alerts unchanged and added only the one new alert. To preserve cron on future deployments, we also applied the verified configuration to the protected deployment settings on the Mac, saving the original under another name.

## Outstanding checks

The owner confirmed receipt of the test email. We did not inject an actual failure to test automated alerting. This result leaves X delivery, APNs delivery, live incident alerting, and production release checks outstanding. The original unidentified notification also remains unresolved under [QA-002 #11](https://github.com/twitter-studio/notification-worker/issues/11).

## References

- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Cron changes can take up to 15 minutes to propagate](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Monitors SQL and sampling](https://developers.cloudflare.com/notifications/monitors/)
