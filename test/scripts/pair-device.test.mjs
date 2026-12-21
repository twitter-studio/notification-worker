import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const routeID = "12345678-1234-4234-8234-123456789abc";
const route = {
  x_user_id: "123",
  route_id: routeID,
  event_types: ["mention", "reply"],
  dm_preview: false,
  x_login: true,
  connected_at: "2026-12-21T00:03:00.000Z",
};

function run(args, handler) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(`globalThis.fetch = ${handler};`)}`,
      "scripts/pair-device.mjs",
      ...args,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PAIRING_ADMIN_TOKEN: `tpa_${"A".repeat(43)}` },
    },
  );
}

test("rejects requests to issue connection codes without making network calls", () => {
  const result = run(
    ["issue", "https://worker.example", "123"],
    `async () => { process.exit(2); }`,
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /list HTTPS_WORKER_ORIGIN or revoke/);
});

function list(routes) {
  return run(
    ["list", "https://worker.example"],
    `async (url, init) => {
    if (url.pathname !== "/v1/pairing/routes" || init.body !== "{}" || init.redirect !== "error") process.exit(2);
    return Response.json({routes:${JSON.stringify(routes)}});
  }`,
  );
}

test("lists connections with recorded sign-in methods and empty selections", () => {
  const code = "12345678-1234-4234-8234-123456789abd";
  const muted = "12345678-1234-4234-8234-123456789abe";
  const result = list([
    route,
    { ...route, route_id: code, event_types: ["dm"], dm_preview: true, x_login: false },
    { ...route, route_id: muted, event_types: [] },
  ]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    `123 ${routeID} mention,reply - x-login ${route.connected_at}\n` +
      `123 ${code} dm dm-preview code ${route.connected_at}\n` +
      `123 ${muted} - - x-login ${route.connected_at}\n`,
  );
});

test("an empty list is a successful response", () => {
  const result = list([]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("rejects incomplete and malformed route lists without printing any connection data", () => {
  for (const invalid of [
    { x_user_id: "124", route_id: routeID },
    { ...route, event_types: undefined },
    { ...route, dm_preview: undefined },
    { ...route, x_login: undefined },
    { ...route, connected_at: undefined },
    { ...route, x_login: null },
    { ...route, connected_at: null },
    { ...route, x_user_id: 123 },
    { ...route, route_id: "-".repeat(36) },
    { ...route, event_types: ["unknown"] },
    { ...route, dm_preview: "true" },
    { ...route, x_login: "false" },
    { ...route, connected_at: "2026-02-30T00:00:00.000Z" },
    null,
  ]) {
    const result = list([{ ...route, route_id: "12345678-1234-4234-8234-123456789abd" }, invalid]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "Invalid connection list. Use the CLI matching the deployed Worker.\n",
    );
  }
});

test("rejects duplicate destination IDs even across distinct accounts", () => {
  const result = list([route, { ...route, x_user_id: "124" }]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Invalid connection list\./);
});

test("allows admins to revoke just the specified destination", () => {
  const result = run(
    ["revoke", "https://worker.example", routeID],
    `async (url, init) => {
    if (url.pathname !== "/v1/pairing/revoke" || JSON.parse(init.body).route_id !== ${JSON.stringify(routeID)} || init.redirect !== "error") process.exit(2);
    return new Response(null, {status:204});
  }`,
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "Connection removed.\n");
});
