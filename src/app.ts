import { readBody } from "./body";
import { ConfigError, isEnabled, relayConfig } from "./config";
import { handleConnect } from "./connect";
import { dmPreviewKeyID, sealDmPreview } from "./dm-preview";
import { handleDMPreview } from "./dm-preview-setup";
import { MockWebhookSchema, normalizeMockEvents } from "./normalize";
import { handlePairing, limitPairingRequest } from "./pairing";
import { deliveryTargets } from "./pairing-store";
import { MAX_SUBREQUESTS, type RelayDeps, type RelayOutcome, sendToRelay } from "./relay";
import { handleCallback, handleSetup } from "./setup";
import { recordObservation } from "./telemetry";
import { MIN_SECRET_LENGTH, verifyMockSignature } from "./verify";
import { normalizeXEvent, verifyXSignature, xCRC } from "./x-activity";
import { type DmSender, lookupDmSender, resolvePreview } from "./x-preview";
import { relayBinding, type XJob, xEventID } from "./x-queue";

export type AppDeps = RelayDeps & { enqueueX: (job: XJob) => Promise<void> };

// A small handler suffices for the few endpoints in design section 6, so this Worker skips Hono.

/** Maximum webhook body size. */
export const MAX_BODY_BYTES = 16 * 1024;

function problem(status: number, title: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: "about:blank", title, status }), {
    status,
    headers: { ...headers, "Content-Type": "application/problem+json" },
  });
}

function log(level: "log" | "error", event: string, fields: Record<string, unknown> = {}) {
  console[level](JSON.stringify({ event, ...fields }));
}

/**
 * Stop forwarding on these responses. Remaining events would fail the same way or waste relay rate
 * limits and D1 quota.
 */
const STOP_KINDS: ReadonlySet<RelayOutcome["kind"]> = new Set([
  "retry_later",
  "unauthorized",
  "misdirected",
]);

async function handleMockWebhook(request: Request, env: Env, deps: RelayDeps): Promise<Response> {
  const secret = env.MOCK_WEBHOOK_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    log("error", "invalid_configuration", { setting: "MOCK_WEBHOOK_SECRET" });
    return problem(500, "Internal Server Error");
  }
  const body = await readBody(request, MAX_BODY_BYTES);
  if (body === undefined) return problem(413, "Content Too Large");
  const now = new Date();
  // Verify the raw body before parsing it or checking relay settings. Unsigned requests must not
  // trigger configuration error logs.
  const signed = await verifyMockSignature({
    secret,
    timestamp: request.headers.get("X-Mock-Timestamp"),
    signature: request.headers.get("X-Mock-Signature"),
    body,
    now,
  });
  if (!signed) return problem(401, "Unauthorized");
  let config: ReturnType<typeof relayConfig>;
  try {
    config = relayConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    log("error", "invalid_configuration", { setting: error.setting });
    return problem(500, "Internal Server Error");
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return problem(400, "Bad Request");
  }
  const parsed = MockWebhookSchema.safeParse(json);
  if (!parsed.success) return problem(422, "Unprocessable Content");

  const { events, dropped } = normalizeMockEvents(parsed.data, now);
  const counts: Partial<Record<RelayOutcome["kind"] | "dropped" | "not_sent", number>> = {};
  if (dropped > 0) counts.dropped = dropped;
  let retryAfterSeconds = 0;
  const budget = { remaining: MAX_SUBREQUESTS };
  // Send events sequentially to avoid hitting the relay's per-account rate limit in a burst.
  for (const [index, event] of events.entries()) {
    const outcome = await sendToRelay(config, event, deps, budget);
    counts[outcome.kind] = (counts[outcome.kind] ?? 0) + 1;
    if (outcome.kind === "retry_later")
      retryAfterSeconds = Math.max(retryAfterSeconds, outcome.retryAfterSeconds);
    if (STOP_KINDS.has(outcome.kind)) {
      const rest = events.length - index - 1;
      if (rest > 0) counts.not_sent = rest;
      break;
    }
  }
  // Invalid credentials and configuration errors persist until the user fixes them. Log at error
  // level so users can spot them.
  const needsAttention =
    counts.unauthorized !== undefined ||
    counts.misdirected !== undefined ||
    counts.rejected !== undefined;
  log(needsAttention ? "error" : "log", "relayed", { counts });
  if (counts.retry_later !== undefined) {
    // If any delivery failed, ask the webhook sender to retry after the full delay required by the
    // relay. The relay deduplicates successful deliveries.
    return problem(503, "Service Unavailable", {
      "Retry-After": String(Math.max(retryAfterSeconds, 1)),
    });
  }
  return Response.json({ counts });
}

async function handleXWebhook(request: Request, env: Env, deps: AppDeps): Promise<Response> {
  const secret = env.X_OAUTH2_CLIENT_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    log("error", "invalid_configuration", { setting: "X_OAUTH2_CLIENT_SECRET" });
    return problem(500, "Internal Server Error");
  }
  if (request.method === "GET") {
    const tokens = new URL(request.url).searchParams.getAll("crc_token");
    const token = tokens[0];
    // Reject JSON structural characters so a challenge HMAC cannot double as a POST signature
    // (ADR-0002).
    if (
      tokens.length !== 1 ||
      token === undefined ||
      token.length === 0 ||
      token.length > 1024 ||
      /[^A-Za-z0-9_+/=-]/.test(token)
    )
      return problem(400, "Bad Request");
    return Response.json(
      { response_token: await xCRC(secret, token) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const body = await readBody(request, MAX_BODY_BYTES);
  if (body === undefined) return problem(413, "Content Too Large");
  // Only verify the official OAuth 2.0 header. Do not fall back to OAuth 1.0 (ADR-0002).
  if (
    !(await verifyXSignature(
      secret,
      request.headers.get("X-Twitter-Webhooks-Signature-OAuth2"),
      body,
    ))
  )
    return problem(401, "Unauthorized");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return problem(400, "Bad Request");
  }
  const previewEnabled = isEnabled(env.ENABLE_X_NOTIFICATION_PREVIEW);
  const normalized = normalizeXEvent(json, new Date(), previewEnabled);
  if (normalized.kind === "replay_status") {
    log("log", "x_webhook_replay_status", { state: normalized.state });
    return new Response(null, { status: 200 });
  }
  if (normalized.kind === "invalid") {
    // Raw Zod errors can contain input values, so log only known field names and categories.
    log("log", "x_webhook_validation_rejected", {
      stage: normalized.stage,
      fields: normalized.fields,
      ...(normalized.stage === "envelope" ? { shape: normalized.shape } : {}),
    });
    return problem(422, "Unprocessable Content");
  }
  if (normalized.kind === "dropped") return Response.json({ counts: { dropped: 1 } });
  const { recipient } = normalized;
  const events = (normalized.kind === "batch" ? normalized.events : [normalized]).filter(
    ({ event }) =>
      env.X_EVENT_NOT_BEFORE === undefined ||
      Date.parse(event.occurred_at) > Number(env.X_EVENT_NOT_BEFORE),
  );
  let targets: Awaited<ReturnType<typeof deliveryTargets>>;
  try {
    targets = (await deliveryTargets(env)).filter((target) => target.recipient === recipient);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    log("error", "invalid_configuration", { setting: error.setting });
    return problem(500, "Internal Server Error");
  }
  const pending = events.filter(({ event }) =>
    targets.some((target) => target.eventTypes.includes(event.type)),
  );
  if (pending.length === 0) return Response.json({ counts: { dropped: 1 } });
  const idSecret = env.X_EVENT_ID_SECRET ?? "";
  if (idSecret.length < MIN_SECRET_LENGTH) {
    log("error", "invalid_configuration", { setting: "X_EVENT_ID_SECRET" });
    return problem(500, "Internal Server Error");
  }
  // Look up each sender once even when a webhook includes multiple DMs from them.
  const senders = new Map<string, Promise<DmSender | undefined>>();
  const lookupSender = (senderID: string, bearer: string) => {
    let request = senders.get(senderID);
    if (request === undefined) {
      request = lookupDmSender(senderID, bearer, deps.fetch);
      senders.set(senderID, request);
    }
    return request;
  };
  const jobs: XJob[] = (
    await Promise.all(
      pending.map(async ({ event, sourceID, previewSource, dmPreviewSource, dmSenderID }) => {
        // Only fetch the sender for routes that encrypt previews for the device.
        const sealsDmPreview =
          dmPreviewSource !== undefined &&
          targets.some(
            (target) =>
              target.eventTypes.includes(event.type) &&
              target.dmPreviewKey !== undefined &&
              target.routeID !== undefined,
          );
        const bearer = env.X_PREVIEW_BEARER_TOKEN;
        const [eventID, preview, sender] = await Promise.all([
          xEventID(idSecret, recipient, event, sourceID),
          previewEnabled
            ? resolvePreview(
                previewSource,
                env.X_PREVIEW_BEARER_TOKEN,
                deps.fetch,
                isEnabled(env.ENABLE_X_POST_PREVIEW_LOOKUP),
              )
            : undefined,
          // Use the sender from the webhook for regular DMs. Look up senders only for X Chat or
          // missing sender data.
          sealsDmPreview &&
          dmPreviewSource?.sender === undefined &&
          dmSenderID !== undefined &&
          bearer &&
          previewEnabled
            ? lookupSender(dmSenderID, bearer)
            : undefined,
        ]);
        const withSender =
          dmPreviewSource === undefined || sender === undefined
            ? dmPreviewSource
            : { ...dmPreviewSource, sender };
        // Skip regular DMs with neither text nor sender. Even after decryption, the device would
        // have nothing to display.
        const dmSource =
          withSender?.kind === "legacy" &&
          withSender.excerpt === undefined &&
          withSender.sender === undefined
            ? undefined
            : withSender;
        return Promise.all(
          targets
            .filter((target) => target.eventTypes.includes(event.type))
            .map(async ({ config, routeID, dmPreviewKey }) => {
              const [relay_binding, dmPreview] = await Promise.all([
                relayBinding(config, recipient, routeID),
                dmSource !== undefined && dmPreviewKey !== undefined && routeID !== undefined
                  ? sealDmPreview({
                      source: dmSource,
                      key: dmPreviewKey,
                      recipient,
                      routeID,
                      occurredAt: event.occurred_at,
                      eventID,
                    }).catch(() => undefined)
                  : undefined,
              ]);
              return {
                event: {
                  ...event,
                  event_id: eventID,
                  ...(preview === undefined ? {} : { preview }),
                  ...(dmPreview === undefined ? {} : { dm_preview: dmPreview }),
                  ...(routeID === undefined ? {} : { route_id: routeID }),
                },
                relay_binding,
                ...(dmPreview === undefined || dmPreviewKey === undefined
                  ? {}
                  : { dm_preview_key_id: await dmPreviewKeyID(dmPreviewKey) }),
              };
            }),
        );
      }),
    )
  ).flat();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(jobs.map((job) => deps.enqueueX(job))),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("enqueue_timeout")), 8000);
      }),
    ]);
  } catch {
    log("error", "x_enqueue_failed");
    recordObservation({ kind: "enqueue_failed" });
    return problem(503, "Service Unavailable", { "Retry-After": "60" });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  for (const job of jobs) recordObservation({ kind: "enqueued", type: job.event.type });
  return Response.json({ counts: { queued: jobs.length } });
}

export async function handle(request: Request, env: Env, deps: AppDeps): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/pairing" || pathname.startsWith("/v1/pairing/")) {
    try {
      const limited = await limitPairingRequest(request, env);
      if (limited) return limited;
    } catch {
      return problem(503, "Service Unavailable");
    }
  }
  if (
    pathname === "/dm-preview" ||
    pathname.startsWith("/v1/pairing/dm-preview/") ||
    (pathname === "/oauth/callback" &&
      new URL(request.url).searchParams.get("state")?.startsWith("dmp_"))
  ) {
    return handleDMPreview(request, env, deps).catch(
      () => new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } }),
    );
  }
  if (pathname === "/connect") {
    return handleConnect(request, env, deps).catch(() => problem(503, "Service Unavailable"));
  }
  if (pathname === "/oauth/callback") {
    return handleCallback(request, env, deps).catch(() => problem(503, "Service Unavailable"));
  }
  if (pathname === "/setup") {
    return handleSetup(request, env).catch(() => problem(503, "Service Unavailable"));
  }
  if (pathname === "/v1/pairing" || pathname.startsWith("/v1/pairing/")) {
    return handlePairing(request, pathname, env, deps).catch(() =>
      problem(503, "Service Unavailable"),
    );
  }
  if (pathname === "/health") {
    if (request.method !== "GET") return problem(405, "Method Not Allowed", { Allow: "GET" });
    // Return only status to avoid exposing the version, configuration, or presence of secrets.
    return Response.json({ status: "ok" });
  }
  if (pathname === "/webhooks/mock") {
    // Hide disabled endpoints with a 404 for every method.
    if (!isEnabled(env.ENABLE_MOCK_EVENTS)) return problem(404, "Not Found");
    if (request.method !== "POST") return problem(405, "Method Not Allowed", { Allow: "POST" });
    return handleMockWebhook(request, env, deps);
  }
  if (pathname === "/webhooks/x") {
    if (!isEnabled(env.ENABLE_X_ACTIVITY)) return problem(404, "Not Found");
    if (request.method !== "GET" && request.method !== "POST")
      return problem(405, "Method Not Allowed", { Allow: "GET, POST" });
    return handleXWebhook(request, env, deps);
  }
  return problem(404, "Not Found");
}
