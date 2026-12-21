import { describe, expect, it, vi } from "vitest";
import { relayConfig } from "../src/config";
import { handleXQueue, relayBinding, XJobSchema, xEventID } from "../src/x-queue";
import { fakeRelay, testEnv } from "./helpers";

const event = {
  type: "mention",
  post_id: "2222222222222222222",
  occurred_at: new Date().toISOString(),
} as const;
const enabled = () => testEnv({ ENABLE_X_ACTIVITY: "true" });
async function job() {
  // vitest.config.ts sets X_USER_ID for a manual destination.
  const recipient = enabled().X_USER_ID ?? "";
  return XJobSchema.parse({
    event: {
      ...event,
      occurred_at: new Date().toISOString(),
      event_id: await xEventID(enabled().X_EVENT_ID_SECRET, recipient, event),
    },
    relay_binding: await relayBinding(relayConfig(enabled()), recipient),
  });
}
function message(body: unknown, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

describe("delivery from the persistent X event queue", () => {
  it("sends queued follow notifications with just the username if previews are disabled before delivery", async () => {
    const input = await job();
    const { event_id, occurred_at } = input.event;
    const follow = { type: "follow", event_id, occurred_at, follower_username: "example" };
    const item = message({
      ...input,
      event: {
        ...follow,
        follower_name: "Display Name",
        follower_image: "https://pbs.twimg.com/profile_images/1/example.jpg",
      },
    });
    const relay = fakeRelay();
    await handleXQueue(
      [item],
      testEnv({
        ENABLE_X_ACTIVITY: "true",
        X_NOTIFICATION_TYPES: "follow",
        ENABLE_X_NOTIFICATION_PREVIEW: "false",
      }),
      relay.deps,
    );
    expect(relay.sent.map(({ body }) => body)).toEqual([follow]);
    expect(item.ack).toHaveBeenCalledOnce();
  });
  it("allows follower profile data only on follow events with a valid username", async () => {
    const input = await job();
    const { event_id, occurred_at } = input.event;
    const follow = { type: "follow", event_id, occurred_at };
    const username = { follower_username: "example" };
    const name = { follower_name: "Display Name" };
    const image = { follower_image: "https://pbs.twimg.com/profile_images/1/example.jpg" };
    for (const invalid of [
      { ...input.event, ...username, ...name, ...image },
      { ...follow, ...name },
      { ...follow, ...image },
      { ...follow, ...username, follower_name: "direction\u202Econtrol" },
      { ...follow, ...username, follower_image: `${image.follower_image}#anchor` },
    ]) {
      expect(XJobSchema.safeParse({ ...input, event: invalid }).success).toBe(false);
    }
  });
  it.each([1, 2])(
    "drops the name and avatar, then the username, after %s legacy relay 422 responses",
    async (count) => {
      const input = await job();
      const { event_id, occurred_at } = input.event;
      const follow = { type: "follow", event_id, occurred_at };
      const username = { ...follow, follower_username: "example" };
      const profile = {
        ...username,
        follower_name: "Display Name",
        follower_image: "https://pbs.twimg.com/profile_images/1/example.jpg",
      };
      const relay = fakeRelay([
        new Error("offline"),
        new Error("offline"),
        ...Array.from({ length: count }, () => new Response(null, { status: 422 })),
      ]);
      const item = message({ ...input, event: profile }, 6);
      await handleXQueue(
        [item],
        testEnv({
          ENABLE_X_ACTIVITY: "true",
          X_NOTIFICATION_TYPES: "follow",
          ENABLE_X_NOTIFICATION_PREVIEW: "true",
        }),
        relay.deps,
      );
      expect(relay.sent.map(({ body }) => body)).toEqual([
        profile,
        profile,
        profile,
        username,
        ...(count === 2 ? [follow] : []),
      ]);
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
    },
  );
  it.each(["accepted", "duplicate"])(
    "acknowledges only after the relay responds with %s",
    async (status) => {
      const relay = fakeRelay([Response.json({ status }, { status: 202 })]);
      const input = await job();
      const item = message(input);
      await handleXQueue([item], enabled(), relay.deps);
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
      expect(relay.sent[0]?.body).toEqual(input.event);
    },
  );
  it("preserves long delays and does not acknowledge misrouting or other relay rejections as success", async () => {
    for (const status of [200, 204, 302, 403, 404, 429, 501, 503, 520]) {
      const relay = fakeRelay([new Response(null, { status, headers: { "Retry-After": "3600" } })]);
      const item = message(await job());
      await handleXQueue([item], enabled(), relay.deps);
      expect(item.ack, String(status)).not.toHaveBeenCalled();
      expect(item.retry).toHaveBeenCalledWith({
        delaySeconds: status < 300 || status === 429 || status >= 500 ? 3600 : 60,
      });
    }
  });
  it.each([400, 413, 415, 422])(
    "drops the job after a single relay %s without retrying",
    async (status) => {
      const relay = fakeRelay([new Response(null, { status })]);
      const item = message(await job());
      await handleXQueue([item], enabled(), relay.deps);
      expect(relay.sent).toHaveLength(1);
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
    },
  );
  it("drops the job after a single relay 401 without retrying", async () => {
    const relay = fakeRelay([new Response(null, { status: 401 })]);
    const item = message(await job());
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handleXQueue([item], enabled(), relay.deps);
      expect(relay.sent).toHaveLength(1);
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "x_worker_observation",
          stage: "delivery",
          outcome: "unauthorized",
          attention_count: 1,
        }),
      );
      expect(JSON.stringify(errors.mock.calls)).not.toContain(enabled().RELAY_TOKEN);
    } finally {
      errors.mockRestore();
    }
  });
  it("drops the job at the retry limit", async () => {
    const relay = fakeRelay([new Response(null, { status: 404 })]);
    const item = message(await job(), 6);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handleXQueue([item], enabled(), relay.deps);
      expect(item.ack).toHaveBeenCalledOnce();
      expect(item.retry).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "x_worker_observation",
          stage: "discarded",
          reason: "attempt_limit",
          attention_count: 1,
        }),
      );
    } finally {
      errors.mockRestore();
    }
  });
  it("skips disabled, invalid, stale, future, and reassigned jobs", async () => {
    const input = await job();
    const old = {
      ...input,
      event: { ...input.event, occurred_at: new Date(Date.now() - 86400001).toISOString() },
    };
    const future = {
      ...input,
      event: { ...input.event, occurred_at: new Date(Date.now() + 600000).toISOString() },
    };
    const relay = fakeRelay();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [body, environment, reason] of [
        [input, testEnv({ ENABLE_X_ACTIVITY: "false" }), "inactive_invalid_or_expired"],
        [{ ...input, extra: "private" }, enabled(), "inactive_invalid_or_expired"],
        [old, enabled(), "inactive_invalid_or_expired"],
        [future, enabled(), "inactive_invalid_or_expired"],
        [
          input,
          testEnv({ ENABLE_X_ACTIVITY: "true", RELAY_TOKEN: `tsr_${"B".repeat(43)}` }),
          "relay_changed",
        ],
        [input, testEnv({ ENABLE_X_ACTIVITY: "true", X_USER_ID: "999" }), "relay_changed"],
      ] as const) {
        errors.mockClear();
        const item = message(body);
        await handleXQueue([item], environment, relay.deps);
        expect(item.ack).toHaveBeenCalledOnce();
        expect(item.retry).not.toHaveBeenCalled();
        // Monitoring uses the discard reason in console.error and attention_count (ops/README.md).
        expect(errors).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ stage: "discarded", reason, attention_count: 1 }),
        );
      }
      expect(relay.sent).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
  it("derives the event ID from the key, user and post independently of event type or time", async () => {
    const first = await xEventID(enabled().X_EVENT_ID_SECRET, "111", event);
    expect(
      await xEventID(enabled().X_EVENT_ID_SECRET, "111", {
        ...event,
        occurred_at: new Date(0).toISOString(),
      }),
    ).toBe(first);
    expect(await xEventID(enabled().X_EVENT_ID_SECRET, "111", { ...event, type: "reply" })).toBe(
      first,
    );
    for (const id of [
      await xEventID("different-secret", "111", event),
      await xEventID(enabled().X_EVENT_ID_SECRET, "333", event),
      await xEventID(enabled().X_EVENT_ID_SECRET, "111", { ...event, post_id: "444" }),
    ])
      expect(id).not.toBe(first);
    expect(first).toMatch(/^x2_[A-Za-z0-9_-]{43}$/);
  });
  it("does not resend pre-cutover jobs as new notifications", async () => {
    const input = await job();
    const relay = fakeRelay();
    const item = message({ ...input, event: { ...input.event, event_id: `x1_${"A".repeat(43)}` } });
    await handleXQueue([item], enabled(), relay.deps);
    expect(item.ack).toHaveBeenCalledOnce();
    expect(item.retry).not.toHaveBeenCalled();
    expect(relay.sent).toEqual([]);
  });
  it("retries configuration failures without logging inputs or reporting success", async () => {
    const relay = fakeRelay();
    const item = message(await job());
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handleXQueue(
        [item],
        testEnv({ ENABLE_X_ACTIVITY: "true", RELAY_URL: "private-canary" }),
        relay.deps,
      );
      expect(item.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
      expect(JSON.stringify(errors.mock.calls)).not.toContain("private-canary");
      expect(relay.sent).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});
