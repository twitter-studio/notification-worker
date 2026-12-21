import { z } from "zod";
import { discardBody, readBody } from "./body";
import { ConfigError, xRelayTargets } from "./config";
import type { X_NOTIFICATION_TYPES } from "./normalize";
import type { pairingStore } from "./pairing-store";
import type { RelayDeps } from "./relay";

type NotificationType = (typeof X_NOTIFICATION_TYPES)[number];
type Store = NonNullable<ReturnType<typeof pairingStore>>;

/**
 * One X subscription. Send direction in OpenAPI's `filter.direction`. The overview treats
 * `filter.qualifiers.direction` as equivalent.
 */
type Spec = { event_type: string; direction?: "inbound" };

/**
 * Subscriptions by notification type. DMs require separate subscriptions for classic DMs and X
 * Chat.
 */
const specs: Record<NotificationType, Spec[]> = {
  mention: [{ event_type: "post.mention.create" }],
  reply: [{ event_type: "post.reply.create" }],
  quote: [{ event_type: "post.quote.create" }],
  retweet: [{ event_type: "post.repost.create" }],
  like: [{ event_type: "like.create", direction: "inbound" }],
  follow: [{ event_type: "follow.follow", direction: "inbound" }],
  dm: [{ event_type: "dm.received" }, { event_type: "chat.received" }],
};

/**
 * Append Worker and attempt IDs to form `tweetbox-worker-connect-<worker>-<attempt>`. This
 * identifies our subscriptions after record loss without touching other Workers on the same X app.
 * It also isolates this attempt when recovering from an unknown creation outcome.
 */
export const workerTag = "tweetbox-worker-connect";

/** Tag prefix for subscriptions created by this Worker. */
function workerPrefix(workerID: string): string {
  return `${workerTag}-${workerID}-`;
}

/** Timeout for each outbound request. */
const callTimeout = 10_000;

/**
 * Scopes for the selected subscriptions. Always include users.read for identity verification and
 * offline.access to refresh webhook authorization before expiry.
 */
export function scopesFor(types: readonly NotificationType[]): string[] {
  const scopes = new Set(["tweet.read", "users.read", "offline.access"]);
  if (types.includes("like")) scopes.add("like.read");
  if (types.includes("dm")) scopes.add("dm.read");
  return [...scopes];
}

const api = "https://api.x.com";
/** Limit the ID format so values such as `..` cannot redirect DELETE requests to another path. */
const SubscriptionID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Row = z.object({
  subscription_id: SubscriptionID,
  event_type: z.string(),
  webhook_id: z.string().optional(),
  tag: z.string().optional(),
  filter: z
    .object({
      user_id: z.string().optional(),
      direction: z.string().optional(),
      qualifiers: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});
type Subscription = z.infer<typeof Row>;
const Page = z.object({
  data: z.array(Row).optional(),
  meta: z.object({ next_token: z.string().optional() }).optional(),
});
const Created = z.object({
  data: z.object({ subscription: z.object({ subscription_id: SubscriptionID }) }),
});
const Deleted = z.object({ data: z.object({ deleted: z.literal(true) }) });

/** Limit the X response size before parsing JSON. Return undefined for an unreadable response. */
export async function readJSON(response: Response, limit = 65_536): Promise<unknown> {
  const body = await readBody(response, limit).catch(() => undefined);
  if (body === undefined || body.length === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

/**
 * Limit X API calls to ten seconds each. Stop at the deadline to stay within the processing or
 * cleanup window. Workers fetch does not support redirect mode "error", so use "manual" and reject
 * 3xx responses (#33).
 */
async function call(
  deps: RelayDeps,
  method: "GET" | "POST" | "DELETE",
  path: string,
  token: string,
  options: { body?: unknown; deadline?: number | undefined } = {},
): Promise<Response | undefined> {
  const { body, deadline = Number.POSITIVE_INFINITY } = options;
  const left = deadline - Date.now();
  if (left <= 0) return undefined;
  return deps
    .fetch(`${api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(Math.min(callTimeout, left)),
    })
    .catch(() => undefined);
}

function direction(row: Subscription): unknown {
  return row.filter?.direction ?? row.filter?.qualifiers?.direction;
}

/**
 * Does the subscription cover the selected event type? Extra filters beyond direction, such as a
 * post ID, restrict coverage.
 */
function covers(row: Subscription, spec: Spec): boolean {
  return (
    row.event_type === spec.event_type &&
    direction(row) === spec.direction &&
    Object.keys(row.filter?.qualifiers ?? {}).every((key) => key === "direction")
  );
}

/**
 * Read all pages of the account's subscriptions. Optionally filter by webhookID. Return undefined
 * on read failure.
 */
async function listSubscriptions(
  recipient: string,
  bearer: string,
  deps: RelayDeps,
  options: { webhookID?: string | undefined; deadline?: number | undefined } = {},
): Promise<Subscription[] | undefined> {
  const { webhookID, deadline } = options;
  const rows: Subscription[] = [];
  const query = new URLSearchParams({ max_results: "100", user_id: recipient });
  // Allow enough 100-item pages to cover the 1,500-subscription limit.
  for (let page = 0; page < 16; page += 1) {
    const response = await call(deps, "GET", `/2/activity/subscriptions?${query}`, bearer, {
      deadline,
    });
    if (response?.status !== 200) {
      await discardBody(response);
      return undefined;
    }
    const parsed = Page.safeParse(await readJSON(response, 1_048_576));
    if (!parsed.success) return undefined;
    rows.push(
      ...(parsed.data.data ?? []).filter(
        (row) =>
          row.filter?.user_id === recipient &&
          (webhookID === undefined || row.webhook_id === webhookID),
      ),
    );
    const next = parsed.data.meta?.next_token;
    if (next === undefined) return rows;
    query.set("pagination_token", next);
  }
  return undefined;
}

/** IDs of this Worker's subscriptions (tags starting with workerPrefix). */
function workerRows(rows: readonly Subscription[], workerID: string): string[] {
  return rows
    .filter((row) => row.tag?.startsWith(workerPrefix(workerID)) === true)
    .map((row) => row.subscription_id);
}

/**
 * Use the user's token to create missing subscriptions. Record each one immediately so later
 * failures cannot leave untracked subscriptions. Reuse manual subscriptions without recording them.
 * Recover subscriptions with this Worker's tag even if a record was lost or another device created
 * them. Paired routes protect them from cleanup.
 * On failure, roll back only this attempt's creations and return false. Scheduled cleanup retries
 * failed deletions. New subscriptions have no expiry. Reuse existing time-limited subscriptions as
 * documented.
 */
export async function ensureSubscriptions(options: {
  store: Store;
  recipient: string;
  types: readonly NotificationType[];
  webhookID: string;
  userToken: string;
  bearer: string;
  workerID: string;
  attempt: string;
  deadline: number;
  /** Extend processing until this time before rollback. Return false if the marker has expired. */
  extendLease: (until: number) => Promise<boolean>;
  deps: RelayDeps;
}): Promise<boolean> {
  const { store, recipient, types, webhookID, userToken, bearer, workerID, deadline, deps } =
    options;
  const tag = `${workerPrefix(workerID)}${options.attempt}`;
  const created: string[] = [];
  const list = () => listSubscriptions(recipient, bearer, deps, { webhookID, deadline });
  let marked = false;
  try {
    let existing = await list();
    if (existing === undefined) return false;
    await store.recordSubscriptions(recipient, workerRows(existing, workerID));
    for (const spec of [...new Set(types)].flatMap((type) => specs[type])) {
      if (existing.some((row) => covers(row, spec))) continue;
      // Skip requests after the deadline. An unsent request cannot have created anything.
      if (Date.now() >= deadline) throw new Error("deadline");
      // Mark the account for reconciliation before creating a subscription. If the request is
      // interrupted, scheduled cleanup can recover it from the list. Only clear the marker during
      // cleanup when no connection is in progress.
      if (!marked) {
        await store.markUnsure(recipient);
        marked = true;
      }
      const response = await call(deps, "POST", "/2/activity/subscriptions", userToken, {
        body: {
          event_type: spec.event_type,
          filter: { user_id: recipient, ...(spec.direction ? { direction: spec.direction } : {}) },
          webhook_id: webhookID,
          tag,
        },
        deadline,
      });
      const status = response?.status;
      const parsed =
        response !== undefined && (status === 200 || status === 201)
          ? Created.safeParse(await readJSON(response))
          : undefined;
      await discardBody(response);
      if (parsed?.success) {
        created.push(parsed.data.data.subscription.subscription_id);
        await store.recordSubscriptions(recipient, [parsed.data.data.subscription.subscription_id]);
        continue;
      }
      // Any 4xx other than 409 confirms creation failed.
      if (status !== undefined && status >= 400 && status < 500 && status !== 409)
        throw new Error("create");
      // Recheck the list after an unknown outcome (no response, unreadable 2xx, 3xx, or 5xx) or a
      // conflict (409). Only claim this attempt's tag for rollback so another device's subscription
      // survives.
      const again = await list();
      if (again !== undefined) {
        for (const row of again)
          if (row.tag === tag && !created.includes(row.subscription_id))
            created.push(row.subscription_id);
        await store.recordSubscriptions(recipient, workerRows(again, workerID));
        existing = again;
        if (again.some((row) => covers(row, spec))) continue;
      }
      // Creation is still uncertain. The list may update later, so let scheduled cleanup reconcile
      // it.
      throw new Error("create");
    }
    return true;
  } catch {
    // Roll back using the user's token that created the subscriptions. App-only deletion remains
    // unverified. Ignore the creation deadline during rollback and extend the processing marker
    // while deleting. Duplicate deletes by cleanup are harmless.
    // Skip rollback if the marker has expired. Another connection could be using these
    // subscriptions already. Their IDs remain recorded for cleanup when unused.
    const extended = await options
      .extendLease(Date.now() + created.length * callTimeout + 60_000)
      .catch(() => false);
    if (!extended) return false;
    const { deleted } = await deleteSubscriptions(created, userToken, deps);
    await store.forgetSubscriptions(recipient, deleted).catch(() => undefined);
    return false;
  }
}

/**
 * Return IDs confirmed deleted by deleted: true and IDs skipped at the deadline. A 404 might only
 * mean the token cannot see a subscription, so it cannot confirm deletion.
 */
export async function deleteSubscriptions(
  ids: readonly string[],
  token: string,
  deps: RelayDeps,
  deadline = Number.POSITIVE_INFINITY,
): Promise<{ deleted: string[]; unsent: string[] }> {
  const deleted: string[] = [];
  for (const [index, id] of ids.entries()) {
    // Allow time for a full attempt to avoid mistaking a shortened timeout for an X failure.
    if (deadline - Date.now() < callTimeout) return { deleted, unsent: ids.slice(index) };
    if (!SubscriptionID.safeParse(id).success) continue;
    const response = await call(deps, "DELETE", `/2/activity/subscriptions/${id}`, token, {
      deadline,
    });
    const gone = response?.status === 200 && Deleted.safeParse(await readJSON(response)).success;
    await discardBody(response);
    if (gone) deleted.push(id);
  }
  return { deleted, unsent: [] };
}

/** Time budget for scheduled cleanup. */
export const cleanupBudget = 4 * 60_000;

/**
 * Delete this Worker's subscriptions when an account has no paired routes, valid codes, pending
 * verified connections, or manual destinations. Reconcile any creation attempts against tagged
 * subscriptions first. Forget only confirmed deletions and retry the rest during scheduled cleanup.
 * Stop sending requests after `budget`. Block connections to this account for one extra minute.
 */
export async function releaseWorkerSubscriptions(
  env: Env,
  store: Store,
  recipient: string,
  deps: RelayDeps,
  budget = cleanupBudget,
): Promise<void> {
  const bearer = env.X_APP_BEARER_TOKEN ?? "";
  if (bearer.length === 0) return;
  if (xRelayTargets(env, true).some((target) => target.recipient === recipient)) return;
  const release = await store.beginRelease(recipient, Date.now() + budget + 60_000);
  if (release === undefined) return;
  const deadline = Date.now() + budget;
  let failed = true;
  let retryAt: number | undefined;
  // Retry unsent requests at the next scheduled run without counting them as failures. Count
  // timeouts after sending so we back off instead of retrying every five minutes while X is
  // unresponsive.
  let unsentAny = false;
  try {
    let ids = release.ids;
    let listFailed = false;
    if (release.unsure && Date.now() >= deadline) unsentAny = true;
    else if (release.unsure) {
      // Look across all webhooks so we can find tagged subscriptions even after webhook replacement
      // or configuration loss.
      const workerID = await store.workerID();
      const listedAt = Date.now();
      const rows = await listSubscriptions(recipient, bearer, deps, { deadline });
      if (rows === undefined) listFailed = true;
      else {
        retryAt = await store.adoptSubscriptions(recipient, workerRows(rows, workerID), listedAt);
        ids = [...new Set([...ids, ...workerRows(rows, workerID)])];
      }
    }
    const { deleted, unsent } = await deleteSubscriptions(ids, bearer, deps, deadline);
    if (unsent.length > 0) unsentAny = true;
    const tried = ids.filter((id) => !unsent.includes(id));
    let gone = deleted;
    if (deleted.length < tried.length) {
      // After a failed deletion, only treat an absent ID as deleted if the unfiltered list includes
      // at least one known ID. Otherwise the bearer token may lack visibility, so keep the records.
      const rows = await listSubscriptions(recipient, bearer, deps, { deadline });
      const visible = new Set((rows ?? []).map((row) => row.subscription_id));
      if (ids.some((id) => visible.has(id)))
        gone = tried.filter((id) => deleted.includes(id) || !visible.has(id));
    }
    await store.forgetSubscriptions(recipient, gone);
    failed = listFailed || gone.length < tried.length;
    // If any sent request failed, apply the longer backoff to unsent requests too.
    if (unsentAny && !failed)
      retryAt = Math.min(retryAt ?? Number.POSITIVE_INFINITY, Date.now() + 5 * 60_000);
  } finally {
    await store.endRelease(recipient, { failed, retryAt }).catch(() => undefined);
  }
}

/**
 * Clean up subscriptions left without routes after unused codes expire or the app exits
 * mid-pairing. Bound the batch size and rotate the starting account to give every account a turn
 * within the subrequest limit.
 */
export async function cleanupWorkerSubscriptions(
  env: Env,
  store: Store,
  deps: RelayDeps,
  limit = 3,
): Promise<void> {
  // Exclude accounts with manual destinations before counting the batch. If invalid settings
  // prevent reading manual destinations, skip cleanup because we cannot tell which subscriptions
  // are safe to delete.
  let manual: Set<string>;
  try {
    manual = new Set(xRelayTargets(env, true).map((target) => target.recipient));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(JSON.stringify({ event: "invalid_configuration", setting: error.setting }));
    return;
  }
  const recipients = (await store.cleanupCandidates()).filter(
    (recipient) => !manual.has(recipient),
  );
  const start = recipients.length === 0 ? 0 : Math.floor(Math.random() * recipients.length);
  // Share a deadline across the run to avoid overlapping the next run in five minutes.
  const runDeadline = Date.now() + cleanupBudget;
  for (const recipient of [...recipients.slice(start), ...recipients.slice(0, start)].slice(
    0,
    limit,
  )) {
    // Defer work to the next scheduled run if time is too short for an attempt.
    const left = runDeadline - Date.now();
    if (left < 30_000) break;
    await releaseWorkerSubscriptions(env, store, recipient, deps, left).catch(() => undefined);
  }
}
