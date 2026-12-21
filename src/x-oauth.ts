import { z } from "zod";
import { discardBody } from "./body";
import { readJSON } from "./x-subscriptions";

export type Authorization = {
  refreshToken: string;
  scopes: string[];
  expiresAt: number;
  next: number;
  failures: number;
  attempt?: string;
};

const Token = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().int().min(60).max(86400),
  scope: z.string().max(1024).optional(),
});
const OAuthError = z.object({
  error: z.enum([
    "invalid_grant",
    "invalid_request",
    "invalid_client",
    "invalid_scope",
    "invalid_token",
    "unauthorized_client",
    "unsupported_grant_type",
    "temporarily_unavailable",
    "server_error",
  ]),
  error_description: z.unknown().optional(),
});

type Result =
  | { kind: "refreshed"; grant: Authorization }
  | { kind: "retry"; status: null; reason: "missing_config" | "transport" }
  | {
      kind: "retry";
      status: number;
      reason: z.infer<typeof OAuthError>["error"] | "rate_limited" | "http_error";
    }
  | {
      kind: "reauthorize";
      status: number;
      reason: "invalid_grant" | "invalid_request_token" | "invalid_response" | "missing_scope";
    };

function failedRefresh(status: number, body: unknown): Result {
  if (status === 429) return { kind: "retry", status, reason: "rate_limited" };
  if (status >= 500) return { kind: "retry", status, reason: "server_error" };
  const error = OAuthError.safeParse(body).data;
  if (status === 400 && error?.error === "invalid_grant")
    return { kind: "reauthorize", status, reason: "invalid_grant" };
  // X can return invalid_request for invalid tokens too. Preserve grants on unrelated request
  // errors (#112).
  if (
    status === 400 &&
    error?.error === "invalid_request" &&
    typeof error.error_description === "string" &&
    /^Value passed for the token was invalid\.?$/.test(error.error_description.trim())
  )
    return { kind: "reauthorize", status, reason: "invalid_request_token" };
  return { kind: "retry", status, reason: error?.error ?? "http_error" };
}

export async function refreshAuthorization(grant: Authorization, env: Env): Promise<Result> {
  if (!env.X_OAUTH2_CLIENT_ID || !env.X_OAUTH2_CLIENT_SECRET)
    return { kind: "retry", status: null, reason: "missing_config" };
  const encode = (value: string) => encodeURIComponent(value).replaceAll("%20", "+");
  const response = await fetch("https://api.x.com/2/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${encode(env.X_OAUTH2_CLIENT_ID)}:${encode(env.X_OAUTH2_CLIENT_SECRET)}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refreshToken }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!response) return { kind: "retry", status: null, reason: "transport" };
  const body = await readJSON(response);
  await discardBody(response);
  const { status } = response;
  if (status !== 200) return failedRefresh(status, body);
  const parsed = Token.safeParse(body);
  // A successful response can invalidate the old refresh token. Never reuse it after a malformed
  // response.
  if (!parsed.success) return { kind: "reauthorize", status, reason: "invalid_response" };
  const scopes = parsed.data.scope?.split(" ") ?? grant.scopes;
  if (!grant.scopes.every((scope) => scopes.includes(scope)))
    return { kind: "reauthorize", status, reason: "missing_scope" };
  return {
    kind: "refreshed",
    grant: {
      refreshToken: parsed.data.refresh_token,
      scopes,
      expiresAt: Date.now() + parsed.data.expires_in * 1000,
      next: Date.now() + Math.min(90 * 60_000, parsed.data.expires_in * 750),
      failures: 0,
    },
  };
}
