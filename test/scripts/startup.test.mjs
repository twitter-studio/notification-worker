import assert from "node:assert/strict";
import { test } from "node:test";
import { unstable_dev } from "wrangler";

// Not in vitest because it loads the Worker inside a request, where the limits on script startup do
// not apply. A new random value or timer at startup would pass there and fail on deployment.
test("the shipped program starts and warms up while the script loads", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const worker = await unstable_dev("src/pairing-worker.ts", {
    config: "wrangler.jsonc",
    envFiles: [],
    persist: false,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true, testMode: true },
  });
  try {
    const response = await worker.fetch("/health", { signal: AbortSignal.timeout(20_000) });
    assert.equal(response.status, 200);
  } finally {
    await worker.stop();
  }
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [],
  );
});
