import type { RelayConfig } from "./config";
import type { RelayEvent } from "./normalize";

// Forward to POST /v1/notifications per the retry policy in notification-service ADR-0009.

export type RelayOutcome =
  | { kind: "accepted" }
  | { kind: "duplicate" }
  /** Ask the webhook sender to retry later for 409, 429, 5xx, or network errors. */
  | { kind: "retry_later"; retryAfterSeconds: number }
  /** Credentials rejected (401, 403). Skip retries until the user replaces RELAY_TOKEN. */
  | { kind: "unauthorized"; status: 401 | 403 }
  /** Permanent relay rejection (413, 415, 422, etc.). Do not retry. */
  | { kind: "rejected" }
  /**
   * Redirects, 404, or 405 indicate an incorrect RELAY_URL. Following redirects could send
   * credentials and events to another destination.
   */
  | { kind: "misdirected" };

export type RelayDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
};

/**
 * Keep outbound requests within the Workers free plan's limit of 50. When exhausted, return
 * retry_later so the webhook sender can try again.
 */
export const MAX_SUBREQUESTS = 45;

export type SubrequestBudget = { remaining: number };

/** Cap Retry-After at one day because events older than that will be discarded. */
export const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

/**
 * Normal attempt limit. Legacy relays may require extra retries without profile data, then without
 * the username.
 */
const MAX_ATTEMPTS = 3;
/**
 * Only wait inline for Retry-After values up to this many seconds. Leave longer retries to the
 * webhook sender.
 */
export const MAX_INLINE_WAIT_SECONDS = 5;
/**
 * Allow more time per attempt than the relay's 60-second delivery timeout (notification-service
 * ADR-0009). An earlier retry could receive 409 while delivery is still in progress.
 */
export const REQUEST_TIMEOUT_MS = 70 * 1000;

/** Retry-After in seconds, capped at one day. Use `fallback` for missing or invalid values. */
function retryAfterOf(response: Response, fallback: number): number {
  const value = response.headers.get("Retry-After");
  const seconds = value !== null && /^[0-9]{1,6}$/.test(value) ? Number(value) : fallback;
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

export async function sendToRelay(
  config: RelayConfig,
  event: RelayEvent,
  deps: RelayDeps,
  budget: SubrequestBudget = { remaining: MAX_SUBREQUESTS },
): Promise<RelayOutcome> {
  let requestEvent = event;
  let retryAfterSeconds = 1;
  let maxAttempts = MAX_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (budget.remaining <= 0) break;
    budget.remaining--;
    let response: Response;
    try {
      response = await deps.fetch(config.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestEvent),
        // Following redirects could forward events to the wrong destination and consume extra
        // subrequests.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // Retry network failures and timeouts after a short delay.
      retryAfterSeconds = 1;
      if (attempt < maxAttempts) await deps.sleep(retryAfterSeconds * 1000);
      continue;
    }
    if (response.status === 202) {
      const body = await response
        .json<{ status?: string }>()
        .catch(() => ({}) as { status?: string });
      return body.status === "duplicate" ? { kind: "duplicate" } : { kind: "accepted" };
    }
    // Discard the body without reading it to keep relay errors out of logs.
    await response.body?.cancel();
    if (response.status === 422 && requestEvent.follower_username !== undefined) {
      const { follower_name, follower_image, follower_username, ...withoutFollower } = requestEvent;
      requestEvent =
        follower_name === undefined && follower_image === undefined
          ? withoutFollower
          : { ...withoutFollower, follower_username };
      if (attempt === maxAttempts) maxAttempts++;
      continue;
    }
    if (response.status === 401 || response.status === 403)
      return { kind: "unauthorized", status: response.status };
    if (
      (response.status >= 300 && response.status < 400) ||
      response.status === 404 ||
      response.status === 405
    )
      return { kind: "misdirected" };
    if (
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 409 &&
      response.status !== 429
    )
      return { kind: "rejected" };
    retryAfterSeconds = retryAfterOf(response, 60);
    if (retryAfterSeconds > MAX_INLINE_WAIT_SECONDS || attempt === maxAttempts) break;
    await deps.sleep(retryAfterSeconds * 1000);
  }
  return { kind: "retry_later", retryAfterSeconds };
}
