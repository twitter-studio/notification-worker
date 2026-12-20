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
/** アプリに返すルートの設定。鍵の値は返さない (端末はもう持っていて、応答から鍵が漏れる経路を増やさない)。 */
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

/** ルートごとに、この時間のうちに書き換えられる回数。アプリの不具合で書き続けても、配送が読む Durable Object を詰まらせない。 */
const settingsWindow = 10 * 60_000;
const settingsWritesPerWindow = 30;

export type StoredRoute = PairingRoute & {
  /** このルートをつないだコードのハッシュ。接続のログインの許可を、その接続でつないだルートにだけ移すために使う。 */
  pairedCode?: string;
  /** 最後に接続した時刻と、X のログインで出したコードでつないだか。持ち主が一覧で、覚えのない接続を見つけるため (#51)。 */
  connectedAt?: number;
  viaLogin?: boolean;
  nextTestAt?: number;
  nextDMPreviewAt?: number;
  settingsWrites?: number;
  settingsWindowEndsAt?: number;
};
/** X のログインの途中の状態。verifier は PKCE のもので、Worker の外へ出さない。 */
export type Login = {
  oauthScopes?: string[];
  state: string;
  verifier: string;
  /** ログインを始めたブラウザに置いた Cookie のハッシュ。別のブラウザで終えたログイン (罠のリンク) を断る。 */
  browserHash: string;
  /** ログインを始めたアプリの管理キーのハッシュ。出すコードをこれに結び付ける。 */
  managementHash: string;
  appState: string;
  recipient: string;
  eventTypes: NotificationType[];
  redirectURI: string;
  expires: number;
  /** 接続の後、続けて DM 通知の本文の設定にこのログインの許可を使う (ADR-0009 の 2026-11-12 の変更)。 */
  dmPreview?: boolean;
  /** X から戻った (使い切り)。 */
  used?: boolean;
  /**
   * 本人を確かめた後、購読を作ってコードを出すまでの期限。この間は、そのアカウントの購読を片付けで消さない。
   * 始めただけのログインや、本人を確かめる前のログインは守らない (外から `/connect` や戻り先を開くだけで、片付けを止められてしまうため)。
   */
  processingUntil?: number;
};
/** `/setup` の X のログインの途中の状態。verifier は PKCE のもので、Worker の外へ出さない。 */
export type SetupLogin = {
  state: string;
  verifier: string;
  /** ログインを始めたブラウザに置いた Cookie のハッシュ。別のブラウザで終えたログイン (罠のリンク) を断る。 */
  browserHash: string;
  redirectURI: string;
  expires: number;
};
/** 消せなかった購読を、次に消し直す時刻。失敗が続くほど間を延ばす。 */
type Backoff = { failures: number; next: number };
/**
 * 確かめの印を付けてから、一覧で探して印を外せるまでの時間。X の一覧に作った購読が出るまでの遅れを確かめていないので、
 * 長めに取る (印を付けた直後の一覧に出ていなくても、印を外さない)。
 */
const unsureSettle = 60 * 60_000;
/** X でログインして出すコードの、アカウントごとの数。1 つのアカウントにつなげるルートの数と揃える。 */
const loginCodesPerAccount = 4;
type Reservation = { routeID: string; managementHash: string; cancelled?: boolean };
type Code = {
  recipient: string;
  hash: string;
  proofKey: string;
  expires: number;
  /**
   * X でログインして出したコードは、ログインを始めたアプリの管理キーでしか使えない (アプリの PKCE)。
   * コードがカスタムスキームやログから漏れても、管理キーを持たない人はルートを足せない。
   */
  managementHash?: string;
  /** X でログインしたときに選んだ種類。つないだルートの初めの種類にする (購読を作った種類と揃える)。 */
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

/** 手動の配送先のうち、ルートの変更と重なりを比べるもの。鍵は重なりを除く前の値。 */
type ManualRoutes = { tokens: { recipient: string; token: string }[]; dmPreviewKeys: string[] };

/**
 * ルートに変更を当てた結果を決める。保存はしない。
 * Durable Object の中の `env` と時刻はテストから変えられないので、重なりと回数の判定をここに切り出して試す。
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
  // 生の値どうしで比べる。管理キーで認証した後の Durable Object の中の比較で、値は 256 ビットの乱数なので、時間の差から値は探れない。
  // 同じアカウントで同じ資格情報を2つ持つと、同じ端末に二重に届く。鍵が重なると、どの端末の鍵か決まらない。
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
  // 鍵を外す・種類を減らすだけの変更は数えない。上限に達した後でも、受け取るものを絞れるようにする。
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

/** 接続のログインで得た、DM 通知の本文の設定に使う X の読み取りトークン。 */
export type DMPreviewGrant = {
  accessToken: string;
  userID: string;
  expires: number;
  /** その接続で出したコードのハッシュ。そのコードでつないだルートにだけ移せる。 */
  codeHash: string;
};
/** 接続のログインの許可を、本文の設定に使える時間。アプリは接続を終えるとすぐに設定を始める。 */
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
      // 待っている間に再接続が新しい許可を保存していたら、古い更新の結果で戻さない。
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
   * 接続のログインで得た読み取りトークン。接続した管理キーと本人で引き、本文の設定を始めたら、その要求に移す。
   * メモリだけに置き、ストレージに書かない (トークンを保存しない。ADR-0009)。Durable Object が入れ替わると失われ、
   * アプリはブラウザでのログインに戻る。
   */
  private readonly dmPreviewGrants = new Map<string, DMPreviewGrant>();

  private liveGrants(): Map<string, DMPreviewGrant> {
    const now = Date.now();
    for (const [key, grant] of this.dmPreviewGrants)
      if (grant.expires <= now) this.dmPreviewGrants.delete(key);
    return this.dmPreviewGrants;
  }

  /**
   * 接続のログインの後、本文の設定に使う許可を置く。同じ管理キーと本人の前の許可は置き換える。
   * 期限は、渡された値にかかわらず、置いた時から `dmPreviewGrantLifetime` までに切り詰める。
   */
  holdDMPreviewGrant(managementHash: string, recipient: string, grant: DMPreviewGrant): void {
    const grants = this.liveGrants();
    const key = `connect\n${managementHash}\n${recipient}`;
    grants.delete(key);
    // 外から何度でもログインできるので、数に上限を付ける。外すのは、まだ移していない古いものだけ。
    // 移した許可は、アプリが `/finish` を呼ぶのを待っているので外さず、新しい許可を持たない (アプリはブラウザに戻る)。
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

  /** 本文の設定を始めたとき、その管理キーと本人の許可を、この要求に移す。許可がなければ false。 */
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
    // そのログインで出したコードでつないだルートにだけ移す。`/connect` の管理キーのハッシュは外から指定できるので、
    // 同じ管理キーで前からルートを持つ人 (手放した古い端末など) が、本人のログインの許可を横から使えないようにする。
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

  /** 本文の設定を終える (またはやめる) とき、その要求に移した許可を取り出す。使い切り。 */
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

  /** いちばん早く切れる要求か許可の時刻に、片付けの alarm を置く。期限の切れたトークンをメモリに残さない。 */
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
   * 同じアカウントの前のコードを消して、新しいコードを置く。X でログインして出すコードは、同じアプリのものだけを消す
   * (同じアカウントで 2 台をほぼ同時につないでも、先の端末のコードを消さない)。出せなければ false。
   */
  issue(code: Code): boolean {
    return this.ctx.storage.transactionSync(() => {
      // 片付けがそのアカウントの購読を消している間は出さない。出したコードでつないだ端末が、消されている購読を当てにする。
      // 片付けは、有効なコードがあれば始まらない (`inUse`) ので、コードが出た後に消し始めることはない。
      if ((this.releasing()[code.recipient] ?? 0) > Date.now()) return false;
      const state = this.read();
      state.codes = state.codes.filter(
        (entry) =>
          entry.expires > Date.now() &&
          (entry.recipient !== code.recipient || entry.managementHash !== code.managementHash),
      );
      // 管理キーを変えて X のログインを繰り返し、全体の枠を 1 つのアカウントで埋めないよう、古いものから消す。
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
   * 管理者の一覧。端末が自分で選んだ種類と、DM プレビューの有無も出し、DM を受け取っている端末を外せるようにする。
   * X のログインでつないだものと、つないだ時刻も出す (ログインの URL を開かされて足されたルートに、持ち主が気づけるように)。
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
      // この版より前につないだルートは、どうつないだか記録がない (null)。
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
        // X でログインして接続し直したら、選んだ種類を当てる (購読を作った種類と揃える)。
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
        // ログインを始めたアプリの管理キーに結び付いたコードは、X のログインでしか出さない。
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
   * ルートを外す。外したルートのアカウントに、接続したルートがもう残っていなければ、そのアカウントを返す。
   * 呼び出し側は、手動の配送先もなければ、Worker が作った購読を消す。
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

  /** 片付けがそのアカウントの購読を消している間の期限。 */
  private releasing(): Record<string, number> {
    return this.ctx.storage.kv.get<Record<string, number>>("releasing") ?? {};
  }

  /** 購読を作り始めたアカウントと、その時刻。一覧で探して記録に取り込むまで残す。 */
  private unsure(): Record<string, number> {
    return this.ctx.storage.kv.get<Record<string, number>>("unsure") ?? {};
  }

  private backoff(): Record<string, Backoff> {
    return this.ctx.storage.kv.get<Record<string, Backoff>>("cleanup") ?? {};
  }

  /**
   * そのアカウントの購読が、使われているか、使われようとしているか。
   * 接続したルート、使われていない有効なコード、本人を確かめて処理中のログインのどれかがあれば、消さない。
   * 手動の配送先は Worker の `env` で見る (呼び出し側)。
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
   * X のログインの途中の状態を置く。期限の切れたものを除く。
   * 外から何度でも始められるので、断らずに古いものを置き換える (アカウントごとに 3 つ、全体で 16 まで)。
   * 断ると、他人が枠を埋めるだけで持ち主がログインできなくなる。
   */
  beginLogin(login: Login): void {
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      let logins = this.logins().filter((item) =>
        item.processingUntil === undefined ? item.expires > now : item.processingUntil > now,
      );
      // 処理中のログインは追い出さない。X から戻ったログイン (本人を確かめている途中) は、待っているものがないときだけ追い出す
      // (`finishLogin` で消えるが、処理が打ち切られると期限まで残るので、全体の数には上限を付ける)。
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
   * state でログインの途中の状態を引き、使い切りの印を付ける。期限が切れていても返し (`expired`)、アプリへ戻せるようにする。
   * 見つからなければ書き込まない (認証のない入口から、配送も読む Durable Object へ書き込ませない)。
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
   * `/setup` の X のログインの途中の状態を置く。期限の切れたものを除き、16 を超えたら古いものから置き換える
   * (外から何度でも始められるので、断ると、他人が枠を埋めるだけで持ち主が設定できなくなる)。
   * 接続のログイン (`logins`) とは分けて置く: アカウントにも購読の片付けにも関わらないため。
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
   * state で `/setup` のログインを引き、消す (使い切り)。期限が切れていても返す (`expired`)。
   * 見つからなければ書き込まない (`/oauth/callback` は、接続のログインの戻りでもあるため)。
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

  /** `/setup` で用意した、この Worker の Webhook の ID。 */
  webhookID(): string | undefined {
    return this.ctx.storage.kv.get<string>("webhook_id");
  }

  saveWebhookID(id: string): void {
    this.ctx.storage.kv.put("webhook_id", id);
  }

  /** 保存した ID がこの ID なら外す (X が確かめられなかった)。ほかの ID は残す。 */
  forgetWebhookID(id: string): void {
    this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get<string>("webhook_id") === id)
        this.ctx.storage.kv.delete("webhook_id");
    });
  }

  /**
   * 本人を確かめた後、購読を作る前に、処理中の印を付ける。次のときは付けずに false を返す。
   * - 片付けがそのアカウントの購読を消している (消されている購読を「ある」とみなして使わないように)。
   * - 同じアカウントのほかの接続が処理中 (後の接続が先の接続の作った購読を使った後、先の接続が失敗して戻すと、
   *   使われている購読まで消してしまう)。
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
   * 戻し (作った購読の削除) を始める前に、処理中の印を延ばす。印が切れて同じアカウントのほかの接続が始まり、
   * これから消す購読を「ある」とみなして使わないように。
   */
  extendProcessing(state: string, until: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      const logins = this.logins();
      const login = logins.find(
        (item) => item.state === state && item.processingUntil !== undefined,
      );
      // 印が切れていたら延ばさない (同じアカウントのほかの接続が、もう始まっているかもしれない)。
      if (!login || (login.processingUntil ?? 0) <= Date.now()) return false;
      if ((login.processingUntil ?? 0) < until) {
        login.processingUntil = until;
        this.ctx.storage.kv.put("logins", logins);
      }
      return true;
    });
  }

  /**
   * この Worker の印。Worker が作った購読の tag に入れ、同じ X アプリを使うほかの Worker の購読と見分ける。
   * 初めて使うときに作る。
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

  /** X から戻った処理を終える (コードを出した、または失敗した)。処理中の印を消し、片付けで購読を消せるようにする。 */
  finishLogin(state: string): void {
    this.ctx.storage.transactionSync(() => {
      const logins = this.logins();
      const kept = logins.filter((item) => item.state !== state);
      if (kept.length !== logins.length) this.ctx.storage.kv.put("logins", kept);
    });
  }

  /** Worker が作った購読の ID を、作ったらすぐ覚える。持ち主が手で作った購読は覚えず、消さない。 */
  recordSubscriptions(recipient: string, ids: string[]): void {
    if (ids.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      const all = this.subscriptions();
      all[recipient] = [...new Set([...(all[recipient] ?? []), ...ids])];
      this.ctx.storage.kv.put("subscriptions", all);
    });
  }

  /**
   * 片付けの間 (`beginRelease` の後) に、一覧で見つけた Worker の tag の購読を記録に取り込む。
   * 印を付けてから `unsureSettle` たって読み始めた一覧なら、確かめの印を外す (片付けの間は接続の処理が動いていないので、
   * その一覧には作りかけの購読が出ている)。印が残ったら、外せるようになる時刻を返す。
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

  /** 購読を作り始める。作ったかどうか分からない購読が残りうるので、片付けで一覧を探して記録に取り込むまで印を残す。 */
  markUnsure(recipient: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put("unsure", { ...this.unsure(), [recipient]: Date.now() });
    });
  }

  /** 消せた購読だけを記録から外す。 */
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
   * そのアカウントの購読の片付けを始める。使われていなければ、消している印を付けて、記録した ID と確かめの印の有無を返す。
   * 印を付けている間は、接続の処理を始めない (`startProcessing`)。使われているか、ほかの片付けの途中なら undefined。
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
   * 片付けを終える。消せなかったもの (`failed`) があれば、定期の処理で次に試すまでの間を延ばす (5 分から倍にし、1 日まで)。
   * X が消すのを断り続ける購読に、5 分ごとに要求を送り続けないため。確かめの印を外せる時刻を待つだけのときや、
   * 時間が足りずに試せなかったときは (`retryAt`)、失敗とは数えず、その時刻にやり直す。消せなかったものもあるときは、
   * 早い方にやり直す (印を外せない間は、また `retryAt` が返るだけ)。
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

  /** 定期の処理で片付けるアカウント。購読の記録か確かめの印があり、使われておらず、次に試す時刻が来たもの。 */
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
  // 手動の鍵は重なりを除く前の値で数える。重なった鍵は、手動とペアリングのどちらのルートでも使わない。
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
