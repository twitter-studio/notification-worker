import { z } from "zod";
import { readBody } from "./body";
import {
  base64URL,
  cookieValue,
  dmPreviewScopes,
  hex,
  identify,
  Random,
  random,
  sha256,
  sourceKey,
} from "./connect";
import { connectConfig } from "./connect-config";
import { RelayRouteID } from "./normalize";
import { pairingStore } from "./pairing-store";
import type { RelayDeps } from "./relay";
import { XUserID } from "./x-activity";

const scopes = dmPreviewScopes;
const callback = "tweetbox-worker://dm-preview";
const browserCookie = "__Host-tweetbox-dm-preview";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const encoder = new TextEncoder();
const RequestBody = z.strictObject({
  route_id: RelayRouteID,
  request_id: z.uuid(),
  app_state: z.string().regex(Random),
});
/**
 * `use_connect_login` reuses the connection login grant without opening a browser. If the grant is
 * unavailable, 410 tells the app to fall back to browser login (ADR-0009, 2026-11-12).
 */
const Start = RequestBody.extend({ use_connect_login: z.literal(true).optional() });
const Finish = RequestBody.extend({ key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) });
type Base = {
  state: string;
  routeID: string;
  managementHash: string;
  recipient: string;
  requestID: string;
  appState: string;
  expires: number;
};
export type DMPreviewSession = Base &
  (
    | { kind: "prepared" }
    | { kind: "authorizing"; verifier: string; browserHash: string; redirectURI: string }
    | { kind: "authorized"; verifier: string; code: string; redirectURI: string }
  );

function reply(status: number, body?: unknown): Response {
  return body === undefined
    ? new Response(null, { status, headers })
    : Response.json(body, { status, headers });
}
function redirect(location: string, cookies: string[] = []): Response {
  const response = new Response(null, { status: 302, headers: { ...headers, Location: location } });
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}
function cookie(name: string, value: string, seconds = 600): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

export async function handleDMPreview(
  request: Request,
  env: Env,
  deps: RelayDeps,
): Promise<Response> {
  const store = pairingStore(env);
  const config = await connectConfig(env, store);
  if (!store || !config) return reply(404);
  const url = new URL(request.url);
  const limited = !(
    await config.limiter.limit({
      key: `dm-preview:${sourceKey(request.headers.get("CF-Connecting-IP") ?? "unknown")}`,
    })
  ).success;
  // The app handles 429. A blank 429 page in a browser would appear as a cancellation when closed.
  // Return to the app for known logins or show a message for unknown ones (#84).
  if (limited && url.pathname.startsWith("/v1/pairing/dm-preview/")) return reply(429);
  const tooMany = () => {
    return new Response("Too many attempts. Wait a minute, then try again from Tweetbox.", {
      status: 429,
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
    });
  };
  // Reject malformed states before reading the Durable Object to limit calls even within the rate
  // limit.
  const state = url.searchParams.get("state") ?? "";
  const knownState = /^dmp_[A-Za-z0-9_-]{43}$/.test(state);
  // Closing a blank browser page would look like a user cancellation (#84).
  const startAgain = (status: number) => {
    return new Response("This setup has already started or expired. Try again from Tweetbox.", {
      status,
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
    });
  };
  const toAppLimited = (appState: string, cookies: string[] = []) =>
    redirect(
      `${callback}?${new URLSearchParams({ state: appState, error: "rate_limited" })}`,
      cookies,
    );
  if (url.pathname.startsWith("/v1/pairing/dm-preview/")) {
    if (
      !["start", "finish", "cancel"].some(
        (action) => url.pathname === `/v1/pairing/dm-preview/${action}`,
      )
    )
      return reply(404);
    if (request.method !== "POST") return reply(405);
    const auth = request.headers.get("Authorization") ?? "";
    if (!/^Bearer tpm_[A-Za-z0-9_-]{43}$/.test(auth)) return reply(401);
    const bytes = await readBody(request, 1024);
    if (!bytes) return reply(413);
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      return reply(400);
    }
    const parsed = (url.pathname.endsWith("/finish") ? Finish : Start).safeParse(json);
    if (!parsed.success) return reply(422);
    const managementHash = await hex(auth.slice(7));
    const value = parsed.data;
    const route = await store.dmPreviewRoute(value.route_id, managementHash);
    if (!route || !config.allowed.has(route.recipient)) return reply(404);
    if (url.pathname.endsWith("/start")) {
      if ("use_connect_login" in value && value.use_connect_login === true) {
        // Skip the once-per-30-seconds limit so the app can start browser login immediately if the
        // grant is missing.
        const claimed = await store.claimDMPreviewGrant({
          managementHash,
          recipient: route.recipient,
          routeID: value.route_id,
          requestID: value.request_id,
          appState: value.app_state,
        });
        return claimed ? reply(201, { authorized: true }) : reply(410);
      }
      const state = `dmp_${random()}`;
      const created = await store.beginDMPreview({
        state,
        kind: "prepared",
        routeID: value.route_id,
        managementHash,
        recipient: route.recipient,
        requestID: value.request_id,
        appState: value.app_state,
        expires: Date.now() + 600_000,
      });
      if (!created) return reply(429);
      return reply(201, { url: `${url.origin}/dm-preview?state=${state}` });
    }
    if (url.pathname.endsWith("/cancel")) {
      await store.takeDMPreview(value.route_id, managementHash, value.request_id, value.app_state);
      await store.takeDMPreviewGrant(
        value.route_id,
        managementHash,
        value.request_id,
        value.app_state,
      );
      return reply(204);
    }
    if (!url.pathname.endsWith("/finish")) return reply(404);
    const input = Finish.parse(value);
    // Reuse the token for a request started with a connection login grant. Pairing already verified
    // the user's identity.
    const granted = await store.takeDMPreviewGrant(
      value.route_id,
      managementHash,
      value.request_id,
      value.app_state,
    );
    let user: { accessToken: string; userID: string } | undefined;
    if (granted !== undefined) user = granted;
    else {
      const session = await store.takeDMPreview(
        value.route_id,
        managementHash,
        value.request_id,
        value.app_state,
      );
      if (session?.kind !== "authorized") return reply(410);
      user = await identify(
        session.code,
        session.redirectURI,
        session.verifier,
        scopes,
        config,
        deps,
      );
    }
    if (!user || user.userID !== route.recipient) return reply(403);
    // Log one outcome line with failure stages and skipped items. Omit values, IDs, tokens, and
    // message bodies (#71).
    const log = (outcome: string, fields: Record<string, unknown>) =>
      (outcome === "prepared" ? console.info : console.error)(
        JSON.stringify({ event: "dm_preview_setup", outcome, ...fields }),
      );
    try {
      // The free plan allows 50 outbound requests, including token exchange and identity
      // verification.
      let remaining = 48;
      const bounded: RelayDeps = {
        ...deps,
        fetch: async (input, init) => {
          if (remaining <= 0) throw new SetupFailure("budget");
          remaining -= 1;
          return deps.fetch(input, init);
        },
      };
      if (!(await store.dmPreviewRoute(value.route_id, managementHash))) {
        log("route_gone", {});
        return reply(410);
      }
      let collected: Awaited<ReturnType<typeof collectMaterial>>;
      try {
        collected = await collectMaterial(
          user.userID,
          user.accessToken,
          bounded,
          () => remaining >= 2,
        );
      } catch (error) {
        log("failed", describeFailure(error));
        return reply(503);
      }
      const { material, summary } = collected;
      if (!(await store.dmPreviewRoute(value.route_id, managementHash))) {
        log("route_gone", summary);
        return reply(410);
      }
      const keyBytes = Uint8Array.from(atob(input.key), (char) => char.charCodeAt(0));
      const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
      keyBytes.fill(0);
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const plaintext = encoder.encode(JSON.stringify(material));
      if (plaintext.length > materialLimit) {
        plaintext.fill(0);
        log("too_large", summary);
        return reply(413);
      }
      try {
        const aad = encoder.encode(
          `twitter-studio/x-chat-setup/v1\n${route.recipient}\n${value.route_id.toLowerCase()}\n${value.request_id.toLowerCase()}`,
        );
        const encrypted = new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: nonce, additionalData: aad },
            key,
            plaintext,
          ),
        );
        const sealed = new Uint8Array(nonce.length + encrypted.length);
        sealed.set(nonce);
        sealed.set(encrypted, nonce.length);
        if (!(await store.dmPreviewRoute(value.route_id, managementHash))) {
          log("route_gone", summary);
          return reply(410);
        }
        log("prepared", summary);
        return new Response(sealed, {
          headers: { ...headers, "Content-Type": "application/octet-stream" },
        });
      } finally {
        plaintext.fill(0);
      }
    } catch (error) {
      // Identify the failure stage even for 503s outside key collection (Durable Object calls or
      // encryption).
      log("failed", { stage: "unexpected", problem: errorName(error) });
      return reply(503);
    }
  }
  if (url.pathname === "/oauth/callback") {
    if (request.method !== "GET") return reply(405);
    const session = knownState ? await store.readDMPreview(state) : undefined;
    if (session?.kind !== "authorizing") return limited ? tooMany() : startAgain(400);
    const browser = cookieValue(request, browserCookie);
    if (!browser || (await hex(browser)) !== session.browserHash)
      return limited ? tooMany() : startAgain(400);
    const code = url.searchParams.get("code");
    const error = url.searchParams.has("error") || !code || code.length > 512;
    // As in the connection flow, report user denial first even when rate-limited. Avoid writes
    // while limited. Requests expire in ten minutes or when the same route starts again.
    if (limited)
      return error
        ? redirect(
            `${callback}?${new URLSearchParams({ state: session.appState, error: "denied" })}`,
            [cookie(browserCookie, "", 0)],
          )
        : // Authorization codes expire quickly and work only once. Restart in the app if the callback cannot be reused.
          toAppLimited(session.appState, [cookie(browserCookie, "", 0)]);
    if (error)
      await store.takeDMPreview(
        session.routeID,
        session.managementHash,
        session.requestID,
        session.appState,
      );
    else if (!(await store.authorizeDMPreview(session.state, code))) return reply(410);
    return redirect(
      `${callback}?${new URLSearchParams({ state: session.appState, ...(error ? { error: "denied" } : {}) })}`,
      [cookie(browserCookie, "", 0)],
    );
  }
  // GET /dm-preview redirects to X without a confirmation page (ADR-0008). Only /start
  // authenticated with the management key can create the request.
  if (url.pathname !== "/dm-preview" || request.method !== "GET") return reply(404);
  const session = knownState ? await store.readDMPreview(state) : undefined;
  if (session?.kind !== "prepared" || !config.allowed.has(session.recipient))
    return limited ? tooMany() : startAgain(410);
  if (limited) return toAppLimited(session.appState);
  const browser = random();
  const verifier = random();
  const redirectURI = `${url.origin}/oauth/callback`;
  if (
    !(await store.startDMPreview(session.state, {
      verifier,
      browserHash: await hex(browser),
      redirectURI,
    }))
  )
    return reply(410);
  const authorize = new URL("https://x.com/i/oauth2/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientID,
    redirect_uri: redirectURI,
    scope: scopes.join(" "),
    state: session.state,
    code_challenge: base64URL(await sha256(verifier)),
    code_challenge_method: "S256",
  }).toString();
  return redirect(authorize.href, [cookie(browserCookie, browser)]);
}

/** Maximum key material the app accepts, 128 KiB minus the nonce and tag. */
const materialLimit = 131044;
const Version = z.object({ public_key_version: z.string().regex(/^[0-9]{1,20}$/) });
// Validate only the four signing key fields. Check juicebox_config only when choosing the user's
// recovery key. X leaves its format unspecified, so unfamiliar formats must not invalidate signing
// keys (#71).
const SigningRecord = Version.extend({
  public_key: z.string().min(1).max(1024),
  signing_public_key: z.string().min(1).max(1024),
  identity_public_key_signature: z.string().min(1).max(1024),
});
type SigningRecord = z.infer<typeof SigningRecord>;
const JuiceboxConfig = z
  .object({ key_store_token_map_json: z.string().min(1).max(65536) })
  .passthrough();
// Validate records separately so a malformed entry cannot discard other keys (#71).
const Keys = z.object({
  data: z.union([z.array(z.unknown()).max(100), z.record(z.string(), z.unknown())]),
});
const Conversations = z.object({
  meta: z
    .object({
      next_token: z.string().min(1).max(2048).optional(),
      has_more: z.boolean().optional(),
    })
    .optional(),
  data: z.array(z.unknown()).max(1000).default([]),
});
// Identify the other participant via participant_ids or the conversation ID (A-B). X does not
// specify whether participant_ids always exists or includes the user. Validate each field
// independently and allow either to be absent (#71).
const ConversationID = z.object({ id: z.string().max(64) });
const ConversationType = z.object({ type: z.string().max(32) });
const Participants = z.object({ participant_ids: z.array(XUserID).max(2) });
// The app accepts at most 16,384 bytes per record.
const RotationEvent = z
  .string()
  .max(16384)
  .regex(/^[A-Za-z0-9+/]{1,16384}={0,2}$/);
const History = z.object({
  meta: z
    .object({ conversation_key_events: z.array(z.unknown()).max(100).default([]) })
    .default({ conversation_key_events: [] }),
});

/**
 * Failure stage while reading key material. Log only the stage name, HTTP status, X problem type,
 * and names of malformed fields.
 */
type Stage = "own_keys" | "conversations" | "conversation_events" | "peer_keys";
type Counts = Record<string, number>;
type Detail = {
  status?: number;
  problem?: string;
  issues?: string[];
  during?: Stage;
  skipped?: Counts;
  partial?: Counts;
};
class SetupFailure extends Error {
  constructor(
    readonly stage: Stage | "no_recovery_key" | "no_key_changes" | "deadline" | "budget",
    readonly detail: Detail = {},
  ) {
    super("setup_unavailable");
  }
}

/**
 * Reduce Zod failures to field names and issue types without values. Replace array indices with
 * `#`.
 */
function issueNames(error: z.ZodError): string[] {
  return [
    ...new Set(
      error.issues.map(
        (issue) =>
          `${issue.path.map((part) => (typeof part === "number" ? "#" : String(part))).join(".")}:${issue.code}`,
      ),
    ),
  ].slice(0, 5);
}

/** Keep only the last component of the X problem type, e.g. `not-authorized-for-resource`. */
function problemName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const errors = "errors" in value && Array.isArray(value.errors) ? value.errors : [];
  const problem: unknown = "type" in value ? value : errors[0];
  const type =
    typeof problem === "object" && problem !== null && "type" in problem ? problem.type : undefined;
  const name = typeof type === "string" ? type.split("/").pop() : undefined;
  return name && /^[a-z][a-z-]{0,63}$/.test(name) ? name : undefined;
}

/** Report exception names such as TimeoutError without including external strings. */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name : "unknown";
  return /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown";
}

/** Build log fields for failures. Only record the exception name if the stage is unknown. */
function describeFailure(error: unknown): Record<string, unknown> {
  if (error instanceof SetupFailure) return { stage: error.stage, ...error.detail };
  return { stage: "unexpected", problem: errorName(error) };
}

/** Group skipped items by reason. Count deadlines and request limits across all stages. */
function failureReason(error: SetupFailure): string {
  if (error.stage === "deadline" || error.stage === "budget") return error.stage;
  const { status, problem, issues } = error.detail;
  return [error.stage, status, problem ?? issues?.[0]]
    .filter((part) => part !== undefined)
    .join(":");
}

async function collectMaterial(
  owner: string,
  token: string,
  deps: RelayDeps,
  canReadConversation: () => boolean,
) {
  const deadline = Date.now() + 40_000;
  /**
   * Count skipped conversations, skipped records, and partial errors returned alongside data by
   * reason for logging.
   */
  const skipped: Counts = {};
  const partial: Counts = {};
  const count = (counts: Counts, key: string, by = 1) => {
    counts[key] = (counts[key] ?? 0) + by;
  };
  const counts = () => ({
    ...(Object.keys(skipped).length ? { skipped } : {}),
    ...(Object.keys(partial).length ? { partial } : {}),
  });

  /**
   * Make one X API request. Accept a response with errors only when the field selected by `keep` is
   * nonempty (for example, a participant expansion failed, #71). With `never`, any errors stop
   * processing.
   */
  async function get(
    stage: Stage,
    path: string,
    query: Record<string, string>,
    keep: "data" | "events" | "never",
  ): Promise<object> {
    if (deadline <= Date.now()) throw new SetupFailure("deadline", { during: stage });
    const url = new URL(path, "https://api.x.com");
    url.search = new URLSearchParams(query).toString();
    let status: number;
    let bytes: Uint8Array | undefined;
    try {
      const response = await deps.fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(10_000, deadline - Date.now())),
      });
      status = response.status;
      bytes = await readBody(response, 131072);
    } catch (error) {
      if (error instanceof SetupFailure) throw new SetupFailure(error.stage, { during: stage });
      // Distinguish the overall deadline from a timeout on this API call.
      if (deadline <= Date.now()) throw new SetupFailure("deadline", { during: stage });
      throw new SetupFailure(stage, { problem: errorName(error) });
    }
    let value: unknown;
    try {
      value = bytes
        ? JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
        : undefined;
    } catch {
      value = undefined;
    }
    const problem = problemName(value);
    if (status !== 200) throw new SetupFailure(stage, { status, ...(problem ? { problem } : {}) });
    if (!bytes) throw new SetupFailure(stage, { status, problem: "unreadable_body" });
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new SetupFailure(stage, { status, problem: "invalid_json" });
    // Treat a non-array errors field as malformed so it cannot bypass `never` for the user's keys.
    const listed = "errors" in value ? value.errors : undefined;
    if (listed != null && !Array.isArray(listed))
      throw new SetupFailure(stage, { status, problem: "invalid_errors" });
    const errors: unknown[] = Array.isArray(listed) ? listed : [];
    if (errors.length) {
      // X can return public key data as a single record object.
      const filled = (content: unknown) =>
        Array.isArray(content)
          ? content.length > 0
          : typeof content === "object" && content !== null && Object.keys(content).length > 0;
      const { data, meta } = value as {
        data?: unknown;
        meta?: { conversation_key_events?: unknown };
      };
      const kept =
        keep === "data"
          ? filled(data)
          : keep === "events" && (filled(data) || filled(meta?.conversation_key_events));
      if (!kept) throw new SetupFailure(stage, { status, problem: problem ?? "x_error" });
      count(partial, `${stage}:${problem ?? "x_error"}`);
    }
    return value;
  }
  function parse<T extends z.ZodType>(stage: Stage, schema: T, value: unknown): z.infer<T> {
    const result = schema.safeParse(value);
    if (!result.success) throw new SetupFailure(stage, { issues: issueNames(result.error) });
    return result.data;
  }
  const fields = "public_key_version,public_key,signing_public_key,identity_public_key_signature";
  async function keys(stage: Stage, user: string, recovery = false) {
    const { data } = parse(
      stage,
      Keys,
      await get(
        stage,
        `/2/users/${user}/public_keys`,
        { "public_key.fields": fields + (recovery ? ",juicebox_config" : "") },
        // Stop even on partial errors for the user's own keys. A missing record could be a newer
        // version.
        recovery ? "never" : "data",
      ),
    );
    const rows = (Array.isArray(data) ? data : [data]).map((row) => ({
      row,
      record: SigningRecord.safeParse(row),
    }));
    const dropped = rows.filter(({ record }) => !record.success).map(({ row }) => row);
    if (dropped.length) count(skipped, `${stage}:invalid_record`, dropped.length);
    return {
      records: rows.flatMap(({ row, record }) =>
        record.success ? [{ row, record: record.data }] : [],
      ),
      dropped,
    };
  }
  /**
   * For direct conversations, use a peer only if participant_ids and the conversation ID agree when
   * both are present.
   */
  function peerOf(row: unknown): string | undefined {
    // Skip malformed fields because we cannot tell if the conversation is a group.
    if (typeof row !== "object" || row === null) return undefined;
    if ("type" in row) {
      const type = ConversationType.safeParse(row);
      if (!type.success || type.data.type.toLowerCase() !== "direct") return undefined;
    }
    let fromID: string | undefined;
    if ("id" in row) {
      const id = ConversationID.safeParse(row);
      if (!id.success || id.data.id.startsWith("g")) return undefined;
      const members = /^([0-9]{1,19})-([0-9]{1,19})$/.exec(id.data.id)?.slice(1);
      if (members) {
        if (!members.includes(owner) || members[0] === members[1]) return undefined;
        fromID = members.find((member) => member !== owner);
      } else if (!/^[0-9]{1,19}$/.test(id.data.id)) {
        // Skip IDs outside the documented conversation event formats (digits, A-B, or a g prefix).
        // X leaves numeric IDs ambiguous, so use participant_ids for those.
        return undefined;
      }
    }
    let fromParticipants: string | undefined;
    const listed = Participants.safeParse(row);
    if ("participant_ids" in row && !listed.success) return undefined;
    if (listed.success && listed.data.participant_ids.length) {
      const ids = listed.data.participant_ids;
      const others = ids.filter((participant) => participant !== owner);
      if (others.length !== 1 || new Set(ids).size !== ids.length) return undefined;
      fromParticipants = others[0];
    }
    const peer = fromParticipants ?? fromID;
    if (!peer || (fromID && fromID !== peer) || !XUserID.safeParse(peer).success) return undefined;
    return peer;
  }
  const signer = (userID: string, row: SigningRecord) => ({
    userID,
    publicKeyVersion: row.public_key_version,
    publicKey: row.signing_public_key,
    identityPublicKey: row.public_key,
    identityPublicKeySignature: row.identity_public_key_signature,
  });
  const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

  async function run() {
    const own = await keys("own_keys", owner, true);
    const recoverable = own.records
      .flatMap(({ row, record }) => {
        const config =
          typeof row === "object" && row !== null && "juicebox_config" in row
            ? JuiceboxConfig.safeParse(row.juicebox_config)
            : undefined;
        return config?.success ? [{ record, config: config.data }] : [];
      })
      .sort((a, b) =>
        BigInt(a.record.public_key_version) > BigInt(b.record.public_key_version) ? -1 : 1,
      )[0];
    if (!recoverable) throw new SetupFailure("no_recovery_key");
    // Fail if a newer record is unreadable. Silently using an older key could direct PIN recovery
    // to outdated settings.
    const newest = BigInt(recoverable.record.public_key_version);
    const unreadable = [
      ...own.dropped,
      ...own.records
        .filter(({ row }) => typeof row === "object" && row !== null && "juicebox_config" in row)
        .filter(
          ({ row }) =>
            !JuiceboxConfig.safeParse((row as { juicebox_config: unknown }).juicebox_config)
              .success,
        )
        .map(({ row }) => row),
    ];
    if (
      unreadable.some((row) => {
        const version = Version.safeParse(row);
        return !version.success || BigInt(version.data.public_key_version) > newest;
      })
    )
      throw new SetupFailure("own_keys", { problem: "newer_key_unreadable" });
    // Count newer versions without recovery settings and continue. X does not guarantee
    // juicebox_config on every version. The CLI used this selection successfully with a real
    // account (#413).
    const newerWithoutRecovery = own.records.filter(
      ({ record }) => BigInt(record.public_key_version) > newest,
    ).length;
    if (newerWithoutRecovery)
      count(skipped, "own_keys:newer_without_recovery", newerWithoutRecovery);

    const peers: string[] = [];
    let pagination: string | undefined;
    for (let page = 0; page < 5 && peers.length < 20; page += 1) {
      let result: z.infer<typeof Conversations>;
      try {
        result = parse(
          "conversations",
          Conversations,
          await get(
            "conversations",
            "/2/chat/conversations",
            {
              max_results: "20",
              type: "direct",
              expansions: "participant_ids",
              "chat_conversation.fields": "id,type",
              ...(pagination === undefined ? {} : { pagination_token: pagination }),
            },
            "data",
          ),
        );
      } catch (error) {
        // From the second page on, continue with the peers found so far.
        if (page === 0 || !(error instanceof SetupFailure)) throw error;
        count(skipped, failureReason(error));
        break;
      }
      for (const row of result.data.slice(0, 20)) {
        const peer = peerOf(row);
        if (!peer) count(skipped, "conversation_shape");
        else if (!peers.includes(peer) && peers.length < 20) peers.push(peer);
      }
      const next = result.meta?.next_token;
      if (!next || result.meta?.has_more === false) break;
      if (next === pagination) {
        count(skipped, "conversations:repeated_page");
        break;
      }
      pagination = next;
    }

    const ownSigners = own.records.map(({ record }) => signer(owner, record));
    const signingKeys = [...ownSigners];
    const rotations: Record<string, string[]> = {};
    const material = () => ({
      userID: owner,
      identityKeyVersion: recoverable.record.public_key_version,
      identityPublicKey: recoverable.record.public_key,
      signingPublicKey: recoverable.record.signing_public_key,
      recoveryConfiguration: btoa(
        Array.from(encoder.encode(JSON.stringify(recoverable.config)), (byte) =>
          String.fromCharCode(byte),
        ).join(""),
      ),
      signingKeys,
      keyChangesByConversation: rotations,
    });
    // Count only the bytes a new conversation adds, including the separating comma.
    let size = bytesOf(material());
    for (const peer of peers) {
      if (deadline <= Date.now() || !canReadConversation()) {
        count(skipped, deadline <= Date.now() ? "deadline" : "budget");
        continue;
      }
      try {
        const history = parse(
          "conversation_events",
          History,
          await get(
            "conversation_events",
            `/2/chat/conversations/${peer}/events`,
            { max_results: "1", "chat_message_event.fields": "conversation_key_version" },
            "events",
          ),
        );
        const listed = history.meta.conversation_key_events;
        const events = listed
          .flatMap((event) => (RotationEvent.safeParse(event).success ? [event as string] : []))
          .slice(0, 4);
        if (!events.length) {
          count(skipped, listed.length ? "invalid_key_change" : "no_key_change");
          continue;
        }
        const peerSigners = (await keys("peer_keys", peer)).records.map(({ record }) =>
          signer(peer, record),
        );
        if (!peerSigners.length) {
          count(skipped, "peer_keys:none");
          continue;
        }
        // The app stores at most 100 signing keys. Skip conversations over the limit and keep the
        // others.
        if (signingKeys.length + peerSigners.length > 100) {
          count(skipped, "signing_key_limit");
          continue;
        }
        const members = [owner, peer].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
        const conversation = members.join(":");
        const added =
          bytesOf({ [conversation]: events }) +
          peerSigners.reduce((sum, key) => sum + bytesOf(key) + 1, 0);
        if (size + added > materialLimit) {
          count(skipped, "material_size");
          continue;
        }
        size += added;
        signingKeys.push(...peerSigners);
        rotations[conversation] = events;
      } catch (error) {
        // Other conversations can still show previews if one cannot be read.
        if (!(error instanceof SetupFailure)) throw error;
        count(skipped, failureReason(error));
      }
    }
    if (!Object.keys(rotations).length) throw new SetupFailure("no_key_changes");
    return { material: material(), conversation_count: Object.keys(rotations).length };
  }

  try {
    const { material, conversation_count } = await run();
    return { material, summary: { conversation_count, ...counts() } };
  } catch (error) {
    if (error instanceof SetupFailure)
      throw new SetupFailure(error.stage, { ...error.detail, ...counts() });
    throw error;
  }
}
