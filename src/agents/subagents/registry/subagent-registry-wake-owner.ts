import type { SubagentRunRecord } from "./subagent-registry.types.js";

/** Fence callbacks across awaits without inspecting other requesters or the transcript. */
export function captureWakeOwners(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  requesterSessionKey: string,
  ids: readonly string[],
) {
  // Async delivery callbacks may outlive the registry row or a newer
  // delivery generation for the same run. Refuse to settle either.
  const snapshots = new Map<
    string,
    { row: SubagentRunRecord; generation?: number; delivery?: number; lifecycle?: string }
  >();
  const remember = (id: string) => {
    const row = runs.get(id);
    if (row && row.requesterSessionKey === requesterSessionKey) {
      snapshots.set(id, {
        row,
        generation: row.generation,
        delivery: row.delivery?.generation,
        lifecycle: row.execution.lifecycleGeneration,
      });
    }
  };
  const current = (id: string) => {
    const old = snapshots.get(id);
    return (
      old &&
      runs.get(id) === old.row &&
      old.generation === old.row.generation &&
      old.delivery === old.row.delivery?.generation &&
      old.lifecycle === old.row.execution.lifecycleGeneration
    );
  };
  for (const id of ids) {
    remember(id);
  }

  return {
    include(batch: readonly string[]) {
      for (const id of batch) {
        if (!snapshots.has(id)) {
          remember(id);
        }
      }
      if (!batch.every(current)) {
        throw new Error("Stale requester wake transition");
      }
    },
    assertCurrent(batch: readonly string[]) {
      if (batch.some((id) => snapshots.has(id) && !current(id))) {
        throw new Error("Stale requester wake completion");
      }
    },
  };
}
