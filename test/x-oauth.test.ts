import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { PairingStore } from "../src/pairing-store";
import { type Authorization, refreshAuthorization } from "../src/x-oauth";
import { testEnv } from "./helpers";

const user = "1111111111111111111";
const configured = () =>
  testEnv({
    ENABLE_X_ACTIVITY: "true",
    ALLOWED_X_USER_IDS: user,
    X_OAUTH2_CLIENT_ID: "test-client",
    RELAY_TOKEN: "",
    X_USER_ID: "",
  });
const grant = (): Authorization => ({
  refreshToken: "test-old-refresh",
  scopes: ["tweet.read", "users.read", "offline.access"],
  expiresAt: Date.now() + 30 * 60_000,
  next: Date.now() - 1,
  failures: 0,
});
const reply = () => ({
  access_token: "test-new-access",
  refresh_token: "test-new-refresh",
  token_type: "bearer",
  expires_in: 7200,
  scope: grant().scopes.join(" "),
});
const stub = () => {
  const found = testEnv().PAIRING_ROUTES?.getByName("oauth-tests");
  if (!found) throw new Error("Missing test store");
  return found;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(stub(), (_, state) => state.storage.deleteAll());
});

test("refresh uses the fixed token endpoint without redirects and rotates the refresh token", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json(reply()));
  const now = Date.now();
  const result = await refreshAuthorization(grant(), configured());
  expect(result.kind).toBe("refreshed");
  if (result.kind !== "refreshed") throw new Error("Not refreshed");
  expect(result.grant.refreshToken).toBe("test-new-refresh");
  expect(result.grant.next).toBeGreaterThanOrEqual(now + 90 * 60_000);
  expect(result.grant.expiresAt).toBeGreaterThanOrEqual(now + 120 * 60_000);
  expect(result.grant).not.toHaveProperty("accessToken");
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect(url).toBe("https://api.x.com/2/oauth2/token");
  expect(init?.redirect).toBe("manual");
  expect(new URLSearchParams(String(init?.body)).get("refresh_token")).toBe("test-old-refresh");
});

test.each([429, 503, 302])("HTTP %i retains the grant for retry", async (status) => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status }));
  expect(await refreshAuthorization(grant(), configured())).toMatchObject({
    kind: "retry",
    status,
  });
});

test("invalid_grant requires reauthorization", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ error: "invalid_grant" }, { status: 400 }),
  );
  expect(await refreshAuthorization(grant(), configured())).toEqual({
    kind: "reauthorize",
    status: 400,
    reason: "invalid_grant",
  });
});

test("a successful response with missing scopes must not reuse an invalidated refresh token", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ ...reply(), scope: "users.read" }),
  );
  expect(await refreshAuthorization(grant(), configured())).toEqual({
    kind: "reauthorize",
    status: 200,
    reason: "missing_scope",
  });
});

test("the Durable Object persists rotation once and skips an overlapping run", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json(reply()));
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.kv.put("pairing", { codes: [], routes: [{ recipient: user }] });
    state.storage.kv.put("x_authorizations", { [user]: grant() });
    const store = new PairingStore(state, configured());
    await Promise.all([store.refreshAuthorizations(), store.refreshAuthorizations()]);
    const saved = state.storage.kv.get<Record<string, Authorization>>("x_authorizations");
    expect(saved?.[user]?.refreshToken).toBe("test-new-refresh");
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("the Durable Object removes unused grants without making an X request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.kv.put("x_authorizations", { [user]: grant() });
    await new PairingStore(state, configured()).refreshAuthorizations();
    expect(state.storage.kv.get("x_authorizations")).toEqual({});
  });
  expect(fetch).not.toHaveBeenCalled();
});

test("the Durable Object backs off on failure and does not retry before the next run", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.kv.put("pairing", { codes: [], routes: [{ recipient: user }] });
    state.storage.kv.put("x_authorizations", { [user]: grant() });
    const store = new PairingStore(state, configured());
    await store.refreshAuthorizations();
    await store.refreshAuthorizations();
    const saved = state.storage.kv.get<Record<string, Authorization>>("x_authorizations");
    expect(saved?.[user]?.refreshToken).toBe("test-old-refresh");
    expect(saved?.[user]?.failures).toBe(1);
    expect(saved?.[user]?.next).toBeGreaterThan(Date.now());
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("an in-flight refresh does not block reads or overwrite a later reconnection", async () => {
  let finish: ((response: Response) => void) | undefined;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.kv.put("pairing", {
      codes: [],
      routes: [{ recipient: user, eventTypes: ["mention"] }],
    });
    state.storage.kv.put("x_authorizations", { [user]: grant() });
    const store = new PairingStore(state, configured());
    const pending = store.refreshAuthorizations();
    expect(store.authorizationScopes(user)).toContain("offline.access");
    expect(
      store.saveAuthorization(user, { ...grant(), refreshToken: "test-reconnected-refresh" }),
    ).toBe(true);
    if (!finish) throw new Error("No pending refresh");
    finish(Response.json(reply()));
    await pending;
    expect(
      state.storage.kv.get<Record<string, Authorization>>("x_authorizations")?.[user]?.refreshToken,
    ).toBe("test-reconnected-refresh");
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a narrower reconnection cannot replace an existing DM authorization", async () => {
  await runInDurableObject(stub(), (_, state) => {
    state.storage.kv.put("x_authorizations", {
      [user]: { ...grant(), scopes: [...grant().scopes, "dm.read"] },
    });
    const store = new PairingStore(state, configured());
    expect(store.saveAuthorization(user, grant())).toBe(false);
    expect(store.authorizationScopes(user)).toContain("dm.read");
  });
});

test.each([
  ["invalid_grant", "invalid_grant"],
  ["invalid_request", "invalid_request_token"],
])(
  "stops refreshing %s and notifies only the affected account until a new grant is saved",
  async (error, reason) => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json(
          { error, error_description: "Value passed for the token was invalid.", extra: "private" },
          { status: 400 },
        ),
      );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub(), async (_, state) => {
      const route = {
        recipient: user,
        routeID: "first",
        managementHash: "owner",
        eventTypes: ["mention", "reply"],
        dmPreviewKey: "preview",
      };
      state.storage.kv.put("pairing", {
        codes: [],
        routes: [
          route,
          { ...route, routeID: "second", managementHash: "second-owner" },
          { ...route, recipient: "other", routeID: "third", managementHash: "other-owner" },
        ],
      });
      const scopes = [...grant().scopes, "dm.read"];
      state.storage.kv.put("x_authorizations", { [user]: { ...grant(), scopes } });
      const store = new PairingStore(state, configured());
      const original = store.updateRoute("first", "owner", {});
      await store.refreshAuthorizations();
      const reopened = new PairingStore(state, configured());
      await reopened.refreshAuthorizations();
      expect(state.storage.kv.get("x_authorizations")).toEqual({
        [user]: { reauthorizationRequired: true, scopes },
      });
      expect(reopened.updateRoute("first", "other-owner", {})).toEqual({ kind: "missing" });
      expect(reopened.updateRoute("third", "other-owner", {})).toEqual(original);
      expect(reopened.updateRoute("first", "owner", {})).toEqual({
        kind: "updated",
        settings: {
          event_types: ["mention", "reply"],
          dm_preview: true,
          reauthorization_required: true,
        },
      });
      expect(reopened.updateRoute("second", "second-owner", { eventTypes: ["mention"] })).toEqual({
        kind: "updated",
        settings: { event_types: ["mention"], dm_preview: true, reauthorization_required: true },
      });
      expect(reopened.authorizationScopes(user)).toContain("dm.read");
      expect(reopened.saveAuthorization(user, grant())).toBe(false);
      expect(reopened.updateRoute("first", "owner", {})).toMatchObject({
        settings: { reauthorization_required: true },
      });
      expect(reopened.saveAuthorization(user, { ...grant(), scopes })).toBe(true);
      expect(reopened.updateRoute("first", "owner", {})).toEqual(original);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([
      [{ event: "x_oauth_reauthorization_required", status: 400, reason }],
    ]);
  },
);

test("an unrelated invalid_request keeps the grant and never logs provider details", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json(
      { error: "invalid_request", error_description: "private token details" },
      { status: 400 },
    ),
  );
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await runInDurableObject(stub(), async (_, state) => {
    state.storage.kv.put("pairing", {
      codes: [],
      routes: [{ recipient: user, routeID: "first", managementHash: "owner" }],
    });
    state.storage.kv.put("x_authorizations", { [user]: grant() });
    const store = new PairingStore(state, configured());
    const original = store.updateRoute("first", "owner", {});
    await store.refreshAuthorizations();
    expect(store.updateRoute("first", "owner", {})).toEqual(original);
    expect(state.storage.kv.get("x_authorizations")).toMatchObject({
      [user]: { refreshToken: grant().refreshToken, failures: 1 },
    });
  });
  expect(log.mock.calls).toEqual([
    [{ event: "x_oauth_refresh_failed", status: 400, reason: "invalid_request" }],
  ]);
});
