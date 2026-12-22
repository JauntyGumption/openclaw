import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const recentMessageIdMocks = vi.hoisted(() => ({
  releaseRecentQueueMessageId: vi.fn(),
}));

vi.mock("./recent-message-ids.js", () => recentMessageIdMocks);

import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
  markFollowupRunEnqueued,
  startFollowupRunPreAdoptionHeartbeat,
} from "./types.js";

beforeEach(() => recentMessageIdMocks.releaseRecentQueueMessageId.mockReset());
afterEach(() => vi.useRealTimers());

describe("followup lifecycle heartbeat", () => {
  it("replaces a duplicate timer without duplicating future callbacks", async () => {
    vi.useFakeTimers();
    const lifecycle = {
      onAdopted: vi.fn(),
      onDeferredHeartbeat: vi.fn(),
      deferredHeartbeatIntervalMs: 100,
    };

    const firstStop = startFollowupRunPreAdoptionHeartbeat(lifecycle);
    const secondStop = startFollowupRunPreAdoptionHeartbeat(lifecycle);
    firstStop?.();
    await vi.advanceTimersByTimeAsync(300);

    expect(lifecycle.onDeferredHeartbeat).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(1);
    secondStop?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires the timer when the heartbeat callback throws", async () => {
    vi.useFakeTimers();
    const lifecycle = {
      onAdopted: vi.fn(),
      onDeferredHeartbeat: vi.fn(() => {
        throw new Error("heartbeat failed");
      }),
      deferredHeartbeatIntervalMs: 100,
    };

    startFollowupRunPreAdoptionHeartbeat(lifecycle);
    await vi.advanceTimersByTimeAsync(500);

    expect(lifecycle.onDeferredHeartbeat).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops renewal and abandons once when an enqueued run completes", async () => {
    vi.useFakeTimers();
    const lifecycle = {
      admission: "exclusive" as const,
      onAdopted: vi.fn(),
      onDeferred: vi.fn(),
      onDeferredHeartbeat: vi.fn(),
      deferredHeartbeatIntervalMs: 100,
      onAbandoned: vi.fn(),
    };
    const run = { turnAdoptionLifecycle: lifecycle };

    expect(markFollowupRunEnqueued(run)).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    completeFollowupRunLifecycle(run);
    completeFollowupRunLifecycle(run);
    await vi.advanceTimersByTimeAsync(500);

    expect(lifecycle.onDeferredHeartbeat).toHaveBeenCalledTimes(3);
    expect(lifecycle.onAbandoned).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases dedupe ownership before invoking abandonment", () => {
    const order: string[] = [];
    recentMessageIdMocks.releaseRecentQueueMessageId.mockImplementationOnce(() => {
      order.push("release");
    });
    const run = {
      turnAdoptionLifecycle: {
        onAdopted: vi.fn(),
        onAbandoned: vi.fn(() => {
          order.push("abandon");
        }),
      },
    };

    completeFollowupRunLifecycle(run);

    expect(order).toEqual(["release", "abandon"]);
    expect(recentMessageIdMocks.releaseRecentQueueMessageId).toHaveBeenCalledExactlyOnceWith(run);
  });

  it.each(["admitted", "completed", "aborted"] as const)(
    "does not start renewal for an already %s lifecycle",
    async (state) => {
      vi.useFakeTimers();
      const abort = new AbortController();
      const lifecycle = {
        admission: "exclusive" as const,
        abortSignal: abort.signal,
        onAdopted: vi.fn(),
        onDeferred: vi.fn(),
        onDeferredHeartbeat: vi.fn(),
        deferredHeartbeatIntervalMs: 100,
        onAbandoned: vi.fn(),
      };
      const run = { turnAdoptionLifecycle: lifecycle };
      if (state === "admitted") {
        await admitFollowupRunLifecycle(run);
      } else if (state === "completed") {
        completeFollowupRunLifecycle(run);
      } else {
        abort.abort();
      }
      try {
        markFollowupRunEnqueued(run);
        await vi.advanceTimersByTimeAsync(500);
        expect(lifecycle.onDeferredHeartbeat).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        completeFollowupRunLifecycle(run);
      }
    },
  );
});
