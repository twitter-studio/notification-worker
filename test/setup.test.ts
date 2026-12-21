import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test } from "vitest";
import { handle } from "../src/app";
import { connectConfig } from "../src/connect-config";
import { pairingStore } from "../src/pairing-store";
import { testEnv } from "./helpers";

const admin = `tpa_${"A".repeat(43)}`;
const owner = "111";
const enc = new TextEncoder();
const origin = "https://worker.test";
const webhookURL = `${origin}/webhooks/x`;

type Call = { method: string; path: string; authorization: string | null; body: string };
type Hook = { id: string; url: string; valid: boolean };

/**
 * Record calls to the fake X API to verify which requests use the user token or app-only bearer
 * token.
 */
function fakeX(
  options: {
    me?: string;
    hooks?: Hook[];
    /** Status and body for a failed registration. */
    createError?: { status: number; body: unknown };
    /** Override the body of a 200 response to simulate an unreadable registration result. */
    createReply?: unknown;
    /** Value of valid after verification (PUT). */
    revalidate?: boolean;
    /** Status and body for a failed verification (PUT). */
    revalidateError?: { status: number; body: unknown };
    listStatus?: number;
  } = {},
) {
  const calls: Call[] = [];
  const hooks = [...(options.hooks ?? [])];
  let challenge = "";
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
        scope: "tweet.read users.read",
      });
    }
    if (url.pathname === "/2/users/me") return Response.json({ data: { id: options.me ?? owner } });
    if (url.pathname === "/2/webhooks" && request.method === "GET") {
      if (options.listStatus !== undefined)
        return Response.json({}, { status: options.listStatus });
      return Response.json({ data: hooks, meta: { result_count: hooks.length } });
    }
    if (url.pathname === "/2/webhooks" && request.method === "POST") {
      if (options.createError)
        return Response.json(options.createError.body, { status: options.createError.status });
      if (options.createReply !== undefined) return Response.json(options.createReply);
      const created = {
        id: "5550001",
        url: (JSON.parse(body) as { url: string }).url,
        valid: true,
        created_at: new Date().toISOString(),
      };
      hooks.push(created);
      return Response.json({ data: created });
    }
    if (url.pathname.startsWith("/2/webhooks/") && request.method === "PUT") {
      if (options.revalidateError)
        return Response.json(options.revalidateError.body, {
          status: options.revalidateError.status,
        });
      return Response.json({ data: { valid: options.revalidate ?? true } });
    }
    return Response.json({}, { status: 404 });
  };
  return {
    calls,
    setChallenge: (value: string) => {
      challenge = value;
    },
    deps: {
      fetch: fetch as typeof globalThis.fetch,
      enqueueX: async () => {},
      sleep: async () => {},
    },
  };
}

function setupEnv(overrides: Partial<Env> = {}): Env {
  return testEnv({
    PAIRING_ADMIN_TOKEN: admin,
    ENABLE_X_ACTIVITY: "true",
    X_OAUTH2_CLIENT_ID: "client-id",
    X_OAUTH2_CLIENT_SECRET: "c".repeat(40),
    ALLOWED_X_USER_IDS: `9, ${owner}`,
    X_APP_BEARER_TOKEN: "app-bearer",
    CONNECT_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  });
}

async function storedWebhook(env: Env): Promise<string | undefined> {
  const stub = env.PAIRING_ROUTES?.getByName("routes");
  if (!stub) throw new Error("Missing store");
  return runInDurableObject(stub, (_instance, state) => state.storage.kv.get<string>("webhook_id"));
}

afterEach(async () => {
  const stub = testEnv().PAIRING_ROUTES?.getByName("routes");
  if (stub) await runInDurableObject(stub, (_instance, state) => state.storage.deleteAll());
});

function cookieOf(response: Response, name: string): string {
  return (
    response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0] ?? "")
      .find((cookie) => cookie.startsWith(`${name}=`)) ?? ""
  );
}

/** Open /setup and press the login button to get the X authorization URL and browser cookie. */
async function startSetup(env: Env, x: ReturnType<typeof fakeX>) {
  const opened = await handle(new Request(`${origin}/setup`), env, x.deps);
  const confirm = /name="confirm" value="([^"]+)"/.exec(await opened.text())?.[1] ?? "";
  const started = await handle(
    new Request(`${origin}/setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: origin,
        Cookie: cookieOf(opened, "__Host-tweetbox-setup-confirm"),
      },
      body: new URLSearchParams({ confirm }),
    }),
    env,
    x.deps,
  );
  const authorize = new URL(started.headers.get("Location") ?? "https://invalid.test");
  x.setChallenge(authorize.searchParams.get("code_challenge") ?? "");
  return { started, authorize, cookie: cookieOf(started, "__Host-tweetbox-setup") };
}

function callback(
  env: Env,
  x: ReturnType<typeof fakeX>,
  state: string,
  cookie: string,
  query: Record<string, string> = { code: "auth-code" },
) {
  return handle(
    new Request(`${origin}/oauth/callback?${new URLSearchParams({ ...query, state })}`, {
      headers: { ...(cookie ? { Cookie: cookie } : {}), "Accept-Language": "en" },
    }),
    env,
    x.deps,
  );
}

async function completeSetup(env: Env, x: ReturnType<typeof fakeX>) {
  const { authorize, cookie } = await startSetup(env, x);
  return callback(env, x, authorize.searchParams.get("state") ?? "", cookie);
}

describe("/setup", () => {
  test("hides the endpoint when configuration is incomplete", async () => {
    const x = fakeX();
    for (const env of [
      setupEnv({ X_APP_BEARER_TOKEN: "" }),
      setupEnv({ ENABLE_X_ACTIVITY: "false" }),
      setupEnv({ ALLOWED_X_USER_IDS: "" }),
      setupEnv({ PAIRING_ADMIN_TOKEN: "" }),
      (() => {
        const env = setupEnv();
        delete env.CONNECT_LIMITER;
        return env;
      })(),
      setupEnv({ X_OAUTH2_CLIENT_SECRET: "short" }),
    ]) {
      const response = await handle(new Request(`${origin}/setup`), env, x.deps);
      expect(response.status).toBe(404);
    }
  });

  test("opening setup shows the login button and blocks framing without redirecting to X", async () => {
    const x = fakeX();
    const response = await handle(
      new Request(`${origin}/setup`, { headers: { "Accept-Language": "ja" } }),
      setupEnv(),
      x.deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.getSetCookie().join("\n")).toMatch(
      /__Host-tweetbox-setup-confirm=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Strict/,
    );
    const body = await response.text();
    expect(body).toContain('<form method="post" action="/setup">');
    expect(body).toContain("Log In with Twitter");
    expect(x.calls).toEqual([]);
  });

  test("the button starts login at X with only the scopes needed to read the user ID", async () => {
    const x = fakeX();
    const { started, authorize, cookie } = await startSetup(setupEnv(), x);
    expect(started.status).toBe(303);
    expect(authorize.origin + authorize.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(authorize.searchParams.get("scope")).toBe("tweet.read users.read");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${origin}/oauth/callback`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(cookie).toMatch(/^__Host-tweetbox-setup=[A-Za-z0-9_-]+$/);
    expect(started.headers.getSetCookie().join("\n")).toContain("SameSite=Lax");
  });

  test("rejects cross-site forms and mismatched confirmation values", async () => {
    const x = fakeX();
    const env = setupEnv();
    const opened = await handle(new Request(`${origin}/setup`), env, x.deps);
    const confirm = /name="confirm" value="([^"]+)"/.exec(await opened.text())?.[1] ?? "";
    const cookie = cookieOf(opened, "__Host-tweetbox-setup-confirm");
    for (const [headers, value] of [
      [{ Origin: "https://evil.test", Cookie: cookie }, confirm],
      [{ Origin: origin }, confirm],
      [{ Origin: origin, Cookie: cookie }, "X".repeat(43)],
    ] as const) {
      const response = await handle(
        new Request(`${origin}/setup`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
          body: new URLSearchParams({ confirm: value }),
        }),
        env,
        x.deps,
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("Location")).toBeNull();
    }
  });

  test("does not start login after reaching the rate limit", async () => {
    const x = fakeX();
    const keys: string[] = [];
    const env = setupEnv({
      CONNECT_LIMITER: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: false };
        },
      },
    });
    const { started } = await startSetup(env, x);
    expect(started.status).toBe(429);
    expect(started.headers.get("Location")).toBeNull();
    expect(keys).toEqual(["setup:unknown"]);
  });

  test("registers a missing webhook and saves its ID to enable connections", async () => {
    const x = fakeX();
    const env = setupEnv();
    const before = await handle(new Request(`${origin}/v1/pairing`), env, x.deps);
    expect(await before.json()).toEqual({
      version: 4,
      tweetbox_login: false,
      dm_preview_setup: false,
      dm_preview_login: false,
    });

    const response = await completeSetup(env, x);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Webhook Ready");
    expect(body).toContain("You can now connect from Tweetbox.");
    expect(body).toContain(webhookURL);
    expect(body).toContain("Registered now");
    expect(await storedWebhook(env)).toBe("5550001");
    // Only identity verification uses the user token. Webhook operations use the app-only bearer
    // token.
    expect(x.calls.map(({ method, path, authorization }) => [method, path, authorization])).toEqual(
      [
        ["POST", "/2/oauth2/token", expect.stringMatching(/^Basic /)],
        ["GET", "/2/users/me", "Bearer user-token"],
        ["GET", "/2/webhooks", "Bearer app-bearer"],
        ["POST", "/2/webhooks", "Bearer app-bearer"],
      ],
    );
    expect(JSON.parse(x.calls[3]?.body ?? "{}")).toEqual({ url: webhookURL });
    expect(response.headers.getSetCookie().join("\n")).toContain("__Host-tweetbox-setup=; ");

    const after = await handle(new Request(`${origin}/v1/pairing`), env, x.deps);
    expect(await after.json()).toEqual({
      version: 4,
      tweetbox_login: true,
      dm_preview_setup: true,
      dm_preview_login: true,
    });
  });

  test("asks X to reverify an existing webhook without recreating it", async () => {
    const x = fakeX({ hooks: [{ id: "777", url: webhookURL, valid: false }] });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Already registered");
    expect(await storedWebhook(env)).toBe("777");
    expect(
      x.calls.filter(({ path }) => path.startsWith("/2/webhooks")).map((c) => c.method),
    ).toEqual(["GET", "PUT"]);
    expect(x.calls.at(-1)?.path).toBe("/2/webhooks/777");
  });

  test("reports failed verification and leaves the webhook ID unset to prevent subscriptions", async () => {
    for (const options of [
      { revalidate: false },
      { revalidateError: { status: 400, body: { errors: [{ message: "CrcValidationFailed" }] } } },
    ]) {
      const x = fakeX({ hooks: [{ id: "777", url: webhookURL, valid: true }], ...options });
      const env = setupEnv();
      const response = await completeSetup(env, x);
      expect(response.status).toBe(502);
      expect(await response.text()).toContain("Webhook Not Verified");
      expect(await storedWebhook(env)).toBeUndefined();
      const version = await handle(new Request(`${origin}/v1/pairing`), env, x.deps);
      expect(await version.json()).toEqual({
        version: 4,
        tweetbox_login: false,
        dm_preview_setup: false,
        dm_preview_login: false,
      });
    }
  });

  test("prompts for a retry when verification is inconclusive", async () => {
    for (const revalidateError of [
      { status: 503, body: {} },
      { status: 429, body: {} },
      { status: 400, body: { errors: [{ message: "WebhookIdInvalid" }] } },
    ]) {
      const x = fakeX({ hooks: [{ id: "777", url: webhookURL, valid: true }], revalidateError });
      const env = setupEnv();
      const response = await completeSetup(env, x);
      expect(response.status, String(revalidateError.status)).toBe(503);
      expect(await response.text()).toContain("Could Not Reach Twitter");
      expect(await storedWebhook(env)).toBeUndefined();
    }
  });

  test("recognizes the same webhook even if X normalized the URL", async () => {
    const x = fakeX({ hooks: [{ id: "777", url: "HTTPS://WORKER.TEST/webhooks/x", valid: true }] });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(200);
    expect(await storedWebhook(env)).toBe("777");
    expect(x.calls.some(({ method, path }) => method === "POST" && path === "/2/webhooks")).toBe(
      false,
    );
  });

  test("does not store the ID if the registration response is unreadable", async () => {
    const x = fakeX({ createReply: {} });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(503);
    expect(await storedWebhook(env)).toBeUndefined();
  });

  test("explains each registration failure and shows other webhooks only for limits and duplicate URLs", async () => {
    const other = { id: "888", url: "https://other.test/hook", valid: true };
    for (const [message, text, listed] of [
      ["CrcValidationFailed", "Check the client secret", false],
      ["UrlValidationFailed", "did not accept this Worker&#39;s URL", false],
      ["DuplicateUrlFailed", "already has a webhook for this URL", true],
      ["SomethingElse", "Twitter did not accept the webhook", false],
    ] as const) {
      const x = fakeX({
        hooks: [other],
        createError: { status: 400, body: { errors: [{ message }] } },
      });
      const env = setupEnv();
      const response = await completeSetup(env, x);
      expect(response.status, message).toBe(502);
      const body = await response.text();
      expect(body, message).toContain(text);
      expect(body.includes(other.url), message).toBe(listed);
      expect(await storedWebhook(env)).toBeUndefined();
    }
  });

  test("shows other webhooks on the developer app without saving an ID when the limit is reached", async () => {
    const x = fakeX({
      hooks: [{ id: "888", url: "https://other.test/hook?<b>", valid: true }],
      createError: {
        status: 400,
        body: { errors: [{ message: "WebhookLimitExceeded", title: "WebhookLimitExceeded" }] },
      },
    });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain("as many webhooks as it can");
    expect(body).toContain("https://other.test/hook?&lt;b&gt; (Webhook ID: 888, verified)");
    expect(body).not.toContain("<b>");
    expect(await storedWebhook(env)).toBeUndefined();
  });

  test("leaves webhooks untouched when the account is not allowed", async () => {
    const x = fakeX({ me: "222" });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("not allowed");
    expect(x.calls.some(({ path }) => path.startsWith("/2/webhooks"))).toBe(false);
    expect(await storedWebhook(env)).toBeUndefined();
  });

  test("consumes a login from the wrong browser without exchanging the code", async () => {
    const x = fakeX();
    const env = setupEnv();
    const { authorize, cookie } = await startSetup(env, x);
    const state = authorize.searchParams.get("state") ?? "";
    const other = await callback(env, x, state, `__Host-tweetbox-setup=${"Z".repeat(43)}`);
    expect(other.status).toBe(400);
    expect(await other.text()).toContain("Start Again");
    // Preserve the cookie for this browser's own login.
    expect(other.headers.getSetCookie()).toEqual([]);
    expect(x.calls).toEqual([]);
    // The state is spent. Looking it up as a connection login also finds nothing.
    const again = await callback(env, x, state, cookie);
    expect(again.status).toBe(404);
    expect(x.calls).toEqual([]);
  });

  test("makes no requests to X for cancelled or expired logins", async () => {
    const x = fakeX();
    const env = setupEnv();
    const denied = await startSetup(env, x);
    const response = await callback(
      env,
      x,
      denied.authorize.searchParams.get("state") ?? "",
      denied.cookie,
      {
        error: "access_denied",
      },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Login Cancelled");

    const late = await startSetup(env, x);
    const stub = env.PAIRING_ROUTES?.getByName("routes");
    if (!stub) throw new Error("Missing store");
    await runInDurableObject(stub, (_instance, state) => {
      const logins = state.storage.kv.get<{ expires: number }[]>("setup_logins") ?? [];
      state.storage.kv.put(
        "setup_logins",
        logins.map((login) => ({ ...login, expires: Date.now() - 1 })),
      );
    });
    const expired = await callback(
      env,
      x,
      late.authorize.searchParams.get("state") ?? "",
      late.cookie,
    );
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain("Login Expired");
    expect(x.calls).toEqual([]);
  });

  test("explains that connections use X_WEBHOOK_ID if it refers to a different webhook", async () => {
    const x = fakeX();
    const env = setupEnv({ X_WEBHOOK_ID: "999" });
    const response = await completeSetup(env, x);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("X_WEBHOOK_ID is set to a different webhook");
  });

  test("does not register a webhook if the list cannot be read", async () => {
    const x = fakeX({ listStatus: 503 });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(503);
    expect(
      x.calls.filter(({ method, path }) => method === "POST" && path === "/2/webhooks"),
    ).toEqual([]);
    expect(await storedWebhook(env)).toBeUndefined();
  });

  test("accepts only GET and POST and requires form data for POST", async () => {
    const x = fakeX();
    const env = setupEnv();
    const put = await handle(new Request(`${origin}/setup`, { method: "PUT" }), env, x.deps);
    expect(put.status).toBe(405);
    const opened = await handle(new Request(`${origin}/setup`), env, x.deps);
    const confirm = /name="confirm" value="([^"]+)"/.exec(await opened.text())?.[1] ?? "";
    const json = await handle(
      new Request(`${origin}/setup`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          Cookie: cookieOf(opened, "__Host-tweetbox-setup-confirm"),
        },
        body: JSON.stringify({ confirm }),
      }),
      env,
      x.deps,
    );
    expect(json.status).toBe(403);
  });

  test("counts callbacks toward the rate limit and skips X requests once the limit is reached", async () => {
    const x = fakeX();
    let calls = 0;
    const env = setupEnv({
      CONNECT_LIMITER: { limit: async () => ({ success: ++calls === 1 }) },
    });
    const response = await completeSetup(env, x);
    expect(response.status).toBe(429);
    expect(await response.text()).toContain("Too Many Attempts");
    expect(x.calls).toEqual([]);
  });

  test("renders the result in English even when the browser requests Japanese", async () => {
    const x = fakeX();
    const env = setupEnv();
    const { authorize, cookie } = await startSetup(env, x);
    const response = await handle(
      new Request(
        `${origin}/oauth/callback?${new URLSearchParams({ code: "auth-code", state: authorize.searchParams.get("state") ?? "" })}`,
        { headers: { Cookie: cookie, "Accept-Language": "ja-JP,ja;q=0.9" } },
      ),
      env,
      x.deps,
    );
    const body = await response.text();
    expect(body).toContain('<html lang="en">');
    expect(body).toContain("Webhook Ready");
    expect(body).toContain("You can now connect from Tweetbox.");
    expect(body).toContain("Registered now");
  });

  test("warns that an invalid X_WEBHOOK_ID blocks connections", async () => {
    const x = fakeX();
    const env = setupEnv({ X_WEBHOOK_ID: " 999" });
    const response = await completeSetup(env, x);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("X_WEBHOOK_ID is not a webhook ID");
    expect(body).toContain("cannot connect until you fix X_WEBHOOK_ID");
    expect(body).not.toContain("You can now connect");
  });

  test("consumes a setup login even without a callback cookie and offers a retry", async () => {
    const x = fakeX();
    const env = setupEnv();
    const { authorize, cookie } = await startSetup(env, x);
    const state = authorize.searchParams.get("state") ?? "";
    const bare = await callback(env, x, state, "");
    expect(bare.status).toBe(400);
    expect(await bare.text()).toContain("Start Again");
    expect(bare.headers.getSetCookie()).toEqual([]);
    const again = await callback(env, x, state, cookie);
    expect(again.status).toBe(404);
    expect(x.calls).toEqual([]);
  });

  test("does not save the ID when the registration response returns a different URL", async () => {
    const x = fakeX({
      createReply: {
        data: { id: "5550002", url: "https://other.test/webhooks/x", valid: true, created_at: "" },
      },
    });
    const env = setupEnv();
    const response = await completeSetup(env, x);
    expect(response.status).toBe(503);
    expect(await storedWebhook(env)).toBeUndefined();
  });

  test("clears a saved webhook ID and blocks connections if reverification fails", async () => {
    const env = setupEnv();
    const first = fakeX({ hooks: [{ id: "777", url: webhookURL, valid: true }] });
    expect((await completeSetup(env, first)).status).toBe(200);
    expect(await storedWebhook(env)).toBe("777");
    const second = fakeX({
      hooks: [{ id: "777", url: webhookURL, valid: true }],
      revalidate: false,
    });
    expect((await completeSetup(env, second)).status).toBe(502);
    expect(await storedWebhook(env)).toBeUndefined();
    const version = await handle(new Request(`${origin}/v1/pairing`), env, second.deps);
    expect(await version.json()).toEqual({
      version: 4,
      tweetbox_login: false,
      dm_preview_setup: false,
      dm_preview_login: false,
    });
  });
});

describe("webhook ID for connections", () => {
  async function save(env: Env, id: string) {
    const stub = env.PAIRING_ROUTES?.getByName("routes");
    if (!stub) throw new Error("Missing store");
    await runInDurableObject(stub, (_instance, state) => state.storage.kv.put("webhook_id", id));
  }

  test("uses the ID saved by /setup when X_WEBHOOK_ID is unset", async () => {
    const env = setupEnv();
    expect(await connectConfig(env, pairingStore(env))).toBeUndefined();
    await save(env, "5550001");
    expect((await connectConfig(env, pairingStore(env)))?.webhookID).toBe("5550001");
  });

  test("prioritizes X_WEBHOOK_ID over the saved ID and rejects invalid values", async () => {
    await save(setupEnv(), "5550001");
    expect(
      (await connectConfig(setupEnv({ X_WEBHOOK_ID: "999" }), pairingStore(setupEnv())))?.webhookID,
    ).toBe("999");
    expect(
      await connectConfig(setupEnv({ X_WEBHOOK_ID: "abc" }), pairingStore(setupEnv())),
    ).toBeUndefined();
  });
});
