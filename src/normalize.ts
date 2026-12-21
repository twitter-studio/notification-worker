import { z } from "zod";

// Normalize mock events (ADR-0001) to the relay API format (notification-service ADR-0009). The X
// integration defines real event formats separately (X-001).

/** Event types accepted by the relay API (notification-service ADR-0009). */
export const EVENT_TYPES = ["mention", "reply", "quote", "retweet", "like", "follow"] as const;
export const X_NOTIFICATION_TYPES = [...EVENT_TYPES, "dm"] as const;

export const RelayRouteID = z.uuid().transform((value) => value.toLowerCase());

export type RelayEvent = {
  event_id: string;
  type: (typeof X_NOTIFICATION_TYPES)[number];
  post_id?: string | undefined;
  route_id: string;
  follower_username?: string | undefined;
  follower_name?: string | undefined;
  follower_image?: string | undefined;
  occurred_at: string;
};

/**
 * The relay rejects events older than seven days. Senders must finish delivery within one day of
 * the event.
 */
export const MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;

/** Allowed clock skew between the sender and the event, matching the relay. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Limit events per webhook. Retries could turn 20 events into 60 outbound requests during an
 * outage, so cap all attempts separately with MAX_SUBREQUESTS in relay.ts.
 */
export const MAX_EVENTS_PER_WEBHOOK = 20;

const MockEventSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/),
  kind: z.enum(EVENT_TYPES),
  route_id: RelayRouteID,
  post_id: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
  // Accept explicit offsets and convert timestamps to UTC for delivery.
  created_at: z.iso.datetime({ offset: true }),
});

export const MockWebhookSchema = z.strictObject({
  events: z.array(MockEventSchema).min(1).max(MAX_EVENTS_PER_WEBHOOK),
});

export type MockWebhook = z.infer<typeof MockWebhookSchema>;

/**
 * Convert mock events to relay events. Skip events more than one day old or too far in the future
 * to avoid replay rejections. Reject a follow with a post_id or any other type without one.
 */
export function normalizeMockEvents(
  webhook: MockWebhook,
  now: Date,
): { events: RelayEvent[]; dropped: number } {
  const events: RelayEvent[] = [];
  let dropped = 0;
  for (const event of webhook.events) {
    const occurredAt = Date.parse(event.created_at);
    const tooOld = occurredAt < now.getTime() - MAX_EVENT_AGE_MS;
    const tooNew = occurredAt > now.getTime() + CLOCK_SKEW_MS;
    const postMismatch = (event.kind === "follow") === (event.post_id !== undefined);
    if (tooOld || tooNew || postMismatch) {
      dropped++;
      continue;
    }
    events.push({
      // Prefix mock IDs to avoid collisions with X event IDs.
      event_id: `mock:${event.id}`,
      type: event.kind,
      route_id: event.route_id,
      ...(event.post_id === undefined ? {} : { post_id: event.post_id }),
      occurred_at: new Date(occurredAt).toISOString(),
    });
  }
  return { events, dropped };
}
