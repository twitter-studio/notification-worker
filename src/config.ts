import { z } from "zod";
import { X_NOTIFICATION_TYPES } from "./normalize";

// Read Worker variables and secrets. Report invalid settings by name only.

/** Configuration error. `setting` holds only the name. Never include the value. */
export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(readonly setting: string) {
    super(`${setting} is invalid`);
  }
}

export type RelayConfig = {
  /** Relay endpoint (`<RELAY_URL>/v1/notifications`). */
  endpoint: URL;
  token: string;
};

const RELAY_TOKEN = /^tsr_[A-Za-z0-9_-]{43}$/;
export const RelayToken = z.string().regex(RELAY_TOKEN);
export const RelayRouteID = z.uuid().transform((value) => value.toLowerCase());
export const NotificationTypes = z
  .array(z.enum(X_NOTIFICATION_TYPES))
  .max(X_NOTIFICATION_TYPES.length);
export const defaultNotificationTypes = ["mention", "reply"] as const;
export type XRelayTarget = {
  recipient: string;
  config: RelayConfig;
  routeID: string;
  dmPreviewKey?: string | undefined;
  eventTypes: readonly (typeof X_NOTIFICATION_TYPES)[number][];
};

declare global {
  interface Env {
    // Keep optional secrets and variables out of .dev.vars.example and wrangler.jsonc because
    // Deploy to Cloudflare requires every listed field (#59).
    RELAY_TOKEN?: string;
    MOCK_WEBHOOK_SECRET?: string;
    X_PREVIEW_BEARER_TOKEN?: string;
    ENABLE_X_NOTIFICATION_PREVIEW?: string;
    ENABLE_X_POST_PREVIEW_LOOKUP?: string;
    /**
     * Drop X events at or before this Unix timestamp in milliseconds. The operator sets this
     * outside the repository for the production Worker.
     */
    X_EVENT_NOT_BEFORE?: string;
  }
}

/**
 * Read the relay URL and credentials. Require HTTPS and reject URLs with credentials, paths, or
 * queries. Only the user's configuration can select the destination. Requests cannot override it.
 */
export function relayConfig(env: Env): RelayConfig {
  const endpoint = relayEndpoint(env.RELAY_URL);
  const token = env.RELAY_TOKEN;
  if (token === undefined || !RELAY_TOKEN.test(token)) throw new ConfigError("RELAY_TOKEN");
  return { endpoint, token };
}

export function relayEndpoint(origin: string | undefined): URL {
  let base: URL;
  try {
    base = new URL(origin ?? "");
  } catch {
    throw new ConfigError("RELAY_URL");
  }
  if (
    base.protocol !== "https:" ||
    base.username !== "" ||
    base.password !== "" ||
    base.pathname !== "/" ||
    base.search !== "" ||
    base.hash !== ""
  ) {
    throw new ConfigError("RELAY_URL");
  }
  return new URL("/v1/notifications", base);
}

/** Only the exact value "true" enables the feature. Typos must leave it disabled. */
export function isEnabled(value: string | undefined): boolean {
  return value === "true";
}
