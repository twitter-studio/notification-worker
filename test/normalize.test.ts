import { describe, expect, it } from "vitest";
import { normalizeMockEvents } from "./support/swift";

const route_id = crypto.randomUUID();
const followRoute = crypto.randomUUID();
const now = new Date("2026-11-04T12:00:00.000Z");

describe("mock event normalization", () => {
  it("preserves each route, prefixes IDs, converts times to UTC and omits post_id for follows", async () => {
    const result = await normalizeMockEvents(
      {
        events: [
          {
            id: "a1",
            route_id,
            kind: "reply",
            post_id: "42",
            created_at: "2026-11-04T20:59:59.500+09:00",
          },
          { id: "f1", route_id: followRoute, kind: "follow", created_at: "2026-11-04T11:00:00Z" },
        ],
      },
      now,
    );

    expect(result).toEqual({
      events: [
        {
          event_id: "mock:a1",
          route_id,
          type: "reply",
          post_id: "42",
          occurred_at: "2026-11-04T11:59:59.500Z",
        },
        {
          event_id: "mock:f1",
          route_id: followRoute,
          type: "follow",
          occurred_at: "2026-11-04T11:00:00.000Z",
        },
      ],
      dropped: 0,
    });
  });

  it("drops events over one day old or over five minutes ahead and keeps boundary values", async () => {
    const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
    const day = 24 * 60 * 60 * 1000;
    const minutes = 60 * 1000;

    const result = await normalizeMockEvents(
      {
        events: [
          { id: "old", route_id, kind: "like", post_id: "1", created_at: at(-day - 1) },
          { id: "edge-old", route_id, kind: "like", post_id: "1", created_at: at(-day) },
          { id: "edge-new", route_id, kind: "like", post_id: "1", created_at: at(5 * minutes) },
          { id: "new", route_id, kind: "like", post_id: "1", created_at: at(5 * minutes + 1) },
        ],
      },
      now,
    );

    expect(result.events.map((event) => event.event_id)).toEqual([
      "mock:edge-old",
      "mock:edge-new",
    ]);
    expect(result.dropped).toBe(2);
  });
});
