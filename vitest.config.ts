import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

// Run tests in workerd. Node.js could let tests pass using APIs unavailable in production.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "test/scripts/**"] },
  plugins: [
    cloudflareTest({
      main: "./src/pairing-worker.ts",
      wrangler: { configPath: "./wrangler.example.jsonc" },
      miniflare: {
        durableObjects: { PAIRING_ROUTES: { className: "PairingStore", useSQLite: true } },
        ratelimits: {
          PAIRING_TEST_LIMITER: { namespace_id: "4693", simple: { limit: 10, period: 60 } },
        },
        bindings: {
          // Dummy values for tests only.
          RELAY_URL: "https://relay.test",
          RELAY_TOKEN: "tsr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          MOCK_WEBHOOK_SECRET: "test-mock-webhook-secret-0123456789abcdef",
          ENABLE_MOCK_EVENTS: "true",
          X_OAUTH2_CLIENT_SECRET: "test-x-oauth2-client-secret-0123456789abcdef",
          X_EVENT_ID_SECRET: "test-event-id-secret-0123456789abcdef",
          X_USER_ID: "1111111111111111111",
        },
      },
    }),
  ],
});
