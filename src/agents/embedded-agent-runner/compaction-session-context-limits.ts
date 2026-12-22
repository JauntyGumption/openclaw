import type { SessionManagerBoundedContextLimits } from "../sessions/session-manager-core.js";

export const COMPACTION_SESSION_MAX_HYDRATION_BYTES = 16 * 1024 * 1024;
export const COMPACTION_SESSION_MAX_HYDRATION_EVENTS = 10_000;

/** Keep full semantic context while bounding the parsed transcript graph used by compaction. */
export function resolveCompactionSessionContextLimits(): SessionManagerBoundedContextLimits {
  return {
    maxBytes: COMPACTION_SESSION_MAX_HYDRATION_BYTES,
    maxEvents: COMPACTION_SESSION_MAX_HYDRATION_EVENTS,
  };
}
