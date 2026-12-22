import { z } from "zod";
import { handler, PairingStore } from "./worker";

export { PairingStore };

declare global {
  namespace Cloudflare {
    // Settings that the deployment form omits (#59).
    interface Env {
      PAIRING_ROUTES?: DurableObjectNamespace<InstanceType<typeof PairingStore>>;
      CONNECT_LIMITER?: RateLimit;
      MOCK_WEBHOOK_SECRET?: string;
      RELAY_TOKEN?: string;
      X_WEBHOOK_ID?: string;
      X_EVENT_NOT_BEFORE?: string;
      X_PREVIEW_BEARER_TOKEN?: string;
      ENABLE_X_NOTIFICATION_PREVIEW?: string;
      ENABLE_X_POST_PREVIEW_LOOKUP?: string;
    }
  }
  interface Env extends Cloudflare.Env {}
}

export const MAX_BODY_BYTES = 16 * 1024;
export const BACKLOG_ALERT_SECONDS = 15 * 60;

export type NotificationType = "mention" | "reply" | "quote" | "retweet" | "like" | "follow" | "dm";
export type StoredRoute = {
  recipient: string;
  routeID: string;
  token: string;
  managementHash: string;
  eventTypes: NotificationType[];
  connectedAt: number;
  dmPreviewKey?: string;
  pairedCode?: string;
  settingsWrites?: number;
  settingsWindowEndsAt?: number;
};
export type PairedRoute = Pick<
  StoredRoute,
  "recipient" | "routeID" | "token" | "eventTypes" | "dmPreviewKey"
>;
export type Authorization = {
  refreshToken: string;
  scopes: string[];
  expiresAt: number;
  next: number;
  failures: number;
};
type Sender = { id: string; username: string; name?: string; profile_image_url?: string };
export type DmPreviewSource = {
  sender?: { [Key in keyof Sender]: Sender[Key] | undefined } | undefined;
} & (
  | { kind: "legacy"; excerpt?: string | undefined }
  | {
      kind: "x_chat";
      sender_id: string;
      conversation_id: string;
      conversation_key_version: string;
      encoded_event: string;
      conversation_key_change_event?: string | undefined;
    }
);
type Login = {
  recipient: string;
  managementHash: string;
  eventTypes: NotificationType[];
};
type Grant = { accessToken: string; userID: string; expires: number; codeHash: string };
type RouteChanges = {
  eventTypes?: NotificationType[];
  dmPreviewKey?: string | null;
  token?: string;
};
type RouteUpdate =
  | { kind: "missing" | "conflict" | "limited" }
  | {
      kind: "updated";
      settings: { event_types: string[]; dm_preview: boolean; reauthorization_required?: true };
    };

/** Outbound calls that a test replaces. */
export type Deps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: Tests inspect jobs in the shape each one expects.
  enqueueX?: (job: any) => Promise<void>;
};

const context: ExecutionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

/** Fakes look at `fetch(url, init)`, but Swift passes a `Request`. */
async function callFake(fake: typeof fetch, request: Request, init?: { signal?: AbortSignal }) {
  const body = request.method === "GET" ? undefined : await request.text();
  return fake(request.url, {
    method: request.method,
    headers: Object.fromEntries(request.headers),
    redirect: request.redirect,
    ...(body ? { body } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  });
}

function withDeps(env: Env, deps?: Deps): Env {
  if (!deps) return env;
  const { enqueueX } = deps;
  return {
    ...env,
    ...(enqueueX ? { X_EVENTS: { send: enqueueX, sendBatch: async () => {} } } : {}),
    TEST_FETCH: {
      fetch: (request: Request, init?: { signal?: AbortSignal }) =>
        callFake(deps.fetch, request, init),
    },
    TEST_SLEEP: {
      fetch: async (request: Request) => {
        await deps.sleep(Number(new URL(request.url).pathname.slice(1)));
        return new Response();
      },
    },
  } as unknown as Env;
}

export function handle(request: Request, env: Env, deps?: Deps): Promise<Response> {
  return handler.fetch(
    request as Parameters<typeof handler.fetch>[0],
    withDeps(env, deps),
    context,
  );
}

/** Calls an internal Swift function. */
async function call<T>(name: string, args: unknown[], env: Env, deps?: Deps): Promise<T> {
  const request = new Request(`https://harness.test/${name}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  const response = await handle(request, env, deps);
  if (response.status !== 200) throw new Error(`${name} failed`);
  return (await response.json<{ value: T }>()).value;
}

const noBindings = {} as Env;

type Delivery = {
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: QueueRetryOptions): void;
};
export function handleXQueue(messages: readonly Delivery[], env: Env, deps: Deps): Promise<void> {
  const batch = {
    queue: "notification-x-events",
    messages: messages.map((message, index) => ({
      id: String(index),
      timestamp: new Date(),
      body: message.body,
      attempts: message.attempts,
      ack: () => message.ack(),
      retry: (options?: QueueRetryOptions) => message.retry(options),
    })),
  };
  return handler.queue(batch as unknown as MessageBatch, withDeps(env, deps), context);
}

/** The format of queued jobs. Jobs queued by an earlier version must stay deliverable. */
const Encoded = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Handle = z.string().regex(/^[A-Za-z0-9_]{1,15}$/);
const Name = z.string().min(1).max(100);
const Image = z.string().startsWith("https://pbs.twimg.com/profile_images/").max(512);
export const XJobSchema = z.strictObject({
  relay_binding: Encoded,
  dm_preview_key_id: Encoded.optional(),
  event: z.strictObject({
    event_id: z.string().regex(/^x2_[A-Za-z0-9_-]{43}$/),
    type: z.enum(["mention", "reply", "quote", "retweet", "like", "follow", "dm"]),
    post_id: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .optional(),
    occurred_at: z.iso.datetime(),
    route_id: z.uuid().toLowerCase(),
    preview: z
      .strictObject({
        author: Handle,
        excerpt: z.string().min(1).max(280),
        author_name: Name.optional(),
        author_image: Image.optional(),
      })
      .optional(),
    follower_username: Handle.optional(),
    follower_name: Name.optional(),
    follower_image: Image.optional(),
    dm_preview: z
      .string()
      .min(39)
      .max(3400)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  }),
});

type StoreMethods = {
  issue(code: Login & { hash: string; proofKey: string; expires: number }): Promise<boolean>;
  reserveCode(
    hash: string,
    recipient: string,
    routeID: string,
    managementHash: string,
  ): Promise<string | undefined>;
  registerRoute(
    codeHash: string,
    route: Pick<StoredRoute, "recipient" | "routeID" | "token" | "managementHash">,
  ): Promise<string>;
  list(): Promise<{ route_id: string; connected_at: string; event_types: string[] }[]>;
  disconnect(routeID: string, managementHash?: string): Promise<string | undefined>;
  updateRoute(routeID: string, managementHash: string, changes: RouteChanges): Promise<RouteUpdate>;
  reserveTest(routeID: string, managementHash: string): Promise<{ kind: string }>;
  targets(): Promise<PairedRoute[]>;
  beginLogin(login: Record<string, unknown>): Promise<void>;
  takeLogin(state: string): Promise<{ login?: Record<string, unknown>; expired?: boolean }>;
  startProcessing(state: string, until: number): Promise<boolean>;
  extendProcessing(state: string, until: number): Promise<boolean>;
  finishLogin(state: string): Promise<void>;
  beginSetup(login: Record<string, unknown>): Promise<void>;
  takeSetup(state: string): Promise<{ login?: Record<string, unknown>; expired?: boolean }>;
  webhookID(): Promise<string | undefined>;
  saveWebhookID(id: string): Promise<void>;
  forgetWebhookID(id: string): Promise<void>;
  authorizationScopes(recipient: string): Promise<string[]>;
  saveAuthorization(
    recipient: string,
    grant: Pick<Authorization, "refreshToken" | "scopes" | "expiresAt">,
  ): Promise<boolean>;
  refreshAuthorizations(): Promise<void>;
  workerID(): Promise<string>;
  recordSubscriptions(recipient: string, ids: string[]): Promise<void>;
  adoptSubscriptions(
    recipient: string,
    ids: string[],
    listedAt: number,
  ): Promise<number | undefined>;
  markUnsure(recipient: string): Promise<void>;
  forgetSubscriptions(recipient: string, ids: string[]): Promise<void>;
  beginRelease(
    recipient: string,
    until: number,
  ): Promise<{ ids: string[]; unsure: boolean } | undefined>;
  endRelease(recipient: string, result: { failed: boolean; retryAt?: number }): Promise<void>;
  cleanupCandidates(): Promise<string[]>;
  dmPreviewRoute(
    routeID: string,
    managementHash: string,
  ): Promise<{ recipient: string } | undefined>;
  readDMPreview(state: string): Promise<Record<string, unknown> | undefined>;
  holdDMPreviewGrant(managementHash: string, recipient: string, grant: Grant): Promise<void>;
};
type Target = { fetch(request: Request): Promise<Response> };

/** Calls a store method the way the Swift client does. */
async function callStore(target: Target, method: string, args: unknown): Promise<unknown> {
  const request = new Request(`https://pairing/${method}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  const response = await target.fetch(request);
  if (response.status !== 200) throw new Error(`${method} failed`);
  return (await response.json<{ value: unknown }>()).value;
}

/** Adds the store methods to a stub or to an instance created in a test. */
export function storeOf<T extends Target>(target: T): T & StoreMethods {
  return new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      // Stubs answer any name with an RPC method, so only pass through what a stub defines itself.
      if (typeof name !== "string" || ["fetch", "id", "name", "constructor", "then"].includes(name))
        return typeof value === "function" && name === "fetch" ? value.bind(object) : value;
      return (...args: unknown[]) => callStore(object, name, args);
    },
  }) as T & StoreMethods;
}

export function pairingStore(env: Env) {
  if (!/^tpa_[A-Za-z0-9_-]{43}$/.test(env.PAIRING_ADMIN_TOKEN ?? "")) return undefined;
  const stub = env.PAIRING_ROUTES?.getByName("routes");
  return stub && storeOf(stub);
}

/** Reads or replaces the grants, which exist only in memory, and returns their keys. */
export async function dmPreviewGrants(
  target: Target,
  grants?: Record<string, Grant>,
): Promise<string[]> {
  const request = new Request("https://pairing/test-grants", {
    method: "POST",
    body: JSON.stringify(grants ?? null),
  });
  return (await target.fetch(request)).json();
}

/** A namespace whose store has fixed routes. */
export function fixedRoutes(routes: PairedRoute[]): NonNullable<Env["PAIRING_ROUTES"]> {
  const fetch = async () => Response.json({ value: routes });
  return { getByName: () => ({ fetch }) } as unknown as NonNullable<Env["PAIRING_ROUTES"]>;
}

export async function hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const issuePairingCode = (env: Env, login: Login) =>
  call<string | undefined>(
    "issuePairingCode",
    [login.recipient, login.managementHash, login.eventTypes],
    env,
  );

export const sealDmPreview = (options: {
  source: DmPreviewSource;
  key: string;
  recipient: string;
  routeID: string;
  eventID: string;
  occurredAt: string;
}) =>
  call<string | undefined>(
    "sealDmPreview",
    [
      options.source,
      options.key,
      options.recipient,
      options.routeID,
      options.eventID,
      options.occurredAt,
    ],
    noBindings,
  );

export const normalizeMockEvents = (webhook: { events: unknown[] }, now: Date) =>
  call<{ events: Record<string, string>[]; dropped: number }>(
    "normalizeMockEvents",
    [webhook, now.getTime()],
    noBindings,
  );

export const recordDelivery = (type: NotificationType, outcome: string) =>
  call<void>("recordDelivery", [type, outcome], noBindings);

export function recordQueueState(queue: Pick<Queue, "metrics">, now?: number) {
  const binding = { metrics: () => queue.metrics(), sendBatch: async () => {} };
  const env = { X_EVENTS: binding } as unknown as Env;
  return call<void>("recordQueueState", now === undefined ? [] : [now], env);
}

type Refresh =
  | { kind: "refreshed"; grant: Authorization }
  | { kind: "retry"; status: number | null; reason: string }
  | { kind: "reauthorize"; status: number; reason: string };
export const refreshAuthorization = (grant: Authorization, env: Env) =>
  call<Refresh>("refreshAuthorization", [grant], env);

export const applyRouteChanges = (
  route: StoredRoute,
  others: StoredRoute[],
  changes: RouteChanges,
  now: number,
) =>
  call<{ kind: string; route?: StoredRoute }>(
    "applyRouteChanges",
    [route, others, changes, now],
    noBindings,
  );

export function ensureSubscriptions(
  env: Env,
  options: {
    recipient: string;
    types: NotificationType[];
    webhookID: string;
    userToken: string;
    bearer: string;
    workerID: string;
    attempt: string;
    deadline: number;
    extendLease: (until: number) => Promise<boolean>;
    deps: Deps;
  },
) {
  const { extendLease, deps, ...values } = options;
  const TEST_LEASE = {
    fetch: async (request: Request) =>
      new Response(String(await extendLease(Number(new URL(request.url).pathname.slice(1))))),
  };
  return call<boolean>("ensureSubscriptions", [values], { ...env, TEST_LEASE } as Env, deps);
}

export const releaseWorkerSubscriptions = (
  env: Env,
  recipient: string,
  deps: Deps,
  budget?: number,
) =>
  call<void>(
    "releaseWorkerSubscriptions",
    budget === undefined ? [recipient] : [recipient, budget],
    env,
    deps,
  );

export const cleanupWorkerSubscriptions = (env: Env, deps: Deps, limit?: number) =>
  call<void>("cleanupWorkerSubscriptions", limit === undefined ? [] : [limit], env, deps);

export const connectConfig = (env: Env) =>
  call<{ webhookID: string } | undefined>("connectConfig", [], env);

type DeliveryTarget = PairedRoute & { config: { endpoint: string; token: string } };
export async function deliveryTargets(env: Env): Promise<DeliveryTarget[]> {
  const targets = await call<DeliveryTarget[]>("deliveryTargets", [], env);
  // JSON drops the property, but tests name it to show that the key is withheld.
  return targets.map((target) => ({ dmPreviewKey: undefined, ...target }) as DeliveryTarget);
}

export const sourceKey = (address: string) => call<string>("sourceKey", [address], noBindings);
export const relayEndpoint = (origin: string) =>
  call<string>("relayEndpoint", [origin], noBindings);
export const relayBinding = (
  config: { endpoint: string; token: string },
  recipient: string,
  routeID: string,
) => call<string>("relayBinding", [config.endpoint, config.token, recipient, routeID], noBindings);
export const xEventID = (
  secret: string,
  recipient: string,
  event: { type: NotificationType; post_id?: string; occurred_at?: string },
  sourceID = event.post_id,
) => call<string>("xEventID", [secret, recipient, event.type, sourceID], noBindings);
