import { expect, it } from "vitest";
import { PairingStore } from "../src/pairing-worker";
import { handler } from "../src/worker";
import { signedHeaders, testEnv } from "./helpers";

// The other tests run a harness with extra entry points, so they cannot show that the committed
// program starts and answers.
const context = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;
const send = (path: string, init?: RequestInit) =>
  handler.fetch(
    new Request(`https://worker.test${path}`, init) as Parameters<typeof handler.fetch>[0],
    testEnv(),
    context,
  );

it("starts the committed program and answers health checks", async () => {
  const response = await send("/health");
  expect(response.status).toBe(200);
});

it("verifies webhook signatures", async () => {
  const body = JSON.stringify({ events: [] });
  const headers = await signedHeaders(body, {
    secret: "another-secret-0123456789abcdef0123456789",
  });
  expect((await send("/webhooks/mock", { method: "POST", body, headers })).status).toBe(401);
});

it("does not contain the functions that tests call", async () => {
  const request = new Request("https://harness.test/relayEndpoint", {
    method: "POST",
    body: JSON.stringify(["https://relay.test"]),
  });
  const response = await handler.fetch(
    request as Parameters<typeof handler.fetch>[0],
    testEnv(),
    context,
  );
  expect(response.status).toBe(404);
});

it("exports the pairing store", () => {
  expect(PairingStore.name).toBe("PairingStore");
});
