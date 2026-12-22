import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { fakeRelay, mockEvent, postMock, signedHeaders, testEnv } from "./helpers";
import { handle, MAX_BODY_BYTES } from "./support/swift";

async function expectProblem(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  return response.json<{ title: string; status: number }>();
}

it.each([
  ["/health", 405],
  ["/unknown", 404],
  ["/v1/pairing/dm-preview/start", 413],
])("answers an oversized body to %s with %i", async (path, status) => {
  const request = new Request(`https://worker.test${path}`, {
    method: "POST",
    body: "x".repeat(2048),
  });
  expect((await handle(request, testEnv())).status).toBe(status);
});

describe("endpoints", () => {
  it("GET /health returns only status and omits configuration", async () => {
    const response = await exports.default.fetch("https://worker.test/health");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"status":"ok"}');
  });

  it("returns 404 for unknown endpoints and 405 for unsupported methods", async () => {
    const { deps } = fakeRelay();
    const request = (path: string, method = "GET") =>
      handle(new Request(`https://worker.test${path}`, { method }), testEnv(), deps);

    await expectProblem(await request("/unknown"), 404);
    await expectProblem(await request("/health", "POST"), 405);
    await expectProblem(await request("/webhooks/mock", "GET"), 405);
  });

  it("requires ENABLE_MOCK_EVENTS=true and returns 404 for every method when disabled", async () => {
    await expectProblem(
      await handle(
        new Request("https://worker.test/webhooks/mock"),
        testEnv({ ENABLE_MOCK_EVENTS: "false" }),
        fakeRelay().deps,
      ),
      404,
    );
    for (const value of ["false", "", "TRUE", "1"]) {
      await expectProblem(
        await postMock({ events: [mockEvent()] }, { env: testEnv({ ENABLE_MOCK_EVENTS: value }) }),
        404,
      );
    }
  });

  it("returns 404 for X by default and 401 for unsigned requests when enabled", async () => {
    const { deps } = fakeRelay();
    const post = (value: string) =>
      handle(
        new Request("https://worker.test/webhooks/x", { method: "POST", body: "{}" }),
        testEnv({ ENABLE_X_ACTIVITY: value }),
        deps,
      );

    await expectProblem(await post("false"), 404);
    await expectProblem(await post("true"), 401);
  });
});

describe("mock webhook signatures", () => {
  it("returns 401 without forwarding for missing or malformed signatures, wrong keys, modified bodies, and out-of-window timestamps", async () => {
    const relay = fakeRelay();
    const body = JSON.stringify({ events: [mockEvent()] });
    const now = Math.floor(Date.now() / 1000);
    const valid = await signedHeaders(body);

    for (const headers of [
      { "Content-Type": "application/json" },
      await signedHeaders(body, { secret: "another-secret-another-secret-another" }),
      await signedHeaders(`${body} `),
      await signedHeaders(body, { timestamp: now - 6 * 60 }),
      await signedHeaders(body, { timestamp: now + 6 * 60 }),
      { ...valid, "X-Mock-Signature": valid["X-Mock-Signature"]?.toUpperCase() ?? "" },
      { ...valid, "X-Mock-Timestamp": "not-a-number" },
    ]) {
      await expectProblem(
        await postMock(undefined, { rawBody: body, headers, deps: relay.deps }),
        401,
      );
    }
    expect(relay.sent).toEqual([]);
  });

  it("rejects oversized bodies (413), invalid JSON (400), and schema errors (422) without forwarding", async () => {
    const relay = fakeRelay();

    await expectProblem(
      await postMock(undefined, { rawBody: "x".repeat(MAX_BODY_BYTES + 1), deps: relay.deps }),
      413,
    );
    await expectProblem(await postMock(undefined, { rawBody: "{", deps: relay.deps }), 400);
    for (const payload of [
      {},
      { events: [] },
      { events: [mockEvent({ kind: "dm" })] },
      { events: [mockEvent({ route_id: undefined })] },
      { events: [mockEvent(), mockEvent({ route_id: "12345678-1234-4234-1234-123456789abc" })] },
      { events: [mockEvent({ extra: "x" })] },
      { events: [mockEvent({ post_id: "abc" })] },
      { events: Array.from({ length: 21 }, () => mockEvent()) },
      { events: [mockEvent()], account_id: "x" },
    ]) {
      await expectProblem(await postMock(payload, { deps: relay.deps }), 422);
    }
    expect(relay.sent).toEqual([]);
  });
});

describe("forwarding to the relay API", () => {
  it("sends normalized events to /v1/notifications at RELAY_URL using RELAY_TOKEN", async () => {
    const relay = fakeRelay();
    const event = mockEvent({
      route_id: "12345678-1234-4234-8234-123456789ABC",
      created_at: "2026-11-04T09:00:00+09:00",
    });
    vi.useFakeTimers({ now: new Date("2026-11-04T00:10:00.000Z"), toFake: ["Date"] });

    const response = await postMock({ events: [event] }, { deps: relay.deps });

    vi.useRealTimers();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ counts: { accepted: 1 } });
    expect(relay.sent).toEqual([
      {
        url: "https://relay.test/v1/notifications",
        authorization: `Bearer ${testEnv().RELAY_TOKEN}`,
        redirect: "manual",
        body: {
          event_id: `mock:${event.id}`,
          route_id: "12345678-1234-4234-8234-123456789abc",
          type: "mention",
          post_id: "1234567890123456789",
          occurred_at: "2026-11-04T00:00:00.000Z",
        },
      },
    ]);
  });

  it("counts accepted, duplicate, permanent failure, and unauthorized relay outcomes", async () => {
    const relay = fakeRelay([
      Response.json({ status: "accepted" }, { status: 202 }),
      Response.json({ status: "duplicate" }, { status: 202 }),
      new Response(null, { status: 422 }),
      new Response(null, { status: 401 }),
    ]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await postMock(
      { events: [mockEvent(), mockEvent(), mockEvent(), mockEvent()] },
      { deps: relay.deps },
    );

    expect(await response.json()).toEqual({
      counts: { accepted: 1, duplicate: 1, rejected: 1, unauthorized: 1 },
    });
    // Report invalid credentials at error level without exposing secrets.
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain("unauthorized");
    expect(logged).not.toContain(testEnv().RELAY_TOKEN);
    expect(logged).not.toContain(testEnv().MOCK_WEBHOOK_SECRET);
    errors.mockRestore();
  });

  it("waits and retries after a 409 or 429 with a short Retry-After", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 409, headers: { "Retry-After": "1" } }),
      new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
    ]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(await response.json()).toEqual({ counts: { accepted: 1 } });
    expect(relay.sleeps).toEqual([1000, 2000]);
    expect(relay.sent).toHaveLength(3);
  });

  it("returns 503 and a long Retry-After to the webhook sender without waiting", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 503, headers: { "Retry-After": "60" } }),
    ]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(response.headers.get("Retry-After")).toBe("60");
    await expectProblem(response, 503);
    expect(relay.sleeps).toEqual([]);
  });

  it.each([200, 204, 501, 520])(
    "asks the sender to retry with 503 after unexpected relay status %s",
    async (status) => {
      const relay = fakeRelay([new Response(null, { status })]);
      const response = await postMock({ events: [mockEvent(), mockEvent()] }, { deps: relay.deps });
      await expectProblem(response, 503);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(relay.sent).toHaveLength(1);
      expect(relay.sleeps).toEqual([]);
    },
  );

  it("returns 503 after exhausting network retries", async () => {
    const relay = fakeRelay([new Error("down"), new Error("down"), new Error("down")]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    await expectProblem(response, 503);
    expect(relay.sent).toHaveLength(3);
    expect(relay.sleeps).toEqual([1000, 1000]);
  });

  it("counts and skips events over a day old, future events, and type/post_id mismatches", async () => {
    const relay = fakeRelay();
    const now = Date.now();

    const response = await postMock(
      {
        events: [
          mockEvent({ created_at: new Date(now - 25 * 60 * 60 * 1000).toISOString() }),
          mockEvent({ created_at: new Date(now + 10 * 60 * 1000).toISOString() }),
          mockEvent({ kind: "follow" }),
          mockEvent({ post_id: undefined }),
          mockEvent({ kind: "follow", post_id: undefined }),
        ],
      },
      { deps: relay.deps },
    );

    expect(await response.json()).toEqual({ counts: { dropped: 4, accepted: 1 } });
    expect(relay.sent.map((item) => (item.body as { type: string }).type)).toEqual(["follow"]);
  });
});

describe("configuration", () => {
  it("returns 500 for invalid RELAY_URL, RELAY_TOKEN, or MOCK_WEBHOOK_SECRET and logs only setting names", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [overrides, setting] of [
      [{ RELAY_URL: "http://relay.test" }, "RELAY_URL"],
      [{ RELAY_URL: "https://relay.test/other" }, "RELAY_URL"],
      [{ RELAY_URL: "https://user:pass@relay.test" }, "RELAY_URL"],
      [{ RELAY_URL: "https://relay.test/?next=x" }, "RELAY_URL"],
      [{ RELAY_URL: "not a url" }, "RELAY_URL"],
      [{ RELAY_TOKEN: "tss_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, "RELAY_TOKEN"],
      [{ MOCK_WEBHOOK_SECRET: "short" }, "MOCK_WEBHOOK_SECRET"],
    ] as const) {
      const relay = fakeRelay();
      errors.mockClear();

      await expectProblem(
        await postMock({ events: [mockEvent()] }, { env: testEnv(overrides), deps: relay.deps }),
        500,
      );

      const logged = JSON.stringify(errors.mock.calls);
      expect(logged).toContain(setting);
      for (const value of Object.values(overrides)) expect(logged).not.toContain(value);
      expect(relay.sent).toEqual([]);
    }
    errors.mockRestore();
  });
});

describe("stopping delivery", () => {
  it("stops on 429 and preserves a long Retry-After value from the relay", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 429, headers: { "Retry-After": "86400" } }),
    ]);

    const response = await postMock(
      { events: [mockEvent(), mockEvent(), mockEvent()] },
      { deps: relay.deps },
    );

    expect(response.headers.get("Retry-After")).toBe("86400");
    await expectProblem(response, 503);
    expect(relay.sent).toHaveLength(1);
  });

  it("returns 503 immediately with the relay's 30-second Retry-After for a 409", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 409, headers: { "Retry-After": "30" } }),
    ]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(response.headers.get("Retry-After")).toBe("30");
    await expectProblem(response, 503);
    expect(relay.sleeps).toEqual([]);
  });

  it("retries immediately when Retry-After is zero and returns a one-second delay if retries fail", async () => {
    const zero = () => new Response(null, { status: 503, headers: { "Retry-After": "0" } });
    const relay = fakeRelay([zero(), zero(), zero()]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(response.headers.get("Retry-After")).toBe("1");
    expect(relay.sleeps).toEqual([0, 0]);
  });

  it("stops and logs an error for rejected credentials (401, 403) or incorrect destinations (redirects, 404, 405)", async () => {
    for (const [status, kind] of [
      [401, "unauthorized"],
      [403, "unauthorized"],
      [302, "misdirected"],
      [308, "misdirected"],
      [404, "misdirected"],
      [405, "misdirected"],
    ] as const) {
      const relay = fakeRelay([
        new Response(null, { status, headers: { Location: "https://elsewhere.test/" } }),
      ]);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await postMock(
        { events: [mockEvent(), mockEvent(), mockEvent()] },
        { deps: relay.deps },
      );

      expect(await response.json(), String(status)).toEqual({ counts: { [kind]: 1, not_sent: 2 } });
      expect(relay.sent).toHaveLength(1);
      expect(JSON.stringify(errors.mock.calls)).toContain(kind);
      errors.mockRestore();
    }
  });

  it("limits each request to 45 subrequests and returns 503 for remaining events", async () => {
    // Each event requires two failed connections before success, totaling 60 attempts for 20
    // events.
    const relay = fakeRelay([]);
    let calls = 0;
    const deps = {
      ...relay.deps,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        if (calls % 3 !== 0) throw new Error("down");
        return relay.deps.fetch(input, init);
      }) as typeof fetch,
    };

    const response = await postMock(
      { events: Array.from({ length: 20 }, () => mockEvent()) },
      { deps },
    );

    await expectProblem(response, 503);
    expect(calls).toBe(45);
  });

  it("caps Retry-After at one day", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 503, headers: { "Retry-After": "999999" } }),
    ]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(response.headers.get("Retry-After")).toBe("86400");
  });

  it("retries 502 and 504 responses with a short Retry-After", async () => {
    const relay = fakeRelay([
      new Response(null, { status: 502, headers: { "Retry-After": "1" } }),
      new Response(null, { status: 504, headers: { "Retry-After": "1" } }),
    ]);

    const response = await postMock({ events: [mockEvent()] }, { deps: relay.deps });

    expect(await response.json()).toEqual({ counts: { accepted: 1 } });
  });
});

describe("mock webhook boundaries", () => {
  it("accepts signature timestamps up to exactly five minutes away and rejects larger differences", async () => {
    const body = JSON.stringify({ events: [mockEvent()] });
    const now = Math.floor(Date.now() / 1000);
    vi.useFakeTimers({ now: now * 1000, toFake: ["Date"] });

    const edge = await postMock(undefined, {
      rawBody: body,
      headers: await signedHeaders(body, { timestamp: now - 300 }),
    });
    const outside = await postMock(undefined, {
      rawBody: body,
      headers: await signedHeaders(body, { timestamp: now - 301 }),
    });

    vi.useRealTimers();
    expect(edge.status).toBe(200);
    expect(outside.status).toBe(401);
  });

  it("forwards repeated requests within five minutes with the same event_id for relay deduplication", async () => {
    const relay = fakeRelay([
      Response.json({ status: "accepted" }, { status: 202 }),
      Response.json({ status: "duplicate" }, { status: 202 }),
    ]);
    const body = JSON.stringify({ events: [mockEvent()] });
    const headers = await signedHeaders(body);

    await postMock(undefined, { rawBody: body, headers, deps: relay.deps });
    const again = await postMock(undefined, { rawBody: body, headers, deps: relay.deps });

    expect(await again.json()).toEqual({ counts: { duplicate: 1 } });
    const eventIds = relay.sent.map((item) => (item.body as { event_id: string }).event_id);
    expect(eventIds).toHaveLength(2);
    expect(new Set(eventIds).size).toBe(1);
  });

  it("returns 400 for invalid UTF-8", async () => {
    const body = new Uint8Array([0x7b, 0xff, 0x7d]);

    await expectProblem(
      await postMock(undefined, { rawBody: body, headers: await signedHeaders(body) }),
      400,
    );
  });

  it("returns 413 for oversized streamed bodies without Content-Length", async () => {
    const chunk = new Uint8Array(4096).fill(0x20);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 5; index++) controller.enqueue(chunk);
        controller.close();
      },
    });

    const response = await handle(
      new Request("https://worker.test/webhooks/mock", {
        method: "POST",
        headers: await signedHeaders(""),
        body: stream,
      }),
      testEnv(),
      fakeRelay().deps,
    );

    await expectProblem(response, 413);
  });

  it("returns 401 without logging configuration errors for unsigned requests even with invalid relay settings", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await postMock(undefined, {
      rawBody: JSON.stringify({ events: [mockEvent()] }),
      headers: { "Content-Type": "application/json" },
      env: testEnv({ RELAY_URL: "http://relay.test" }),
    });

    await expectProblem(response, 401);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("keeps event contents out of delivery logs", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const event = mockEvent({ post_id: "9876543210987654321" });

    await postMock({ events: [event] });

    const logged = JSON.stringify(logs.mock.calls);
    expect(logged).toContain("relayed");
    expect(logged).not.toContain(event.id);
    expect(logged).not.toContain("9876543210987654321");
    logs.mockRestore();
  });
});
