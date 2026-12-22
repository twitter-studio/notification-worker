import { z } from "zod";
import { discardBody } from "./body";
import { NotificationTypes } from "./config";
import { type ConnectConfig, connectConfig, setupConfig } from "./connect-config";
import type { X_NOTIFICATION_TYPES } from "./normalize";
import { dmPreviewGrantLifetime, type Login, pairingStore } from "./pairing-store";
import type { RelayDeps } from "./relay";
import { XUserID } from "./x-activity";
import { ensureSubscriptions, readJSON, scopesFor } from "./x-subscriptions";

/**
 * Scopes for DM preview setup. Only reuse the connection login grant if it includes all of them.
 */
export const dmPreviewScopes = ["tweet.read", "users.read", "dm.read"] as const;

type Store = NonNullable<ReturnType<typeof pairingStore>>;
type NotificationType = (typeof X_NOTIFICATION_TYPES)[number];

/**
 * ASWebAuthenticationSession delivers this callback to the app. HTTPS callbacks require associated
 * domains, which cannot cover every user's Worker host (ADR-0008).
 */
const appCallback = "tweetbox-worker://connect";
const loginLifetime = 10 * 60_000;
/**
 * Protect the account's subscriptions from cleanup between identity verification and code issuance.
 * End subscription creation one minute early to leave time to issue the code.
 */
const processingLease = 5 * 60_000;
/**
 * Set in the browser starting login. The __Host- prefix scopes it to this Worker host across all
 * paths.
 */
const browserCookie = "__Host-tweetbox-connect";
export const Random = /^[A-Za-z0-9_-]{22,128}$/;
const TokenReply = z.object({
  access_token: z.string().min(1).max(4096),
  token_type: z.string().regex(/^bearer$/i),
  scope: z.string().max(1024),
  refresh_token: z.string().min(1).max(4096).optional(),
  expires_in: z.number().int().min(60).max(86400).optional(),
});
const Me = z.object({ data: z.object({ id: XUserID }) });

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

function text(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
  });
}

function redirect(location: string, cookie?: string): Response {
  const response = new Response(null, { status: 302, headers: { ...headers, Location: location } });
  if (cookie !== undefined) response.headers.append("Set-Cookie", cookie);
  return response;
}

const clearCookie = `${browserCookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

/** Return to the app. The app verifies its state before redeeming the code. */
function toApp(values: Record<string, string>): Response {
  return redirect(`${appCallback}?${new URLSearchParams(values)}`, clearCookie);
}

/**
 * Return /connect errors to the initiating app. A text page would force users to dismiss the sheet,
 * which the app interprets as cancellation. Only one valid app_state can unambiguously identify the
 * login.
 */
function refuse(params: URLSearchParams, status: number, message: string, error: string): Response {
  const [appState, ...rest] = params.getAll("app_state");
  return appState !== undefined && rest.length === 0 && Random.test(appState)
    ? toApp({ state: appState, error })
    : text(status, message);
}

export function base64URL(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function random(): string {
  return base64URL(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export async function hex(value: string): Promise<string> {
  return Array.from(await sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function cookieValue(request: Request, cookie: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=", 2);
    if (name === cookie && value !== undefined && Random.test(value)) return value;
  }
  return undefined;
}

/**
 * Group IPv6 addresses by /64 so clients cannot bypass the limit by changing addresses within a
 * prefix. Cloudflare discourages IP-based keys, but this endpoint lacks a user identifier before
 * login.
 */
export function sourceKey(address: string): string {
  if (!address.includes(":")) return address;
  // Treat IPv4-mapped IPv6 addresses (e.g. ::ffff:192.0.2.1) as IPv4. Grouping by /64 would give
  // them all one key.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  if (mapped !== undefined) return mapped;
  const [head = "", tail = ""] = address.toLowerCase().split("::", 2);
  const front = head === "" ? [] : head.split(":");
  const back = address.includes("::") ? (tail === "" ? [] : tail.split(":")) : [];
  const groups = address.includes("::")
    ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back]
    : front;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** Form-URL-encode the Basic auth ID and secret before joining them per RFC 6749 section 2.3.1. */
function basic(clientID: string, clientSecret: string): string {
  const encode = (value: string) => encodeURIComponent(value).replaceAll("%20", "+");
  return `Basic ${btoa(`${encode(clientID)}:${encode(clientSecret)}`)}`;
}

/**
 * /connect and GET /oauth/callback issue a pairing code for the authenticated X account (ADR-0008,
 * step 3).
 */
export async function handleConnect(
  request: Request,
  env: Env,
  deps: RelayDeps,
): Promise<Response> {
  const store = pairingStore(env);
  const setup = setupConfig(env);
  if (!setup || !store) return text(404, "Not Found");
  const url = new URL(request.url);
  if (request.method !== "GET") return text(405, "Method Not Allowed");
  // Rate-limit these public endpoints by source to prevent repeated token requests to the owner's X
  // app. Once limited, skip X requests and login writes. Still read the callback's login state so
  // we can return to the initiating app if known.
  const source = sourceKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
  const limited = !(await setup.limiter.limit({ key: `connect:${source}` })).success;
  // Apply the rate limit before reading the webhook ID saved by /setup in the Durable Object.
  const config = await connectConfig(env, store);
  if (!config) return text(404, "Not Found");
  if (url.pathname === "/connect") return start(request, url, config, store, limited);
  return finish(request, url, config, store, deps, limited);
}

type StartParams = {
  recipient: string;
  appState: string;
  managementHash: string;
  eventTypes: NotificationType[];
  dmPreview: boolean;
};

const StartQuery = z.strictObject({
  x_user_id: XUserID,
  types: z.string().max(100),
  app_state: z.string().regex(Random),
  management_hash: z.string().regex(/^[a-f0-9]{64}$/),
  /**
   * Reuse the login grant for DM preview setup immediately after pairing. Only valid when the user
   * selects DMs.
   */
  dm_preview: z.literal("1").optional(),
});

/**
 * Parse the app's /connect parameters. Return validation errors to the initiating app if known.
 */
function readStart(
  params: URLSearchParams,
  config: ConnectConfig,
  limited: boolean,
): { ok: true; value: StartParams } | { ok: false; response: Response } {
  if (limited)
    return { ok: false, response: refuse(params, 429, "Too Many Requests", "rate_limited") };
  const parsed = StartQuery.safeParse(Object.fromEntries(params));
  // Invalid parameters often indicate incompatible app and Worker versions, e.g. an unknown event
  // type.
  const types = parsed.success
    ? NotificationTypes.min(1).safeParse(parsed.data.types.split(","))
    : undefined;
  if (
    !parsed.success ||
    !types?.success ||
    (parsed.data.dm_preview !== undefined && !types.data.includes("dm"))
  )
    return { ok: false, response: refuse(params, 400, "Bad Request", "invalid_request") };
  const { x_user_id, app_state, management_hash } = parsed.data;
  // Verify the actual user ID after login in connect. This early check keeps disallowed X accounts
  // off the owner's consent screen. The response difference reveals which IDs are allowed.
  if (!config.allowed.has(x_user_id))
    return { ok: false, response: toApp({ state: app_state, error: "not_allowed" }) };
  return {
    ok: true,
    value: {
      recipient: x_user_id,
      appState: app_state,
      managementHash: management_hash,
      eventTypes: [...new Set(types.data)],
      dmPreview: parsed.data.dm_preview !== undefined,
    },
  };
}

/**
 * ASWebAuthenticationSession includes the management key header on the first browser request.
 * Anyone can build a /connect URL, but only an app with the key can supply this header.
 */
export const managementKeyHeader = "X-Tweetbox-Management-Key";

/**
 * GET /connect starts login and redirects directly to X.
 *
 * Skip the confirmation page (ADR-0008). If someone authorizes a URL with another person's
 * management key hash and an app intercepts the tweetbox-worker callback, the other person could
 * add a route (#51, risk accepted by the owner). Require a matching management key header for
 * dm_preview to prevent that same consent from exposing DM key material.
 */
async function start(
  request: Request,
  url: URL,
  config: ConnectConfig,
  store: Store,
  limited: boolean,
): Promise<Response> {
  const read = readStart(url.searchParams, config, limited);
  if (!read.ok) return read.response;
  const { recipient, appState, managementHash, eventTypes } = read.value;
  const presented = request.headers.get(managementKeyHeader) ?? "";
  const dmPreview =
    read.value.dmPreview &&
    /^tpm_[A-Za-z0-9_-]{43}$/.test(presented) &&
    (await hex(presented)) === managementHash;
  const state = random();
  const verifier = random();
  const browser = random();
  const redirectURI = `${url.origin}/oauth/callback`;
  const oauthScopes = [
    ...new Set([...scopesFor(eventTypes), ...(await store.authorizationScopes(recipient))]),
  ];
  await store.beginLogin({
    oauthScopes,
    state,
    verifier,
    browserHash: await hex(browser),
    managementHash,
    appState,
    recipient,
    eventTypes,
    redirectURI,
    expires: Date.now() + loginLifetime,
    ...(dmPreview ? { dmPreview: true } : {}),
  });
  const authorize = new URL("https://x.com/i/oauth2/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientID,
    redirect_uri: redirectURI,
    scope: oauthScopes.join(" "),
    state,
    code_challenge: base64URL(await sha256(verifier)),
    code_challenge_method: "S256",
  }).toString();
  return redirect(
    authorize.href,
    `${browserCookie}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${loginLifetime / 1000}`,
  );
}

async function finish(
  request: Request,
  url: URL,
  config: ConnectConfig,
  store: Store,
  deps: RelayDeps,
  limited: boolean,
): Promise<Response> {
  // Only redirect to the app after verifying the initiating browser. Use 429 for text pages too
  // when rate-limited.
  const reject = (message: string) =>
    limited ? text(429, "Too Many Requests") : text(400, message);
  const state = url.searchParams.get("state") ?? "";
  if (!Random.test(state)) return reject("Bad Request");
  // Read the login even when rate-limited so we can redirect to the initiating app. Skip requests
  // to X.
  const { login, expired } = await store.takeLogin(state);
  if (!login) return reject("Start again from Tweetbox.");
  try {
    // Reject callbacks from other browsers (RFC 6749 section 10.12). Following another person's
    // login URL and granting consent must create neither subscriptions nor a code. Skip the app
    // redirect and only report expiry after this check.
    const browser = cookieValue(request, browserCookie);
    if (browser === undefined || (await hex(browser)) !== login.browserHash)
      return reject("Start again from Tweetbox.");
    if (expired) return toApp({ state: login.appState, error: "expired" });
    const fail = (error: string) => toApp({ state: login.appState, error });
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.has("error") || code.length === 0 || code.length > 512)
      return fail("denied");
    // X authorization codes expire quickly and work only once. End this attempt and ask the user to
    // start over.
    if (limited) return fail("rate_limited");
    try {
      return await connect(code, state, login, config, store, deps, fail);
    } catch {
      return fail("unavailable");
    }
  } finally {
    // Consume the login and clear the in-progress marker so cleanup can delete subscriptions. A
    // valid pairing code protects subscriptions once issued.
    await store.finishLogin(state).catch(() => undefined);
  }
}

/**
 * Exchange the authorization code immediately because it expires after 30 seconds. Read the
 * authenticated X user ID. Return undefined for missing scopes. Let the token expire after two
 * hours because revoking it might also remove subscriptions created with the user's grant.
 */
export async function identify(
  code: string,
  redirectURI: string,
  verifier: string,
  scopes: readonly string[],
  config: { clientID: string; clientSecret: string },
  deps: RelayDeps,
): Promise<
  | {
      accessToken: string;
      userID: string;
      refreshToken?: string;
      expiresAt?: number;
      scopes: string[];
    }
  | undefined
> {
  const exchanged = await deps
    .fetch("https://api.x.com/2/oauth2/token", {
      method: "POST",
      headers: {
        Authorization: basic(config.clientID, config.clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectURI,
        code_verifier: verifier,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => undefined);
  const token =
    exchanged?.status === 200 ? TokenReply.safeParse(await readJSON(exchanged)) : undefined;
  await discardBody(exchanged);
  const granted = new Set(token?.success ? token.data.scope.split(" ") : []);
  if (!token?.success || !scopes.every((scope) => granted.has(scope))) return undefined;
  if (scopes.includes("offline.access") && (!token.data.refresh_token || !token.data.expires_in))
    return undefined;
  const accessToken = token.data.access_token;
  const expiresAt =
    token.data.expires_in === undefined ? undefined : Date.now() + token.data.expires_in * 1000;

  const me = await deps
    .fetch("https://api.x.com/2/users/me", {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => undefined);
  const user = me?.status === 200 ? Me.safeParse(await readJSON(me)) : undefined;
  await discardBody(me);
  if (!user?.success) return undefined;
  return {
    accessToken,
    userID: user.data.data.id,
    scopes: [...granted],
    ...(token.data.refresh_token === undefined ? {} : { refreshToken: token.data.refresh_token }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

export async function issuePairingCode(
  store: Store,
  {
    recipient,
    managementHash,
    eventTypes,
  }: Pick<Login, "recipient" | "managementHash" | "eventTypes">,
): Promise<string | undefined> {
  const code = `tpc_${random()}`;
  const [hash, proofKey] = await Promise.all([
    hex(code),
    hex(`tweetbox-pairing-proof-key-v1\n${code}`),
  ]);
  const issued = await store.issue({
    recipient,
    managementHash,
    eventTypes,
    hash,
    proofKey,
    expires: Date.now() + 10 * 60_000,
  });
  return issued ? code : undefined;
}

async function connect(
  code: string,
  state: string,
  login: Login,
  config: ConnectConfig,
  store: Store,
  deps: RelayDeps,
  fail: (error: string) => Response,
): Promise<Response> {
  if (!login.oauthScopes?.length) return fail("expired");
  const identified = await identify(
    code,
    login.redirectURI,
    login.verifier,
    login.oauthScopes,
    config,
    deps,
  );
  if (!identified || identified.refreshToken === undefined || identified.expiresAt === undefined)
    return fail("unavailable");
  const { accessToken, userID } = identified;
  // Reject a login under a different X account to prevent misdirected notifications.
  if (userID !== login.recipient || !config.allowed.has(userID)) return fail("wrong_account");
  // Only mark a connection in progress after identity verification. Otherwise anyone could block
  // cleanup by opening the callback. Ask the user to retry if cleanup or another connection is
  // already in progress for this account.
  if (!(await store.startProcessing(state, Date.now() + processingLease))) return fail("busy");

  if (
    !(await store.saveAuthorization(login.recipient, {
      refreshToken: identified.refreshToken,
      expiresAt: identified.expiresAt,
      scopes: identified.scopes,
    }))
  )
    return fail("unavailable");
  if (
    !(await ensureSubscriptions({
      store,
      recipient: login.recipient,
      types: login.eventTypes,
      webhookID: config.webhookID,
      userToken: accessToken,
      bearer: config.bearer,
      workerID: await store.workerID(),
      attempt: (await hex(state)).slice(0, 16),
      deadline: Date.now() + processingLease - 60_000,
      extendLease: (until) => store.extendProcessing(state, until),
      deps,
    }))
  )
    return fail("subscription_failed");
  const issued = await issuePairingCode(store, login);
  if (!issued) return fail("busy");
  // If the user requested DM previews and the grant includes all required scopes, briefly retain
  // the read token for setup. Pairing has already succeeded if storage fails, so the app can fall
  // back to browser login.
  const granted = new Set(scopesFor(login.eventTypes));
  if (login.dmPreview && dmPreviewScopes.every((scope) => granted.has(scope)))
    await store
      .holdDMPreviewGrant(login.managementHash, login.recipient, {
        accessToken,
        userID,
        expires: Date.now() + dmPreviewGrantLifetime,
        codeHash: await hex(issued),
      })
      .catch(() => undefined);
  return toApp({ state: login.appState, code: issued });
}
