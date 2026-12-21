import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { experimental_readRawConfig } from "wrangler";

const root = resolve(import.meta.dirname, "../..");
const read = (name) => experimental_readRawConfig({ config: resolve(root, name) }).rawConfig;
/**
 * The deployment form requires every variable, so omit optional variables (#59). Users may add them
 * to wrangler.jsonc in the repository created by the button.
 */
const optionalVars = ["X_USER_ID", "X_WEBHOOK_ID"];
/** Detect CI in a copy where the deployment form may have changed values or enabled endpoints. */
const copied =
  process.env.GITHUB_REPOSITORY !== undefined &&
  process.env.GITHUB_REPOSITORY !== "twitter-studio/notification-worker";
const secrets = [
  ...readFileSync(resolve(root, ".dev.vars.example"), "utf8").matchAll(/^([A-Z0-9_]+)=/gm),
].map(([, name]) => name);

/**
 * Ignore user-configurable Worker and Queue names and compare only variable names. The deployment
 * form can write user values to the repository it creates.
 */
function withoutNames({ name: _name, queues, vars, ...config }) {
  return {
    ...config,
    vars: Object.keys(vars)
      .filter((name) => !optionalVars.includes(name))
      .toSorted(),
    queues: {
      producers: queues.producers.map(({ queue: _queue, ...rest }) => rest),
      consumers: queues.consumers.map(({ queue: _queue, ...rest }) => rest),
    },
  };
}

test("the button adds only device pairing and rate limits to the base configuration", () => {
  const button = read("wrangler.jsonc");
  const base = read("wrangler.example.jsonc");
  const { main, durable_objects, migrations, ratelimits, ...rest } = withoutNames(button);
  const { main: _baseMain, ...baseRest } = withoutNames(base);
  assert.deepEqual(rest, baseRest);
  assert.equal(main, "src/pairing-worker.ts");
  assert.deepEqual(durable_objects, {
    bindings: [{ name: "PAIRING_ROUTES", class_name: "PairingStore" }],
  });
  assert.deepEqual(migrations, [{ tag: "pairing-v1", new_sqlite_classes: ["PairingStore"] }]);
  assert.deepEqual(
    ratelimits.map(({ name, simple }) => [name, simple]),
    [["CONNECT_LIMITER", { limit: 10, period: 60 }]],
  );
  // The producer and consumer must use the same queue.
  assert.equal(button.queues.producers[0].queue, button.queues.consumers[0].queue);
});

test("the button deploys with endpoints disabled and keeps secrets out of plain-text variables", () => {
  const button = read("wrangler.jsonc");
  if (!copied) {
    assert.equal(button.vars.ENABLE_X_ACTIVITY, "false");
    assert.equal(button.vars.ENABLE_MOCK_EVENTS, "false");
  }
  assert.equal(button.preview_urls, false);
  for (const name of optionalVars) {
    assert.equal(read("wrangler.example.jsonc").vars[name], undefined, name);
    if (!copied) assert.equal(button.vars[name], undefined, name);
  }
  const optional = [
    "RELAY_TOKEN",
    "X_RELAY_ROUTES",
    "MOCK_WEBHOOK_SECRET",
    "X_PREVIEW_BEARER_TOKEN",
  ];
  for (const name of [...secrets, ...optional]) assert.equal(button.vars[name], undefined, name);
  // The button requires every secret in .dev.vars.example, so omit optional secrets.
  for (const name of optional) assert.ok(!secrets.includes(name), name);
});

test("each deployment form field has exactly one description", () => {
  const button = read("wrangler.jsonc");
  const described = Object.keys(
    JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).cloudflare.bindings,
  );
  const entered = Object.keys(button.vars).filter((name) => !optionalVars.includes(name));
  assert.deepEqual(described.toSorted(), [...entered, ...secrets].toSorted());
});
