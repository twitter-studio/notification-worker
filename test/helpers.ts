import { env } from "cloudflare:workers";
import { handle } from "../src/app";
import type { PairingStore, StoredRoute } from "../src/pairing-store";

/** Use vitest.config.ts bindings unless replaced by `overrides`. */
export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...env, CONNECT_LIMITER: { limit: async () => ({ success: true }) }, ...overrides };
}

export type PairedRoute = ReturnType<PairingStore["targets"]>[number];

export const pairedDevice: PairedRoute = {
  recipient: "1111111111111111111",
  routeID: crypto.randomUUID(),
  token: `tsr_${"D".repeat(43)}`,
  eventTypes: ["mention", "reply"],
};

export const storedDevice: StoredRoute = {
  ...pairedDevice,
  managementHash: "a".repeat(64),
  connectedAt: 1_700_000_000_000,
};

export function pairedEnv(routes: PairedRoute[], overrides: Partial<Env> = {}): Env {
  return testEnv({
    ENABLE_X_ACTIVITY: "true",
    PAIRING_ADMIN_TOKEN: `tpa_${"A".repeat(43)}`,
    PAIRING_ROUTES: {
      getByName: () => ({ targets: async () => routes }),
    } as unknown as DurableObjectNamespace<PairingStore>,
    ...overrides,
  });
}

/** Signature headers for mock webhooks. */
export async function signedHeaders(
  body: string | Uint8Array,
  options: { secret?: string; timestamp?: number } = {},
): Promise<Record<string, string>> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(options.secret ?? testEnv().MOCK_WEBHOOK_SECRET ?? ""),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const prefix = new TextEncoder().encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix);
  signed.set(bytes, prefix.length);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  const hex = Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    "Content-Type": "application/json",
    "X-Mock-Timestamp": timestamp,
    "X-Mock-Signature": `sha256=${hex}`,
  };
}

type Sent = {
  url: string;
  authorization: string | null;
  redirect: RequestInit["redirect"];
  body: unknown;
};

/**
 * Fake relay that records requests and returns responses in order, then 202 accepted. Supply an
 * Error to simulate a network failure.
 */
export function fakeRelay(responses: (Response | Error)[] = []) {
  const sent: Sent[] = [];
  const sleeps: number[] = [];
  const queued: unknown[] = [];
  const deps = {
    enqueueX: async (job: unknown) => {
      queued.push(job);
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      sent.push({
        url: request.url,
        authorization: request.headers.get("Authorization"),
        redirect: init?.redirect ?? "follow",
        body: await request.json(),
      });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? Response.json({ status: "accepted" }, { status: 202 });
    }) as typeof fetch,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
  return { deps, sent, sleeps, queued };
}

export function mockEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: `event-${crypto.randomUUID()}`,
    kind: "mention",
    route_id: crypto.randomUUID(),
    post_id: "1234567890123456789",
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

/** Send a mock webhook. */
export async function postMock(
  payload: unknown,
  options: {
    env?: Env;
    deps?: ReturnType<typeof fakeRelay>["deps"];
    headers?: Record<string, string>;
    rawBody?: string | Uint8Array;
  } = {},
) {
  const body = options.rawBody ?? JSON.stringify(payload);
  const headers = options.headers ?? (await signedHeaders(body));
  return handle(
    new Request("https://worker.test/webhooks/mock", { method: "POST", headers, body }),
    options.env ?? testEnv(),
    options.deps ?? fakeRelay().deps,
  );
}
