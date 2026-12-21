import { afterEach, describe, expect, it, vi } from "vitest";
import { handle, MAX_BODY_BYTES } from "../src/app";
import { xRelayTargets } from "../src/config";
import { handleXQueue, XJobSchema } from "../src/x-queue";
import { fakeRelay, testEnv } from "./helpers";

const recipient = "1111111111111111111";
const secret = "test-x-oauth2-client-secret-0123456789abcdef";
const canary = "private-content-canary-do-not-log";
const env = () => testEnv({ ENABLE_X_ACTIVITY: "true" });
function event(type = "post.mention.create", now = Date.now()) {
  return {
    data: {
      event_uuid: "synthetic-delivery",
      event_type: type,
      created_at: new Date(now).toISOString(),
      filter: { user_id: recipient },
      payload: {
        id: "2222222222222222222",
        author_id: "3333333333333333333",
        text: canary,
        entities: { mentions: [{ id: recipient }] },
        in_reply_to_user_id: recipient,
      },
      includes: { private: canary },
    },
  };
}
async function mac(body: string | Uint8Array, keyValue = secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyValue),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return `sha256=${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes))))}`;
}
async function post(
  payload: unknown,
  options: {
    raw?: string | Uint8Array;
    headers?: Record<string, string>;
    environment?: Env;
    relay?: ReturnType<typeof fakeRelay>;
  } = {},
) {
  const body = options.raw ?? JSON.stringify(payload);
  return handle(
    new Request("https://worker.test/webhooks/x", {
      method: "POST",
      body,
      headers: options.headers ?? { "X-Twitter-Webhooks-Signature-OAuth2": await mac(body) },
    }),
    options.environment ?? env(),
    (options.relay ?? fakeRelay()).deps,
  );
}
afterEach(() => vi.restoreAllMocks());

describe("XAA CRC and endpoints", () => {
  it("returns 404 for all methods when disabled and 405 for unsupported methods when enabled", async () => {
    for (const value of ["false", "", "TRUE", "1"]) {
      for (const method of ["GET", "POST", "PUT"])
        expect(
          (
            await handle(
              new Request("https://worker.test/webhooks/x", { method }),
              testEnv({ ENABLE_X_ACTIVITY: value }),
              fakeRelay().deps,
            )
          ).status,
        ).toBe(404);
    }
    const response = await handle(
      new Request("https://worker.test/webhooks/x", { method: "DELETE" }),
      env(),
      fakeRelay().deps,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, POST");
  });
  it("returns the HMAC of the URL-decoded CRC challenge without caching", async () => {
    const relay = fakeRelay();
    const response = await handle(
      new Request("https://worker.test/webhooks/x?crc_token=a%2Bb%2Fc_-%3D9"),
      env(),
      relay.deps,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ response_token: await mac("a+b/c_-=9") });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(relay.sent).toEqual([]);
  });
  it("prevents forged POST signatures by refusing to sign JSON bodies as CRC challenges", async () => {
    const payload = event();
    const body = JSON.stringify(payload);
    expect(body.length).toBeLessThan(1024);
    const relay = fakeRelay();
    const response = await handle(
      new Request(`https://worker.test/webhooks/x?crc_token=${encodeURIComponent(body)}`),
      env(),
      relay.deps,
    );
    expect(response.status).toBe(400);
    expect(relay.queued).toEqual([]);
    for (const token of ["{", "}", '"', "a:b", "a,b", "a b", "a\n", "a\u0000"]) {
      expect(
        (
          await handle(
            new Request(`https://worker.test/webhooks/x?crc_token=${encodeURIComponent(token)}`),
            env(),
            relay.deps,
          )
        ).status,
      ).toBe(400);
    }
    const accepted = await handle(
      new Request("https://worker.test/webhooks/x?crc_token=syntheticChallenge_123"),
      env(),
      relay.deps,
    );
    const proof = await accepted.json<{ response_token: string }>();
    expect(
      (
        await post(payload, {
          headers: { "X-Twitter-Webhooks-Signature-OAuth2": proof.response_token },
          relay,
        })
      ).status,
    ).toBe(401);
    expect(relay.queued).toEqual([]);
  });
  it.each(["", "?crc_token=", "?crc_token=a&crc_token=b", `?crc_token=${"a".repeat(1025)}`])(
    "rejects invalid CRC %s",
    async (query) => {
      expect(
        (
          await handle(
            new Request(`https://worker.test/webhooks/x${query}`),
            env(),
            fakeRelay().deps,
          )
        ).status,
      ).toBe(400);
    },
  );
});
describe("XAA signatures and request bodies", () => {
  it("rejects unsigned or altered requests, wrong keys, OAuth 1.0 alone, and legacy fallback on invalid OAuth 2.0", async () => {
    const body = JSON.stringify(event());
    const valid = await mac(body);
    const relay = fakeRelay();
    for (const headers of [
      {},
      {
        "X-Twitter-Webhooks-Signature-OAuth2": await mac(
          body,
          "another-secret-another-secret-123456",
        ),
      },
      { "X-Twitter-Webhooks-Signature-OAuth2": await mac(`${body} `) },
      { "X-Twitter-Webhooks-Signature": valid },
      { "X-Twitter-Webhooks-Signature-OAuth2": "invalid", "X-Twitter-Webhooks-Signature": valid },
      { "X-Twitter-Webhooks-Signature-OAuth2": valid.replace(/=$/, "") },
    ]) {
      expect((await post(undefined, { raw: body, headers, relay })).status).toBe(401);
    }
    expect(relay.sent).toEqual([]);
  });
  it("verifies raw UTF-8 bytes without reserializing JSON", async () => {
    const raw = JSON.stringify(event(), null, 2).replace(canary, "A caf\u00e9 \u2615");
    expect((await post(undefined, { raw })).status).toBe(200);
    expect(
      (
        await post(undefined, {
          raw,
          headers: {
            "X-Twitter-Webhooks-Signature-OAuth2": await mac(JSON.stringify(JSON.parse(raw))),
          },
        })
      ).status,
    ).toBe(401);
  });
  it("checks signatures before parsing JSON and rejects oversized bodies, malformed UTF-8, and invalid JSON", async () => {
    expect((await post(undefined, { raw: "{", headers: {} })).status).toBe(401);
    expect((await post(undefined, { raw: "{" })).status).toBe(400);
    expect((await post(undefined, { raw: new Uint8Array([0xff]) })).status).toBe(400);
    expect((await post(undefined, { raw: "x".repeat(MAX_BODY_BYTES + 1) })).status).toBe(413);
    const response = await post({ data: { event_type: "post.mention.create" } });
    expect(response.status).toBe(422);
  });
  it("logs only known validation fields on signed 422s and skips unsigned inputs", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const reply = event("post.reply.create");
    const invalidReply = {
      data: { ...reply.data, payload: { ...reply.data.payload, in_reply_to_user_id: canary } },
    };
    const invalidMention = event();
    invalidMention.data.payload.entities.mentions = [{ id: recipient }, { id: canary }];
    const unknownEnvelope = { [canary]: reply.data, job_id: canary };
    const arrayEnvelope = { data: [reply.data] };

    for (const input of [invalidReply, invalidMention, unknownEnvelope, arrayEnvelope]) {
      const relay = fakeRelay();
      expect((await post(input, { headers: {}, relay })).status).toBe(401);
      expect((await post(input, { relay })).status).toBe(422);
      expect(relay.queued).toEqual([]);
    }
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {
        event: "x_webhook_validation_rejected",
        stage: "reply",
        fields: ["data.payload.in_reply_to_user_id"],
      },
      {
        event: "x_webhook_validation_rejected",
        stage: "mention",
        fields: ["data.payload.entities.mentions.*.id"],
      },
      {
        event: "x_webhook_validation_rejected",
        stage: "envelope",
        fields: ["data"],
        shape: { root: "object", data: "missing", markers: ["job_id"] },
      },
      {
        event: "x_webhook_validation_rejected",
        stage: "envelope",
        fields: ["data"],
        shape: { root: "object", data: "array", markers: [] },
      },
    ]);
  });
  it("accepts signed replay completion notices without delivery and rejects unknown formats", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const relay = fakeRelay();
    const status = { webhook_id: canary, job_id: canary, job_state_description: canary };
    const completion = { replay_job_status: { ...status, job_state: "Complete" } };
    expect((await post(completion, { headers: {}, relay })).status).toBe(401);
    expect((await post(completion, { relay })).status).toBe(200);
    expect(
      (await post({ replay_job_status: { ...status, job_state: "Incomplete" } }, { relay })).status,
    ).toBe(200);
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { event: "x_webhook_replay_status", state: "Complete" },
      { event: "x_webhook_replay_status", state: "Incomplete" },
    ]);
    for (const input of [
      { replay_job_status: { ...status, job_state: "unknown" } },
      { replay_job_status: { job_state: "Complete" } },
      { ...completion, data: { event_type: "post.reply.create" } },
    ]) {
      expect((await post(input, { relay })).status).toBe(422);
    }
    expect(relay.queued).toEqual([]);
    expect(relay.sent).toEqual([]);
  });
  it("keeps bodies and credentials out of logs on configuration errors, success, and rejection", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const infos = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(
      (
        await post(event(), {
          environment: testEnv({ ENABLE_X_ACTIVITY: "true", X_OAUTH2_CLIENT_SECRET: "short" }),
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await post(event(), {
          environment: testEnv({ ENABLE_X_ACTIVITY: "true", X_USER_ID: canary }),
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await post(event(), {
          environment: testEnv({ ENABLE_X_ACTIVITY: "true", RELAY_URL: canary }),
        })
      ).status,
    ).toBe(500);
    expect((await post(event())).status).toBe(200);
    const logged = JSON.stringify([errors.mock.calls, logs.mock.calls, infos.mock.calls]);
    for (const value of [canary, secret, recipient, env().RELAY_TOKEN, "2222222222222222222"])
      expect(logged).not.toContain(value);
  });
});
describe("notification previews", () => {
  const author = { id: "3333333333333333333", username: "example", protected: false };
  const lookup =
    "https://api.x.com/2/users/3333333333333333333?user.fields=profile_image_url%2Cwithheld";
  const bearer = "synthetic-preview-bearer";

  it.each([
    [
      "includes the public account's display name and avatar",
      {
        name: "Example Name",
        profile_image_url: "https://pbs.twimg.com/profile_images/1/e_normal.jpg",
      },
      {
        author_name: "Example Name",
        author_image: "https://pbs.twimg.com/profile_images/1/e_normal.jpg",
      },
    ],
    [
      "strips control characters before collapsing whitespace in display names",
      { name: "Example \u202E Name" },
      { author_name: "Example Name" },
    ],
    [
      "omits invalid display names and avatars",
      { name: "N".repeat(101), profile_image_url: "https://example.com/profile_images/1/e.jpg" },
      {},
    ],
  ])("mention preview %s", async (_name, profile, expected) => {
    const relay = fakeRelay();
    const payload = event();
    payload.data.includes = Object.assign(payload.data.includes, {
      users: [{ ...author, ...profile }],
    });
    await post(payload, {
      relay,
      environment: testEnv({ ENABLE_X_ACTIVITY: "true", ENABLE_X_NOTIFICATION_PREVIEW: "true" }),
    });
    const preview = XJobSchema.parse(relay.queued[0]).event.preview;
    expect(preview).toEqual({ author: "example", excerpt: canary, ...expected });
  });

  it("forwards the profile of the person who liked the post instead of the recipient's", async () => {
    const relay = fakeRelay();
    const liker = { id: "5555555555555555555", username: "liker", protected: false };
    const image = "https://pbs.twimg.com/profile_images/2/liker_normal.jpg";
    const input = {
      data: {
        ...event().data,
        event_type: "like.create",
        payload: {
          id: "6666666666666666666",
          liked_tweet_id: "7777777777777777777",
          liked_tweet_author_id: recipient,
          liking_user_id: liker.id,
        },
        includes: {
          users: [
            { id: recipient, username: "recipient", name: "Recipient", protected: false },
            { ...liker, name: "Liker Name", profile_image_url: image },
          ],
          tweets: [
            {
              id: "7777777777777777777",
              author_id: recipient,
              text: "Original post",
              possibly_sensitive: false,
            },
          ],
        },
      },
    };
    const environment = testEnv({
      ENABLE_X_ACTIVITY: "true",
      ENABLE_X_NOTIFICATION_PREVIEW: "true",
      X_NOTIFICATION_TYPES: "like",
    });
    expect((await post(input, { relay, environment })).status).toBe(200);
    const job = XJobSchema.parse(relay.queued[0]);
    await handleXQueue(
      [{ body: job, attempts: 1, ack: vi.fn(), retry: vi.fn() }],
      environment,
      relay.deps,
    );
    expect(relay.sent[0]?.body).toMatchObject({
      preview: {
        author: "liker",
        excerpt: "Original post",
        author_name: "Liker Name",
        author_image: image,
      },
    });
    const sent = JSON.stringify(relay.sent[0]?.body);
    for (const value of ["Recipient", recipient, liker.id]) expect(sent).not.toContain(value);
  });

  it("omits display names and avatars for accounts withheld in specific countries", async () => {
    const relay = fakeRelay();
    const payload = event();
    payload.data.includes = Object.assign(payload.data.includes, {
      users: [
        {
          ...author,
          name: "Withheld Name",
          profile_image_url: "https://pbs.twimg.com/profile_images/1/w_normal.jpg",
          withheld: { country_codes: ["DE"] },
        },
      ],
    });
    await post(payload, {
      relay,
      environment: testEnv({ ENABLE_X_ACTIVITY: "true", ENABLE_X_NOTIFICATION_PREVIEW: "true" }),
    });
    expect(XJobSchema.parse(relay.queued[0]).event.preview).toEqual({
      author: "example",
      excerpt: canary,
    });
  });

  it("omits the display name and avatar if any record for the same user indicates withholding", async () => {
    const relay = fakeRelay();
    const payload = event();
    payload.data.includes = Object.assign(payload.data.includes, {
      users: [
        {
          ...author,
          name: "First Name",
          profile_image_url: "https://pbs.twimg.com/profile_images/1/f_normal.jpg",
        },
        { ...author, withheld: { country_codes: ["DE"] } },
      ],
    });
    await post(payload, {
      relay,
      environment: testEnv({ ENABLE_X_ACTIVITY: "true", ENABLE_X_NOTIFICATION_PREVIEW: "true" }),
    });
    expect(XJobSchema.parse(relay.queued[0]).event.preview).toEqual({
      author: "example",
      excerpt: canary,
    });
  });

  it.each(["post.mention.create", "post.reply.create"])(
    "forwards the protected author's username and text when present in %s",
    async (type) => {
      const relay = fakeRelay();
      const payload = event(type);
      Object.assign(payload.data.payload, {
        possibly_sensitive: true,
        scopes: { followers: true },
        withheld: { country_codes: ["DE"] },
      });
      payload.data.includes = Object.assign(payload.data.includes, {
        users: [{ ...author, protected: true }],
      });
      const environment = { ...env(), ENABLE_X_NOTIFICATION_PREVIEW: "true" };
      expect((await post(payload, { relay, environment })).status).toBe(200);
      await handleXQueue(
        [{ body: relay.queued[0], attempts: 1, ack: vi.fn(), retry: vi.fn() }],
        environment,
        relay.deps,
      );
      expect(relay.sent[0]?.body).toMatchObject({
        preview: { author: "example", excerpt: canary },
      });
    },
  );

  it("includes the author's display name and avatar from the lookup", async () => {
    const relay = fakeRelay();
    const payload = event();
    const image = "https://pbs.twimg.com/profile_images/1/e_normal.jpg";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json({ data: { ...author, name: "Looked Up", profile_image_url: image } }),
      );
    await post(payload, {
      relay: { ...relay, deps: { ...relay.deps, fetch } },
      environment: testEnv({
        ENABLE_X_ACTIVITY: "true",
        ENABLE_X_NOTIFICATION_PREVIEW: "true",
        X_PREVIEW_BEARER_TOKEN: bearer,
      }),
    });
    expect(fetch).toHaveBeenCalledWith(new URL(lookup), expect.anything());
    expect(XJobSchema.parse(relay.queued[0]).event.preview).toEqual({
      author: "example",
      excerpt: canary,
      author_name: "Looked Up",
      author_image: image,
    });
  });

  it("previews the mention's author and a short excerpt without substituting the recipient or referenced post", async () => {
    const relay = fakeRelay();
    const payload = event();
    payload.data.payload.text = `Hi\n\u202E${"\u754C".repeat(276)}👩🏽‍💻end`;
    payload.data.includes = Object.assign(payload.data.includes, {
      users: [{ id: recipient, username: "recipient", protected: false }, author],
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(
      (
        await post(payload, {
          relay,
          environment: testEnv({
            ENABLE_X_ACTIVITY: "true",
            ENABLE_X_NOTIFICATION_PREVIEW: "true",
          }),
        })
      ).status,
    ).toBe(200);
    await handleXQueue(
      [
        {
          body: relay.queued[0],
          attempts: 1,
          ack: vi.fn(),
          retry: vi.fn(),
        },
      ],
      env(),
      relay.deps,
    );
    expect(relay.sent).toHaveLength(1);
    expect(relay.sent[0]?.body).toMatchObject({
      preview: { author: "example", excerpt: `Hi ${"\u754C".repeat(276)}…` },
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain("Hi");
  });

  it.each(["found", "mismatched", "protected", "unavailable", "redirect", "disabled"])(
    "delivers the reply when its author expansion is missing and lookup yields %s",
    async (result) => {
      const relay = fakeRelay();
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const environment = {
        ...env(),
        ENABLE_X_NOTIFICATION_PREVIEW: result === "disabled" ? "false" : "true",
        X_PREVIEW_BEARER_TOKEN: bearer,
      };
      const fetch = vi.fn(relay.deps.fetch).mockImplementation(async (url, init) => {
        if (String(url) !== lookup) return relay.deps.fetch(url, init);
        // Verify that workerd accepts these options even when the test replaces fetch.
        new Request(url, init);
        if (result === "unavailable") return new Response(null, { status: 429 });
        if (result === "redirect") return Response.redirect("https://other.example/");
        return Response.json({
          data: {
            ...author,
            id: result === "mismatched" ? recipient : author.id,
            protected: result === "protected",
          },
        });
      });
      const deps = { ...relay.deps, fetch };
      const request = JSON.stringify(event("post.reply.create"));
      const response = await handle(
        new Request("https://worker.test/webhooks/x", {
          method: "POST",
          body: request,
          headers: { "X-Twitter-Webhooks-Signature-OAuth2": await mac(request) },
        }),
        environment,
        deps,
      );
      expect(response.status).toBe(200);
      if (result === "disabled") {
        expect(fetch).not.toHaveBeenCalled();
      } else {
        expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(lookup), {
          headers: { Authorization: `Bearer ${bearer}` },
          redirect: "manual",
          signal: expect.any(AbortSignal),
        });
      }
      const job = XJobSchema.parse(relay.queued[0]);
      expect(job.event.preview).toEqual(
        result === "found" || result === "protected"
          ? { author: "example", excerpt: canary }
          : undefined,
      );
      expect(JSON.stringify(job)).not.toContain(bearer);
      const observations = info.mock.calls
        .map(([fields]) => fields)
        .filter((fields) => fields.event === "x_preview_lookup");
      const outcomes: Record<string, string> = {
        found: "found",
        mismatched: "invalid_response",
        protected: "found",
        unavailable: "http_error",
        redirect: "http_error",
      };
      expect(observations).toEqual(
        result === "disabled"
          ? []
          : [
              {
                event: "x_preview_lookup",
                outcome: outcomes[result],
                status: result === "unavailable" ? 429 : result === "redirect" ? 302 : 200,
              },
            ],
      );
    },
  );
});

describe("normalization and retries for allowed events", () => {
  it.each([
    ["post.mention.create", "mention"],
    ["post.reply.create", "reply"],
  ])("forwards %s as a generic notification when the author is unknown", async (kind, type) => {
    const relay = fakeRelay();
    const payload = event(kind);
    expect((await post(payload, { relay })).status).toBe(200);
    expect(relay.sent).toHaveLength(0);
    expect(relay.queued).toHaveLength(1);
    const job = XJobSchema.parse(relay.queued[0]);
    expect(job.event).toEqual({
      event_id: expect.stringMatching(/^x2_[A-Za-z0-9_-]{43}$/),
      type,
      post_id: "2222222222222222222",
      occurred_at: payload.data.created_at,
    });
    expect(JSON.stringify(relay.queued)).not.toContain(recipient);
    expect(JSON.stringify(relay.queued)).not.toContain(canary);
  });
  it("skips events from self, for other users, with mismatched recipients, or outside the allowlist", async () => {
    const other = event();
    other.data.filter.user_id = "999";
    const self = event();
    self.data.payload.author_id = recipient;
    const mention = event();
    mention.data.payload.entities.mentions = [{ id: "999" }];
    const reply = event("post.reply.create");
    reply.data.payload.in_reply_to_user_id = "999";
    const relay = fakeRelay();
    for (const payload of [other, self, mention, reply, event("future.event")]) {
      const response = await post(payload, { relay });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ counts: { dropped: 1 } });
    }
    expect(relay.sent).toEqual([]);
  });
  it("enforces clock skew boundaries even for signed events in the past or future", async () => {
    const now = Date.now();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const relay = fakeRelay();
    try {
      for (const offset of [-86400000, 300000])
        expect((await post(event("post.mention.create", now + offset), { relay })).status).toBe(
          200,
        );
      for (const offset of [-86400001, 300001])
        expect(
          await (await post(event("post.mention.create", now + offset), { relay })).json(),
        ).toEqual({ counts: { dropped: 1 } });
      expect(relay.queued).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("deduplicates retries under the same relay ID even when the delivery ID changes", async () => {
    const relay = fakeRelay([
      Response.json({ status: "accepted" }, { status: 202 }),
      Response.json({ status: "duplicate" }, { status: 202 }),
    ]);
    const payload = event();
    await post(payload, { relay });
    payload.data.event_uuid = "another-delivery";
    const response = await post(payload, { relay });
    expect(await response.json()).toEqual({ counts: { queued: 1 } });
    const messages = relay.queued.map((body) => ({
      body,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }));
    await handleXQueue(messages, env(), relay.deps);
    expect(relay.sent[0]?.body).toEqual(relay.sent[1]?.body);
    expect(messages.every((message) => message.ack.mock.calls.length === 1)).toBe(true);
  });
  it.each([
    ["post.mention.create", "post.reply.create"],
    ["post.reply.create", "post.mention.create"],
  ])(
    "coalesces %s followed by %s into one notification with the same ID",
    async (first, second) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const relay = fakeRelay();
      for (const kind of [first, second, first])
        expect((await post(event(kind), { relay })).status).toBe(200);
      const jobs = relay.queued.map((value) => XJobSchema.parse(value));
      expect(jobs[0]?.event.post_id).toBe(jobs[1]?.event.post_id);
      expect(jobs[0]?.event.event_id).toBe(jobs[1]?.event.event_id);
      expect(jobs[0]?.event.event_id).toBe(jobs[2]?.event.event_id);
      expect(info.mock.calls.map(([entry]) => entry)).toEqual(
        [first, second, first].map((kind) =>
          expect.objectContaining({
            stage: "enqueued",
            mention_count: Number(kind === "post.mention.create"),
            reply_count: Number(kind === "post.reply.create"),
          }),
        ),
      );
      const logged = JSON.stringify(info.mock.calls);
      for (const input of jobs) {
        expect(logged).not.toContain(input.event.event_id);
        expect(logged).not.toContain(input.event.post_id);
        expect(logged).not.toContain(input.relay_binding);
      }
      const consumer = fakeRelay([
        Response.json({ status: "accepted" }, { status: 202 }),
        Response.json({ status: "duplicate" }, { status: 202 }),
        Response.json({ status: "duplicate" }, { status: 202 }),
      ]);
      const messages = jobs.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
      await handleXQueue(messages, env(), consumer.deps);
      expect(consumer.sent.map((sent) => XJobSchema.shape.event.parse(sent.body).event_id)).toEqual(
        jobs.map((input) => input.event.event_id),
      );
      expect(
        messages.every(
          (message) => message.ack.mock.calls.length === 1 && message.retry.mock.calls.length === 0,
        ),
      ).toBe(true);
      expect(
        info.mock.calls
          .map(([entry]) => entry)
          .filter((entry) => entry.stage === "delivery")
          .map((entry) => entry.outcome),
      ).toEqual(["accepted", "duplicate", "duplicate"]);
    },
  );
  it("returns 503 after an eight-second enqueue timeout and preserves the ID if enqueue completes later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const relay = fakeRelay();
    const entered = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    relay.deps.enqueueX = async (body) => {
      relay.queued.push(body);
      entered.resolve();
      await save.promise;
    };
    try {
      const pending = post(event(), { relay });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(8000);
      expect((await pending).status).toBe(503);
      expect(relay.sent).toEqual([]);
      expect(relay.queued).toHaveLength(1);
    } finally {
      save.resolve();
      vi.useRealTimers();
    }
  });
  it("returns 503 when enqueue fails", async () => {
    const relay = fakeRelay();
    relay.deps.enqueueX = async () => {
      throw new Error(canary);
    };
    const response = await post(event(), { relay });
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(relay.sent).toEqual([]);
  });
  it.each(["", "0", "01", "abc", "1".repeat(20)])("skips invalid post ID %s", async (id) => {
    const payload = event();
    payload.data.payload.id = id;
    const relay = fakeRelay();
    expect((await post(payload, { relay })).status).toBe(422);
    expect(relay.sent).toEqual([]);
  });
});

describe("follow notification previews", () => {
  const actor = "3333333333333333333";
  const image = "https://pbs.twimg.com/profile_images/1/example_normal.jpg";
  const follower = { id: actor, username: "ExampleUser", protected: true };
  const profile = { ...follower, name: "Display Name", profile_image_url: image };
  const handle = { follower_username: follower.username };
  const full = { ...handle, follower_name: profile.name, follower_image: image };
  const withheld = { country_codes: ["DE"] };

  async function deliver(source: unknown, users: unknown, enabled = true) {
    const relay = fakeRelay();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const environment = testEnv({
      ENABLE_X_ACTIVITY: "true",
      X_NOTIFICATION_TYPES: "follow",
      ENABLE_X_NOTIFICATION_PREVIEW: String(enabled),
      X_PREVIEW_BEARER_TOKEN: "synthetic-preview-bearer",
    });
    const data = {
      ...event("follow.follow").data,
      payload: {
        source: { data: source },
        target: { data: { id: recipient, username: "Recipient", name: canary } },
      },
      includes: { users },
    };
    const response = await post(
      { data },
      { relay: { ...relay, deps: { ...relay.deps, fetch } }, environment },
    );
    expect(await response.json()).toEqual({ counts: { queued: 1 } });
    expect(fetch).not.toHaveBeenCalled();
    const job = XJobSchema.parse(relay.queued[0]);
    await handleXQueue(
      [{ body: job, attempts: 1, ack: vi.fn(), retry: vi.fn() }],
      environment,
      relay.deps,
    );
    expect(relay.sent[0]?.body).toEqual(job.event);
    for (const value of [canary, recipient, actor])
      expect(JSON.stringify(job)).not.toContain(value);
    for (const value of [actor, profile.name, follower.username, image])
      expect(JSON.stringify(info.mock.calls)).not.toContain(value);
    const { event_id, type, occurred_at, ...fields } = job.event;
    expect(type).toBe("follow");
    expect(occurred_at).toBe(data.created_at);
    return { event_id, fields };
  }

  it("shows protected followers and keeps only the username with the same event ID when previews are off", async () => {
    const enabled = await deliver({ ...profile, name: "  Display\n\u202E Name " }, []);
    expect(enabled.fields).toEqual({ ...full, follower_name: "Display Name" });
    expect(await deliver(profile, [], false)).toEqual({
      event_id: enabled.event_id,
      fields: handle,
    });
  });

  it("prefers follower fields and fills gaps only from expansions matching ID and username", async () => {
    const users = [
      { ...profile, id: recipient, name: canary, withheld },
      {
        ...profile,
        username: "SomebodyElse",
        profile_image_url: image.replace("example", "other"),
      },
      { ...profile, username: "exampleuser", name: canary },
    ];
    expect((await deliver({ ...follower, name: profile.name }, users)).fields).toEqual(full);
    expect((await deliver({ id: actor }, [profile])).fields).toEqual(full);
  });

  it("uses profiles with zero to 100 expansions and falls back to username alone above that limit", async () => {
    const users = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1) }));
    expect((await deliver(profile, undefined)).fields).toEqual(full);
    expect((await deliver(profile, users)).fields).toEqual(full);
    expect((await deliver(profile, [...users, { id: actor, withheld }])).fields).toEqual(handle);
  });

  it.each([
    [profile, { id: actor, withheld }, handle],
    [profile, null, handle],
    [profile, [{ withheld }], handle],
    [{ ...profile, withheld }, [profile], handle],
    [profile, [{ id: actor, username: "Other", withheld }], handle],
    [{ ...profile, username: "bad handle" }, [], {}],
    [{ ...profile, name: "x".repeat(101) }, [], { ...handle, follower_image: image }],
    [
      { ...profile, profile_image_url: `${image}?` },
      [],
      { ...handle, follower_name: profile.name },
    ],
    [{ ...profile, profile_image_url: "https://other.example/a.jpg", name: 42 }, [], handle],
  ])("excludes withheld and invalid fields (%#)", async (source, users, expected) => {
    expect((await deliver(source, users)).fields).toEqual(expected);
  });
});

describe("notification type allowlist", () => {
  const actor = "3333333333333333333";
  const original = "4444444444444444444";
  const payloads = {
    "post.quote.create": {
      ...event().data.payload,
      referenced_tweets: [{ type: "quoted", id: original }],
    },
    "post.repost.create": {
      ...event().data.payload,
      referenced_tweets: [{ type: "retweeted", id: original }],
    },
    "like.create": {
      id: "like-one",
      liking_user_id: actor,
      liked_tweet_author_id: recipient,
      liked_tweet_id: original,
    },
    "follow.follow": { source: { data: { id: actor } }, target: { data: { id: recipient } } },
  };
  it.each([
    ["post.quote.create", "quote", "Quote text"],
    ["post.repost.create", "retweet", "Original post"],
    ["like.create", "like", "Original post"],
  ] as const)("forwards %s text even for protected accounts", async (event_type, type, excerpt) => {
    const actorID = event_type === "like.create" ? actor : event().data.payload.author_id;
    const input = {
      data: {
        ...event().data,
        event_type,
        payload: { ...payloads[event_type], text: "Quote text", possibly_sensitive: true },
        includes: {
          users: [
            { id: recipient, username: "recipient", protected: true },
            { id: actorID, username: "example", protected: true },
          ],
          tweets: [
            { id: original, author_id: recipient, text: "Original post", possibly_sensitive: true },
          ],
        },
      },
    };
    const relay = fakeRelay();
    const environment = {
      ...env(),
      X_NOTIFICATION_TYPES: type,
      ENABLE_X_NOTIFICATION_PREVIEW: "true",
    };
    expect((await post(input, { relay, environment })).status).toBe(200);
    await handleXQueue(
      [{ body: relay.queued[0], attempts: 1, ack: vi.fn(), retry: vi.fn() }],
      environment,
      relay.deps,
    );
    expect(relay.sent[0]?.body).toMatchObject({ type, preview: { author: "example", excerpt } });
  });

  it("uses the supplied text for likes even when the original post has audience and country restrictions", async () => {
    const relay = fakeRelay();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const input = {
      data: {
        ...event().data,
        event_type: "like.create",
        payload: payloads["like.create"],
        includes: {
          users: [
            { id: actor, username: "example", protected: false },
            { id: recipient, username: "recipient", protected: false },
          ],
          tweets: [
            {
              id: original,
              author_id: recipient,
              text: canary,
              scopes: { followers: true },
              withheld: { country_codes: ["DE"] },
            },
          ],
        },
      },
    };
    const environment = {
      ...env(),
      X_NOTIFICATION_TYPES: "like",
      ENABLE_X_NOTIFICATION_PREVIEW: "true",
      ENABLE_X_POST_PREVIEW_LOOKUP: "true",
      X_PREVIEW_BEARER_TOKEN: "synthetic-preview-bearer",
    };
    expect(
      (await post(input, { relay: { ...relay, deps: { ...relay.deps, fetch } }, environment }))
        .status,
    ).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(XJobSchema.parse(relay.queued[0]).event.preview).toEqual({
      author: "example",
      excerpt: canary,
    });
  });

  it.each(["public", "sensitive", "restricted", "withheld", "wrongAuthor", "disabled"])(
    "previews a liked post only when the original can be retrieved (%s)",
    async (mode) => {
      const relay = fakeRelay();
      const input = {
        data: {
          ...event().data,
          event_type: "like.create",
          payload: payloads["like.create"],
          includes: {
            users:
              mode === "disabled" ? [] : [{ id: actor, username: "example", protected: false }],
          },
        },
      };
      const environment = {
        ...env(),
        X_NOTIFICATION_TYPES: "like",
        ENABLE_X_NOTIFICATION_PREVIEW: "true",
        ENABLE_X_POST_PREVIEW_LOOKUP: mode === "disabled" ? "false" : "true",
        X_PREVIEW_BEARER_TOKEN: "synthetic-preview-bearer",
      };
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json({
          data: {
            id: original,
            author_id: mode === "wrongAuthor" ? actor : recipient,
            possibly_sensitive: mode === "sensitive",
            ...(mode === "restricted" ? { scopes: { followers: true } } : {}),
            ...(mode === "withheld" ? { withheld: { country_codes: ["DE"] } } : {}),
            text: "Original post",
          },
        }),
      );
      expect(
        (await post(input, { relay: { ...relay, deps: { ...relay.deps, fetch } }, environment }))
          .status,
      ).toBe(200);
      if (mode === "disabled") expect(fetch).not.toHaveBeenCalled();
      else
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
          new URL(`https://api.x.com/2/tweets/${original}?expansions=author_id`),
          expect.objectContaining({
            redirect: "manual",
          }),
        );
      expect(XJobSchema.parse(relay.queued[0]).event.preview).toEqual(
        mode === "disabled" || mode === "wrongAuthor"
          ? undefined
          : { author: "example", excerpt: "Original post" },
      );
    },
  );

  it.each([
    ["post.quote.create", "quote", "2222222222222222222"],
    ["post.repost.create", "retweet", original],
    ["like.create", "like", original],
    ["follow.follow", "follow", undefined],
  ] as const)(
    "forwards %s only to destinations that explicitly enable it",
    async (event_type, type, postID) => {
      const input = { data: { ...event().data, event_type, payload: payloads[event_type] } };
      const relay = fakeRelay();
      expect(await (await post(input, { relay })).json()).toEqual({ counts: { dropped: 1 } });
      expect(relay.queued).toHaveLength(0);
      const environment = { ...env(), X_NOTIFICATION_TYPES: type };
      expect(await (await post(input, { relay, environment })).json()).toEqual({
        counts: { queued: 1 },
      });
      const queued = XJobSchema.parse(relay.queued[0]);
      expect(queued.event.type).toBe(type);
      expect(queued.event.post_id).toBe(postID);
      const message = { body: relay.queued[0], attempts: 1, ack: vi.fn(), retry: vi.fn() };
      await handleXQueue([message], { ...environment, X_NOTIFICATION_TYPES: "" }, relay.deps);
      expect(message.ack).toHaveBeenCalledOnce();
      expect(relay.sent).toHaveLength(0);
    },
  );

  it.each([
    ["ExampleUser", false],
    [undefined, false],
    ["bad handle", false],
    [123, false],
    ["ExampleUser", true],
    ["ExampleUser", undefined],
    ["ExampleUser", "false"],
  ])(
    "forwards valid follower usernames regardless of profile visibility (%s, %s)",
    async (username, isProtected) => {
      const relay = fakeRelay();
      const environment = { ...env(), X_NOTIFICATION_TYPES: "follow" };
      const input = {
        data: {
          ...event().data,
          event_type: "follow.follow",
          payload: {
            source: { data: { id: actor, username, protected: isProtected } },
            target: { data: { id: recipient, username: "Recipient" } },
          },
        },
      };
      expect(await (await post(input, { relay, environment })).json()).toEqual({
        counts: { queued: 1 },
      });
      await handleXQueue(
        [{ body: relay.queued[0], attempts: 1, ack: vi.fn(), retry: vi.fn() }],
        environment,
        relay.deps,
      );
      expect(relay.sent).toHaveLength(1);
      expect(relay.sent[0]?.body).toMatchObject({ type: "follow" });
      if (username === "ExampleUser") {
        expect(relay.sent[0]?.body).toHaveProperty("follower_username", username);
      } else {
        expect(relay.sent[0]?.body).not.toHaveProperty("follower_username");
      }
    },
  );

  it.each([0, 2])(
    "preserves the event ID if a legacy relay rejects follower usernames after %s transient failures",
    async (failures) => {
      const relay = fakeRelay([
        ...Array.from(
          { length: failures },
          () =>
            new Response(null, {
              status: 503,
              headers: { "Retry-After": "1" },
            }),
        ),
        new Response(null, { status: 422 }),
        Response.json({}, { status: 202 }),
      ]);
      const environment = { ...env(), X_NOTIFICATION_TYPES: "follow" };
      const input = {
        data: {
          ...event().data,
          event_type: "follow.follow",
          payload: {
            source: { data: { id: actor, username: "ExampleUser", protected: false } },
            target: { data: { id: recipient } },
          },
        },
      };
      expect((await post(input, { relay, environment })).status).toBe(200);
      const message = { body: relay.queued[0], attempts: 6, ack: vi.fn(), retry: vi.fn() };
      await handleXQueue([message], environment, relay.deps);
      const event_id = XJobSchema.parse(relay.queued[0]).event.event_id;
      expect(relay.sent).toHaveLength(failures + 2);
      expect(relay.sent[failures]?.body).toMatchObject({
        type: "follow",
        event_id,
        follower_username: "ExampleUser",
      });
      expect(relay.sent.at(-1)?.body).toMatchObject({ type: "follow", event_id });
      expect(relay.sent.at(-1)?.body).not.toHaveProperty("follower_username");
      expect(message.ack).toHaveBeenCalledOnce();
    },
  );

  it("deduplicates X Chat retries and distinguishes adjacent Snowflake IDs", async () => {
    const relay = fakeRelay();
    const environment = {
      ...env(),
      X_RELAY_ROUTES: JSON.stringify({
        [recipient]: [
          { route_id: crypto.randomUUID(), relay_token: env().RELAY_TOKEN, event_types: ["dm"] },
        ],
      }),
    };
    const chat = event("chat.received").data;
    const deliver = (id: string, event_uuid: string) =>
      post(
        {
          data: {
            ...chat,
            event_uuid,
            payload: {
              id,
              sender_id: actor,
              conversation_id: `${recipient}-${actor}`,
              encoded_event: canary,
            },
          },
        },
        { relay, environment },
      );
    const first = "2222222222222222222";
    expect((await deliver(first, "delivery-1")).status).toBe(200);
    expect((await deliver(first, "delivery-2")).status).toBe(200);
    expect((await deliver("2222222222222222223", "delivery-2")).status).toBe(200);
    expect(relay.queued).toHaveLength(3);
    const ids = relay.queued.map((job) => XJobSchema.parse(job).event.event_id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(JSON.stringify(relay.queued)).not.toContain(first);
    expect(JSON.stringify(relay.queued)).not.toContain(canary);
  });

  it.each(["", "0", "01", "-1", "abc", "1".repeat(20), 123])(
    "never substitutes a delivery ID for invalid X Chat ID %s",
    async (id) => {
      const relay = fakeRelay();
      const response = await post(
        {
          data: {
            ...event("chat.received").data,
            payload: { id, sender_id: actor, encoded_event: canary },
          },
        },
        { relay },
      );
      expect(response.status).toBe(422);
      expect(relay.queued).toEqual([]);
    },
  );

  it("checks the DM recipient without forwarding message text, X Chat ciphertext, or tokens", async () => {
    const relay = fakeRelay([
      Response.json({}, { status: 202 }),
      Response.json({}, { status: 202 }),
    ]);
    const routeA = "00000000-0000-4000-8000-000000000001";
    const routeB = "00000000-0000-4000-8000-000000000002";
    const environment = {
      ...env(),
      X_RELAY_ROUTES: JSON.stringify({
        [recipient]: [{ route_id: routeA, relay_token: env().RELAY_TOKEN, event_types: ["dm"] }],
        [original]: [
          { route_id: routeB, relay_token: `tsr_${"b".repeat(43)}`, event_types: ["dm"] },
        ],
      }),
    };
    const message_create = {
      target: { recipient_id: recipient },
      sender_id: actor,
      message_data: { text: canary },
    };
    const legacy = {
      data: {
        ...event("dm.received").data,
        payload: {
          direct_message_events: [
            { type: "message_create", id: original, message_create },
            {
              type: "message_create",
              id: actor,
              message_create: { ...message_create, target: { recipient_id: "999" } },
            },
          ],
        },
      },
    };
    const chat = {
      data: {
        ...event("chat.received").data,
        event_uuid: "00000000-0000-4000-8000-000000000001",
        payload: {
          sender_id: actor,
          encoded_event: "private-ciphertext",
          conversation_token: "private-token",
        },
      },
    };
    const activityChat = {
      data: {
        ...chat.data,
        event_uuid: "8511582263942905822",
        payload: { ...chat.data.payload, id: "00000000-0000-4000-8000-000000000002" },
      },
    };
    for (const input of [legacy, chat, activityChat])
      expect(await (await post(input, { relay, environment })).json()).toEqual({
        counts: { queued: 1 },
      });
    expect(JSON.stringify(relay.queued)).not.toContain(canary);
    expect(JSON.stringify(relay.queued)).not.toContain("private-token");
    expect(JSON.stringify(relay.queued)).not.toContain("private-ciphertext");
    await handleXQueue(
      relay.queued.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() })),
      environment,
      relay.deps,
    );
    expect(relay.sent).toHaveLength(3);
    for (const { body } of relay.sent) {
      expect(body).toMatchObject({ type: "dm", route_id: routeA });
      expect(body).not.toHaveProperty("post_id");
      expect(JSON.stringify(body)).not.toContain(canary);
      expect(JSON.stringify(body)).not.toContain("private-");
    }
  });
  it("encrypts previews only for enabled routes and falls back to generic notifications on removal or key rotation", async () => {
    const relay = fakeRelay([
      Response.json({}, { status: 202 }),
      Response.json({}, { status: 202 }),
      Response.json({}, { status: 202 }),
    ]);
    const route = {
      route_id: crypto.randomUUID(),
      relay_token: env().RELAY_TOKEN,
      event_types: ["dm"],
    };
    const key = new Uint8Array(32).fill(7);
    const encodedKey = btoa(String.fromCharCode(...key)).replace(/=+$/, "");
    const enabled = {
      ...env(),
      X_RELAY_ROUTES: JSON.stringify({ [recipient]: [{ ...route, dm_preview_key: encodedKey }] }),
    };
    const disabled = { ...enabled, X_RELAY_ROUTES: JSON.stringify({ [recipient]: [route] }) };
    const rotated = {
      ...enabled,
      X_RELAY_ROUTES: JSON.stringify({
        [recipient]: [{ ...route, dm_preview_key: "A".repeat(43) }],
      }),
    };
    const input = {
      data: {
        ...event("dm.received").data,
        payload: {
          direct_message_events: [
            {
              type: "message_create",
              id: original,
              message_create: {
                target: { recipient_id: recipient },
                sender_id: actor,
                message_data: { text: canary },
              },
            },
          ],
        },
      },
    };
    expect(await (await post(input, { relay, environment: enabled })).json()).toEqual({
      counts: { queued: 1 },
    });
    const job = XJobSchema.parse(relay.queued[0]);
    expect(JSON.stringify(job)).not.toContain(canary);
    expect(JSON.stringify(job)).not.toContain(encodedKey);
    const sealed = job.event.dm_preview;
    if (sealed === undefined) throw new Error("Expected encrypted DM preview");
    const bytes = Uint8Array.from(atob(sealed.replaceAll("-", "+").replaceAll("_", "/")), (value) =>
      value.charCodeAt(0),
    );
    const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const decrypt = (id: string, account = recipient) =>
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: new TextEncoder().encode(
            `twitter-studio/dm-preview/v1\n${account}\n${id}\n${job.event.event_id}`,
          ),
        },
        cryptoKey,
        bytes.slice(12),
      );
    const plain = await decrypt(route.route_id);
    expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({
      kind: "legacy",
      excerpt: canary,
      occurred_at: job.event.occurred_at,
    });
    await expect(decrypt(crypto.randomUUID())).rejects.toThrow();
    await expect(decrypt(route.route_id, original)).rejects.toThrow();
    const message = { body: job, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleXQueue([message], enabled, relay.deps);
    await handleXQueue([message], disabled, relay.deps);
    await handleXQueue([message], rotated, relay.deps);
    expect(relay.sent[0]?.body).toMatchObject({ dm_preview: sealed });
    expect(relay.sent[1]?.body).not.toHaveProperty("dm_preview");
    expect(relay.sent[2]?.body).not.toHaveProperty("dm_preview");
    expect(JSON.stringify(relay.sent)).not.toContain(canary);
  });

  it.each([
    { large: false, separator: ":", id: undefined },
    { large: true, separator: ":", id: undefined },
    { large: false, separator: "-", id: "2222222222222222222" },
  ])(
    "encrypts X Chat per device route and omits oversized key changes (separator $separator, large key change $large)",
    async ({ large, separator, id }) => {
      const relay = fakeRelay();
      const key = new Uint8Array(32).fill(7);
      const routeID = crypto.randomUUID();
      const environment = {
        ...env(),
        X_RELAY_ROUTES: JSON.stringify({
          [recipient]: [
            {
              route_id: routeID,
              relay_token: env().RELAY_TOKEN,
              event_types: ["dm"],
              dm_preview_key: btoa(String.fromCharCode(...key)).replace(/=+$/, ""),
            },
          ],
        }),
      };
      const chat = {
        sender_id: actor,
        conversation_id: `${recipient}${separator}${actor}`,
        conversation_key_version: "123",
        encoded_event: btoa(large ? "m".repeat(600) : "synthetic-chat-message"),
        conversation_key_change_event: btoa(large ? "k".repeat(1800) : "synthetic-key-change"),
      };
      const response = await post(
        {
          data: {
            ...event("chat.received").data,
            event_uuid: crypto.randomUUID(),
            payload: { ...chat, id, conversation_token: canary },
          },
        },
        { relay, environment },
      );
      expect(await response.json()).toEqual({ counts: { queued: 1 } });
      const { event: job } = XJobSchema.parse(relay.queued[0]);
      expect(JSON.stringify(job)).not.toContain(chat.encoded_event);
      expect(JSON.stringify(job)).not.toContain(chat.conversation_key_change_event);
      if (!job.dm_preview) throw new Error("Expected encrypted X Chat preview");
      const bytes = Uint8Array.from(
        atob(job.dm_preview.replaceAll("-", "+").replaceAll("_", "/")),
        (value) => value.charCodeAt(0),
      );
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: new TextEncoder().encode(
            `twitter-studio/dm-preview/v1\n${recipient}\n${routeID}\n${job.event_id}`,
          ),
        },
        await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]),
        bytes.slice(12),
      );
      expect(JSON.parse(new TextDecoder().decode(plaintext))).toEqual({
        kind: "x_chat",
        ...chat,
        ...(large ? { conversation_key_change_event: undefined } : {}),
        occurred_at: job.occurred_at,
      });
    },
  );
});

describe("DM preview delivery settings", () => {
  it("disables only invalid or reused keys while preserving delivery routes", () => {
    const duplicate = "A".repeat(43);
    const valid = `${"B".repeat(42)}A`;
    const keys = [duplicate, duplicate, "invalid", valid];
    const routes = keys.map((dm_preview_key, index) => ({
      route_id: crypto.randomUUID(),
      relay_token: `tsr_${String(index).repeat(43)}`,
      event_types: ["dm"],
      dm_preview_key,
    }));
    const targets = xRelayTargets({
      ...env(),
      X_RELAY_ROUTES: JSON.stringify({ [recipient]: routes }),
    });
    expect(targets.map((target) => target.routeID)).toEqual(routes.map((route) => route.route_id));
    expect(targets.map((target) => target.dmPreviewKey)).toEqual([
      undefined,
      undefined,
      undefined,
      valid,
    ]);
  });
});

describe("multi-device delivery by X account", () => {
  const other = "4444444444444444444";
  const phone = {
    relay_token: `tsr_${"A".repeat(43)}`,
    route_id: "123e4567-e89b-42d3-a456-426614174000",
  };
  const tablet = {
    relay_token: `tsr_${"B".repeat(43)}`,
    route_id: "123e4567-e89b-42d3-a456-426614174001",
  };
  const otherAccountOnPhone = {
    relay_token: phone.relay_token,
    route_id: "123e4567-e89b-42d3-a456-426614174002",
  };
  const routes = { [recipient]: [phone, tablet], [other]: [otherAccountOnPhone] };
  const environment = (value: unknown = routes) =>
    testEnv({
      ENABLE_X_ACTIVITY: "true",
      X_USER_ID: "",
      RELAY_TOKEN: "",
      X_RELAY_ROUTES: JSON.stringify(value),
    });

  it("delivers only to the signed recipient's devices and isolates other accounts on the same device", async () => {
    const relay = fakeRelay();
    const configured = environment({
      ...routes,
      [recipient]: [{ ...phone, route_id: phone.route_id.toUpperCase() }, tablet],
    });
    const first = await post(event(), { environment: configured, relay });
    expect(await first.json()).toEqual({ counts: { queued: 2 } });
    const second = event("post.reply.create");
    second.data.filter.user_id = other;
    second.data.payload.in_reply_to_user_id = other;
    expect(await (await post(second, { environment: configured, relay })).json()).toEqual({
      counts: { queued: 1 },
    });

    const queued = JSON.stringify(relay.queued);
    for (const privateValue of [recipient, other, phone.relay_token, tablet.relay_token, canary])
      expect(queued).not.toContain(privateValue);
    const jobs = relay.queued.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
    await handleXQueue(jobs, configured, relay.deps);
    expect(jobs.every((job) => job.ack.mock.calls.length === 1)).toBe(true);
    expect(relay.sent).toEqual(
      [phone, tablet, otherAccountOnPhone].map((destination) =>
        expect.objectContaining({
          authorization: `Bearer ${destination.relay_token}`,
          body: expect.objectContaining({ route_id: destination.route_id }),
        }),
      ),
    );
    const [firstJob, secondJob, thirdJob] = relay.queued.map((job) => XJobSchema.parse(job));
    expect(firstJob?.event.event_id).toBe(secondJob?.event.event_id);
    expect(firstJob?.event.event_id).not.toBe(thirdJob?.event.event_id);
  });

  it("drops stale jobs only for the device whose credential changed", async () => {
    const relay = fakeRelay();
    await post(event(), { environment: environment(), relay });
    const jobs = relay.queued.map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
    await handleXQueue(
      jobs,
      environment({ [recipient]: [phone, { ...tablet, relay_token: `tsr_${"C".repeat(43)}` }] }),
      relay.deps,
    );
    expect(jobs.every((job) => job.ack.mock.calls.length === 1)).toBe(true);
    expect(relay.sent).toHaveLength(1);
    expect(relay.sent[0]?.body).toMatchObject({ route_id: phone.route_id });
  });

  it("keeps earlier notifications on the original device when switching to multiple destinations", async () => {
    const relay = fakeRelay();
    const legacy = testEnv({ ENABLE_X_ACTIVITY: "true", RELAY_TOKEN: phone.relay_token });
    expect((await post(event(), { environment: legacy, relay })).status).toBe(200);
    expect(relay.queued).toHaveLength(1);
    const body = XJobSchema.parse(relay.queued[0]);
    expect(body.event).not.toHaveProperty("route_id");

    const original = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleXQueue([original], environment(), relay.deps);
    expect(original.ack).toHaveBeenCalledOnce();
    expect(relay.sent).toHaveLength(1);
    expect(relay.sent[0]).toMatchObject({
      authorization: `Bearer ${phone.relay_token}`,
      body: { event_id: body.event.event_id, route_id: phone.route_id },
    });

    const removed = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleXQueue(
      [removed],
      environment({ [recipient]: [tablet], [other]: [otherAccountOnPhone] }),
      relay.deps,
    );
    expect(removed.ack).toHaveBeenCalledOnce();
    expect(relay.sent).toHaveLength(1);
  });

  it("rejects ambiguous destinations", async () => {
    const relay = fakeRelay();
    for (const value of [
      {},
      { [recipient]: [] },
      { [recipient]: [phone, { ...tablet, route_id: phone.route_id }] },
      { [recipient]: [phone, { ...tablet, relay_token: phone.relay_token }] },
    ]) {
      expect((await post(event(), { environment: environment(value), relay })).status).toBe(500);
    }
    expect(relay.queued).toEqual([]);
  });
});

describe("DM sender", () => {
  const sender = "5555555555555555555";
  const image = "https://pbs.twimg.com/profile_images/1/example_normal.jpg";
  const key = new Uint8Array(32).fill(9);
  const routeID = crypto.randomUUID();
  const route = (withKey = true) => ({
    route_id: routeID,
    relay_token: env().RELAY_TOKEN,
    event_types: ["dm"],
    ...(withKey ? { dm_preview_key: btoa(String.fromCharCode(...key)).replace(/=+$/, "") } : {}),
  });
  const environment = (overrides: Record<string, string> = {}, withKey = true) => ({
    ...env(),
    ENABLE_X_NOTIFICATION_PREVIEW: "true",
    X_PREVIEW_BEARER_TOKEN: "synthetic-preview-bearer",
    X_RELAY_ROUTES: JSON.stringify({ [recipient]: [route(withKey)] }),
    ...overrides,
  });
  const legacy = {
    data: {
      ...event("dm.received").data,
      payload: {
        direct_message_events: [
          {
            type: "message_create",
            id: "6666666666666666666",
            message_create: {
              target: { recipient_id: recipient },
              sender_id: sender,
              message_data: { text: canary },
            },
          },
        ],
      },
    },
  };
  const profile = (overrides: Record<string, unknown> = {}) =>
    Response.json({
      data: {
        id: sender,
        name: "Example Name",
        username: "example",
        profile_image_url: image,
        ...overrides,
      },
    });

  /**
   * Send a webhook and return the queued notification and payload decrypted with the device key.
   */
  async function deliver(input: unknown, env: Env, fetch: typeof globalThis.fetch) {
    const relay = fakeRelay();
    expect(
      (await post(input, { relay: { ...relay, deps: { ...relay.deps, fetch } }, environment: env }))
        .status,
    ).toBe(200);
    const job = XJobSchema.parse(relay.queued[0]);
    if (!job.event.dm_preview) return { job, plain: undefined };
    const bytes = Uint8Array.from(
      atob(job.event.dm_preview.replaceAll("-", "+").replaceAll("_", "/")),
      (value) => value.charCodeAt(0),
    );
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.slice(0, 12),
        additionalData: new TextEncoder().encode(
          `twitter-studio/dm-preview/v1\n${recipient}\n${routeID}\n${job.event.event_id}`,
        ),
      },
      await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]),
      bytes.slice(12),
    );
    return { job, plain: JSON.parse(new TextDecoder().decode(plaintext)) };
  }

  it("looks up the sender's name and avatar and includes them only in the encrypted device payload", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    const { job, plain } = await deliver(legacy, environment(), fetch);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL(`https://api.x.com/2/users/${sender}?user.fields=profile_image_url`),
      expect.objectContaining({
        headers: { Authorization: "Bearer synthetic-preview-bearer" },
        redirect: "manual",
      }),
    );
    expect(plain).toEqual({
      kind: "legacy",
      excerpt: canary,
      sender: { id: sender, name: "Example Name", username: "example", profile_image_url: image },
      occurred_at: job.event.occurred_at,
    });
    const visible = JSON.stringify(job);
    for (const value of ["Example Name", "example", image, sender])
      expect(visible).not.toContain(value);
  });

  it("includes the sender for X Chat", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    const chat = {
      sender_id: sender,
      conversation_id: `${recipient}:${sender}`,
      conversation_key_version: "1",
      encoded_event: btoa("synthetic-chat-message"),
    };
    const { plain } = await deliver(
      {
        data: {
          ...event("chat.received").data,
          event_uuid: crypto.randomUUID(),
          payload: chat,
        },
      },
      environment(),
      fetch,
    );
    expect(plain).toMatchObject({
      kind: "x_chat",
      ...chat,
      sender: { id: sender, username: "example", name: "Example Name" },
    });
  });

  it.each([
    ["lookup fails", () => Response.json({}, { status: 404 })],
    ["lookup returns a different user", () => profile({ id: "7777777777777777777" })],
    ["the username is invalid", () => profile({ username: "not a handle" })],
  ])("delivers the message without sender details when %s", async (_name, respond) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => respond());
    const { plain } = await deliver(legacy, environment(), fetch);
    expect(plain).toMatchObject({ kind: "legacy", excerpt: canary });
    expect(plain).not.toHaveProperty("sender");
  });

  it.each([
    ["previews are disabled", environment({ ENABLE_X_NOTIFICATION_PREVIEW: "false" })],
    ["the token is missing", environment({ X_PREVIEW_BEARER_TOKEN: "" })],
    ["the preview key is missing", environment({}, false)],
  ])("skips sender lookup when %s", async (_name, env) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    await deliver(legacy, env, fetch);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["http", "http://pbs.twimg.com/profile_images/1/example_normal.jpg"],
    ["a different host", "https://example.com/profile_images/1/example_normal.jpg"],
    ["a non-profile path", "https://pbs.twimg.com/media/example.jpg"],
    ["a query string", `${image}?name=large`],
    ["an empty trailing query", `${image}?`],
    ["an empty trailing fragment", `${image}#`],
  ])("omits an avatar URL with %s", async (_name, url) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(profile({ profile_image_url: url }));
    const { plain } = await deliver(legacy, environment(), fetch);
    expect(plain.sender).toEqual({ id: sender, name: "Example Name", username: "example" });
  });

  it("strips control characters from names and omits oversized names", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(profile({ name: "  Exa\u0000mple\u202E Name  " }))
      .mockResolvedValueOnce(profile({ name: "N".repeat(101) }));
    expect((await deliver(legacy, environment(), fetch)).plain.sender.name).toBe("Example Name");
    expect((await deliver(legacy, environment(), fetch)).plain.sender).not.toHaveProperty("name");
  });

  const withUsers = (users: Record<string, unknown> | undefined, text: string | null = canary) => ({
    data: {
      ...legacy.data,
      payload: {
        direct_message_events: [
          {
            ...legacy.data.payload.direct_message_events[0],
            message_create: {
              target: { recipient_id: recipient },
              sender_id: sender,
              ...(text === null ? {} : { message_data: { text } }),
            },
          },
        ],
        ...(users === undefined ? {} : { users }),
      },
    },
  });
  const senderRecord = {
    id: sender,
    name: "Webhook Name",
    username: "webhook_user",
    profile_image_url: image,
  };

  it("uses the sender in a classic DM webhook without a lookup", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    const { plain } = await deliver(
      withUsers({ [sender]: { data: senderRecord }, [recipient]: { data: { id: recipient } } }),
      environment(),
      fetch,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(plain.sender).toEqual(senderRecord);
  });

  it("looks up the sender if the webhook includes the wrong user", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    const { plain } = await deliver(
      withUsers({ [sender]: { data: { ...senderRecord, id: recipient } } }),
      environment(),
      fetch,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(plain.sender.username).toBe("example");
  });

  it("delivers the sender even for a classic DM without text", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { job, plain } = await deliver(
      withUsers({ [sender]: { data: senderRecord } }, null),
      environment(),
      fetch,
    );
    expect(plain).toEqual({
      kind: "legacy",
      sender: senderRecord,
      occurred_at: job.event.occurred_at,
    });
  });

  it("omits ciphertext for a classic DM with neither text nor sender", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({}, { status: 404 }));
    const { job } = await deliver(withUsers(undefined, null), environment(), fetch);
    expect(job.event.dm_preview).toBeUndefined();
  });

  it("looks up each sender once per webhook even for multiple DMs", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => profile());
    const relay = fakeRelay();
    const message = legacy.data.payload.direct_message_events[0];
    const input = {
      data: {
        ...legacy.data,
        payload: {
          direct_message_events: [message, { ...message, id: "6666666666666666667" }],
        },
      },
    };
    await post(input, {
      relay: { ...relay, deps: { ...relay.deps, fetch } },
      environment: environment(),
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(relay.queued).toHaveLength(2);
    for (const job of relay.queued) expect(XJobSchema.parse(job).event.dm_preview).toBeDefined();
  });

  it("looks up the sender once and includes details only for routes with keys", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => profile());
    const relay = fakeRelay();
    const plainRoute = {
      route_id: crypto.randomUUID(),
      relay_token: `tsr_${"P".repeat(43)}`,
      event_types: ["dm"],
    };
    await post(legacy, {
      relay: { ...relay, deps: { ...relay.deps, fetch } },
      environment: {
        ...environment(),
        X_RELAY_ROUTES: JSON.stringify({ [recipient]: [route(), plainRoute] }),
      },
    });
    expect(fetch).toHaveBeenCalledOnce();
    const jobs = relay.queued.map((job) => XJobSchema.parse(job));
    expect(jobs.filter((job) => job.event.dm_preview !== undefined)).toHaveLength(1);
    expect(
      jobs.find((job) => job.event.route_id === plainRoute.route_id)?.event.dm_preview,
    ).toBeUndefined();
  });

  it("skips sender lookup for X Chat without a conversation or key version", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    await deliver(
      {
        data: {
          ...event("chat.received").data,
          event_uuid: crypto.randomUUID(),
          payload: { sender_id: sender, encoded_event: btoa("synthetic-chat-message") },
        },
      },
      environment(),
      fetch,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("delivers text without sender details after a one-second lookup timeout", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const { plain } = await deliver(legacy, environment(), fetch);
    expect(plain).toMatchObject({ kind: "legacy", excerpt: canary });
    expect(plain).not.toHaveProperty("sender");
  });

  it("omits avatar URLs that exceed the length limit after normalization", async () => {
    const long = `https://pbs.twimg.com/profile_images/1/${"\u00e9".repeat(120)}_normal.jpg`;
    expect(long.length).toBeLessThanOrEqual(512);
    expect(new URL(long).href.length).toBeGreaterThan(512);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(profile({ profile_image_url: long }));
    const { plain } = await deliver(legacy, environment(), fetch);
    expect(plain.sender).not.toHaveProperty("profile_image_url");
  });

  it("keeps sender IDs, names, usernames, avatars, and tokens out of logs and the relay", async () => {
    const lines: unknown[] = [];
    for (const level of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => {
        lines.push(args);
      });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(profile());
    const relay = fakeRelay();
    const env = environment();
    await post(legacy, { relay: { ...relay, deps: { ...relay.deps, fetch } }, environment: env });
    const job = XJobSchema.parse(relay.queued[0]);
    await handleXQueue([{ body: job, attempts: 1, ack: vi.fn(), retry: vi.fn() }], env, relay.deps);
    const logged = JSON.stringify(lines);
    const relayed = JSON.stringify(relay.sent);
    for (const value of [sender, "Example Name", "example", image, "synthetic-preview-bearer"]) {
      expect(logged).not.toContain(value);
      expect(relayed).not.toContain(value);
    }
    expect(lines).toContainEqual([
      { event: "x_preview_lookup", purpose: "dm_sender", outcome: "found", status: 200 },
    ]);
  });
});
