import { DurableObject } from "cloudflare:workers";
import {
  defaultNotificationTypes,
  manualDmPreviewKeys,
  relayEndpoint,
  type XRelayTarget,
  xRelayTargets,
} from "./config";
import type { DMPreviewSession } from "./dm-preview-setup";
import type { X_NOTIFICATION_TYPES } from "./normalize";
import { type Authorization, refreshAuthorization } from "./x-oauth";
import { scopesFor } from "./x-subscriptions";

type NotificationType = (typeof X_NOTIFICATION_TYPES)[number];
type PairingRoute = {
  recipient: string;
  routeID: string;
  token: string;
  managementHash: string;
  eventTypes?: NotificationType[];
  dmPreviewKey?: string;
};
/**
 * Route settings returned to the app. The device already holds its key, so omit it to avoid
 * exposing it in responses.
 */
export type RouteSettings = {
  event_types: readonly NotificationType[];
  dm_preview: boolean;
  reauthorization_required?: true;
};
export type RouteChanges = {
  eventTypes?: NotificationType[];
  dmPreviewKey?: string | null;
  token?: string;
};

function routeSettings(route: PairingRoute): RouteSettings {
  return {
    event_types: route.eventTypes ?? defaultNotificationTypes,
    dm_preview: route.dmPreviewKey !== undefined,
  };
}

/**
 * Limit writes per route in this window so a faulty client cannot starve delivery reads from the
 * Durable Object.
 */
const settingsWindow = 10 * 60_000;
const settingsWritesPerWindow = 30;

export type StoredRoute = PairingRoute & {
  /** Bind the connection login grant to the route paired with this code using its hash. */
  pairedCode?: string;
  /**
   * Record the most recent connection time and whether the code came from X login to help owners
   * spot unfamiliar connections (#51).
   */
  connectedAt?: number;
  viaLogin?: boolean;
  nextTestAt?: number;
  nextDMPreviewAt?: number;
  settingsWrites?: number;
  settingsWindowEndsAt?: number;
};
/** Pending X login. Keep the PKCE verifier inside the Worker. */
export type Login = {
  oauthScopes?: string[];
  state: string;
  verifier: string;
  /**
   * Reject callbacks from another browser by matching the hash of the initiating browser's cookie.
   */
  browserHash: string;
  /** Bind the code to the hash of the initiating app's management key. */
  managementHash: string;
  appState: string;
  recipient: string;
  eventTypes: NotificationType[];
  redirectURI: string;
  expires: number;
  /**
   * Reuse the login grant for DM preview setup immediately after pairing (ADR-0009, 2026-11-12).
   */
  dmPreview?: boolean;
  /** The callback from X was consumed. */
  used?: boolean;
  /**
   * Protect the account's subscriptions from cleanup after identity verification until the code
   * issuance deadline. Protecting unverified logins would let anyone block cleanup by opening
   * /connect or its callback.
   */
  processingUntil?: number;
};
/** Pending X login for /setup. Keep the PKCE verifier inside the Worker. */
export type SetupLogin = {
  state: string;
  verifier: string;
  /**
   * Reject callbacks from another browser by matching the hash of the initiating browser's cookie.
   */
  browserHash: string;
  redirectURI: string;
  expires: number;
};
/** Next deletion attempt. Increase the delay after repeated failures. */
type Backoff = { failures: number; next: number };
/**
 * Wait before clearing the reconciliation marker after a list check. X's listing delay is unknown,
 * so a subscription missing immediately after creation may still appear later.
 */
const unsureSettle = 60 * 60_000;
/** Limit X login codes per account to the number of routes the account can pair. */
const loginCodesPerAccount = 4;
type Reservation = { routeID: string; managementHash: string; cancelled?: boolean };
type Code = {
  recipient: string;
  hash: string;
  proofKey: string;
  expires: number;
  /**
   * Only the initiating app's management key can redeem a code from X login (app-side PKCE).
   * Leaking a code through a custom URL scheme or logs cannot add a route without the key.
   */
  managementHash?: string;
  /**
   * Initialize the paired route with the event types selected during X login to match its
   * subscriptions.
   */
  eventTypes?: NotificationType[];
  usedBy?: Reservation;
  reservations?: Reservation[];
};
type State = { codes: Code[]; routes: StoredRoute[] };

declare global {
  interface Env {
    PAIRING_ROUTES?: DurableObjectNamespace<PairingStore>;
  }
}

/** Manual destinations for route conflict checks, including keys before deduplication. */
type ManualRoutes = { tokens: { recipient: string; token: string }[]; dmPreviewKeys: string[] };

/**
 * Evaluate a route change without saving it. Isolate collision and rate checks for testing because
 * tests cannot control the Durable Object's env or clock.
 */
export function applyRouteChanges(
  route: StoredRoute,
  others: StoredRoute[],
  manual: ManualRoutes,
  changes: RouteChanges,
  now: number,
):
  | { kind: "conflict" }
  | { kind: "limited" }
  | { kind: "unchanged" }
  | { kind: "changed"; route: StoredRoute } {
  // Compare the random 256-bit values inside the Durable Object after management key
  // authentication. Reusing a credential within an account would deliver twice to the same device.
  // Reusing a key would make device ownership ambiguous.
  if (
    (changes.token !== undefined &&
      [...manual.tokens, ...others].some(
        (item) => item.recipient === route.recipient && item.token === changes.token,
      )) ||
    (typeof changes.dmPreviewKey === "string" &&
      (manual.dmPreviewKeys.includes(changes.dmPreviewKey) ||
        others.some((item) => item.dmPreviewKey === changes.dmPreviewKey)))
  )
    return { kind: "conflict" };
  const next: StoredRoute = { ...route };
  if (changes.token !== undefined) next.token = changes.token;
  if (changes.eventTypes !== undefined) next.eventTypes = [...new Set(changes.eventTypes)];
  if (changes.dmPreviewKey === null) delete next.dmPreviewKey;
  else if (changes.dmPreviewKey !== undefined) next.dmPreviewKey = changes.dmPreviewKey;
  if (JSON.stringify(next) === JSON.stringify(route)) return { kind: "unchanged" };
  // Exempt changes that only remove a key or disable types. Users must be able to restrict delivery
  // even at the limit.
  const current = new Set(route.eventTypes ?? defaultNotificationTypes);
  const narrowing =
    next.token === route.token &&
    (next.dmPreviewKey === undefined || next.dmPreviewKey === route.dmPreviewKey) &&
    (next.eventTypes ?? defaultNotificationTypes).every((type) => current.has(type));
  if (!narrowing) {
    const windowEndsAt = route.settingsWindowEndsAt ?? 0;
    const windowOpen = windowEndsAt > now;
    const writes = windowOpen ? (route.settingsWrites ?? 0) : 0;
    if (writes >= settingsWritesPerWindow) return { kind: "limited" };
    next.settingsWrites = writes + 1;
    next.settingsWindowEndsAt = windowOpen ? windowEndsAt : now + settingsWindow;
  }
  return { kind: "changed", route: next };
}

/** X read token from the connection login for DM preview setup. */
export type DMPreviewGrant = {
  accessToken: string;
  userID: string;
  expires: number;
  /** Only the route paired with the code matching this hash can receive the grant. */
  codeHash: string;
};
/**
 * Lifetime of the connection grant for DM preview setup. The app starts setup immediately after
 * pairing.
 */
export const dmPreviewGrantLifetime = 20_000;

type StoredAuthorization = Authorization | { reauthorizationRequired: true; scopes: string[] };

export class PairingStore extends DurableObject<Env> {
  private authorizations(): Record<string, StoredAuthorization> {
    return this.ctx.storage.kv.get<Record<string, StoredAuthorization>>("x_authorizations") ?? {};
  }

  authorizationScopes(recipient: string): string[] {
    return [
      ...new Set([
        ...(this.authorizations()[recipient]?.scopes ?? []),
        ...this.read()
          .routes.filter((route) => route.recipient === recipient)
          .flatMap((route) => scopesFor(route.eventTypes ?? defaultNotificationTypes)),
      ]),
    ];
  }

  saveAuthorization(
    recipient: string,
    grant: Pick<Authorization, "refreshToken" | "expiresAt" | "scopes">,
  ): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (!this.authorizationScopes(recipient).every((scope) => grant.scopes.includes(scope)))
        return false;
      this.ctx.storage.kv.put("x_authorizations", {
        ...this.authorizations(),
        [recipient]: {
          ...grant,
          next: Date.now() + Math.min(90 * 60_000, (grant.expiresAt - Date.now()) * 0.75),
          failures: 0,
        },
      });
      return true;
    });
  }

  async refreshAuthorizations(): Promise<void> {
    const allowed = new Set(
      (this.env.ALLOWED_X_USER_IDS ?? "").split(",").map((value) => value.trim()),
    );
    const manual = new Set(xRelayTargets(this.env, true).map((target) => target.recipient));
    const grants = this.authorizations();
    for (const recipient of Object.keys(grants)) {
      if (!allowed.has(recipient) || (!manual.has(recipient) && !this.inUse(recipient, Date.now())))
        delete grants[recipient];
    }
    this.ctx.storage.kv.put("x_authorizations", grants);
    if (this.env.ENABLE_X_ACTIVITY !== "true") return;
    const due = Object.entries(grants)
      .filter(
        (entry): entry is [string, Authorization] =>
          "next" in entry[1] && entry[1].next <= Date.now(),
      )
      .sort((a, b) => a[1].next - b[1].next)
      .slice(0, 3);
    for (const [recipient] of due) {
      const before = this.authorizations();
      const grant = before[recipient];
      if (!grant || !("next" in grant) || grant.next > Date.now()) continue;
      const attempt = crypto.randomUUID();
      before[recipient] = { ...grant, attempt, next: Date.now() + 5 * 60_000 };
      this.ctx.storage.kv.put("x_authorizations", before);
      const result = await refreshAuthorization(grant, this.env);
      const current = this.authorizations();
      // Do not overwrite a newer grant saved during reconnection while this refresh was pending.
      const pending = current[recipient];
      if (!pending || !("attempt" in pending) || pending.attempt !== attempt) continue;
      if (result.kind === "refreshed") current[recipient] = result.grant;
      else if (result.kind === "reauthorize") {
        current[recipient] = { reauthorizationRequired: true, scopes: grant.scopes };
      } else {
        const failures = grant.failures + 1;
        current[recipient] = {
          ...grant,
          failures,
          next: Date.now() + Math.min(5 * 60_000 * 2 ** Math.min(failures - 1, 3), 30 * 60_000),
        };
      }
      this.ctx.storage.kv.put("x_authorizations", current);
      if (result.kind !== "refreshed") {
        console.error({
          event:
            result.kind === "reauthorize"
              ? "x_oauth_reauthorization_required"
              : "x_oauth_refresh_failed",
          status: result.status,
          reason: result.reason,
        });
      }
    }
  }

  /**
   * Index read tokens by management key and user. Transfer the token to the DM preview setup
   * request when setup begins. Keep tokens in memory only (ADR-0009). If the Durable Object is
   * replaced, the app falls back to browser login.
   */
  private readonly dmPreviewGrants = new Map<string, DMPreviewGrant>();

  private liveGrants(): Map<string, DMPreviewGrant> {
    const now = Date.now();
    for (const [key, grant] of this.dmPreviewGrants)
      if (grant.expires <= now) this.dmPreviewGrants.delete(key);
    return this.dmPreviewGrants;
  }

  /**
   * Replace any prior grant for this management key and user after login. Cap its lifetime at
   * dmPreviewGrantLifetime from now, regardless of the supplied expiry.
   */
  holdDMPreviewGrant(managementHash: string, recipient: string, grant: DMPreviewGrant): void {
    const grants = this.liveGrants();
    const key = `connect\n${managementHash}\n${recipient}`;
    grants.delete(key);
    // Cap grants because logins can be started repeatedly. Evict only old unclaimed grants. Protect
    // those waiting for /finish, even if a new grant has to fall back to browser login.
    while (grants.size >= 16) {
      const oldest = [...grants.keys()].find((item) => item.startsWith("connect\n"));
      if (oldest === undefined) return;
      grants.delete(oldest);
    }
    grants.set(key, {
      ...grant,
      expires: Math.min(grant.expires, Date.now() + dmPreviewGrantLifetime),
    });
    this.armCleanup();
  }

  /**
   * Transfer the grant for this management key and user to the setup request. Return false if no
   * grant exists.
   */
  claimDMPreviewGrant(claim: {
    managementHash: string;
    recipient: string;
    routeID: string;
    requestID: string;
    appState: string;
  }): boolean {
    const grants = this.liveGrants();
    const key = `connect\n${claim.managementHash}\n${claim.recipient}`;
    const grant = grants.get(key);
    // The management key hash in /connect is caller-supplied. Require the route paired with this
    // login's code so an existing route with the same key, such as a device no longer owned by the
    // user, cannot claim the new grant.
    const route = this.read().routes.find(
      (item) =>
        item.routeID === claim.routeID &&
        item.managementHash === claim.managementHash &&
        item.recipient === claim.recipient,
    );
    if (!grant || grant.userID !== claim.recipient || route?.pairedCode !== grant.codeHash)
      return false;
    grants.delete(key);
    grants.set(
      `request\n${claim.routeID}\n${claim.managementHash}\n${claim.requestID}\n${claim.appState}`,
      grant,
    );
    return true;
  }

  /** Consume the grant once when DM preview setup finishes or is cancelled. */
  takeDMPreviewGrant(
    routeID: string,
    managementHash: string,
    requestID: string,
    appState: string,
  ): DMPreviewGrant | undefined {
    const grants = this.liveGrants();
    const key = `request\n${routeID}\n${managementHash}\n${requestID}\n${appState}`;
    const grant = grants.get(key);
    grants.delete(key);
    return grant;
  }

  dmPreviewRoute(routeID: string, managementHash: string): { recipient: string } | undefined {
    const route = this.read().routes.find(
      (item) => item.routeID === routeID && item.managementHash === managementHash,
    );
    return route ? { recipient: route.recipient } : undefined;
  }

  private dmPreviews(): DMPreviewSession[] {
    return (this.ctx.storage.kv.get<DMPreviewSession[]>("dm_previews") ?? []).filter(
      (item) =>
        item.expires > Date.now() &&
        this.dmPreviewRoute(item.routeID, item.managementHash) !== undefined,
    );
  }

  private saveDMPreviews(sessions: DMPreviewSession[]): void {
    this.ctx.storage.kv.put("dm_previews", sessions);
    this.armCleanup(sessions);
  }

  /**
   * Set the cleanup alarm for the earliest request or grant expiry to keep expired tokens out of
   * memory.
   */
  private armCleanup(sessions = this.dmPreviews()): void {
    const times = [
      ...sessions.map((item) => item.expires),
      ...[...this.liveGrants().values()].map((grant) => grant.expires),
    ];
    if (times.length) void this.ctx.storage.setAlarm(Math.min(...times));
  }

  override alarm(): void {
    this.saveDMPreviews(this.dmPreviews());
  }

  beginDMPreview(session: DMPreviewSession): boolean {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const route = state.routes.find(
        (item) =>
          item.routeID === session.routeID &&
          item.managementHash === session.managementHash &&
          item.recipient === session.recipient,
      );
      if (!route || (route.nextDMPreviewAt ?? 0) > Date.now()) return false;
      route.nextDMPreviewAt = Date.now() + 30_000;
      this.ctx.storage.kv.put("pairing", state);
      this.saveDMPreviews([
        ...this.dmPreviews()
          .filter((item) => item.routeID !== session.routeID)
          .slice(-15),
        session,
      ]);
      return true;
    });
  }

  readDMPreview(state: string): DMPreviewSession | undefined {
    return this.dmPreviews().find((item) => item.state === state);
  }

  startDMPreview(
    state: string,
    browser: { verifier: string; browserHash: string; redirectURI: string },
  ): boolean {
    return this.ctx.storage.transactionSync(() => {
      const sessions = this.dmPreviews();
      const session = sessions.find((item) => item.state === state);
      if (session?.kind !== "prepared") return false;
      this.saveDMPreviews(
        sessions.map((item) =>
          item === session ? { ...session, ...browser, kind: "authorizing" } : item,
        ),
      );
      return true;
    });
  }

  authorizeDMPreview(state: string, code: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const sessions = this.dmPreviews();
      const session = sessions.find((item) => item.state === state);
      if (session?.kind !== "authorizing") return false;
      const { browserHash: _, ...rest } = session;
      this.saveDMPreviews(
        sessions.map((item) =>
          item === session
            ? {
                ...rest,
                kind: "authorized",
                code,
                expires: Math.min(session.expires, Date.now() + 20_000),
              }
            : item,
        ),
      );
      return true;
    });
  }

  takeDMPreview(
    routeID: string,
    managementHash: string,
    requestID: string,
    appState: string,
  ): DMPreviewSession | undefined {
    return this.ctx.storage.transactionSync(() => {
      const sessions = this.dmPreviews();
      const session = sessions.find(
        (item) =>
          item.routeID === routeID &&
          item.managementHash === managementHash &&
          item.requestID === requestID &&
          item.appState === appState,
      );
      this.saveDMPreviews(sessions.filter((item) => item !== session));
      return session;
    });
  }

  private read(): State {
    return this.ctx.storage.kv.get<State>("pairing") ?? { codes: [], routes: [] };
  }

  /**
   * Replace the previous pairing code for this account. For X login, replace only codes issued to
   * the same app so two devices can pair concurrently. Return false if issuance fails.
   */
  issue(code: Code): boolean {
    return this.ctx.storage.transactionSync(() => {
      // Block issuance during cleanup to avoid pairing a device that needs a subscription being
      // deleted. After issuance, inUse protects subscriptions while the code is valid.
      if ((this.releasing()[code.recipient] ?? 0) > Date.now()) return false;
      const state = this.read();
      state.codes = state.codes.filter(
        (entry) =>
          entry.expires > Date.now() &&
          (entry.recipient !== code.recipient || entry.managementHash !== code.managementHash),
      );
      // Evict oldest codes first so repeated X logins with changing management keys cannot fill the
      // global quota for one account.
      if (code.managementHash !== undefined) {
        const bound = state.codes.filter(
          (entry) => entry.recipient === code.recipient && entry.managementHash !== undefined,
        );
        const excess = bound.slice(0, Math.max(0, bound.length - (loginCodesPerAccount - 1)));
        state.codes = state.codes.filter((entry) => !excess.includes(entry));
      }
      if (state.codes.length >= 8) return false;
      state.codes.push(code);
      this.ctx.storage.kv.put("pairing", state);
      return true;
    });
  }

  reserveCode(
    hash: string,
    recipient: string,
    routeID: string,
    managementHash: string,
  ): string | undefined {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const code = state.codes.find(
        (item) => item.hash === hash && item.recipient === recipient && item.expires > Date.now(),
      );
      if (
        !code ||
        (code.managementHash !== undefined && code.managementHash !== managementHash) ||
        (code.usedBy &&
          (code.usedBy.routeID !== routeID || code.usedBy.managementHash !== managementHash))
      )
        return undefined;
      code.reservations ??= [];
      const reservations = code.reservations;
      const existing = reservations.find(
        (item) => item.routeID === routeID && item.managementHash === managementHash,
      );
      if (existing) return existing.cancelled ? undefined : code.proofKey;
      if (reservations.length >= 4) return undefined;
      reservations.push({ routeID, managementHash });
      this.ctx.storage.kv.put("pairing", state);
      return code.proofKey;
    });
  }

  /**
   * List selected types and DM preview status so admins can remove devices receiving DMs. Include
   * the login method and connection time so owners can spot routes added through unsolicited login
   * links.
   */
  list(): ({
    x_user_id: string;
    route_id: string;
    x_login: boolean | null;
    connected_at: string | null;
  } & RouteSettings)[] {
    return this.read().routes.map((route) => ({
      x_user_id: route.recipient,
      route_id: route.routeID,
      ...routeSettings(route),
      // Routes paired before login methods were tracked have a null method.
      x_login: route.viaLogin ?? null,
      connected_at:
        route.connectedAt === undefined ? null : new Date(route.connectedAt).toISOString(),
    }));
  }

  registerRoute(codeHash: string, route: PairingRoute): "connected" | "invalid" | "conflict" {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const code = state.codes.find(
        (item) =>
          item.hash === codeHash && item.recipient === route.recipient && item.expires > Date.now(),
      );
      if (
        !code?.reservations?.some(
          (item) =>
            item.routeID === route.routeID &&
            item.managementHash === route.managementHash &&
            !item.cancelled,
        ) ||
        (code.managementHash !== undefined && code.managementHash !== route.managementHash) ||
        (code.usedBy !== undefined &&
          (code.usedBy.managementHash !== route.managementHash ||
            code.usedBy.routeID !== route.routeID))
      )
        return "invalid";
      const existing = state.routes.find((item) => item.routeID === route.routeID);
      if (existing) {
        if (
          existing.managementHash !== route.managementHash ||
          existing.recipient !== route.recipient ||
          existing.token !== route.token
        )
          return "conflict";
        // On reconnection via X login, match the selected types to the new subscriptions.
        if (code.eventTypes !== undefined) existing.eventTypes = code.eventTypes;
        existing.connectedAt = Date.now();
        existing.viaLogin = code.managementHash !== undefined;
        existing.pairedCode = codeHash;
      } else {
        if (code.usedBy !== undefined) return "invalid";
        const manual = xRelayTargets(this.env, true);
        const all = [
          ...manual,
          ...state.routes.map((item) => ({
            recipient: item.recipient,
            routeID: item.routeID,
            config: { token: item.token },
          })),
        ];
        const sameRecipient = all.filter((item) => item.recipient === route.recipient);
        if (
          all.some((item) => item.routeID === route.routeID) ||
          sameRecipient.some((item) => item.config.token === route.token) ||
          sameRecipient.length >= 4 ||
          new Set([...all.map((item) => item.recipient), route.recipient]).size > 8
        )
          return "conflict";
        // Only X login binds the code to the initiating app's management key.
        state.routes.push({
          ...route,
          ...(code.eventTypes === undefined ? {} : { eventTypes: code.eventTypes }),
          connectedAt: Date.now(),
          viaLogin: code.managementHash !== undefined,
          pairedCode: codeHash,
        });
      }
      code.usedBy = { managementHash: route.managementHash, routeID: route.routeID };
      this.ctx.storage.kv.put("pairing", state);
      return "connected";
    });
  }

  /**
   * Remove a route and return its account if no paired routes remain. The caller deletes
   * Worker-created subscriptions if the account also lacks manual destinations.
   */
  disconnect(routeID: string, managementHash?: string): string | undefined {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const removed = state.routes.filter(
        (route) =>
          route.routeID === routeID &&
          (managementHash === undefined || route.managementHash === managementHash),
      );
      const routes = state.routes.filter((route) => !removed.includes(route));
      let changed = removed.length > 0;
      for (const code of state.codes) {
        for (const reservation of code.reservations ?? []) {
          if (
            reservation.routeID !== routeID ||
            reservation.cancelled ||
            (managementHash !== undefined && reservation.managementHash !== managementHash)
          )
            continue;
          reservation.cancelled = true;
          changed = true;
        }
      }
      if (changed) this.ctx.storage.kv.put("pairing", { ...state, routes });
      const recipient = removed[0]?.recipient;
      return recipient !== undefined && !routes.some((route) => route.recipient === recipient)
        ? recipient
        : undefined;
    });
  }

  private logins(): Login[] {
    return this.ctx.storage.kv.get<Login[]>("logins") ?? [];
  }

  private subscriptions(): Record<string, string[]> {
    return this.ctx.storage.kv.get<Record<string, string[]>>("subscriptions") ?? {};
  }

  /** Deadline for the cleanup process deleting this account's subscriptions. */
  private releasing(): Record<string, number> {
    return this.ctx.storage.kv.get<Record<string, number>>("releasing") ?? {};
  }

  /**
   * Track each account and when creation started until a list check recovers any subscriptions.
   */
  private unsure(): Record<string, number> {
    return this.ctx.storage.kv.get<Record<string, number>>("unsure") ?? {};
  }

  private backoff(): Record<string, Backoff> {
    return this.ctx.storage.kv.get<Record<string, Backoff>>("cleanup") ?? {};
  }

  /**
   * Protect subscriptions in use or about to be used by a paired route, valid unused code, or
   * verified login in progress. The caller checks the Worker's env for manual destinations.
   */
  private inUse(recipient: string, now: number): boolean {
    const state = this.read();
    return (
      state.routes.some((route) => route.recipient === recipient) ||
      state.codes.some(
        (code) => code.recipient === recipient && code.expires > now && code.usedBy === undefined,
      ) ||
      this.logins().some(
        (login) => login.recipient === recipient && (login.processingUntil ?? 0) > now,
      )
    );
  }

  /**
   * Save pending X login state and prune expired entries. Anyone can initiate login, so evict
   * oldest entries above the limits (three per account, 16 total). Rejecting new attempts would let
   * others lock out the owner.
   */
  beginLogin(login: Login): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      let logins = this.logins().filter((item) =>
        item.processingUntil === undefined ? item.expires > now : item.processingUntil > now,
      );
      // Never evict processing logins. Evict callbacks awaiting identity verification only if no
      // pending logins remain. finishLogin normally clears them, but interrupted requests can
      // linger until expiry, so keep a global cap.
      const waiting = logins.filter((item) => item.processingUntil === undefined && !item.used);
      const same = waiting.filter((item) => item.recipient === login.recipient);
      if (same.length >= 3) logins = logins.filter((item) => item !== same[0]);
      if (logins.length >= 16) {
        const oldest =
          logins.find((item) => item.processingUntil === undefined && !item.used) ??
          logins.find((item) => item.processingUntil === undefined);
        logins = logins.filter((item) => item !== oldest);
      }
      logins.push(login);
      this.ctx.storage.kv.put("logins", logins);
    });
  }

  /**
   * Look up the login by state and mark it consumed. Return expired logins with the expired flag to
   * let the app handle them. Avoid writes on misses from this public endpoint because delivery
   * reads the same Durable Object.
   */
  takeLogin(state: string): { login?: Login; expired?: boolean } {
    return this.ctx.storage.transactionSync(() => {
      const logins = this.logins();
      const login = logins.find((item) => item.state === state);
      if (!login || login.used) return {};
      const expired = login.expires <= Date.now();
      this.ctx.storage.kv.put(
        "logins",
        expired
          ? logins.filter((item) => item !== login)
          : logins.map((item) => (item === login ? { ...item, used: true } : item)),
      );
      return { login, expired };
    });
  }

  /**
   * Store /setup logins separately because they affect neither accounts nor subscription cleanup.
   * Prune expired entries and evict the oldest above 16 to prevent outsiders filling all slots and
   * blocking setup.
   */
  beginSetup(login: SetupLogin): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const logins = (this.ctx.storage.kv.get<SetupLogin[]>("setup_logins") ?? []).filter(
        (item) => item.expires > now,
      );
      this.ctx.storage.kv.put("setup_logins", [...logins.slice(-15), login]);
    });
  }

  /**
   * Consume /setup login state once. Flag expired logins but return them. Skip writes on misses
   * because /oauth/callback also handles connection logins.
   */
  takeSetup(state: string): { login?: SetupLogin; expired?: boolean } {
    return this.ctx.storage.transactionSync(() => {
      const logins = this.ctx.storage.kv.get<SetupLogin[]>("setup_logins") ?? [];
      const login = logins.find((item) => item.state === state);
      if (!login) return {};
      this.ctx.storage.kv.put(
        "setup_logins",
        logins.filter((item) => item !== login),
      );
      return { login, expired: login.expires <= Date.now() };
    });
  }

  /** ID of the Worker's webhook registered by /setup. */
  webhookID(): string | undefined {
    return this.ctx.storage.kv.get<string>("webhook_id");
  }

  saveWebhookID(id: string): void {
    this.ctx.storage.kv.put("webhook_id", id);
  }

  /** Clear the saved webhook ID only if it matches the one X could not verify. */
  forgetWebhookID(id: string): void {
    this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get<string>("webhook_id") === id)
        this.ctx.storage.kv.delete("webhook_id");
    });
  }

  /**
   * Mark processing after verifying identity, before creating subscriptions. Return false during
   * cleanup or another connection for this account. This prevents reuse of subscriptions about to
   * be deleted by cleanup or rolled back by a concurrent attempt.
   */
  startProcessing(state: string, until: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const logins = this.logins();
      const login = logins.find(
        (item) => item.state === state && item.used === true && item.processingUntil === undefined,
      );
      if (
        !login ||
        (this.releasing()[login.recipient] ?? 0) > now ||
        logins.some(
          (item) => item.recipient === login.recipient && (item.processingUntil ?? 0) > now,
        )
      )
        return false;
      login.processingUntil = until;
      this.ctx.storage.kv.put("logins", logins);
      return true;
    });
  }

  /**
   * Extend the processing marker before rollback so a new connection cannot reuse subscriptions
   * about to be deleted.
   */
  extendProcessing(state: string, until: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      const logins = this.logins();
      const login = logins.find(
        (item) => item.state === state && item.processingUntil !== undefined,
      );
      // Never extend an expired marker. Another connection may already be in progress.
      if (!login || (login.processingUntil ?? 0) <= Date.now()) return false;
      if ((login.processingUntil ?? 0) < until) {
        login.processingUntil = until;
        this.ctx.storage.kv.put("logins", logins);
      }
      return true;
    });
  }

  /**
   * Generate this Worker's identifier on first use. Include it in subscription tags to distinguish
   * other Workers sharing the same X app.
   */
  workerID(): string {
    return this.ctx.storage.transactionSync(() => {
      const saved = this.ctx.storage.kv.get<string>("worker_id");
      if (saved !== undefined) return saved;
      const id = Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      this.ctx.storage.kv.put("worker_id", id);
      return id;
    });
  }

  /** Finish the callback after code issuance or failure. Clear the marker to allow cleanup. */
  finishLogin(state: string): void {
    this.ctx.storage.transactionSync(() => {
      const logins = this.logins();
      const kept = logins.filter((item) => item.state !== state);
      if (kept.length !== logins.length) this.ctx.storage.kv.put("logins", kept);
    });
  }

  /**
   * Record IDs immediately for Worker-created subscriptions. Never track or delete the owner's
   * manual subscriptions.
   */
  recordSubscriptions(recipient: string, ids: string[]): void {
    if (ids.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      const all = this.subscriptions();
      all[recipient] = [...new Set([...(all[recipient] ?? []), ...ids])];
      this.ctx.storage.kv.put("subscriptions", all);
    });
  }

  /**
   * During cleanup after beginRelease, import subscriptions tagged by this Worker. No connection is
   * in progress, so a list fetched at least unsureSettle after the marker should contain any
   * creations. Otherwise return the time when the marker can be cleared.
   */
  adoptSubscriptions(recipient: string, ids: string[], listedAt: number): number | undefined {
    return this.ctx.storage.transactionSync(() => {
      if (ids.length > 0) {
        const all = this.subscriptions();
        all[recipient] = [...new Set([...(all[recipient] ?? []), ...ids])];
        this.ctx.storage.kv.put("subscriptions", all);
      }
      const unsure = this.unsure();
      const markedAt = unsure[recipient];
      if (markedAt === undefined) return undefined;
      if (markedAt + unsureSettle > listedAt) return markedAt + unsureSettle;
      delete unsure[recipient];
      this.ctx.storage.kv.put("unsure", unsure);
      return undefined;
    });
  }

  /** Mark creation attempts for later reconciliation in case the result is uncertain. */
  markUnsure(recipient: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put("unsure", { ...this.unsure(), [recipient]: Date.now() });
    });
  }

  /** Forget only subscriptions confirmed deleted. */
  forgetSubscriptions(recipient: string, ids: string[]): void {
    if (ids.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      const all = this.subscriptions();
      const kept = (all[recipient] ?? []).filter((id) => !ids.includes(id));
      if (kept.length > 0) all[recipient] = kept;
      else delete all[recipient];
      this.ctx.storage.kv.put("subscriptions", all);
    });
  }

  /**
   * If the account is unused, mark it for cleanup and return tracked IDs and the reconciliation
   * flag. Block startProcessing during cleanup. Return undefined if already in use or being cleaned
   * up.
   */
  beginRelease(recipient: string, until: number): { ids: string[]; unsure: boolean } | undefined {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const releasing = this.releasing();
      if (this.inUse(recipient, now) || (releasing[recipient] ?? 0) > now) return undefined;
      releasing[recipient] = until;
      this.ctx.storage.kv.put("releasing", releasing);
      return {
        ids: this.subscriptions()[recipient] ?? [],
        unsure: this.unsure()[recipient] !== undefined,
      };
    });
  }

  /**
   * Back off repeated deletion failures from five minutes up to one day, doubling the interval each
   * time. This avoids retrying requests rejected by X every five minutes.
   * Use retryAt without counting a failure if waiting to clear the reconciliation marker or if time
   * ran out. If deletions also failed, retry at the earlier time. A pending marker simply yields
   * another retryAt.
   */
  endRelease(recipient: string, outcome: { failed: boolean; retryAt?: number | undefined }): void {
    this.ctx.storage.transactionSync(() => {
      const releasing = this.releasing();
      delete releasing[recipient];
      this.ctx.storage.kv.put("releasing", releasing);
      const backoff = this.backoff();
      if (outcome.failed) {
        const failures = (backoff[recipient]?.failures ?? 0) + 1;
        backoff[recipient] = {
          failures,
          next: Math.min(
            Date.now() + Math.min(5 * 60_000 * 2 ** (failures - 1), 24 * 60 * 60_000),
            outcome.retryAt ?? Number.POSITIVE_INFINITY,
          ),
        };
      } else if (outcome.retryAt !== undefined)
        backoff[recipient] = {
          failures: backoff[recipient]?.failures ?? 0,
          next: outcome.retryAt,
        };
      else delete backoff[recipient];
      this.ctx.storage.kv.put("cleanup", backoff);
    });
  }

  /**
   * Select unused accounts due for scheduled cleanup with tracked subscriptions or pending
   * reconciliation.
   */
  cleanupCandidates(): string[] {
    const now = Date.now();
    const backoff = this.backoff();
    return [
      ...new Set([...Object.keys(this.subscriptions()), ...Object.keys(this.unsure())]),
    ].filter((recipient) => (backoff[recipient]?.next ?? 0) <= now && !this.inUse(recipient, now));
  }

  updateRoute(
    routeID: string,
    managementHash: string,
    changes: RouteChanges,
  ): { kind: "missing" | "conflict" | "limited" } | { kind: "updated"; settings: RouteSettings } {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const index = state.routes.findIndex(
        (item) => item.routeID === routeID && item.managementHash === managementHash,
      );
      const route = state.routes[index];
      if (!route) return { kind: "missing" };
      const result = applyRouteChanges(
        route,
        state.routes.filter((item) => item !== route),
        {
          tokens: xRelayTargets(this.env, true).map((item) => ({
            recipient: item.recipient,
            token: item.config.token,
          })),
          dmPreviewKeys: manualDmPreviewKeys(this.env),
        },
        changes,
        Date.now(),
      );
      if (result.kind === "conflict" || result.kind === "limited") return { kind: result.kind };
      if (result.kind === "changed") {
        state.routes[index] = result.route;
        this.ctx.storage.kv.put("pairing", state);
      }
      const settings = routeSettings(result.kind === "changed" ? result.route : route);
      const authorization = this.authorizations()[route.recipient];
      if (authorization && "reauthorizationRequired" in authorization)
        settings.reauthorization_required = true;
      return { kind: "updated", settings };
    });
  }

  reserveTest(
    routeID: string,
    managementHash: string,
  ): { kind: "missing" | "limited" } | { kind: "ready"; route: PairingRoute } {
    return this.ctx.storage.transactionSync(() => {
      const state = this.read();
      const route = state.routes.find(
        (item) => item.routeID === routeID && item.managementHash === managementHash,
      );
      if (!route) return { kind: "missing" };
      const now = Date.now();
      if ((route.nextTestAt ?? 0) > now) return { kind: "limited" };
      route.nextTestAt = now + 60_000;
      this.ctx.storage.kv.put("pairing", state);
      return { kind: "ready", route };
    });
  }

  targets(): Omit<PairingRoute, "managementHash">[] {
    return this.read().routes.map(({ recipient, routeID, token, eventTypes, dmPreviewKey }) => ({
      recipient,
      routeID,
      token,
      ...(eventTypes === undefined ? {} : { eventTypes }),
      ...(dmPreviewKey === undefined ? {} : { dmPreviewKey }),
    }));
  }
}

export function pairingStore(env: Env) {
  if (!/^tpa_[A-Za-z0-9_-]{43}$/.test(env.PAIRING_ADMIN_TOKEN ?? "")) return undefined;
  return env.PAIRING_ROUTES?.getByName("routes");
}

export async function deliveryTargets(env: Env): Promise<XRelayTarget[]> {
  const store = pairingStore(env);
  const manual = xRelayTargets(env, store !== undefined);
  const paired = await store?.targets();
  if (!paired?.length) return manual;
  const endpoint = relayEndpoint(env.RELAY_URL);
  const accounts = new Set(manual.map((item) => item.recipient));
  // Count manual keys before deduplication. Reject duplicate keys on both manual and paired routes.
  const keyCounts = new Map<string, number>();
  for (const key of [...manualDmPreviewKeys(env), ...paired.map((item) => item.dmPreviewKey)])
    if (key !== undefined) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
  for (const target of manual)
    if (target.dmPreviewKey !== undefined && keyCounts.get(target.dmPreviewKey) !== 1)
      target.dmPreviewKey = undefined;
  for (const { recipient, routeID, token, eventTypes, dmPreviewKey } of paired) {
    const sameRecipient = manual.filter((item) => item.recipient === recipient);
    if (
      manual.some((item) => item.routeID === routeID) ||
      sameRecipient.some((item) => item.config.token === token) ||
      sameRecipient.length >= 4 ||
      (!accounts.has(recipient) && accounts.size >= 8)
    )
      continue;
    accounts.add(recipient);
    manual.push({
      recipient,
      routeID,
      config: { endpoint, token },
      eventTypes: eventTypes ?? defaultNotificationTypes,
      dmPreviewKey:
        dmPreviewKey !== undefined && keyCounts.get(dmPreviewKey) === 1 ? dmPreviewKey : undefined,
    });
  }
  return manual;
}
