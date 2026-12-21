import { isEnabled } from "./config";
import type { pairingStore } from "./pairing-store";
import { MIN_SECRET_LENGTH } from "./verify";
import { XUserID } from "./x-activity";

declare global {
  interface Env {
    /**
     * Rate-limit /connect, /setup, /oauth/callback, and /v1/pairing routes by source. The binding
     * is optional because each deployment needs its own namespace ID.
     */
    CONNECT_LIMITER?: RateLimit;
    /**
     * Omit this optional variable from the config because the deployment form requires every
     * variable (#59).
     */
    X_WEBHOOK_ID?: string;
  }
}

/** Configuration for X login and webhook registration at /setup. */
export type SetupConfig = {
  clientID: string;
  clientSecret: string;
  bearer: string;
  allowed: Set<string>;
  limiter: RateLimit;
};

export type ConnectConfig = SetupConfig & { webhookID: string };

export const WebhookID = /^[0-9]{1,19}$/;

/**
 * Return undefined to hide /setup and /connect whenever a setting is missing. Require
 * ENABLE_X_ACTIVITY to be "true". A Worker that cannot receive webhooks cannot answer X's CRC
 * challenges and would incur subscription charges without receiving events.
 */
export function setupConfig(env: Env): SetupConfig | undefined {
  const allowed = new Set(
    (env.ALLOWED_X_USER_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => XUserID.safeParse(value).success),
  );
  const clientID = env.X_OAUTH2_CLIENT_ID ?? "";
  const clientSecret = env.X_OAUTH2_CLIENT_SECRET ?? "";
  const bearer = env.X_APP_BEARER_TOKEN ?? "";
  const limiter = env.CONNECT_LIMITER;
  if (
    !isEnabled(env.ENABLE_X_ACTIVITY) ||
    clientID.length === 0 ||
    clientSecret.length < MIN_SECRET_LENGTH ||
    bearer.length === 0 ||
    allowed.size === 0 ||
    limiter === undefined
  )
    return undefined;
  return { clientID, clientSecret, bearer, allowed, limiter };
}

/**
 * For X login, prefer X_WEBHOOK_ID when set and otherwise use the ID saved by /setup. If any
 * setting is missing, return undefined to hide /connect and leave only the pairing code flow
 * available.
 */
export async function connectConfig(
  env: Env,
  store: ReturnType<typeof pairingStore>,
): Promise<ConnectConfig | undefined> {
  const setup = setupConfig(env);
  if (!setup) return undefined;
  const configured = env.X_WEBHOOK_ID ?? "";
  const webhookID = configured.length > 0 ? configured : await store?.webhookID();
  if (webhookID === undefined || !WebhookID.test(webhookID)) return undefined;
  return { ...setup, webhookID };
}
