import { runInDurableObject } from "cloudflare:test";
import { describe, expect, onTestFinished, test } from "vitest";
import { fakeRelay, storedDevice, testEnv } from "./helpers";
import {
  applyRouteChanges,
  deliveryTargets,
  handle,
  handleXQueue,
  issuePairingCode,
  pairingStore,
  relayBinding,
  type StoredRoute,
} from "./support/swift";

const admin = `tpa_${"A".repeat(43)}`;
const manager = `tpm_${"B".repeat(43)}`;
const otherManager = `tpm_${"C".repeat(43)}`;
const relayToken = `tsr_${"D".repeat(43)}`;
const user = "1111111111111111111";
const otherUser = "2222222222222222222";

const enc = new TextEncoder();
const toHex = (value: ArrayBuffer) =>
  Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
const hash = async (value: string) =>
  toHex(await crypto.subtle.digest("SHA-256", enc.encode(value)));

async function issue(env: Env, recipient: string, management: string) {
  const store = pairingStore(env);
  if (!store) throw new Error("Missing store");
  const code = await issuePairingCode(env, {
    recipient,
    managementHash: await hash(management),
    eventTypes: ["mention", "reply"],
  });
  if (!code) throw new Error("Pairing code issuance failed");
  return code;
}

test("the admin token cannot issue a pairing code", async () => {
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
  const request = new Request("https://worker.test/v1/pairing/codes", {
    method: "POST",
    headers: { Authorization: `Bearer ${admin}` },
    body: JSON.stringify({ x_user_id: user }),
  });
  expect((await handle(request, env, fakeRelay().deps)).status).toBe(404);
});

test("a code issued without an app binding cannot be reserved or redeemed", async () => {
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
  const store = pairingStore(env);
  if (!store) throw new Error("Missing store");
  const routeID = crypto.randomUUID();
  const managementHash = await hash(manager);
  const lookup = "e".repeat(64);
  await runInDurableObject(store, (_instance, state) => {
    state.storage.kv.put("pairing", {
      routes: [],
      codes: [
        {
          recipient: user,
          hash: lookup,
          proofKey: "a".repeat(64),
          expires: Date.now() + 60_000,
          reservations: [{ routeID, managementHash }],
        },
      ],
    });
  });
  expect(await store.reserveCode(lookup, user, routeID, managementHash)).toBeUndefined();
  expect(
    await store.registerRoute(lookup, {
      recipient: user,
      routeID,
      managementHash,
      token: relayToken,
    }),
  ).toBe("invalid");
});

test("unbound codes neither occupy login slots nor prevent subscription cleanup", async () => {
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
  const store = pairingStore(env);
  if (!store) throw new Error("Missing store");
  onTestFinished(() => runInDurableObject(store, (_, state) => state.storage.deleteAll()));
  await runInDurableObject(store, (_, state) => {
    state.storage.kv.put("pairing", {
      routes: [],
      codes: Array.from({ length: 8 }, (_, index) => ({
        recipient: String(index + 1),
        hash: String(index).repeat(64),
        proofKey: "a".repeat(64),
        expires: Date.now() + 60_000,
      })),
    });
  });
  await store.recordSubscriptions("1", ["123"]);
  expect(await store.cleanupCandidates()).toContain("1");
  expect(await issue(env, user, manager)).toMatch(/^tpc_/);
});

test("pairs only the selected account once, tests its relay, and removes just that route", async () => {
  const relay = fakeRelay();
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin, ENABLE_X_ACTIVITY: "true" });
  const call = (suffix: string, token: string, body: unknown) =>
    handle(
      new Request(`https://worker.test/v1/pairing${suffix}`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: JSON.stringify(body),
      }),
      env,
      relay.deps,
    );

  const code = await issue(env, user, manager);
  const route_id = crypto.randomUUID();
  const lookup = await hash(code);
  const nonce = "a".repeat(64);
  const management_hash = await hash(manager);
  const challenge = { lookup, nonce, route_id, management_hash, x_user_id: user };
  const signed = await call("/challenge", "", challenge);
  expect(signed.status).toBe(200);
  const proofKey = await hash(`tweetbox-pairing-proof-key-v1\n${code}`);
  const signingKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(proofKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign(
    "HMAC",
    signingKey,
    enc.encode(
      `tweetbox-worker-pairing-v1\nhttps://worker.test\n${user}\n${route_id}\n${management_hash}\n${nonce}`,
    ),
  );
  expect(await signed.json()).toEqual({ proof: toHex(expected) });
  expect((await call("/challenge", "", { ...challenge, x_user_id: otherUser })).status).toBe(401);
  expect((await call("/challenge", "", { ...challenge, lookup: "0".repeat(64) })).status).toBe(401);
  const route = { x_user_id: user, route_id, relay_token: relayToken, code };
  expect((await call("", manager, { ...route, x_user_id: otherUser })).status).toBe(401);
  const cancelledID = crypto.randomUUID();
  expect((await call("/challenge", "", { ...challenge, route_id: cancelledID })).status).toBe(200);
  expect((await call("/disconnect", manager, { route_id: cancelledID })).status).toBe(204);
  expect((await call("", manager, { ...route, route_id: cancelledID })).status).toBe(401);
  expect((await call("/challenge", "", { ...challenge, route_id: cancelledID })).status).toBe(401);
  expect((await call("", manager, route)).status).toBe(204);
  expect((await call("", manager, route)).status).toBe(204);
  expect((await call("", otherManager, { ...route, route_id: crypto.randomUUID() })).status).toBe(
    401,
  );

  expect((await call("/routes", manager, {})).status).toBe(401);
  expect(await (await call("/routes", admin, {})).json()).toEqual({
    routes: [
      {
        x_user_id: user,
        route_id,
        event_types: ["mention", "reply"],
        dm_preview: false,
        connected_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      },
    ],
  });
  const targets = await deliveryTargets(env);
  expect(targets).toHaveLength(1);
  const target = targets.find((candidate) => candidate.routeID === route_id);
  expect(target).toBeDefined();
  if (!target) throw new Error("Missing paired route");
  expect((await call("/test", otherManager, { route_id })).status).toBe(404);
  expect((await call("/test", manager, { route_id })).status).toBe(202);
  expect((await call("/test", manager, { route_id })).status).toBe(429);
  expect(relay.sent).toHaveLength(1);
  expect(relay.sent[0]).toMatchObject({
    authorization: `Bearer ${relayToken}`,
    body: { route_id },
  });

  expect((await call("/disconnect", otherManager, { route_id })).status).toBe(204);
  expect((await call("/revoke", manager, { route_id })).status).toBe(401);
  expect(await deliveryTargets(env)).toHaveLength(1);
  expect((await call("/disconnect", manager, { route_id })).status).toBe(204);
  expect((await call("/disconnect", manager, { route_id })).status).toBe(204);
  expect((await call("", manager, route)).status).toBe(401);
  expect(await deliveryTargets(env)).toHaveLength(0);

  let acknowledged = false;
  await handleXQueue(
    [
      {
        body: {
          relay_binding: await relayBinding(target.config, user, route_id),
          event: {
            event_id: `x2_${"E".repeat(43)}`,
            type: "mention",
            post_id: "123",
            route_id,
            occurred_at: new Date().toISOString(),
          },
        },
        attempts: 1,
        ack: () => {
          acknowledged = true;
        },
        retry: () => {
          throw new Error("Revoked route must not be retried");
        },
      },
    ],
    env,
    relay.deps,
  );
  expect(acknowledged).toBe(true);
  expect(relay.sent).toHaveLength(1);
});

test("pairing is opt-in and reports the settings version", async () => {
  const request = new Request("https://worker.test/v1/pairing");
  const { deps } = fakeRelay();
  expect((await handle(request, testEnv(), deps)).status).toBe(404);
  const enabled = await handle(request, testEnv({ PAIRING_ADMIN_TOKEN: admin }), deps);
  expect(enabled.status).toBe(200);
  expect(await enabled.json()).toEqual({
    version: 4,
    tweetbox_login: false,
    dm_preview_setup: false,
    dm_preview_login: false,
  });
});

test("a fresh Worker has no X destinations even with a mock relay token", async () => {
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin, RELAY_TOKEN: relayToken });
  expect(await deliveryTargets(env)).toEqual([]);
});

test.each(["eventTypes", "connectedAt"] as const)(
  "does not infer a missing %s or expose a partial connection list",
  async (field) => {
    const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
    const store = pairingStore(env);
    if (!store) throw new Error("Missing store");
    onTestFinished(() => runInDurableObject(store, (_, state) => state.storage.deleteAll()));
    const complete: StoredRoute = {
      ...storedDevice,
      eventTypes: ["dm"],
      dmPreviewKey: `${"K".repeat(42)}A`,
    };
    const invalidID = crypto.randomUUID();
    const managerHash = await hash(otherManager);
    const incomplete: Partial<StoredRoute> = {
      ...complete,
      recipient: otherUser,
      routeID: invalidID,
      managementHash: managerHash,
    };
    delete incomplete[field];
    await runInDurableObject(store, (_, state) => {
      state.storage.kv.put("pairing", { codes: [], routes: [complete, incomplete] });
    });
    const response = await handle(
      new Request("https://worker.test/v1/pairing/routes", {
        method: "POST",
        headers: { Authorization: `Bearer ${admin}` },
        body: "{}",
      }),
      env,
      fakeRelay().deps,
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(complete.routeID);
    expect(await deliveryTargets(env)).toMatchObject([
      { routeID: complete.routeID, eventTypes: complete.eventTypes, dmPreviewKey: undefined },
    ]);
    expect(await store.authorizationScopes(user)).toContain("dm.read");
    expect(await store.authorizationScopes(otherUser)).toEqual([]);
    expect(await store.dmPreviewRoute(invalidID, managerHash)).toBeUndefined();
    expect(await store.updateRoute(invalidID, managerHash, {})).toEqual({ kind: "missing" });
    expect(await store.reserveTest(invalidID, managerHash)).toEqual({ kind: "missing" });
    await store.recordSubscriptions(otherUser, ["123"]);
    expect(await store.cleanupCandidates()).not.toContain(otherUser);
    expect(await store.disconnect(invalidID)).toBe(otherUser);
    expect(await store.list()).toMatchObject([
      {
        route_id: complete.routeID,
        connected_at: new Date(complete.connectedAt).toISOString(),
      },
    ]);
  },
);

test("a paired route's owner can read and change its types, DM preview key, and relay credential", async () => {
  const relay = fakeRelay();
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin, ENABLE_X_ACTIVITY: "true" });
  const call = (suffix: string, token: string, body: unknown) =>
    handle(
      new Request(`https://worker.test/v1/pairing${suffix}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
      relay.deps,
    );
  const pair = async (
    x_user_id: string,
    management: string,
    relay_token: string,
    expected = 204,
  ) => {
    const code = await issue(env, x_user_id, management);
    const route_id = crypto.randomUUID();
    const challenge = {
      lookup: await hash(code),
      nonce: "a".repeat(64),
      route_id,
      management_hash: await hash(management),
      x_user_id,
    };
    expect((await call("/challenge", management, challenge)).status).toBe(200);
    expect((await call("", management, { x_user_id, route_id, relay_token, code })).status).toBe(
      expected,
    );
    return route_id;
  };
  const route_id = await pair(user, manager, relayToken);
  onTestFinished(() => call("/disconnect", manager, { route_id }).then(() => undefined));
  const otherRoute = await pair(otherUser, otherManager, `tsr_${"F".repeat(43)}`);
  onTestFinished(() =>
    call("/disconnect", otherManager, { route_id: otherRoute }).then(() => undefined),
  );
  expect(await deliveryTargets(env)).toHaveLength(2);
  const settings = async (body: Record<string, unknown>, token = manager) => {
    const response = await call("/settings", token, { route_id, ...body });
    return {
      status: response.status,
      body: response.status === 200 ? await response.json() : null,
    };
  };
  const paired = async () => {
    const target = (await deliveryTargets(env)).find((item) => item.routeID === route_id);
    if (!target) throw new Error("Missing paired route");
    return target;
  };

  expect(await settings({})).toEqual({
    status: 200,
    body: { event_types: ["mention", "reply"], dm_preview: false },
  });
  expect((await settings({}, otherManager)).status).toBe(404);
  expect((await call("/settings", manager, { route_id: otherRoute })).status).toBe(404);
  expect((await settings({ event_types: ["mention", "poll"] })).status).toBe(422);
  expect((await settings({ dm_preview_key: "short" })).status).toBe(422);
  expect((await settings({ relay_token: "tsr_short" })).status).toBe(422);
  expect((await settings({ x_user_id: otherUser })).status).toBe(422);

  expect(await settings({ event_types: ["mention", "like", "like", "dm"] })).toEqual({
    status: 200,
    body: { event_types: ["mention", "like", "dm"], dm_preview: false },
  });
  expect((await paired()).eventTypes).toEqual(["mention", "like", "dm"]);
  expect((await settings({ event_types: [] })).body).toEqual({
    event_types: [],
    dm_preview: false,
  });
  expect((await paired()).eventTypes).toEqual([]);

  const key = "A".repeat(43);
  expect((await settings({ dm_preview_key: key })).body).toEqual({
    event_types: [],
    dm_preview: true,
  });
  expect((await paired()).dmPreviewKey).toBe(key);
  expect(
    (await call("/settings", otherManager, { route_id: otherRoute, dm_preview_key: key })).status,
  ).toBe(409);
  expect((await settings({ dm_preview_key: null })).body).toEqual({
    event_types: [],
    dm_preview: false,
  });
  expect((await paired()).dmPreviewKey).toBeUndefined();

  const sameAccountToken = `tsr_${"H".repeat(43)}`;
  const sameAccountManager = `tpm_${"H".repeat(43)}`;
  await pair(user, sameAccountManager, relayToken, 409);
  const sameAccountRoute = await pair(user, sameAccountManager, sameAccountToken);
  onTestFinished(() =>
    call("/disconnect", sameAccountManager, { route_id: sameAccountRoute }).then(() => undefined),
  );
  expect((await settings({ event_types: ["like"], relay_token: sameAccountToken })).status).toBe(
    409,
  );
  expect((await settings({})).body).toEqual({ event_types: [], dm_preview: false });

  const rotated = `tsr_${"G".repeat(43)}`;
  const before = await paired();
  expect((await settings({ relay_token: rotated })).status).toBe(200);
  expect((await paired()).config.token).toBe(rotated);
  let acknowledged = false;
  await handleXQueue(
    [
      {
        body: {
          relay_binding: await relayBinding(before.config, user, route_id),
          event: {
            event_id: `x2_${"E".repeat(43)}`,
            type: "mention",
            post_id: "123",
            route_id,
            occurred_at: new Date().toISOString(),
          },
        },
        attempts: 1,
        ack: () => {
          acknowledged = true;
        },
        retry: () => {
          throw new Error("A job bound to the replaced credential must not be retried");
        },
      },
    ],
    env,
    relay.deps,
  );
  expect(acknowledged).toBe(true);
  expect(relay.sent).toHaveLength(0);
  expect((await call("/test", manager, { route_id })).status).toBe(202);
  expect(relay.sent.at(-1)).toMatchObject({ authorization: `Bearer ${rotated}` });
  expect((await call("/revoke", admin, { route_id })).status).toBe(204);
  expect((await settings({})).status).toBe(404);
  expect((await deliveryTargets(env)).map((item) => item.routeID)).toEqual([
    otherRoute,
    sameAccountRoute,
  ]);
});

test("suppresses shared DM preview keys but keeps unique keys on paired routes", async () => {
  const shared = `${"K".repeat(42)}A`;
  const unique = `${"M".repeat(42)}A`;
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
  const store = pairingStore(env);
  if (!store) throw new Error("Missing store");
  onTestFinished(() => runInDurableObject(store, (_, state) => state.storage.deleteAll()));
  const routes: StoredRoute[] = [
    { ...storedDevice, dmPreviewKey: shared },
    { ...storedDevice, routeID: crypto.randomUUID(), recipient: otherUser, dmPreviewKey: shared },
    {
      ...storedDevice,
      routeID: crypto.randomUUID(),
      token: `tsr_${"F".repeat(43)}`,
      dmPreviewKey: unique,
    },
  ];
  await runInDurableObject(store, (_, state) => {
    state.storage.kv.put("pairing", { codes: [], routes });
  });
  const targets = await deliveryTargets(env);
  expect(targets.map((target) => target.dmPreviewKey)).toEqual([undefined, undefined, unique]);
});

test("settings writes are limited per route, but reads, unchanged writes, and narrowing are free", async () => {
  const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
  const limitToken = `tsr_${"L".repeat(43)}`;
  const limitManager = `tpm_${"L".repeat(43)}`;
  const { deps } = fakeRelay();
  const call = (suffix: string, token: string, body: unknown) =>
    handle(
      new Request(`https://worker.test/v1/pairing${suffix}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
      deps,
    );
  const code = await issue(env, user, limitManager);
  const route_id = crypto.randomUUID();
  await call("/challenge", "", {
    lookup: await hash(code),
    nonce: "a".repeat(64),
    route_id,
    management_hash: await hash(limitManager),
    x_user_id: user,
  });
  expect(
    (await call("", limitManager, { x_user_id: user, route_id, relay_token: limitToken, code }))
      .status,
  ).toBe(204);
  onTestFinished(() => call("/disconnect", limitManager, { route_id }).then(() => undefined));
  const settings = (body: Record<string, unknown>) =>
    call("/settings", limitManager, { route_id, ...body });

  // Swapping event types counts as an update because it enables a new type.
  for (let index = 0; index < 30; index += 1) {
    const event_types = index % 2 === 0 ? ["like"] : ["reply"];
    expect((await settings({ event_types })).status).toBe(200);
    expect((await settings({ event_types })).status).toBe(200);
    expect((await settings({})).status).toBe(200);
  }
  expect((await settings({ event_types: ["mention"] })).status).toBe(429);
  expect((await settings({ event_types: [], dm_preview_key: null })).status).toBe(200);
  expect(await (await settings({})).json()).toEqual({ event_types: [], dm_preview: false });
});

describe("applyRouteChanges", () => {
  const route = storedDevice;
  test("refuses DM preview keys in use by another paired device", async () => {
    const dmPreviewKey = `${"K".repeat(42)}A`;
    const other = { ...route, routeID: crypto.randomUUID(), recipient: otherUser, dmPreviewKey };
    expect(await applyRouteChanges(route, [other], { dmPreviewKey }, 0)).toEqual({
      kind: "conflict",
    });
  });

  test("refuses a duplicate relay credential only within the same account", async () => {
    const token = `tsr_${"M".repeat(43)}`;
    const other = { ...route, routeID: crypto.randomUUID(), token };
    expect(await applyRouteChanges(route, [other], { token }, 0)).toEqual({ kind: "conflict" });
    expect(
      (await applyRouteChanges(route, [{ ...other, recipient: otherUser }], { token }, 0)).kind,
    ).toBe("changed");
  });

  test("counts writes in a ten-minute window and starts again after it closes", async () => {
    const limited: StoredRoute = { ...route, settingsWrites: 30, settingsWindowEndsAt: 600_000 };
    expect(await applyRouteChanges(limited, [], { eventTypes: ["like"] }, 599_999)).toEqual({
      kind: "limited",
    });
    const reopened = await applyRouteChanges(limited, [], { eventTypes: ["like"] }, 600_000);
    expect(reopened).toMatchObject({
      kind: "changed",
      route: { eventTypes: ["like"], settingsWrites: 1, settingsWindowEndsAt: 1_200_000 },
    });
    expect(
      await applyRouteChanges(limited, [], { eventTypes: ["mention"], token: relayToken }, 599_999),
    ).toMatchObject({
      kind: "changed",
      route: { settingsWrites: 30, settingsWindowEndsAt: 600_000 },
    });
    const typed: StoredRoute = { ...limited, eventTypes: ["reply", "mention"] };
    expect(
      await applyRouteChanges(typed, [], { eventTypes: ["reply", "mention", "reply"] }, 0),
    ).toEqual({
      kind: "unchanged",
    });
  });
});

// During an update, Workers and objects of the TypeScript and Swift versions call each other.
test("the store answers calls from a Worker of the TypeScript version", async () => {
  const stub = testEnv().PAIRING_ROUTES?.getByName("old-worker") as unknown as Record<
    string,
    (...values: unknown[]) => Promise<unknown>
  >;
  expect(await stub.list?.()).toEqual([]);
  expect(await stub.saveWebhookID?.("123")).toBeUndefined();
  expect(await stub.webhookID?.()).toBe("123");
  expect(await stub.disconnect?.(crypto.randomUUID())).toBeUndefined();
  expect(await stub.takeLogin?.("missing")).toEqual({});
});

test("the Worker calls the store the way the TypeScript version expects", async () => {
  const calls: unknown[][] = [];
  const object = {
    async list(...values: unknown[]) {
      calls.push(["list", ...values]);
      return [];
    },
    async disconnect(...values: unknown[]) {
      calls.push(["disconnect", ...values]);
    },
    async updateRoute(...values: unknown[]) {
      calls.push(["updateRoute", ...values]);
      return { kind: "missing" };
    },
  };
  const env = {
    ...testEnv({ PAIRING_ADMIN_TOKEN: admin }),
    PAIRING_ROUTES: { getByName: () => object },
  } as unknown as Env;
  const routeID = crypto.randomUUID();
  const post = (path: string, body: unknown, token = admin) =>
    handle(
      new Request(`https://worker.test/v1/pairing/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
      fakeRelay().deps,
    );
  expect(await (await post("routes", {})).json()).toEqual({ routes: [] });
  expect((await post("revoke", { route_id: routeID })).status).toBe(204);
  // A null management hash would match no route there.
  expect(calls).toStrictEqual([["list"], ["disconnect", routeID, undefined]]);

  // Null removes the key, and a missing field leaves the setting unchanged.
  const removal = { route_id: routeID, dm_preview_key: null };
  expect((await post("settings", removal, manager)).status).toBe(404);
  const expected = ["updateRoute", routeID, await hash(manager), { dmPreviewKey: null }];
  expect(calls[2]).toStrictEqual(expected);
});
