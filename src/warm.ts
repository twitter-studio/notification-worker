type Swift = {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch, env: Env, context: ExecutionContext): Promise<void>;
  scheduled(event: ScheduledController, env: Env, context: ExecutionContext): Promise<void>;
};
type Store = { fetch(request: Request): Promise<Response> };
type OpenStore = (state: DurableObjectState, env: Env) => Promise<Store>;

/** Replaces Request and Response, whose bodies count as I/O and are forbidden while loading. */
class Message {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly headers: Headers;
  readonly body: object | null;
  readonly arrayBuffer: () => Promise<ArrayBuffer>;

  constructor(url: string, content: unknown, options: RequestInit & ResponseInit = {}) {
    const bytes = new Uint8Array(
      typeof content === "string" ? new TextEncoder().encode(content) : ((content ?? []) as []),
    );
    this.url = url;
    this.method = options.method ?? "GET";
    this.status = options.status ?? 200;
    this.headers = new Headers(options.headers);
    const chunks = [bytes];
    const read = async () => {
      const value = chunks.pop();
      return { done: !value, value };
    };
    const cancel = async () => {};
    this.body = bytes.length ? { getReader: () => ({ read, cancel }), cancel } : null;
    this.arrayBuffer = async () => bytes.buffer;
  }
}

class FakeRequest extends Message {
  /** Swift reads it for every request. */
  readonly cf = {
    ...{ colo: "NRT", country: "JP", continent: "AS", timezone: "Asia/Tokyo" },
    ...{ latitude: "35.0", longitude: "139.0", asn: 1, asOrganization: "a" },
    ...{ httpProtocol: "HTTP/3", clientAcceptEncoding: "gzip", tlsVersion: "TLSv1.3" },
  };

  constructor(url: string, options: RequestInit = {}) {
    super(url, options.body, options);
  }
}

class FakeResponse extends Message {
  constructor(content: unknown, options: ResponseInit = {}) {
    super("", content, options);
  }
}

const recipient = "1";
const secret = "warm-up-only-not-a-secret-0123456789";
const token = "A".repeat(43);

function fakeStorage(): unknown {
  const route = {
    recipient,
    routeID: "00000000-0000-4000-8000-000000000001",
    token: `tsr_${token}`,
    managementHash: token,
    eventTypes: ["mention"],
    connectedAt: 1,
  };
  const values = new Map<string, unknown>([["pairing", { codes: [], routes: [route] }]]);
  return {
    kv: {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => void values.set(key, value),
      delete: (key: string) => values.delete(key),
    },
    transactionSync: (body: () => unknown) => body(),
  };
}

async function signedWebhook(): Promise<FakeRequest> {
  const at = new Date(Date.now() + 1000).toISOString();
  const body = JSON.stringify({
    data: {
      created_at: at,
      event_type: "post.mention.create",
      event_uuid: "00000000-0000-4000-8000-000000000001",
      filter: { user_id: recipient },
      payload: {
        id: "2",
        text: "warm up",
        author_id: "3",
        entities: { mentions: [{ id: recipient, username: "a", start: 0, end: 2 }] },
        created_at: at,
      },
    },
  });
  const bytes = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", bytes.encode(secret), algorithm, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(body)));
  return new FakeRequest("https://warm-up.invalid/webhooks/x", {
    method: "POST",
    body,
    headers: {
      "X-Twitter-Webhooks-Signature-OAuth2": `sha256=${btoa(String.fromCharCode(...mac))}`,
    },
  });
}

/**
 * Handles made-up events with a made-up environment, so that the engine has compiled the common paths
 * before the first real event. Compiling them inside that event takes more CPU time than the Workers
 * Free plan allows.
 *
 * Call it only while the script loads. It replaces globals, and no other event may run meanwhile.
 * Nothing here reaches the network, the real storage, or the real settings. Throws if an event does
 * not take the path it should warm.
 */
export async function warmUp(swift: Swift, openStore: OpenStore): Promise<void> {
  const steps: string[] = [];
  const jobs: unknown[] = [];
  const env = {
    RELAY_URL: "https://relay.invalid",
    ENABLE_X_ACTIVITY: "true",
    X_OAUTH2_CLIENT_SECRET: secret,
    X_EVENT_ID_SECRET: secret,
    PAIRING_ADMIN_TOKEN: `tpa_${token}`,
    PAIRING_ROUTES: {
      getByName: () => ({
        fetch(request: Request) {
          steps.push(new URL(request.url).pathname);
          return store.fetch(request);
        },
      }),
    },
    CONNECT_LIMITER: { limit: async () => ({ success: true }) },
    X_EVENTS: {
      send: async (job: unknown) => void jobs.push(job),
      sendBatch: async () => {},
      metrics: async () => {
        steps.push("metrics");
        return { backlogCount: 0, backlogBytes: 0 };
      },
    },
  } as unknown as Env;
  const state = {
    storage: fakeStorage(),
    blockConcurrencyWhile: (prepare: () => Promise<unknown>) => prepare(),
  } as unknown as DurableObjectState;
  const store = await openStore(state, env);
  const context = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const requests = [
    await signedWebhook(),
    new FakeRequest("https://warm-up.invalid/webhooks/x?crc_token=abc"),
    new FakeRequest("https://warm-up.invalid/v1/pairing/routes", {
      method: "POST",
      body: "{}",
      headers: { Authorization: `Bearer tpa_${token}` },
    }),
    new FakeRequest("https://warm-up.invalid/health"),
  ];

  const globals = { fetch, Request, Response, AbortSignal, setTimeout, clearTimeout };
  const { log, error, info } = console;
  const startTimer = setTimeout;
  let isWarming = true;
  Object.assign(globalThis, {
    fetch: async () => {
      steps.push("relay");
      return new FakeResponse('{"status":"accepted"}', { status: 202 });
    },
    Request: FakeRequest,
    Response: FakeResponse,
    AbortSignal: { timeout: () => ({}), any: () => ({}) },
    // JavaScriptKit keeps the function it finds first, so this one must work after the warm-up.
    setTimeout: (...timer: Parameters<typeof setTimeout>) => (isWarming ? 0 : startTimer(...timer)),
    clearTimeout() {},
  });
  Object.assign(console, { log() {}, error() {}, info() {} });
  try {
    for (const request of requests) {
      const response = await swift.fetch(request as unknown as Request, env, context);
      steps.push(`${response.status}`);
    }
    const messages = jobs.map((body) => ({
      id: "1",
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => void steps.push("ack"),
      retry: () => void steps.push("retry"),
    }));
    await swift.queue({ queue: "warm-up", messages } as unknown as MessageBatch, env, context);
    const event = { cron: "* * * * *", scheduledTime: Date.now() } as ScheduledController;
    await swift.scheduled(event, env, context);
  } finally {
    isWarming = false;
    Object.assign(globalThis, globals);
    Object.assign(console, { log, error, info });
  }
  const expected = [
    ...["/targets", "200", "200", "/list", "200", "200"],
    ...["/targets", "relay", "ack"],
    ...["metrics", "/refreshAuthorizations", "/cleanupCandidates"],
  ];
  if (steps.join() !== expected.join()) throw new Error(`Unexpected steps: ${steps}`);
}
