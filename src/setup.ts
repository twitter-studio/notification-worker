import { z } from "zod";
import { discardBody, readBody } from "./body";
import {
  base64URL,
  cookieValue,
  handleConnect,
  hex,
  identify,
  Random,
  random,
  sha256,
  sourceKey,
} from "./connect";
import { type SetupConfig, setupConfig, WebhookID } from "./connect-config";
import { pairingStore, type SetupLogin } from "./pairing-store";
import type { RelayDeps } from "./relay";
import { type SetupDetails, type SetupMessage, setupPage } from "./setup-page";
import { readJSON } from "./x-subscriptions";

type Store = NonNullable<ReturnType<typeof pairingStore>>;

const loginLifetime = 10 * 60_000;
/**
 * The browser that started login must send this cookie on the cross-site redirect from X, so use
 * Lax.
 */
const browserCookie = "__Host-tweetbox-setup";
/** Match the cookie set when opening /setup against the login form's confirmation value. */
const confirmCookie = "__Host-tweetbox-setup-confirm";
/**
 * Request only the scopes needed to identify the user (`GET /2/users/me`). Setup creates no
 * subscriptions.
 */
const scopes = ["tweet.read", "users.read"];
const api = "https://api.x.com";

const Webhook = z.object({
  id: z.string().regex(WebhookID),
  url: z.string().max(2048),
  valid: z.boolean().optional(),
});
const Webhooks = z.object({ data: z.array(Webhook).max(100).optional() });
const Created = z.object({ data: Webhook.extend({ valid: z.boolean() }) });
const Validated = z.object({ data: z.object({ valid: z.boolean() }) });

const headers = {
  "Cache-Control": "no-store",
  // no-referrer would give the form POST a "null" Origin. same-origin still suppresses the Referer
  // when redirecting to X.
  "Referrer-Policy": "same-origin",
  "Content-Type": "text/html; charset=utf-8",
  // Block framing to prevent clickjacking. Some browsers would also apply form-action to the 303
  // redirect to x.com.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
} as const;

function page(
  request: Request,
  status: number,
  message: SetupMessage,
  details: Omit<SetupDetails, "host"> = {},
  cookies: string[] = [],
): Response {
  const host = new URL(request.url).host;
  const response = new Response(setupPage(message, { ...details, host }), {
    status,
    headers,
  });
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
  });
}

const clearBrowser = `${browserCookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

/**
 * At /setup, the owner logs in with X to register this Worker's webhook on their X app, have X
 * verify it, and see its status (ADR-0008, step 4). Restrict setup to ALLOWED_X_USER_IDS.
 */
export async function handleSetup(request: Request, env: Env): Promise<Response> {
  const config = setupConfig(env);
  const store = pairingStore(env);
  if (!config || !store) return plain(404, "Not Found");
  if (request.method === "GET") {
    // Defer login and storage writes until the user submits the form. Set only its confirmation
    // cookie.
    const nonce = random();
    return page(request, 200, "start", { confirm: nonce }, [
      `${confirmCookie}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${loginLifetime / 1000}`,
    ]);
  }
  if (request.method !== "POST") return plain(405, "Method Not Allowed");
  return start(request, config, store);
}

/**
 * POST /setup starts login at X. The confirmation value and Strict cookie block cross-site
 * submissions.
 */
async function start(request: Request, config: SetupConfig, store: Store): Promise<Response> {
  const url = new URL(request.url);
  const forbidden = () => page(request, 403, "restart");
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get("Content-Type") ?? ""))
    return forbidden();
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== "null" && origin !== url.origin) return forbidden();
  const body = await readBody(request, 1024);
  if (body === undefined) return plain(413, "Payload Too Large");
  const confirm = new URLSearchParams(new TextDecoder().decode(body)).getAll("confirm");
  const nonce = cookieValue(request, confirmCookie);
  if (nonce === undefined || confirm.length !== 1 || confirm[0] !== nonce) return forbidden();
  // Rate-limit this unauthenticated endpoint by source before starting login or writing to storage.
  const source = sourceKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
  if (!(await config.limiter.limit({ key: `setup:${source}` })).success)
    return page(request, 429, "rate_limited");
  const state = random();
  const verifier = random();
  const browser = random();
  const redirectURI = `${url.origin}/oauth/callback`;
  await store.beginSetup({
    state,
    verifier,
    browserHash: await hex(browser),
    redirectURI,
    expires: Date.now() + loginLifetime,
  });
  const authorize = new URL("https://x.com/i/oauth2/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientID,
    redirect_uri: redirectURI,
    scope: scopes.join(" "),
    state,
    code_challenge: base64URL(await sha256(verifier)),
    code_challenge_method: "S256",
  }).toString();
  const response = new Response(null, {
    status: 303,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      Location: authorize.href,
    },
  });
  response.headers.append(
    "Set-Cookie",
    `${browserCookie}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${loginLifetime / 1000}`,
  );
  response.headers.append(
    "Set-Cookie",
    `${confirmCookie}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
  );
  return response;
}

/**
 * Share GET /oauth/callback to register only one callback URL with the X app. Complete setup if the
 * state belongs to /setup, otherwise handle a connection login. Consume setup logins even without a
 * cookie so an authorization code returned to a different browser cannot complete setup later.
 */
export async function handleCallback(
  request: Request,
  env: Env,
  deps: RelayDeps,
): Promise<Response> {
  const config = setupConfig(env);
  const store = pairingStore(env);
  const state = new URL(request.url).searchParams.get("state") ?? "";
  if (config && store && request.method === "GET" && Random.test(state)) {
    const { login, expired } = await store.takeSetup(state);
    if (login) {
      const browser = cookieValue(request, browserCookie);
      if (browser === undefined || (await hex(browser)) !== login.browserHash)
        // A callback for another person's login must leave this browser's own login cookie intact.
        return page(request, 400, "restart");
      const configured = env.X_WEBHOOK_ID ?? "";
      return finish(request, config, store, login, expired === true, configured, deps).catch(() =>
        page(request, 503, "unavailable", {}, [clearBrowser]),
      );
    }
  }
  return handleConnect(request, env, deps);
}

async function finish(
  request: Request,
  config: SetupConfig,
  store: Store,
  login: SetupLogin,
  expired: boolean,
  /** An explicit X_WEBHOOK_ID takes precedence for connections (see connectConfig). */
  configured: string,
  deps: RelayDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const done = (status: number, message: SetupMessage, details: Omit<SetupDetails, "host"> = {}) =>
    page(request, status, message, details, [clearBrowser]);
  if (expired) return done(400, "expired");
  const code = url.searchParams.get("code") ?? "";
  if (url.searchParams.has("error") || code.length === 0 || code.length > 512)
    return done(400, "denied");
  const source = sourceKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
  if (!(await config.limiter.limit({ key: `setup:${source}` })).success)
    return done(429, "rate_limited");
  const identified = await identify(code, login.redirectURI, login.verifier, scopes, config, deps);
  if (!identified) return done(503, "unavailable");
  if (!config.allowed.has(identified.userID)) return done(403, "not_allowed");

  const webhookURL = `${url.origin}/webhooks/x`;
  const prepared = await prepareWebhook(webhookURL, config.bearer, deps);
  if (prepared.kind === "unavailable") return done(503, "unavailable");
  if (prepared.kind === "failed")
    // Show other webhook URLs only when the user needs to pick one to delete (limit reached or
    // duplicate URL).
    return done(
      502,
      prepared.reason,
      prepared.reason === "limit" || prepared.reason === "duplicate"
        ? { others: prepared.others }
        : {},
    );
  // A subscription on an unverified webhook could incur charges without delivering events. Store
  // only verified webhook IDs. If verification fails for an already saved ID, clear it to block
  // connections until verification succeeds.
  if (prepared.valid) await store.saveWebhookID(prepared.id);
  else await store.forgetWebhookID(prepared.id);
  const relation =
    configured.length === 0
      ? "none"
      : !WebhookID.test(configured)
        ? "invalid"
        : configured === prepared.id
          ? "same"
          : "different";
  const message = !prepared.valid
    ? "not_valid"
    : relation === "invalid"
      ? "ready_blocked"
      : "ready";
  return done(prepared.valid ? 200 : 502, message, {
    webhook: {
      url: webhookURL,
      id: prepared.id,
      created: prepared.created,
      configured: relation,
    },
  });
}

type Prepared =
  | { kind: "ready"; id: string; valid: boolean; created: boolean }
  | {
      kind: "failed";
      reason: "crc_failed" | "limit" | "url_rejected" | "duplicate" | "create_failed";
      others: { id: string; url: string; valid: boolean | undefined }[];
    }
  | { kind: "unavailable" };

async function call(
  deps: RelayDeps,
  method: "GET" | "POST" | "PUT",
  path: string,
  bearer: string,
  body?: unknown,
): Promise<Response | undefined> {
  return deps
    .fetch(`${api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => undefined);
}

/** Read the response only to identify X error names. Never display or log the body. */
async function errorText(response: Response): Promise<string> {
  const text = JSON.stringify((await readJSON(response)) ?? null);
  await discardBody(response);
  return text;
}

/** Normalize URLs before comparison in case X stored a normalized version. */
function sameURL(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/**
 * Use the app-only bearer token to find this Worker's webhook. Register it if absent, otherwise
 * request another CRC check. X documents neither error statuses nor body formats, so check only for
 * error names such as `WebhookLimitExceeded`.
 */
async function prepareWebhook(url: string, bearer: string, deps: RelayDeps): Promise<Prepared> {
  const listed = await call(deps, "GET", "/2/webhooks?webhook_config.fields=id,url,valid", bearer);
  const parsed = listed?.status === 200 ? Webhooks.safeParse(await readJSON(listed)) : undefined;
  await discardBody(listed);
  if (!parsed?.success) return { kind: "unavailable" };
  const rows = parsed.data.data ?? [];
  const found = rows.find((row) => sameURL(row.url, url));
  if (found !== undefined) {
    const checked = await call(deps, "PUT", `/2/webhooks/${found.id}`, bearer);
    if (checked === undefined) return { kind: "unavailable" };
    if (checked.status === 200) {
      const result = Validated.safeParse(await readJSON(checked));
      await discardBody(checked);
      if (!result.success) return { kind: "unavailable" };
      return { kind: "ready", id: found.id, valid: result.data.data.valid, created: false };
    }
    // Report verification failure only when confirmed. For 429, 5xx, or deletion after listing, the
    // outcome is unknown. Ask the user to retry from a fresh list.
    if ((await errorText(checked)).includes("CrcValidationFailed"))
      return { kind: "ready", id: found.id, valid: false, created: false };
    return { kind: "unavailable" };
  }
  const created = await call(deps, "POST", "/2/webhooks", bearer, { url });
  if (created === undefined) return { kind: "unavailable" };
  if (created.status === 200 || created.status === 201) {
    const result = Created.safeParse(await readJSON(created));
    await discardBody(created);
    // Only store a webhook if its URL matches the one we submitted.
    if (!result.success || !sameURL(result.data.data.url, url)) return { kind: "unavailable" };
    return { kind: "ready", id: result.data.data.id, valid: result.data.data.valid, created: true };
  }
  const text = await errorText(created);
  const others = rows.map(({ id, url: other, valid }) => ({ id, url: other, valid }));
  if (text.includes("WebhookLimitExceeded")) return { kind: "failed", reason: "limit", others };
  if (text.includes("CrcValidationFailed")) return { kind: "failed", reason: "crc_failed", others };
  if (text.includes("UrlValidationFailed"))
    return { kind: "failed", reason: "url_rejected", others };
  if (text.includes("DuplicateUrlFailed")) return { kind: "failed", reason: "duplicate", others };
  return { kind: "failed", reason: "create_failed", others };
}
