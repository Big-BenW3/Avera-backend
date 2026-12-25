/**
 * Realtime publish helper tests: envelope shape, channel prefix, and
 * best-effort behavior when no publisher is available.
 */
import { describe, expect, it, vi } from "vitest";
import { publishRealtime, publishRealtimeEvent, realtimeEventSchema } from "./events.js";

describe("publishRealtimeEvent", () => {
  it("publishes a schema-valid envelope to the prefixed channel", async () => {
    const publish = vi.fn(async () => 1);
    await publishRealtimeEvent({ publish } as never, {
      type: "conversation.message_created",
      channel: "space:atlas",
      payload: { conversationId: "c1", messageId: "m1" },
    });
    expect(publish).toHaveBeenCalledTimes(1);
    const [channel, raw] = publish.mock.calls[0] as unknown as [string, string];
    expect(channel).toBe("buildspace:space:atlas");
    const parsed = realtimeEventSchema.parse(JSON.parse(raw));
    expect(parsed.type).toBe("conversation.message_created");
    expect(parsed.channel).toBe("space:atlas");
    expect(parsed.payload).toMatchObject({ conversationId: "c1", messageId: "m1" });
  });

  it("is a no-op without a publisher", async () => {
    await expect(
      publishRealtimeEvent(null, { type: "space.activity", channel: "space:x", payload: {} }),
    ).resolves.toBeUndefined();
    await expect(
      publishRealtimeEvent(undefined, { type: "space.activity", channel: "space:x", payload: {} }),
    ).resolves.toBeUndefined();
  });

  it("publishRealtime never throws on publisher failure", () => {
    const failing = {
      publish: vi.fn(async () => {
        throw new Error("redis down");
      }),
    };
    expect(() =>
      publishRealtime(failing as never, {
        type: "conversation.message_created",
        channel: "conversation:c1",
        payload: {},
      }),
    ).not.toThrow();
  });
});
