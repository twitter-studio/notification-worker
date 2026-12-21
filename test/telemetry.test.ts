import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKLOG_ALERT_SECONDS, recordObservation, recordQueueState } from "../src/telemetry";
import { testEnv } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Worker monitoring without personal data", () => {
  it("reads an empty queue heartbeat from the real Queue binding", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await recordQueueState(testEnv().X_EVENTS);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "queue_state",
        heartbeat_count: 1,
        backlog_count: 0,
        attention_count: 0,
      }),
    );
  });
  it.each([BACKLOG_ALERT_SECONDS - 1, BACKLOG_ALERT_SECONDS, BACKLOG_ALERT_SECONDS + 1])(
    "checks the backlog threshold at %d seconds",
    async (age) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const now = Date.now();
      await recordQueueState(
        {
          metrics: async () => ({
            backlogCount: 1,
            backlogBytes: 40,
            oldestMessageTimestamp: new Date(now - age * 1000),
          }),
        },
        now,
      );
      expect(age >= BACKLOG_ALERT_SECONDS ? error : info).toHaveBeenCalledWith(
        expect.objectContaining({
          heartbeat_count: 1,
          attention_count: Number(age >= BACKLOG_ALERT_SECONDS),
          oldest_age_seconds: age,
        }),
      );
    },
  );
  it.each([undefined, new Date(0), new Date(Date.now() + 60_000)])(
    "does not report a healthy queue when backlog age is unknown",
    async (oldestMessageTimestamp) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await recordQueueState({
        metrics: async () => ({
          backlogCount: 1,
          backlogBytes: 40,
          ...(oldestMessageTimestamp === undefined ? {} : { oldestMessageTimestamp }),
        }),
      });
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ stage: "queue_state", attention_count: 1, unknown_age_count: 1 }),
      );
    },
  );
  it.each([undefined, new Date(Date.now() - BACKLOG_ALERT_SECONDS * 1000)])(
    "detects queued bytes even when the estimated message count is zero",
    async (oldestMessageTimestamp) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await recordQueueState({
        metrics: async () => ({
          backlogCount: 0,
          backlogBytes: 40,
          ...(oldestMessageTimestamp === undefined ? {} : { oldestMessageTimestamp }),
        }),
      });
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: "queue_state",
          heartbeat_count: 1,
          attention_count: 1,
          backlog_count: 0,
          backlog_bytes: 40,
        }),
      );
    },
  );
  it("reports exceptions and invalid metrics as monitoring failures without logging input values", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await recordQueueState({
      metrics: async () => {
        throw new Error("private-canary");
      },
    });
    await recordQueueState({
      metrics: async () => ({ backlogCount: Number.NaN, backlogBytes: -1 }),
    });
    expect(error).toHaveBeenCalledTimes(2);
    for (const [entry] of error.mock.calls)
      expect(entry).toEqual(
        expect.objectContaining({
          stage: "metrics_unavailable",
          heartbeat_count: 0,
          attention_count: 1,
        }),
      );
    expect(JSON.stringify(error.mock.calls)).not.toContain("private-canary");
  });
  it("reports a monitoring failure if reading metrics takes more than ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = recordQueueState({ metrics: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "metrics_unavailable", attention_count: 1 }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    "accepted",
    "duplicate",
    "unauthorized",
    "misdirected",
    "rejected",
    "retry_later",
    "configuration_or_transport_error",
  ] as const)("counts alerts and categories for relay outcome %s", (outcome) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    recordObservation({ kind: "delivery", type: "reply", outcome });
    const successful = outcome === "accepted" || outcome === "duplicate";
    expect(successful ? info : error).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "delivery",
        outcome,
        reply_count: 1,
        mention_count: 0,
        accepted_count: Number(outcome === "accepted"),
        duplicate_count: Number(outcome === "duplicate"),
        attention_count: Number(!successful),
      }),
    );
  });
});
