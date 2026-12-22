import path from "node:path";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  statSessionEntryReadOnlySync,
  type BuildSessionEntryOptions,
  type SessionFileState,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-qmd";

export type QmdSessionExportRetentionDecision = "eligible" | "expired" | "unknown";

export const QMD_SESSION_MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024;

export type QmdSessionExportWorkloadLimits = {
  maxEligibleEntries: number;
  maxEligibleSourceBytes: number;
  maxMeasuredEntries: number;
  maxSingleSourceBytes: number;
};

export type QmdSessionExportWorkload = {
  archiveCount: number;
  archiveSourceBytes: number;
  complete: boolean;
  compressedArchiveCount: number;
  cutoffMs: number;
  eligibleCount: number;
  expiredCount: number;
  largestEligibleSourceBytes: number;
  materializedArchiveBytesBounded: boolean;
  measuredCount: number;
  overBudget: boolean;
  sqliteSourceBytes: number;
  unknownCount: number;
  unknownSourceBytes: number;
};

export type QmdSessionExportPlannedEntry = {
  corpusEntry: SessionTranscriptCorpusEntry;
  sourceState: SessionFileState;
};

export type QmdSessionExportSnapshotEntry = {
  corpusEntry: SessionTranscriptCorpusEntry;
  retention: QmdSessionExportRetentionDecision;
  sourceState: SessionFileState | null;
};

export type QmdSessionExportAdmissionPlan = {
  entries: QmdSessionExportPlannedEntry[];
  snapshotEntries: QmdSessionExportSnapshotEntry[];
  workload: QmdSessionExportWorkload;
};

export function buildQmdSessionExportRevision(
  corpusEntry: SessionTranscriptCorpusEntry,
): string | null {
  if (!corpusEntry.contentRevision) {
    return null;
  }
  return [
    corpusEntry.contentRevision,
    corpusEntry.sessionKey ?? "",
    corpusEntry.updatedAtMs ?? "",
    corpusEntry.generatedByDreamingNarrative === true ? "dreaming" : "",
    corpusEntry.generatedByCronRun === true ? "cron" : "",
  ].join("\0");
}

function corpusEntryIdentity(corpusEntry: SessionTranscriptCorpusEntry): string {
  const sourceIdentity =
    corpusEntry.transcriptSource === "sqlite"
      ? corpusEntry.sessionFile
      : path.resolve(corpusEntry.sessionFile);
  return JSON.stringify([
    corpusEntry.agentId,
    corpusEntry.artifactKind,
    corpusEntry.transcriptSource ?? "",
    corpusEntry.sessionId,
    sourceIdentity,
    corpusEntry.storePath ? path.resolve(corpusEntry.storePath) : "",
    corpusEntry.sessionKey ?? "",
    corpusEntry.generatedByDreamingNarrative === true,
    corpusEntry.generatedByCronRun === true,
    corpusEntry.sessionKind ?? "unknown",
  ]);
}

function reconciliationSnapshot(plan: QmdSessionExportAdmissionPlan): string[] {
  return plan.snapshotEntries
    .map(({ corpusEntry, retention, sourceState }) =>
      JSON.stringify([
        corpusEntryIdentity(corpusEntry),
        retention,
        sourceState?.size ?? null,
        sourceState?.mtimeMs ?? null,
        corpusEntry.contentRevision ?? null,
        corpusEntry.artifactKind === "archive-artifact" && corpusEntry.sessionFile.endsWith(".zst"),
      ]),
    )
    .toSorted();
}

export function assertQmdSessionExportReconciliationUnchanged(
  admission: QmdSessionExportAdmissionPlan,
  finalSnapshot: QmdSessionExportAdmissionPlan,
): void {
  if (
    !finalSnapshot.workload.complete ||
    finalSnapshot.workload.overBudget ||
    !finalSnapshot.workload.materializedArchiveBytesBounded ||
    JSON.stringify(reconciliationSnapshot(finalSnapshot)) !==
      JSON.stringify(reconciliationSnapshot(admission))
  ) {
    throw new Error("qmd session export reconciliation snapshot changed during execution");
  }
}

export function refreshQmdSessionExportCorpusEntries(params: {
  admissionCorpusEntries: readonly SessionTranscriptCorpusEntry[];
  eligibleEntries: readonly SessionTranscriptCorpusEntry[];
  revisionedEntries: readonly SessionTranscriptCorpusEntry[];
}): SessionTranscriptCorpusEntry[] {
  const admittedIdentities = new Set<string>();
  for (const corpusEntry of params.admissionCorpusEntries) {
    const identity = corpusEntryIdentity(corpusEntry);
    if (admittedIdentities.has(identity)) {
      throw new Error(`qmd session export corpus contains duplicate identity ${identity}`);
    }
    admittedIdentities.add(identity);
  }
  const revisionedByIdentity = new Map<string, SessionTranscriptCorpusEntry>();
  for (const corpusEntry of params.revisionedEntries) {
    const identity = corpusEntryIdentity(corpusEntry);
    if (revisionedByIdentity.has(identity)) {
      throw new Error(`qmd session export corpus contains duplicate identity ${identity}`);
    }
    revisionedByIdentity.set(identity, corpusEntry);
  }
  if (
    revisionedByIdentity.size !== admittedIdentities.size ||
    [...admittedIdentities].some((identity) => !revisionedByIdentity.has(identity))
  ) {
    throw new Error("qmd session export corpus changed after admission");
  }
  return params.eligibleEntries.map((corpusEntry) => {
    const refreshed = revisionedByIdentity.get(corpusEntryIdentity(corpusEntry));
    if (!refreshed) {
      throw new Error("qmd session export corpus changed after admission");
    }
    return refreshed;
  });
}

export function buildQmdSessionEntryOptions(
  corpusEntry: SessionTranscriptCorpusEntry,
): BuildSessionEntryOptions {
  return {
    generatedByDreamingNarrative: corpusEntry.generatedByDreamingNarrative === true,
    generatedByCronRun: corpusEntry.generatedByCronRun === true,
    ...(corpusEntry.transcriptSource === "sqlite" && corpusEntry.storePath
      ? {
          agentId: corpusEntry.agentId,
          sessionId: corpusEntry.sessionId,
          storePath: corpusEntry.storePath,
        }
      : {}),
    ...(corpusEntry.sessionKey ? { sessionKey: corpusEntry.sessionKey } : {}),
    ...(corpusEntry.updatedAtMs !== undefined ? { updatedAtMs: corpusEntry.updatedAtMs } : {}),
    ...(corpusEntry.sessionKind ? { sessionKind: corpusEntry.sessionKind } : {}),
  };
}

export function evaluateQmdSessionExportRetention(params: {
  corpusEntry: SessionTranscriptCorpusEntry;
  cutoffMs: number | null;
  sourceState: SessionFileState | null;
}): QmdSessionExportRetentionDecision {
  if (params.cutoffMs === null) {
    return "eligible";
  }
  if (!params.sourceState) {
    return "unknown";
  }
  if (
    params.corpusEntry.transcriptSource === "sqlite" &&
    (!Number.isFinite(params.corpusEntry.updatedAtMs) || (params.corpusEntry.updatedAtMs ?? 0) <= 0)
  ) {
    return "unknown";
  }
  if (!Number.isFinite(params.sourceState.mtimeMs) || params.sourceState.mtimeMs <= 0) {
    return "unknown";
  }
  return params.sourceState.mtimeMs < params.cutoffMs ? "expired" : "eligible";
}

function assertQmdSessionExportWorkloadLimits(limits: QmdSessionExportWorkloadLimits): void {
  if (
    !Number.isSafeInteger(limits.maxMeasuredEntries) ||
    limits.maxMeasuredEntries < 1 ||
    !Number.isSafeInteger(limits.maxEligibleEntries) ||
    limits.maxEligibleEntries < 1 ||
    !Number.isSafeInteger(limits.maxEligibleSourceBytes) ||
    limits.maxEligibleSourceBytes < 0 ||
    !Number.isSafeInteger(limits.maxSingleSourceBytes) ||
    limits.maxSingleSourceBytes < 0
  ) {
    throw new Error("invalid QMD session export workload limits");
  }
}

export function isQmdMultipartSqliteSession(
  corpusEntry: SessionTranscriptCorpusEntry,
  sourceBytes: number,
): boolean {
  return (
    corpusEntry.transcriptSource === "sqlite" &&
    Boolean(corpusEntry.storePath) &&
    sourceBytes >= QMD_SESSION_MULTIPART_THRESHOLD_BYTES
  );
}

export function planQmdSessionExportEntries(params: {
  corpusEntries: readonly SessionTranscriptCorpusEntry[];
  cutoffMs: number | null;
  limits: QmdSessionExportWorkloadLimits;
  protectedRecallSqliteMaxSourceBytes?: number;
  statSource: (
    corpusEntry: SessionTranscriptCorpusEntry,
    buildOptions: BuildSessionEntryOptions,
  ) => SessionFileState | null;
}): QmdSessionExportAdmissionPlan {
  assertQmdSessionExportWorkloadLimits(params.limits);
  if (
    params.protectedRecallSqliteMaxSourceBytes !== undefined &&
    (!Number.isSafeInteger(params.protectedRecallSqliteMaxSourceBytes) ||
      params.protectedRecallSqliteMaxSourceBytes < 1)
  ) {
    throw new Error("invalid protected-recall SQLite source limit");
  }
  let ordinaryEligibleSourceBytes = 0;
  let protectedRecallOversizedSqliteSourceBytes = 0;
  const plan: QmdSessionExportAdmissionPlan = {
    entries: [],
    snapshotEntries: [],
    workload: {
      archiveCount: 0,
      archiveSourceBytes: 0,
      complete: true,
      compressedArchiveCount: 0,
      cutoffMs: params.cutoffMs ?? 0,
      eligibleCount: 0,
      expiredCount: 0,
      largestEligibleSourceBytes: 0,
      materializedArchiveBytesBounded: true,
      measuredCount: 0,
      overBudget: false,
      sqliteSourceBytes: 0,
      unknownCount: 0,
      unknownSourceBytes: 0,
    },
  };

  for (const corpusEntry of params.corpusEntries) {
    if (plan.workload.measuredCount >= params.limits.maxMeasuredEntries) {
      plan.workload.complete = false;
      plan.workload.overBudget = true;
      break;
    }
    plan.workload.measuredCount += 1;
    const buildOptions = buildQmdSessionEntryOptions(corpusEntry);
    const sourceState = params.statSource(corpusEntry, buildOptions);
    const decision = evaluateQmdSessionExportRetention({
      corpusEntry,
      cutoffMs: params.cutoffMs,
      sourceState,
    });
    plan.snapshotEntries.push({ corpusEntry, retention: decision, sourceState });
    if (!sourceState || decision === "unknown") {
      plan.workload.unknownCount += 1;
      plan.workload.unknownSourceBytes += sourceState?.size ?? 0;
      plan.workload.complete = false;
      continue;
    }
    if (decision === "expired") {
      plan.workload.expiredCount += 1;
      continue;
    }

    plan.entries.push({ corpusEntry, sourceState });
    plan.workload.eligibleCount += 1;
    plan.workload.largestEligibleSourceBytes = Math.max(
      plan.workload.largestEligibleSourceBytes,
      sourceState.size,
    );
    if (corpusEntry.artifactKind === "archive-artifact") {
      plan.workload.archiveCount += 1;
      plan.workload.archiveSourceBytes += sourceState.size;
      if (corpusEntry.sessionFile.endsWith(".zst")) {
        plan.workload.compressedArchiveCount += 1;
      }
    } else {
      plan.workload.sqliteSourceBytes += sourceState.size;
    }

    const protectedRecallOversizedSqlite =
      params.protectedRecallSqliteMaxSourceBytes !== undefined &&
      sourceState.size > params.limits.maxSingleSourceBytes &&
      isQmdMultipartSqliteSession(corpusEntry, sourceState.size);
    if (protectedRecallOversizedSqlite) {
      protectedRecallOversizedSqliteSourceBytes += sourceState.size;
    } else {
      ordinaryEligibleSourceBytes += sourceState.size;
    }

    if (
      plan.workload.eligibleCount > params.limits.maxEligibleEntries ||
      (!protectedRecallOversizedSqlite && sourceState.size > params.limits.maxSingleSourceBytes) ||
      ordinaryEligibleSourceBytes > params.limits.maxEligibleSourceBytes ||
      (params.protectedRecallSqliteMaxSourceBytes !== undefined &&
        ordinaryEligibleSourceBytes + protectedRecallOversizedSqliteSourceBytes >
          params.protectedRecallSqliteMaxSourceBytes)
    ) {
      plan.workload.complete = false;
      plan.workload.overBudget = true;
      break;
    }
  }

  return plan;
}

export async function projectQmdSessionExportWorkload(params: {
  agentId: string;
  limits: QmdSessionExportWorkloadLimits;
  nowMs?: number;
  retentionMs: number;
}): Promise<QmdSessionExportWorkload> {
  const cutoffMs = (params.nowMs ?? Date.now()) - params.retentionMs;
  const corpusEntries = await listSessionTranscriptCorpusEntriesForAgent(params.agentId, {
    includeContentRevisions: false,
    readOnly: true,
  });
  return planQmdSessionExportEntries({
    corpusEntries,
    cutoffMs,
    limits: params.limits,
    statSource: (corpusEntry, buildOptions) =>
      statSessionEntryReadOnlySync(corpusEntry.sessionFile, buildOptions),
  }).workload;
}
