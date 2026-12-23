import type { SessionManagerBoundedContextLimits } from "../sessions/session-manager-core.js";

export const COMPACTION_SESSION_MAX_HYDRATION_BYTES = 16 * 1024 * 1024;
export const COMPACTION_SESSION_MAX_HYDRATION_EVENTS = 10_000;

/** The excess budget is usable only if it recovers the complete retained range. */
export function resolveAttemptSessionContextLimits(
  contextTokenBudget: number | undefined,
  finalizing: boolean,
): SessionManagerBoundedContextLimits {
  const targetBytes = Math.min(
    64 * 1024 * 1024,
    Math.max(1024, (contextTokenBudget ?? 128_000) * 8),
  );
  return {
    targetBytes,
    maxBytes: finalizing
      ? targetBytes
      : Math.max(targetBytes, COMPACTION_SESSION_MAX_HYDRATION_BYTES),
    maxEvents: COMPACTION_SESSION_MAX_HYDRATION_EVENTS,
  };
}

/** Keep full semantic context while bounding the parsed transcript graph used by compaction. */
export function resolveCompactionSessionContextLimits(): SessionManagerBoundedContextLimits {
  return {
    maxBytes: COMPACTION_SESSION_MAX_HYDRATION_BYTES,
    maxEvents: COMPACTION_SESSION_MAX_HYDRATION_EVENTS,
  };
}
