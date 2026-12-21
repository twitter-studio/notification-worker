import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, test, vi } from "vitest";
import { handle } from "../src/app";
import { fakeRelay, testEnv } from "./helpers";

declare global {
  namespace Cloudflare {
    interface Env {
      PAIRING_TEST_LIMITER: RateLimit;
    }
  }
}

const admin = `tpa_${"A".repeat(43)}`;
const challenge = {
  x_user_id: "1111111111111111111",
  route_id: "00000000-0000-4000-8000-000000000093",
  lookup: "a".repeat(64),
  nonce: "b".repeat(64),
  management_hash: "c".repeat(64),
};
function request(path: string, ip = "2001:db8:93:1::1", method = "POST") {
  return new Request(`https://worker.test${path}`, {
    method,
    headers: { "CF-Connecting-IP": ip },
    ...(method === "POST" ? { body: JSON.stringify(challenge) } : {}),
  });
}

describe("pre-authentication rate limits on the pairing API", () => {
  test("blocks a rejected challenge before the Durable Object runs", async () => {
    const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
    const namespace = env.PAIRING_ROUTES;
    expect(namespace).toBeDefined();
    if (!namespace) return;
    const stub = namespace.getByName("routes");
    const reserve = vi.spyOn(stub, "reserveCode");
    const get = vi.spyOn(namespace, "getByName").mockReturnValue(stub);
    try {
      const limit = vi.fn(async () => ({ success: false }));
      const result = await handle(
        request("/v1/pairing/challenge"),
        { ...env, CONNECT_LIMITER: { limit } },
        fakeRelay().deps,
      );
      expect(result.status).toBe(429);
      expect(result.headers.get("Retry-After")).toBe("60");
      expect(limit).toHaveBeenCalledWith({ key: "pairing:2001:db8:93:1::/64" });
      expect(reserve).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      reserve.mockRestore();
    }
  });

  test.each([
    "/v1/pairing",
    "/v1/pairing/challenge",
    "/v1/pairing/settings",
    "/v1/pairing/disconnect",
    "/v1/pairing/routes",
    "/v1/pairing/codes",
    "/v1/pairing/revoke",
    "/v1/pairing/dm-preview/start",
    "/v1/pairing/dm-preview/status",
  ])("applies the same limit to %s", async (path) => {
    const response = await handle(
      request(path),
      testEnv({
        PAIRING_ADMIN_TOKEN: admin,
        CONNECT_LIMITER: { limit: async () => ({ success: false }) },
      }),
      fakeRelay().deps,
    );
    expect(response.status).toBe(429);
  });

  test("the real binding blocks repeated invalid challenges without blocking other sources", async () => {
    const env = testEnv({
      PAIRING_ADMIN_TOKEN: admin,
      CONNECT_LIMITER: workerEnv.PAIRING_TEST_LIMITER,
    });
    let limited = false;
    for (let i = 0; i < 21; i++) {
      const result = await handle(
        request("/v1/pairing/challenge", "192.0.2.193"),
        env,
        fakeRelay().deps,
      );
      if (result.status === 429) {
        limited = true;
        break;
      }
      expect(result.status).toBe(401);
    }
    expect(limited).toBe(true);
    expect(
      (await handle(request("/v1/pairing/challenge", "192.0.2.194"), env, fakeRelay().deps)).status,
    ).toBe(401);
  });

  test("returns 503 if the limiter is missing and also limits GET version checks", async () => {
    const env = testEnv({ PAIRING_ADMIN_TOKEN: admin });
    Reflect.deleteProperty(env, "CONNECT_LIMITER");
    expect((await handle(request("/v1/pairing/challenge"), env, fakeRelay().deps)).status).toBe(
      503,
    );
    const limit = vi.fn(async () => ({ success: false }));
    expect(
      (
        await handle(
          request("/v1/pairing", "192.0.2.93", "GET"),
          { ...env, CONNECT_LIMITER: { limit } },
          fakeRelay().deps,
        )
      ).status,
    ).toBe(429);
  });
});
