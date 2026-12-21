import { z } from "zod";
import { DmPreviewKey } from "./dm-preview";
import { X_NOTIFICATION_TYPES } from "./normalize";
import { XUserID } from "./x-activity";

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
const XRelayRoutes = z.record(
  XUserID,
  z
    .array(
      z.strictObject({
        relay_token: RelayToken,
        route_id: RelayRouteID,
        event_types: NotificationTypes.optional(),
        dm_preview_key: DmPreviewKey.optional().catch(undefined),
      }),
    )
    .min(1)
    .max(4),
);

export type XRelayTarget = {
  recipient: string;
  config: RelayConfig;
  routeID?: string;
  dmPreviewKey?: string | undefined;
  eventTypes: readonly (typeof X_NOTIFICATION_TYPES)[number][];
};

declare global {
  interface Env {
    // Keep optional secrets and variables out of .dev.vars.example and wrangler.jsonc because
    // Deploy to Cloudflare requires every listed field (#59).
    RELAY_TOKEN?: string;
    X_USER_ID?: string;
    MOCK_WEBHOOK_SECRET?: string;
    X_PREVIEW_BEARER_TOKEN?: string;
    X_RELAY_ROUTES?: string;
    X_NOTIFICATION_TYPES?: string;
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

/** Treat manually entered empty strings as unset. */
function unset(value: string | undefined): value is undefined | "" {
  return value === undefined || value === "";
}

export function xRelayTargets(env: Env, allowPairingOnly = false): XRelayTarget[] {
  if (
    allowPairingOnly &&
    unset(env.X_RELAY_ROUTES) &&
    unset(env.X_USER_ID) &&
    unset(env.RELAY_TOKEN) &&
    unset(env.X_NOTIFICATION_TYPES)
  ) {
    relayEndpoint(env.RELAY_URL);
    return [];
  }
  if (unset(env.X_RELAY_ROUTES)) {
    const recipient = XUserID.safeParse(env.X_USER_ID);
    if (!recipient.success) throw new ConfigError("X_USER_ID");
    const types = env.X_NOTIFICATION_TYPES;
    const parsed = NotificationTypes.safeParse(types === "" ? [] : types?.split(","));
    if (types !== undefined && (!parsed.success || parsed.data.includes("dm")))
      throw new ConfigError("X_NOTIFICATION_TYPES");
    const eventTypes = parsed.success ? parsed.data : defaultNotificationTypes;
    return [{ recipient: recipient.data, config: relayConfig(env), eventTypes }];
  }

  const failure = new ConfigError("X_RELAY_ROUTES");
  const entries = xRelayRouteEntries(env.X_RELAY_ROUTES);
  const endpoint = relayEndpoint(env.RELAY_URL);
  const routeIDs = new Set<string>();
  const previewKeyCounts = new Map<string, number>();
  for (const [, targets] of entries) {
    for (const { dm_preview_key } of targets) {
      if (dm_preview_key !== undefined)
        previewKeyCounts.set(dm_preview_key, (previewKeyCounts.get(dm_preview_key) ?? 0) + 1);
    }
  }
  return entries.flatMap(([recipient, targets]) => {
    const tokens = new Set<string>();
    return targets.map(({ relay_token, route_id, event_types, dm_preview_key }) => {
      if (routeIDs.has(route_id) || tokens.has(relay_token)) throw failure;
      routeIDs.add(route_id);
      tokens.add(relay_token);
      return {
        recipient,
        config: { endpoint, token: relay_token },
        routeID: route_id,
        dmPreviewKey:
          dm_preview_key !== undefined && previewKeyCounts.get(dm_preview_key) === 1
            ? dm_preview_key
            : undefined,
        eventTypes: event_types ?? defaultNotificationTypes,
      };
    });
  });
}

function xRelayRouteEntries(value: string) {
  const failure = new ConfigError("X_RELAY_ROUTES");
  if (value.length > 5_000) throw failure;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    throw failure;
  }
  const routes = XRelayRoutes.safeParse(json);
  if (!routes.success) throw failure;
  const entries = Object.entries(routes.data);
  if (entries.length === 0 || entries.length > 8) throw failure;
  return entries;
}

/**
 * Return DM preview keys from manual destinations before removing duplicates. `xRelayTargets`
 * filters out repeated keys, so use these values when checking for collisions with paired devices.
 */
export function manualDmPreviewKeys(env: Env): string[] {
  if (unset(env.X_RELAY_ROUTES)) return [];
  return xRelayRouteEntries(env.X_RELAY_ROUTES).flatMap(([, targets]) =>
    targets.flatMap(({ dm_preview_key }) => (dm_preview_key === undefined ? [] : [dm_preview_key])),
  );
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
