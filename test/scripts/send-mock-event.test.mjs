import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const worker = "https://worker.example";
const routeID = "12345678-1234-4234-8234-123456789abc";

function send(args, handler = "process.exit(3);") {
  const setup = `
    import { createHmac, randomBytes } from "node:crypto";
    process.env.MOCK_WEBHOOK_SECRET = randomBytes(32).toString("hex");
    globalThis.fetch = async (url, { method, headers, body, redirect }) => {
      if (url.href !== "${worker}/webhooks/mock" || method !== "POST" || redirect !== "error") process.exit(3);
      ${handler}
    };
  `;
  return spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(setup)}`,
      "scripts/send-mock-event.mjs",
      ...args,
    ],
    { encoding: "utf8" },
  );
}

test("signs the chosen route and refuses redirects without printing the Worker response", () => {
  const result = send(
    [`${worker}/`, routeID.toUpperCase(), "follow"],
    `
      const signature = createHmac("sha256", process.env.MOCK_WEBHOOK_SECRET)
        .update(headers["X-Mock-Timestamp"] + "." + body).digest("hex");
      if (headers["X-Mock-Signature"] !== "sha256=" + signature) process.exit(3);
      const [event] = JSON.parse(body).events;
      if (event.route_id !== "${routeID}" || event.kind !== "follow") process.exit(3);
      return Response.json({ counts: { accepted: 1 }, private: body });
    `,
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "Mock event accepted.\n");
  assert.equal(result.stderr, "");
});

test("requires a valid route UUID before sending a mock event", () => {
  for (const args of [[], ["mention"], ["12345678-1234-4234-1234-123456789abc"]]) {
    const result = send([worker, ...args]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /<route-id>/);
    assert.equal(result.stdout, "");
  }
});

test("rejects unsafe Worker origins before sending and keeps input private", () => {
  for (const origin of [
    "invalid-input",
    "http://worker.example",
    "https://user:pass@worker.example",
    `${worker}:8443`,
    `${worker}/path`,
    `${worker}?query`,
    `${worker}#fragment`,
  ]) {
    const result = send([origin, routeID]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /<https-worker-origin>/);
    assert.ok(!result.stderr.includes(origin));
    assert.ok(!result.stderr.includes(routeID));
  }
});

test("reports failures without echoing signed event details, server bodies or errors", () => {
  for (const handler of [
    "throw new Error('private details ' + body);",
    "return new Response('private details ' + body, { status: 422 });",
    "return new Response('private details ' + body);",
    "return Response.json({ counts: { rejected: 1 }, private: body });",
  ]) {
    const result = send([worker, routeID], handler);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(routeID));
    assert.doesNotMatch(result.stderr, /private|worker\.example/);
  }
});
