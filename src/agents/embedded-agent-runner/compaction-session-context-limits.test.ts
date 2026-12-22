import { describe, expect, it } from "vitest";
import {
  COMPACTION_SESSION_MAX_HYDRATION_BYTES,
  COMPACTION_SESSION_MAX_HYDRATION_EVENTS,
  resolveCompactionSessionContextLimits,
} from "./compaction-session-context-limits.js";

describe("compaction session context limits", () => {
  it("uses the fixed memory-safe hydration guard", () => {
    expect(resolveCompactionSessionContextLimits()).toEqual({
      maxBytes: 16 * 1024 * 1024,
      maxEvents: 10_000,
    });
    expect(COMPACTION_SESSION_MAX_HYDRATION_BYTES).toBe(16 * 1024 * 1024);
    expect(COMPACTION_SESSION_MAX_HYDRATION_EVENTS).toBe(10_000);
  });

  it("returns a fresh immutable-by-caller limit object", () => {
    const first = resolveCompactionSessionContextLimits();
    first.maxBytes = 1;

    expect(resolveCompactionSessionContextLimits().maxBytes).toBe(16 * 1024 * 1024);
  });
});
