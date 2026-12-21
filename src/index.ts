import { handle } from "./app";
import { pairingStore } from "./pairing-store";
import { recordQueueState } from "./telemetry";
import { handleXQueue } from "./x-queue";
import { cleanupWorkerSubscriptions } from "./x-subscriptions";

export default {
  fetch(request, env) {
    return handle(request, env, {
      fetch: (input, init) => fetch(input, init),
      enqueueX: async (job) => {
        await env.X_EVENTS.send(job);
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  },
  async scheduled(_controller, env) {
    // Run cleanup even if recording queue metrics fails.
    await recordQueueState(env.X_EVENTS).catch(() => undefined);
    // Clean up Worker-created subscriptions without routes to stop X charges.
    const store = pairingStore(env);
    if (store) {
      await store.refreshAuthorizations().catch(() => {
        console.error(JSON.stringify({ event: "x_oauth_refresh_run_failed" }));
      });
      await cleanupWorkerSubscriptions(env, store, {
        fetch: (input, init) => fetch(input, init),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
    }
  },
  queue(batch, env) {
    return handleXQueue(batch.messages, env, {
      fetch: (input, init) => fetch(input, init),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  },
} satisfies ExportedHandler<Env>;
