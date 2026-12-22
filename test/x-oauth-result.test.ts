import { afterEach, expect, test, vi } from "vitest";
import { testEnv } from "./helpers";
import { type Authorization, refreshAuthorization } from "./support/swift";

const grant: Authorization = {
  refreshToken: "test-refresh",
  scopes: ["offline.access"],
  expiresAt: 0,
  next: 0,
  failures: 0,
};
const configured = () => testEnv({ X_OAUTH2_CLIENT_ID: "test-client" });
const invalidToken = "Value passed for the token was invalid.";

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([invalidToken, invalidToken.slice(0, -1), `  ${invalidToken}\n`])(
  "an invalid refresh token reported as invalid_request requires reauthorization (%s)",
  async (description) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "invalid_request", error_description: description }, { status: 400 }),
    );
    expect(await refreshAuthorization(grant, configured())).toEqual({
      kind: "reauthorize",
      status: 400,
      reason: "invalid_request_token",
    });
  },
);

test.each([
  [400, { error: "invalid_request" }, "invalid_request"],
  [400, { error: "invalid_request", error_description: [invalidToken] }, "invalid_request"],
  [
    400,
    { error: "invalid_request", error_description: `${invalidToken} extra` },
    "invalid_request",
  ],
  [400, { error: "private-value", error_description: invalidToken }, "http_error"],
  [401, { error: "invalid_client", error_description: "private-value" }, "invalid_client"],
  [403, { error: "invalid_request", error_description: invalidToken }, "invalid_request"],
  [429, { error: "invalid_grant" }, "rate_limited"],
  [503, { error: "invalid_request", error_description: invalidToken }, "server_error"],
] as const)(
  "HTTP %i preserves the grant and returns only the known reason (%j)",
  async (status, body, reason) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));
    expect(await refreshAuthorization(grant, configured())).toEqual({
      kind: "retry",
      status,
      reason,
    });
  },
);

test("a malformed success cannot be retried or expose the returned credentials", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ access_token: "private-value" }));
  expect(await refreshAuthorization(grant, configured())).toEqual({
    kind: "reauthorize",
    status: 200,
    reason: "invalid_response",
  });
});

test("missing settings and transport failures have no HTTP status or exception text", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("private-value"));
  expect(await refreshAuthorization(grant, testEnv({ X_OAUTH2_CLIENT_ID: "" }))).toEqual({
    kind: "retry",
    status: null,
    reason: "missing_config",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await refreshAuthorization(grant, configured())).toEqual({
    kind: "retry",
    status: null,
    reason: "transport",
  });
});
