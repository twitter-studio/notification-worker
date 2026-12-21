import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handle } from "../src/app";
import { sourceKey } from "../src/connect";
import { deliveryTargets, pairingStore } from "../src/pairing-store";
import {
  cleanupWorkerSubscriptions,
  ensureSubscriptions,
  releaseWorkerSubscriptions,
} from "../src/x-subscriptions";
import { testEnv } from "./helpers";

const admin = `tpa_${"A".repeat(43)}`;
const appState = "S".repeat(43);
const webhookID = "1234567890";
const clientSecret = "c".repeat(40);
const enc = new TextEncoder();
const toHex = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

type Call = { method: string; path: string; authorization: string | null; body: string };
type Row = {
  event_type: string;
  direction?: string;
  qualifiers?: Record<string, string>;
  tag?: string;
};

/** Record requests to a fake X API to verify the use of user tokens and app-only bearer tokens. */
function fakeX(options: {
  me: string;
  existing?: Row[];
  failCreate?: string;
  throwOnCreate?: string;
  loseResponseOn?: string;
  /**
   * Event types for which creation succeeds with an unreadable result (200 with an empty object).
   */
  garbleCreateOn?: string;
  /**
   * Simulate a concurrent creation for this type by adding a subscription with conflictTag and
   * returning 409.
   */
  conflictOn?: string;
  conflictTag?: string;
  /** Fail the list request too after losing the response. */
  breakListOnLose?: boolean;
  failDelete?: boolean;
  /** Simulate a DELETE timeout. */
  throwOnDelete?: boolean;
  /** Return this body with status 200 without deleting anything. */
  deleteReply?: unknown;
  hideFromList?: boolean;
}) {
  const calls: Call[] = [];
  let listBroken = false;
  const rows = new Map<string, Row>(
    (options.existing ?? []).map((row, index) => [`${100 + index}`, row]),
  );
  let challenge = "";
  let next = 1;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.text();
    calls.push({
      method: request.method,
      path: url.pathname,
      authorization: request.headers.get("Authorization"),
      body,
    });
    if (url.pathname === "/2/oauth2/token") {
      const verifier = new URLSearchParams(body).get("code_verifier") ?? "";
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
      const expected = btoa(String.fromCharCode(...digest))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      if (expected !== challenge) return Response.json({}, { status: 400 });
      return Response.json({
        access_token: "user-token",
        token_type: "bearer",
        scope: "tweet.read users.read like.read dm.read offline.access",
        refresh_token: "test-refresh-token",
        expires_in: 7200,
      });
    }
    if (url.pathname === "/2/users/me") return Response.json({ data: { id: options.me } });
    if (url.pathname === "/2/activity/subscriptions" && request.method === "GET") {
      if (listBroken) return Response.json({}, { status: 503 });
      if (options.hideFromList) return Response.json({ data: [] });
      return Response.json({
        data: [...rows].map(([id, row]) => ({
          subscription_id: id,
          event_type: row.event_type,
          webhook_id: webhookID,
          ...(row.tag ? { tag: row.tag } : {}),
          filter: {
            user_id: options.me,
            ...(row.direction ? { direction: row.direction } : {}),
            ...(row.qualifiers ? { qualifiers: row.qualifiers } : {}),
          },
        })),
      });
    }
    if (url.pathname === "/2/activity/subscriptions" && request.method === "POST") {
      const sent = JSON.parse(body) as { event_type: string; tag: string };
      if (sent.event_type === options.throwOnCreate) throw new Error("timeout");
      if (sent.event_type === options.loseResponseOn) {
        rows.set(`${next++}`, { event_type: sent.event_type, tag: sent.tag });
        if (options.breakListOnLose) listBroken = true;
        throw new Error("response lost");
      }
      if (sent.event_type === options.garbleCreateOn) {
        rows.set(`${next++}`, { event_type: sent.event_type, tag: sent.tag });
        return Response.json({});
      }
      if (sent.event_type === options.conflictOn) {
        rows.set(`${next++}`, {
          event_type: sent.event_type,
          ...(options.conflictTag ? { tag: options.conflictTag } : {}),
        });
        return Response.json({}, { status: 409 });
      }
      if (sent.event_type === options.failCreate) return Response.json({}, { status: 429 });
      const id = `${next++}`;
      rows.set(id, { event_type: sent.event_type, tag: sent.tag });
      return Response.json({ data: { subscription: { subscription_id: id } } });
    }
    if (url.pathname.startsWith("/2/activity/subscriptions/") && request.method === "DELETE") {
      if (options.throwOnDelete) throw new Error("timeout");
      if (options.failDelete) return Response.json({}, { status: 503 });
      if (options.deleteReply !== undefined) return Response.json(options.deleteReply);
      rows.delete(url.pathname.split("/").at(-1) ?? "");
      return Response.json({ data: { deleted: true } });
    }
    return Response.json({}, { status: 404 });
  };
  return {
    calls,
    rows,
    setChallenge: (value: string) => {
      challenge = value;
    },
    fixList: () => {
      listBroken = false;
    },
    deps: {
      fetch: fetch as typeof globalThis.fetch,
      enqueueX: async () => {},
      sleep: async () => {},
    },
  };
}

function store(env: Env) {
  const found = pairingStore(env);
  if (!found) throw new Error("Missing store");
  return found;
}

/** Read the raw value stored in the Durable Object. */
async function stored<T>(env: Env, key: string): Promise<T | undefined> {
  const stub = env.PAIRING_ROUTES?.getByName("routes");
  if (!stub) throw new Error("Missing store");
  return runInDurableObject(stub, (_instance, state) => state.storage.kv.get<T>(key));
}

/** Tag prefix for subscriptions created by this Worker. */
async function ownTag(env: Env): Promise<string> {
  return `tweetbox-worker-connect-${await store(env).workerID()}`;
}

async function recorded(env: Env, user: string): Promise<string[]> {
  return (await stored<Record<string, string[]>>(env, "subscriptions"))?.[user] ?? [];
}

/** Does the account have a reconciliation marker indicating a subscription creation attempt? */
async function unsure(env: Env, user: string): Promise<boolean> {
  return (await stored<Record<string, number>>(env, "unsure"))?.[user] !== undefined;
}

/** Age the marker past the deadline for X's subscription list to catch up. */
async function ageUnsure(env: Env, user: string) {
  const stub = env.PAIRING_ROUTES?.getByName("routes");
  if (!stub) throw new Error("Missing store");
  await runInDurableObject(stub, (_instance, state) => {
    const marks = state.storage.kv.get<Record<string, number>>("unsure") ?? {};
    state.storage.kv.put("unsure", { ...marks, [user]: Date.now() - 2 * 60 * 60_000 });
  });
}

// Isolate test state even if the previous test failed midway.
afterEach(async () => {
  const stub = testEnv().PAIRING_ROUTES?.getByName("routes");
  if (stub)
    await runInDurableObject(stub, (instance, state) => {
      // The connection login grant lives only in memory.
      (instance as unknown as { dmPreviewGrants: Map<string, unknown> }).dmPreviewGrants.clear();
      return state.storage.deleteAll();
    });
});

function connectEnv(user: string, overrides: Partial<Env> = {}): Env {
  return testEnv({
    PAIRING_ADMIN_TOKEN: admin,
    ENABLE_X_ACTIVITY: "true",
    X_OAUTH2_CLIENT_ID: "client-id",
    X_OAUTH2_CLIENT_SECRET: clientSecret,
    ALLOWED_X_USER_IDS: `9, ${user}`,
    X_WEBHOOK_ID: webhookID,
    X_APP_BEARER_TOKEN: "app-bearer",
    CONNECT_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  });
}

/** Return the matching response cookie as name=value. */
function setCookie(response: Response, name: string): string {
  return (
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0] ?? "")
      .find((cookie) => cookie.startsWith(`${name}=`)) ?? ""
  );
}

/**
 * Open /connect to get the X authorization URL and browser cookie. On rejection, `started` holds
 * the response. The app sends the management key in `headers` on the initial browser request.
 */
async function startLogin(
  env: Env,
  x: ReturnType<typeof fakeX>,
  user: string,
  types: string,
  manager: string,
  extra: Record<string, string> = {},
  headers: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    x_user_id: user,
    types,
    app_state: appState,
    management_hash: await toHex(manager),
    ...extra,
  });
  const started = await handle(
    new Request(`https://worker.test/connect?${query}`, { headers }),
    env,
    x.deps,
  );
  const cookie = setCookie(started, "__Host-tweetbox-connect");
  const authorize = new URL(started.headers.get("Location") ?? "https://invalid.test");
  x.setChallenge(authorize.searchParams.get("code_challenge") ?? "");
  return { started, cookie, authorize, state: authorize.searchParams.get("state") ?? "" };
}

function callback(env: Env, x: ReturnType<typeof fakeX>, query: string, cookie: string) {
  return handle(
    new Request(`https://worker.test/oauth/callback?${query}`, {
      headers: cookie ? { Cookie: cookie } : {},
    }),
    env,
    x.deps,
  );
}

function appRedirect(response: Response) {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location") ?? "");
  expect(`${location.protocol}//${location.host}${location.pathname}`).toBe(
    "tweetbox-worker://connect",
  );
  return Object.fromEntries(location.searchParams);
}

/** Add a route with the issued code using signed pairing (ADR-0007). */
async function pairWithCode(
  env: Env,
  deps: ReturnType<typeof fakeX>["deps"],
  user: string,
  code: string,
  manager: string,
  route_id: string = crypto.randomUUID(),
) {
  const call = (suffix: string, body: unknown) =>
    handle(
      new Request(`https://worker.test/v1/pairing${suffix}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${manager}` },
        body: JSON.stringify(body),
      }),
      env,
      deps,
    );
  const signed = await call("/challenge", {
    lookup: await toHex(code),
    nonce: "a".repeat(64),
    route_id,
    management_hash: await toHex(manager),
    x_user_id: user,
  });
  const connected =
    signed.status === 200
      ? await call("", { x_user_id: user, route_id, relay_token: `tsr_${manager.slice(4)}`, code })
      : signed;
  return { route_id, status: connected.status, call };
}

test("matches Tweetbox NotificationTransportTests for the same pairing code and request proof", async () => {
  const user = "1111111111111111111";
  const env = connectEnv(user);
  const code = `tpc_${"C".repeat(43)}`;
  const lookup = await toHex(code);
  const managementHash = "d".repeat(64);
  await store(env).issue({
    recipient: user,
    hash: lookup,
    proofKey: await toHex(`tweetbox-pairing-proof-key-v1\n${code}`),
    expires: Date.now() + 60_000,
    managementHash,
  });
  const response = await handle(
    new Request("https://worker.example/v1/pairing/challenge", {
      method: "POST",
      body: JSON.stringify({
        x_user_id: user,
        route_id: "00000000-0000-4000-a000-000000000001",
        management_hash: managementHash,
        nonce: "a".repeat(64),
        lookup,
      }),
    }),
    env,
    fakeX({ me: user }).deps,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    proof: "3a9321e1d5818435e7593145473335dd7017b1c8cfa5668dde6a8fe6cf5007b2",
  });
});

describe("connecting with an X login", () => {
  test("sends the owner to X with PKCE, creates only the missing subscriptions, and returns a code bound to the app", async () => {
    const user = "3333333333333333333";
    const manager = `tpm_${"Q".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      existing: [
        { event_type: "post.mention.create" },
        { event_type: "like.create", qualifiers: { direction: "inbound" } },
      ],
    });

    const login = await startLogin(env, x, user, "mention,reply,like", manager);
    expect(login.started.status).toBe(302);
    expect(login.started.headers.get("Cache-Control")).toBe("no-store");
    // Do not send /connect parameters to X in the Referer header.
    expect(login.started.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(login.started.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        /^__Host-tweetbox-connect=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
      ),
    ]);
    expect(login.authorize.origin + login.authorize.pathname).toBe(
      "https://x.com/i/oauth2/authorize",
    );
    expect(login.authorize.searchParams.get("client_id")).toBe("client-id");
    expect(login.authorize.searchParams.get("redirect_uri")).toBe(
      "https://worker.test/oauth/callback",
    );
    expect(login.authorize.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "like.read",
      "offline.access",
      "tweet.read",
      "users.read",
    ]);
    expect(login.authorize.searchParams.get("code_challenge_method")).toBe("S256");

    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    expect(back.state).toBe(appState);
    expect(back.code).toMatch(/^tpc_[A-Za-z0-9_-]{43}$/);

    const token = x.calls.find((call) => call.path === "/2/oauth2/token");
    expect(token?.authorization).toBe(`Basic ${btoa(`client-id:${clientSecret}`)}`);
    const creations = x.calls.filter(
      (call) => call.path === "/2/activity/subscriptions" && call.method === "POST",
    );
    // Reuse the owner's mention and direction-qualified like subscriptions. Create only replies.
    const sent = creations.map((call) => JSON.parse(call.body) as Record<string, unknown>);
    expect(sent.map(({ tag, ...rest }) => rest)).toEqual([
      { event_type: "post.reply.create", filter: { user_id: user }, webhook_id: webhookID },
    ]);
    expect(
      sent.every((body) =>
        /^tweetbox-worker-connect-[a-f0-9]{8}-[a-f0-9]{16}$/.test(String(body.tag)),
      ),
    ).toBe(true);
    expect(creations.every((call) => call.authorization === "Bearer user-token")).toBe(true);
    expect(
      x.calls.find((call) => call.method === "GET" && call.path === "/2/activity/subscriptions")
        ?.authorization,
    ).toBe("Bearer app-bearer");

    // Each state allows one callback. Reopening it cannot issue another code.
    expect((await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)).status).toBe(
      400,
    );

    // Only the management key of the initiating app can redeem the code.
    const stranger = await pairWithCode(
      env,
      x.deps,
      user,
      back.code ?? "",
      `tpm_${"R".repeat(43)}`,
    );
    expect(stranger.status).toBe(401);
    const paired = await pairWithCode(env, x.deps, user, back.code ?? "", manager);
    expect(paired.status).toBe(204);
    const target = (await deliveryTargets(env)).find((item) => item.routeID === paired.route_id);
    expect(target?.eventTypes).toEqual(["mention", "reply", "like"]);
    // The owner's list identifies the route as paired through X login.
    expect((await store(env).list()).find((route) => route.route_id === paired.route_id)).toEqual(
      expect.objectContaining({ x_login: true, connected_at: expect.any(String) }),
    );

    // Disconnecting removes only subscriptions created by the Worker, preserving the owner's
    // subscriptions.
    expect((await paired.call("/disconnect", { route_id: paired.route_id })).status).toBe(204);
    const deletions = x.calls.filter((call) => call.method === "DELETE");
    expect(deletions.map((call) => [call.path, call.authorization])).toEqual([
      ["/2/activity/subscriptions/1", "Bearer app-bearer"],
    ]);
    expect([...x.rows.keys()].sort()).toEqual(["100", "101"]);
  });

  test("refuses a callback from a browser that did not start the login, and creates nothing", async () => {
    const user = "4444444444444444444";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "mention", `tpm_${"B".repeat(43)}`);
    const response = await callback(
      env,
      x,
      `code=x-code&state=${login.state}`,
      `__Host-tweetbox-connect=${"Z".repeat(43)}`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
    expect(x.calls).toHaveLength(0);
  });

  test("does not send an account that is not allowed to X", async () => {
    const env = connectEnv("4444444444444444441");
    const x = fakeX({ me: "5555555555555555555" });
    const login = await startLogin(
      env,
      x,
      "5555555555555555555",
      "mention",
      `tpm_${"B".repeat(43)}`,
    );
    expect(appRedirect(login.started)).toEqual({ state: appState, error: "not_allowed" });
    expect(x.calls).toHaveLength(0);
  });

  test("refuses a login with a different X account and creates nothing", async () => {
    const user = "6666666666666666666";
    const env = connectEnv(user);
    const x = fakeX({ me: "9" });
    const login = await startLogin(env, x, user, "mention", `tpm_${"C".repeat(43)}`);
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)),
    ).toEqual({ state: appState, error: "wrong_account" });
    expect(x.calls.some((call) => call.path.startsWith("/2/activity/"))).toBe(false);
  });

  test("returns to the app when the owner denies the login or the token cannot be obtained", async () => {
    const user = "7777777777777777777";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const denied = await startLogin(env, x, user, "mention", `tpm_${"D".repeat(43)}`);
    expect(
      appRedirect(
        await callback(env, x, `error=access_denied&state=${denied.state}`, denied.cookie),
      ),
    ).toEqual({ state: appState, error: "denied" });
    const broken = await startLogin(env, x, user, "mention", `tpm_${"D".repeat(43)}`);
    x.setChallenge("not-the-challenge");
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${broken.state}`, broken.cookie)),
    ).toEqual({ state: appState, error: "unavailable" });
  });

  test("returns an expired login to the app without calling X", async () => {
    const user = "1212121212121212121";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    // Even when rate-limited, report expiry. Waiting for the limit to clear cannot restore an
    // expired login.
    const limited = connectEnv(user, {
      CONNECT_LIMITER: { limit: async () => ({ success: false }) },
    });
    for (const returning of [env, limited]) {
      const login = await startLogin(env, x, user, "mention", `tpm_${"E".repeat(43)}`);
      // Move the pending login's expiration into the past.
      const taken = await store(env).takeLogin(login.state);
      if (!taken.login) throw new Error("Missing login");
      await store(env).finishLogin(login.state);
      await store(env).beginLogin({ ...taken.login, expires: Date.now() - 1 });
      expect(
        appRedirect(await callback(returning, x, `code=x-code&state=${login.state}`, login.cookie)),
      ).toEqual({ state: appState, error: "expired" });
    }
    expect(x.calls).toHaveLength(0);
  });

  test("removes what it created when a later creation fails or throws, and issues no code", async () => {
    for (const failure of [{ failCreate: "chat.received" }, { throwOnCreate: "chat.received" }]) {
      const user = failure.failCreate ? "8888888888888888888" : "8888888888888888881";
      const env = connectEnv(user);
      const x = fakeX({ me: user, ...failure });
      const login = await startLogin(env, x, user, "mention,dm", `tpm_${"F".repeat(43)}`);
      expect(login.authorize.searchParams.get("scope")?.split(" ")).toContain("dm.read");
      expect(
        appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)),
      ).toEqual({ state: appState, error: "subscription_failed" });
      expect(
        x.calls
          .filter((call) => call.method === "DELETE")
          .map((call) => [call.path, call.authorization]),
      ).toEqual([
        ["/2/activity/subscriptions/1", "Bearer user-token"],
        ["/2/activity/subscriptions/2", "Bearer user-token"],
      ]);
      expect(x.rows.size).toBe(0);
      expect(await recorded(env, user)).toEqual([]);
      // Keep the reconciliation marker until cleanup can check the list. An immediate lookup may
      // miss subscriptions that X has yet to list.
      expect(await unsure(env, user)).toBe(true);
      await cleanupWorkerSubscriptions(env, store(env), x.deps);
      expect(await unsure(env, user)).toBe(true);
      await ageUnsure(env, user);
      await releaseWorkerSubscriptions(env, store(env), user, x.deps);
      expect(await unsure(env, user)).toBe(false);
    }
  });

  test("keeps subscriptions while a manual route uses the account, and cleans up leftovers later", async () => {
    const user = "1313131313131313131";
    const manager = `tpm_${"G".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "reply", manager);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    // A valid code protects subscriptions even before a route exists.
    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.rows.size).toBe(1);

    const paired = await pairWithCode(env, x.deps, user, back.code ?? "", manager);
    expect(paired.status).toBe(204);
    // A manual destination for the same account protects subscriptions even after the last route is
    // removed.
    const withManual = testEnv({
      ...env,
      X_RELAY_ROUTES: JSON.stringify({
        [user]: [{ relay_token: `tsr_${"M".repeat(43)}`, route_id: crypto.randomUUID() }],
      }),
    });
    const removed = await handle(
      new Request("https://worker.test/v1/pairing/disconnect", {
        method: "POST",
        headers: { Authorization: `Bearer ${manager}` },
        body: JSON.stringify({ route_id: paired.route_id }),
      }),
      withManual,
      x.deps,
    );
    expect(removed.status).toBe(204);
    expect(x.rows.size).toBe(1);

    // When the manual destination is gone, scheduled cleanup runs. Keep failed deletions on record
    // and increase the retry interval.
    const failing = fakeX({ me: user, failDelete: true });
    for (const [id, row] of x.rows) failing.rows.set(id, row);
    await cleanupWorkerSubscriptions(env, store(env), failing.deps);
    expect(await recorded(env, user)).toEqual(["1"]);
    expect(await store(env).cleanupCandidates()).not.toContain(user);
    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.rows.size).toBe(1);
    // Cleanup on disconnect bypasses the backoff.
    await releaseWorkerSubscriptions(env, store(env), user, x.deps);
    expect(x.rows.size).toBe(0);
    expect(await recorded(env, user)).toEqual([]);
    expect(await store(env).cleanupCandidates()).not.toContain(user);
  });

  test("is hidden until the Worker has the X app settings and X activity is on, and limits each source", async () => {
    const x = fakeX({ me: "1" });
    const manager = `tpm_${"H".repeat(43)}`;
    expect(
      (await startLogin(testEnv({ PAIRING_ADMIN_TOKEN: admin }), x, "1", "mention", manager))
        .started.status,
    ).toBe(404);
    expect(
      (
        await startLogin(
          connectEnv("2", { ENABLE_X_ACTIVITY: "false" }),
          x,
          "2",
          "mention",
          manager,
        )
      ).started.status,
    ).toBe(404);
    const withoutLimiter = connectEnv("2");
    Reflect.deleteProperty(withoutLimiter, "CONNECT_LIMITER");
    expect((await startLogin(withoutLimiter, x, "2", "mention", manager)).started.status).toBe(404);
    const version = await handle(
      new Request("https://worker.test/v1/pairing"),
      connectEnv("2"),
      x.deps,
    );
    expect(await version.json()).toEqual({
      version: 4,
      tweetbox_login: true,
      dm_preview_setup: true,
      dm_preview_login: true,
    });

    const env = connectEnv("2");
    // Return parameter errors to the initiating app if known. Otherwise show a text page.
    expect(appRedirect((await startLogin(env, x, "2", "poll", manager)).started)).toEqual({
      state: appState,
      error: "invalid_request",
    });
    expect(
      (
        await handle(
          new Request("https://worker.test/connect?x_user_id=2&types=mention"),
          env,
          x.deps,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handle(
          new Request("https://worker.test/oauth/callback?code=c&state=short"),
          env,
          x.deps,
        )
      ).status,
    ).toBe(400);

    const keys: string[] = [];
    const limited = connectEnv("2", {
      CONNECT_LIMITER: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: false };
        },
      },
    });
    const response = await handle(
      new Request("https://worker.test/connect", { headers: { "CF-Connecting-IP": "192.0.2.1" } }),
      limited,
      x.deps,
    );
    expect(response.status).toBe(429);
    expect(keys).toEqual(["connect:192.0.2.1"]);
    expect(appRedirect((await startLogin(limited, x, "2", "mention", manager)).started)).toEqual({
      state: appState,
      error: "rate_limited",
    });
    // Rate-limited requests cannot start login or write to storage.
    expect(await stored(limited, "logins")).toBeUndefined();
    expect(x.calls).toHaveLength(0);
  });

  test("starts the login right away on GET /connect, without a confirmation page", async () => {
    const user = "2222222222222222221";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const query = new URLSearchParams({
      x_user_id: user,
      types: "mention",
      app_state: appState,
      management_hash: await toHex(`tpm_${"Q".repeat(43)}`),
    });
    const started = await handle(new Request(`https://worker.test/connect?${query}`), env, x.deps);
    expect(started.status).toBe(302);
    expect(new URL(started.headers.get("Location") ?? "").host).toBe("x.com");
    expect(await started.text()).toBe("");
    expect(await stored(env, "logins")).toHaveLength(1);
    // Form submissions are no longer accepted. The callback also requires GET.
    for (const path of ["/connect", "/oauth/callback"]) {
      expect(
        (await handle(new Request(`https://worker.test${path}`, { method: "POST" }), env, x.deps))
          .status,
      ).toBe(405);
    }
    expect(x.calls).toHaveLength(0);
  });

  test("lists how and when each route was last connected, also after connecting it again", async () => {
    const user = "2323232323232323232";
    const manager = `tpm_${"V".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const issued = await handle(
      new Request("https://worker.test/v1/pairing/codes", {
        method: "POST",
        headers: { Authorization: `Bearer ${admin}` },
        body: JSON.stringify({ x_user_id: user }),
      }),
      env,
      x.deps,
    );
    const { code } = (await issued.json()) as { code: string };
    const paired = await pairWithCode(env, x.deps, user, code, manager);
    expect(paired.status).toBe(204);
    const [byCode] = await store(env).list();
    expect(byCode).toEqual(
      expect.objectContaining({ x_login: false, connected_at: expect.any(String) }),
    );

    // Reconnecting the device through X updates the pairing method and timestamp.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const login = await startLogin(env, x, user, "mention", manager);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    expect(
      (await pairWithCode(env, x.deps, user, back.code ?? "", manager, paired.route_id)).status,
    ).toBe(204);
    const [byLogin, ...others] = await store(env).list();
    expect(others).toEqual([]);
    expect(byLogin?.x_login).toBe(true);
    expect(Date.parse(byLogin?.connected_at ?? "")).toBeGreaterThan(
      Date.parse(byCode?.connected_at ?? ""),
    );

    // Routes predating these records report both fields as unknown (null).
    const stub = env.PAIRING_ROUTES?.getByName("routes");
    if (!stub) throw new Error("Missing store");
    await runInDurableObject(stub, (_instance, state) => {
      const pairing = state.storage.kv.get<{ routes: Record<string, unknown>[] }>("pairing");
      if (!pairing) throw new Error("Missing pairing");
      for (const route of pairing.routes) {
        delete route.connectedAt;
        delete route.viaLogin;
      }
      state.storage.kv.put("pairing", pairing);
    });
    expect(await store(env).list()).toEqual([
      expect.objectContaining({ x_login: null, connected_at: null }),
    ]);
  });

  test("returns a refused start to the app only when the request names exactly one app state", async () => {
    const env = connectEnv("2");
    const x = fakeX({ me: "2" });
    const open = (query: string) =>
      handle(new Request(`https://worker.test/connect?${query}`), env, x.deps);
    const managementHash = await toHex(`tpm_${"H".repeat(43)}`);
    const base = `x_user_id=2&types=mention&management_hash=${managementHash}`;

    // Report unknown parameters to the app as a version mismatch.
    expect(appRedirect(await open(`${base}&app_state=${appState}&extra=1`))).toEqual({
      state: appState,
      error: "invalid_request",
    });
    // Never redirect if app_state is duplicated or malformed because the login is ambiguous.
    for (const query of [
      `${base}&extra=1&app_state=${appState}&app_state=${"T".repeat(43)}`,
      `${base}&extra=1&app_state=short`,
    ]) {
      const response = await open(query);
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
    }
    expect(x.calls).toHaveLength(0);
  });

  test("returns a callback over the source limit to the app without asking X for a token", async () => {
    const user = "2020202020202020202";
    const x = fakeX({ me: user });
    const login = await startLogin(connectEnv(user), x, user, "mention", `tpm_${"L".repeat(43)}`);
    const limited = connectEnv(user, {
      CONNECT_LIMITER: { limit: async () => ({ success: false }) },
    });

    // In another browser, report the rate limit without redirecting to the app.
    const stranger = await callback(
      limited,
      x,
      `code=x-code&state=${login.state}`,
      `__Host-tweetbox-connect=${"Z".repeat(43)}`,
    );
    expect(stranger.status).toBe(429);
    expect(stranger.headers.get("Location")).toBeNull();

    // If the initiating app is unknown, report only the rate limit.
    for (const query of ["code=x-code&state=short", `code=x-code&state=${"U".repeat(43)}`]) {
      const response = await callback(limited, x, query, "");
      expect(response.status).toBe(429);
      expect(response.headers.get("Location")).toBeNull();
    }

    // Report denial at X even when rate-limited because recovery differs.
    const refused = await startLogin(connectEnv(user), x, user, "mention", `tpm_${"L".repeat(43)}`);
    expect(
      appRedirect(
        await callback(limited, x, `error=access_denied&state=${refused.state}`, refused.cookie),
      ),
    ).toEqual({ state: appState, error: "denied" });

    const other = await startLogin(connectEnv(user), x, user, "mention", `tpm_${"L".repeat(43)}`);
    const response = await callback(limited, x, `code=x-code&state=${other.state}`, other.cookie);
    expect(appRedirect(response)).toEqual({ state: appState, error: "rate_limited" });
    expect(x.calls).toHaveLength(0);
    // A spent login cannot be reused after the rate limit clears.
    expect(
      (await callback(connectEnv(user), x, `code=x-code&state=${other.state}`, other.cookie))
        .status,
    ).toBe(400);
    expect(await recorded(connectEnv(user), user)).toEqual([]);
  });
});

describe("keeping Worker subscriptions in step with connections", () => {
  test("keeps subscriptions only for a login whose X account was confirmed, and never while cleanup is removing them", async () => {
    const user = "1515151515151515151";
    const manager = `tpm_${"K".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create", tag: "tweetbox-worker-connect-old" }],
    });
    await store(env).recordSubscriptions(user, ["100"]);

    // Opening the callback before identity verification must not block cleanup.
    const started = await startLogin(env, x, user, "reply", manager);
    expect((await store(env).takeLogin(started.state)).login).toBeDefined();
    expect(await store(env).cleanupCandidates()).toContain(user);
    // Protect subscriptions from cleanup after identity verification.
    expect(await store(env).startProcessing(started.state, Date.now() + 60_000)).toBe(true);
    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.rows.has("100")).toBe(true);
    await store(env).finishLogin(started.state);

    // Do not start pairing during cleanup.
    const next = await startLogin(env, x, user, "reply", manager);
    await store(env).takeLogin(next.state);
    expect((await store(env).beginRelease(user, Date.now() + 60_000))?.ids).toEqual(["100"]);
    expect(await store(env).startProcessing(next.state, Date.now() + 60_000)).toBe(false);
    await store(env).endRelease(user, { failed: false });
    await store(env).finishLogin(next.state);

    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.rows.has("100")).toBe(false);
  });

  test("asks the app to try again while cleanup is removing the account's subscriptions", async () => {
    const user = "2020202020202020202";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "mention", `tpm_${"V".repeat(43)}`);
    expect(await store(env).beginRelease(user, Date.now() + 60_000)).toBeDefined();
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)),
    ).toEqual({ state: appState, error: "busy" });
    expect(x.calls.some((call) => call.path.startsWith("/2/activity/"))).toBe(false);
    await store(env).endRelease(user, { failed: false });
  });

  test("after a lost creation response it finds this attempt's subscription in the list, and removes only what this attempt made", async () => {
    const user = "1616161616161616161";
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      existing: [{ event_type: "post.mention.create", tag: `${await ownTag(env)}-other-device` }],
      loseResponseOn: "dm.received",
      failCreate: "chat.received",
    });
    const login = await startLogin(env, x, user, "mention,reply,dm", `tpm_${"L".repeat(43)}`);
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)),
    ).toEqual({
      state: appState,
      error: "subscription_failed",
    });
    expect([...x.rows.keys()]).toEqual(["100"]);
    expect(x.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      "/2/activity/subscriptions/1",
      "/2/activity/subscriptions/2",
    ]);
  });

  test("connects when a creation's response was lost or unreadable but the list shows it was made", async () => {
    const user = "2525252525252525252";
    const manager = `tpm_${"W".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      garbleCreateOn: "post.reply.create",
      loseResponseOn: "dm.received",
    });
    const login = await startLogin(env, x, user, "reply,dm", manager);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    expect(back.code).toMatch(/^tpc_/);
    expect((await recorded(env, user)).sort()).toEqual(["1", "2", "3"]);

    const paired = await pairWithCode(env, x.deps, user, back.code ?? "", manager);
    expect(paired.status).toBe(204);
    expect((await paired.call("/disconnect", { route_id: paired.route_id })).status).toBe(204);
    expect(x.rows.size).toBe(0);
  });

  test("uses the subscription another connection made at the same time when X answers 409", async () => {
    const user = "2323232323232323232";
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      conflictOn: "post.reply.create",
      conflictTag: `${await ownTag(env)}-other`,
    });
    const login = await startLogin(env, x, user, "reply", `tpm_${"X".repeat(43)}`);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    expect(back.code).toMatch(/^tpc_/);
    expect(await recorded(env, user)).toEqual(["1"]);
  });

  test("when a creation's result stays unknown, cleanup later finds the Worker's subscription and removes it", async () => {
    const user = "2222222222222222222";
    const env = connectEnv(user);
    const x = fakeX({ me: user, loseResponseOn: "chat.received", breakListOnLose: true });
    const login = await startLogin(env, x, user, "dm", `tpm_${"Y".repeat(43)}`);
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie)),
    ).toEqual({ state: appState, error: "subscription_failed" });
    // The chat.received subscription remains on X without a local record.
    expect([...x.rows.values()].map((row) => row.event_type)).toEqual(["chat.received"]);
    expect(await recorded(env, user)).toEqual([]);

    x.fixList();
    expect(await store(env).cleanupCandidates()).toContain(user);
    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.rows.size).toBe(0);
    // Keep the marker while waiting for X to list new subscriptions. Waiting does not count as
    // failure.
    expect(await unsure(env, user)).toBe(true);
    const waiting = (
      await stored<Record<string, { failures: number; next: number }>>(env, "cleanup")
    )?.[user];
    expect(waiting?.failures).toBe(0);
    expect(waiting?.next).toBeGreaterThan(Date.now() + 50 * 60_000);
    await ageUnsure(env, user);
    await releaseWorkerSubscriptions(env, store(env), user, x.deps);
    expect(await unsure(env, user)).toBe(false);
    expect(await store(env).cleanupCandidates()).not.toContain(user);
  });

  test("keeps a subscription it could not delete unless the list shows the others are visible", async () => {
    const user = "1717171717171717171";
    const env = connectEnv(user);
    const hidden = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create" }],
      failDelete: true,
      hideFromList: true,
    });
    await store(env).recordSubscriptions(user, ["100"]);
    await releaseWorkerSubscriptions(env, store(env), user, hidden.deps);
    expect(await recorded(env, user)).toEqual(["100"]);

    const visible = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create" }],
      failDelete: true,
    });
    await store(env).recordSubscriptions(user, ["100", "999"]);
    await releaseWorkerSubscriptions(env, store(env), user, visible.deps);
    expect(await recorded(env, user)).toEqual(["100"]);
    await store(env).forgetSubscriptions(user, ["100"]);
  });

  test("tries every recorded subscription when X answers a deletion without deleting, and waits longer before trying again", async () => {
    const user = "2121212121212121212";
    const env = connectEnv(user);
    const x = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create" }, { event_type: "post.quote.create" }],
      deleteReply: { data: { deleted: false } },
    });
    await store(env).recordSubscriptions(user, ["100", "101"]);
    await releaseWorkerSubscriptions(env, store(env), user, x.deps);
    expect(x.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([
      "/2/activity/subscriptions/100",
      "/2/activity/subscriptions/101",
    ]);
    expect(await recorded(env, user)).toEqual(["100", "101"]);
    expect(await store(env).cleanupCandidates()).not.toContain(user);
    const backoff = await stored<Record<string, { failures: number; next: number }>>(
      env,
      "cleanup",
    );
    expect(backoff?.[user]?.failures).toBe(1);
    await store(env).forgetSubscriptions(user, ["100", "101"]);
  });

  test("finds this Worker's subscriptions under any webhook, and leaves another Worker's", async () => {
    const user = "2626262626262626262";
    const env = connectEnv(user, { X_WEBHOOK_ID: "" });
    const x = fakeX({
      me: user,
      existing: [
        { event_type: "post.reply.create", tag: `${await ownTag(env)}-lost` },
        { event_type: "post.quote.create" },
        // Subscription created by another Worker using the same X app.
        { event_type: "post.mention.create", tag: "tweetbox-worker-connect-ffffffff-1234" },
      ],
    });
    await store(env).markUnsure(user);
    await ageUnsure(env, user);
    await releaseWorkerSubscriptions(env, store(env), user, x.deps);
    expect([...x.rows.keys()]).toEqual(["101", "102"]);
    expect(await unsure(env, user)).toBe(false);
  });

  test("does not spend cleanup turns on accounts that a manual route uses", async () => {
    const manualUser = "2727272727272727272";
    const user = "2828282828282828282";
    const env = connectEnv(user, {
      X_RELAY_ROUTES: JSON.stringify({
        [manualUser]: [{ relay_token: `tsr_${"P".repeat(43)}`, route_id: crypto.randomUUID() }],
      }),
    });
    const x = fakeX({ me: user, existing: [{ event_type: "post.reply.create" }] });
    await store(env).recordSubscriptions(manualUser, ["900"]);
    await store(env).recordSubscriptions(user, ["100"]);
    // Fix the start position at the first recorded account, which has a manual destination.
    vi.spyOn(Math, "random").mockReturnValue(0);
    await cleanupWorkerSubscriptions(env, store(env), x.deps, 1);
    vi.restoreAllMocks();
    expect(x.rows.size).toBe(0);
    expect(await recorded(env, manualUser)).toEqual(["900"]);
  });

  test("finishes one connection for an account at a time", async () => {
    const user = "3131313131313131313";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const first = await startLogin(env, x, user, "mention", `tpm_${"6".repeat(43)}`);
    const second = await startLogin(env, x, user, "mention", `tpm_${"7".repeat(43)}`);
    await store(env).takeLogin(first.state);
    await store(env).takeLogin(second.state);
    expect(await store(env).startProcessing(first.state, Date.now() + 60_000)).toBe(true);
    expect(await store(env).startProcessing(second.state, Date.now() + 60_000)).toBe(false);
    await store(env).finishLogin(first.state);
    expect(await store(env).startProcessing(second.state, Date.now() + 60_000)).toBe(true);
  });

  test("keeps a connection marked as processing while it removes what it made", async () => {
    const user = "3232323232323232323";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const first = await startLogin(env, x, user, "mention", `tpm_${"8".repeat(43)}`);
    const second = await startLogin(env, x, user, "mention", `tpm_${"9".repeat(43)}`);
    await store(env).takeLogin(first.state);
    await store(env).takeLogin(second.state);
    // Extend the marker before expiry for rollback.
    expect(await store(env).startProcessing(first.state, Date.now() + 1_000)).toBe(true);
    expect(await store(env).extendProcessing(first.state, Date.now() + 60_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await store(env).startProcessing(second.state, Date.now() + 60_000)).toBe(false);
    // Never extend expired markers. Another connection might have started.
    await store(env).finishLogin(first.state);
    expect(await store(env).startProcessing(second.state, Date.now() + 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store(env).extendProcessing(second.state, Date.now() + 60_000)).toBe(false);
  });

  test("does not remove what it made when the processing mark has already run out", async () => {
    const user = "3535353535353535353";
    const env = connectEnv(user);
    const x = fakeX({ me: user, failCreate: "chat.received" });
    const made = await ensureSubscriptions({
      store: store(env),
      recipient: user,
      types: ["dm"],
      webhookID,
      userToken: "user-token",
      bearer: "app-bearer",
      workerID: await store(env).workerID(),
      attempt: "a".repeat(16),
      deadline: Date.now() + 60_000,
      extendLease: async () => false,
      deps: x.deps,
    });
    expect(made).toBe(false);
    expect(x.calls.some((call) => call.method === "DELETE")).toBe(false);
    // Keep new subscriptions on record so cleanup can delete unused ones.
    expect(await recorded(env, user)).toEqual(["1"]);
  });

  test("counts only what it sent toward slowing down cleanup", async () => {
    const user = "3636363636363636363";
    const env = connectEnv(user);
    const backoff = async () =>
      (await stored<Record<string, { failures: number; next: number }>>(env, "cleanup"))?.[user];
    await store(env).recordSubscriptions(user, ["100"]);

    // Retry unsent requests five minutes later without counting them as failures.
    const idle = fakeX({ me: user, existing: [{ event_type: "post.reply.create" }] });
    await releaseWorkerSubscriptions(env, store(env), user, idle.deps, 0);
    expect(idle.calls).toHaveLength(0);
    expect((await backoff())?.failures).toBe(0);
    expect((await backoff())?.next).toBeLessThanOrEqual(Date.now() + 5 * 60_000);

    // Count timeouts on sent requests as failures.
    const silent = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create" }],
      throwOnDelete: true,
    });
    await releaseWorkerSubscriptions(env, store(env), user, silent.deps);
    expect((await backoff())?.failures).toBe(1);

    // When deletion fails while waiting for reconciliation, retry at the earlier time (five
    // minutes).
    await store(env).markUnsure(user);
    const failing = fakeX({
      me: user,
      existing: [{ event_type: "post.reply.create" }],
      failDelete: true,
    });
    await releaseWorkerSubscriptions(env, store(env), user, failing.deps);
    expect((await backoff())?.failures).toBe(2);
    expect((await backoff())?.next).toBeLessThan(Date.now() + 15 * 60_000);
  });

  test("skips cleanup when the manual routes setting is broken", async () => {
    const user = "3333333333333333334";
    const env = connectEnv(user, { X_RELAY_ROUTES: "{" });
    const x = fakeX({ me: user, existing: [{ event_type: "post.reply.create" }] });
    await store(env).recordSubscriptions(user, ["100"]);
    await cleanupWorkerSubscriptions(env, store(env), x.deps);
    expect(x.calls).toHaveLength(0);
    expect(await recorded(env, user)).toEqual(["100"]);
  });

  test("does not issue an owner's code while cleanup is removing the account's subscriptions", async () => {
    const user = "3434343434343434343";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const issue = () =>
      handle(
        new Request("https://worker.test/v1/pairing/codes", {
          method: "POST",
          headers: { Authorization: `Bearer ${admin}` },
          body: JSON.stringify({ x_user_id: user }),
        }),
        env,
        x.deps,
      );
    expect(await store(env).beginRelease(user, Date.now() + 60_000)).toBeDefined();
    expect((await issue()).status).toBe(429);
    await store(env).endRelease(user, { failed: false });
    expect((await issue()).status).toBe(201);
  });

  test("does not push out a login that came back from X while a stranger keeps starting logins", async () => {
    const user = "2929292929292929292";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const manager = `tpm_${"Z".repeat(43)}`;
    const login = await startLogin(env, x, user, "mention", manager);
    expect((await store(env).takeLogin(login.state)).login).toBeDefined();
    for (let count = 0; count < 4; count += 1) await startLogin(env, x, user, "mention", manager);
    expect(await store(env).startProcessing(login.state, Date.now() + 60_000)).toBe(true);
  });

  test("keeps at most four X-login codes for an account", async () => {
    const user = "3030303030303030303";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const managers = ["1", "2", "3", "4", "5"].map((letter) => `tpm_${letter.repeat(43)}`);
    const codes: string[] = [];
    for (const manager of managers) {
      const login = await startLogin(env, x, user, "mention", manager);
      codes.push(
        appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie))
          .code ?? "",
      );
    }
    expect((await pairWithCode(env, x.deps, user, codes[0] ?? "", managers[0] ?? "")).status).toBe(
      401,
    );
    expect((await pairWithCode(env, x.deps, user, codes[4] ?? "", managers[4] ?? "")).status).toBe(
      204,
    );
  });

  test("keeps the first device's code when a second device connects the same account", async () => {
    const user = "2424242424242424242";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const first = `tpm_${"T".repeat(43)}`;
    const second = `tpm_${"U".repeat(43)}`;
    const codes: string[] = [];
    for (const manager of [first, second]) {
      const login = await startLogin(env, x, user, "mention", manager);
      codes.push(
        appRedirect(await callback(env, x, `code=x-code&state=${login.state}`, login.cookie))
          .code ?? "",
      );
    }
    expect((await pairWithCode(env, x.deps, user, codes[0] ?? "", first)).status).toBe(204);
    expect((await pairWithCode(env, x.deps, user, codes[1] ?? "", second)).status).toBe(204);
  });

  test("refuses a callback without the browser cookie", async () => {
    const user = "1818181818181818181";
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "mention", `tpm_${"M".repeat(43)}`);
    const response = await callback(env, x, `code=x-code&state=${login.state}`, "");
    expect(response.status).toBe(400);
    expect(x.calls).toHaveLength(0);
  });

  test("counts IPv6 sources per /64 and IPv4 per address", () => {
    expect(sourceKey("192.0.2.1")).toBe("192.0.2.1");
    expect(sourceKey("2001:db8:0:1::5")).toBe("2001:db8:0:1::/64");
    expect(sourceKey("2001:DB8:0000:0001:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:0:1::/64");
    expect(sourceKey("::1")).toBe("0:0:0:0::/64");
    expect(sourceKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
  });

  test("keeps no X token or client secret anywhere in the Durable Object", async () => {
    const user = "1919191919191919191";
    const manager = `tpm_${"N".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "mention", manager);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    expect(back.code).toBeDefined();
    const stub = env.PAIRING_ROUTES?.getByName("routes");
    if (!stub) throw new Error("Missing store");
    const saved = await runInDurableObject(stub, (_instance, state) =>
      JSON.stringify([...state.storage.kv.list()]),
    );
    expect(saved).not.toContain("user-token");
    expect(saved).not.toContain(clientSecret);
    expect(saved).not.toContain("x-code");
  });
});

/** Number of connection login grants held in Durable Object memory. */
async function heldGrants(env: Env): Promise<number> {
  const stub = env.PAIRING_ROUTES?.getByName("routes");
  if (!stub) throw new Error("Missing store");
  return runInDurableObject(
    stub,
    (instance) =>
      (instance as unknown as { dmPreviewGrants: Map<string, unknown> }).dmPreviewGrants.size,
  );
}

describe("connecting with DM message previews in one login", () => {
  /** Start DM preview setup with the login grant, as the app does immediately after pairing. */
  function startDMPreview(
    env: Env,
    x: ReturnType<typeof fakeX>,
    manager: string,
    route_id: string,
  ) {
    return handle(
      new Request("https://worker.test/v1/pairing/dm-preview/start", {
        method: "POST",
        headers: { Authorization: `Bearer ${manager}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          route_id,
          request_id: crypto.randomUUID(),
          app_state: appState,
          use_connect_login: true,
        }),
      }),
      env,
      x.deps,
    );
  }

  test("keeps the login's read token in memory only, for the DM preview setup started right after", async () => {
    const user = "6262626262626262626";
    const manager = `tpm_${"D".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(
      env,
      x,
      user,
      "mention,dm",
      manager,
      { dm_preview: "1" },
      {
        "X-Tweetbox-Management-Key": manager,
      },
    );
    expect(login.authorize.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "dm.read",
      "offline.access",
      "tweet.read",
      "users.read",
    ]);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    // Never persist the token.
    const stub = env.PAIRING_ROUTES?.getByName("routes");
    if (!stub) throw new Error("Missing store");
    const saved = await runInDurableObject(stub, (_instance, state) =>
      JSON.stringify([...state.storage.kv.list()]),
    );
    expect(saved).not.toContain("user-token");
    const paired = await pairWithCode(env, x.deps, user, back.code ?? "", manager);
    expect(paired.status).toBe(204);
    // Reject another device's management key even for a route on the same account.
    const other = `tpm_${"E".repeat(43)}`;
    const otherLogin = await startLogin(env, x, user, "mention", other);
    const otherBack = appRedirect(
      await callback(env, x, `code=x-code&state=${otherLogin.state}`, otherLogin.cookie),
    );
    const otherPaired = await pairWithCode(env, x.deps, user, otherBack.code ?? "", other);
    expect(otherPaired.status).toBe(204);
    expect((await startDMPreview(env, x, other, otherPaired.route_id)).status).toBe(410);
    expect(await heldGrants(env)).toBe(1);
    const exchanges = x.calls.filter((call) => call.path === "/2/oauth2/token").length;
    const started = await startDMPreview(env, x, manager, paired.route_id);
    expect(started.status).toBe(201);
    expect(await started.json()).toEqual({ authorized: true });
    // Consume the grant once.
    expect((await startDMPreview(env, x, manager, paired.route_id)).status).toBe(410);
    // DM preview setup skips the second token exchange.
    expect(x.calls.filter((call) => call.path === "/2/oauth2/token")).toHaveLength(exchanges);
  });

  test("holds no token when the app did not ask for DM previews, and refuses the flag without DMs", async () => {
    const user = "6363636363636363636";
    const manager = `tpm_${"F".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    const login = await startLogin(env, x, user, "dm", manager);
    const back = appRedirect(
      await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
    );
    const paired = await pairWithCode(env, x.deps, user, back.code ?? "", manager);
    expect((await startDMPreview(env, x, manager, paired.route_id)).status).toBe(410);

    const refused = await startLogin(env, x, user, "mention", manager, { dm_preview: "1" });
    expect(appRedirect(refused.started)).toEqual({ state: appState, error: "invalid_request" });
  });

  test("holds no DM grant for a link without this app's management key", async () => {
    const user = "6565656565656565656";
    const manager = `tpm_${"K".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    // An external link without a header or a different management key may allow pairing, but must
    // not retain the grant.
    for (const headers of [{}, { "X-Tweetbox-Management-Key": `tpm_${"L".repeat(43)}` }]) {
      const login = await startLogin(env, x, user, "dm", manager, { dm_preview: "1" }, headers);
      const back = appRedirect(
        await callback(env, x, `code=x-code&state=${login.state}`, login.cookie),
      );
      expect(back.code).toMatch(/^tpc_/);
      expect(await heldGrants(env)).toBe(0);
    }
  });

  test("keeps the owner's login when other logins for the account are started, up to three waiting", async () => {
    const user = "6666666666666666661";
    const manager = `tpm_${"M".repeat(43)}`;
    const env = connectEnv(user);
    const x = fakeX({ me: user });
    // Link previews opening /connect for the same account leave the user's login intact with up to
    // three pending logins.
    const owner = await startLogin(env, x, user, "mention", manager);
    await startLogin(env, x, user, "mention", `tpm_${"N".repeat(43)}`);
    await startLogin(env, x, user, "mention", `tpm_${"O".repeat(43)}`);
    x.setChallenge(owner.authorize.searchParams.get("code_challenge") ?? "");
    expect(
      appRedirect(await callback(env, x, `code=x-code&state=${owner.state}`, owner.cookie)).code,
    ).toMatch(/^tpc_/);
    // The fourth evicts the oldest. Its callback asks the user to start again from Tweetbox.
    const evicted = await startLogin(env, x, user, "mention", manager);
    for (const key of ["P", "R", "S"])
      await startLogin(env, x, user, "mention", `tpm_${key.repeat(43)}`);
    const response = await callback(env, x, `code=x-code&state=${evicted.state}`, evicted.cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Start again from Tweetbox.");
  });

  test("holds no token when the connection fails after the login", async () => {
    const user = "6464646464646464646";
    const manager = `tpm_${"G".repeat(43)}`;
    const env = connectEnv(user);
    // The user logged in with a different account.
    const stranger = fakeX({ me: "9" });
    const wrong = await startLogin(
      env,
      stranger,
      user,
      "dm",
      manager,
      { dm_preview: "1" },
      {
        "X-Tweetbox-Management-Key": manager,
      },
    );
    expect(
      appRedirect(await callback(env, stranger, `code=x-code&state=${wrong.state}`, wrong.cookie))
        .error,
    ).toBe("wrong_account");
    // Subscription creation failed.
    const failing = fakeX({ me: user, failCreate: "dm.received" });
    const failed = await startLogin(
      env,
      failing,
      user,
      "dm",
      manager,
      { dm_preview: "1" },
      {
        "X-Tweetbox-Management-Key": manager,
      },
    );
    expect(
      appRedirect(await callback(env, failing, `code=x-code&state=${failed.state}`, failed.cookie))
        .error,
    ).toBe("subscription_failed");
    // The user denied access.
    const denied = await startLogin(
      env,
      failing,
      user,
      "dm",
      manager,
      { dm_preview: "1" },
      {
        "X-Tweetbox-Management-Key": manager,
      },
    );
    expect(
      appRedirect(
        await callback(env, failing, `error=access_denied&state=${denied.state}`, denied.cookie),
      ).error,
    ).toBe("denied");
    expect(await heldGrants(env)).toBe(0);
  });
});
