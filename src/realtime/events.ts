/**
 * Buildspace API module: src/realtime/events.ts
 * Defines the validated realtime event envelope and the Redis Pub/Sub connection used for instance fan-out.
 */

import { Redis } from "ioredis";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { AppConfig } from "../config/env.js";

// The validated envelope every realtime event must match.
export const realtimeEventSchema = z.object({
  id: z.string(),
  type: z.enum([
    "presence.changed",
    "conversation.message_created",
    "conversation.typing",
    "notification.created",
    "space.activity",
    "call.changed",
    "ai.delta",
    "ai.completed",
  ]),
  channel: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  occurredAt: z.string().datetime(),
});
export type RealtimeEvent = z.infer<typeof realtimeEventSchema>;

// Publisher side of the gateway: routes call this with the command Redis
// connection and the gateway forwards `buildspace:{channel}` frames to
// subscribed sockets on whichever instance holds them. Publishing is
// best-effort by design: a failed publish must never fail a request that
// has already persisted its work (see publishRealtime below).
export type RealtimePublisher = Pick<Redis, "publish">;

export async function publishRealtimeEvent(
  redis: RealtimePublisher | null | undefined,
  input: { type: RealtimeEvent["type"]; channel: string; payload: Record<string, unknown> },
): Promise<void> {
  if (!redis || typeof redis.publish !== "function") return;
  const event = realtimeEventSchema.parse({
    id: nanoid(),
    type: input.type,
    channel: input.channel,
    payload: input.payload,
    occurredAt: new Date().toISOString(),
  });
  await redis.publish(`buildspace:${event.channel}`, JSON.stringify(event));
}

// Fire-and-forget variant for route handlers: validates the envelope, then
// publishes without making the response wait on Redis, and swallows every
// failure (missing publisher in tests, Redis hiccups in production).
export function publishRealtime(
  redis: RealtimePublisher | null | undefined,
  input: { type: RealtimeEvent["type"]; channel: string; payload: Record<string, unknown> },
): void {
  void publishRealtimeEvent(redis, input).catch(() => {});
}

/**
 * Redis isolates WebSocket clients from API instances. At 50 users it is also the
 * cache, rate-limit, queue, and presence store; no in-memory room state is required.
 */
// Create the cmd and subscriber Redis connections sharing the same settings.
export function createRedis(config: Pick<AppConfig, "REDIS_URL">) {
  const client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: true });
  const subscriber = client.duplicate({ lazyConnect: true });
  return { client, subscriber };
}
