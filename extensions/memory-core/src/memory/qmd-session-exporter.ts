import fs from "node:fs/promises";
import path from "node:path";
import {
  createSubsystemLogger,
  isPathInside,
  root,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  buildSessionEntry,
  isSessionArchiveArtifactName,
  listSessionTranscriptCorpusEntriesForAgent,
  statSessionEntryReadOnlySync,
  statSessionEntrySync,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-qmd";
import type { ResolvedQmdConfig } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { PluginStateLeaseContext } from "openclaw/plugin-sdk/plugin-state-runtime";
import { formatSessionTranscriptMemoryHitKey } from "openclaw/plugin-sdk/session-transcript-hit";
import {
  refreshQmdSessionArtifactDocIds,
  replaceQmdSessionArtifactMappings,
  type QmdSessionArtifactMapping,
} from "../qmd-session-artifacts.js";
import { sanitizeQmdCollectionNameSegment } from "./qmd-collection-metadata.js";
import {
  assertQmdSessionExportReconciliationUnchanged,
  buildQmdSessionEntryOptions,
  buildQmdSessionExportRevision,
  evaluateQmdSessionExportRetention,
  isQmdMultipartSqliteSession,
  planQmdSessionExportEntries,
  QMD_SESSION_MULTIPART_THRESHOLD_BYTES,
  refreshQmdSessionExportCorpusEntries,
  type QmdSessionExportWorkloadLimits,
} from "./qmd-session-export-policy.js";
import {
  buildBoundedQmdSqliteSessionEntry,
  QmdSessionMultipartExporter,
  pathStatRevision,
  renderSessionMarkdown,
  type ExportedMultipartSessionState,
} from "./qmd-session-exporter-multipart.js";

const log = createSubsystemLogger("memory");
export type QmdSessionExportResourceLimits = QmdSessionExportWorkloadLimits & {
  maxAggregateLogicalBytes: number;
  maxCompressedSourceBytes: number;
  maxContentBytesPerEntry: number;
  maxDecodedBytesPerArchive: number;
  maxDecodedBytesPerRun: number;
  maxJsonlLineBytes: number;
  maxJsonlRecordsPerEntry: number;
  maxMultipartManifestBytes: number;
  maxProjectedMarkdownBytes: number;
  maxZstdWindowLog: number;
};

// Calibrated above the measured 439,295,726-byte source corpus and its
// 347,934,954-byte largest decoded archive. Amplification bounds stay finite.
export const QMD_SESSION_EXPORT_DEFAULT_LIMITS = {
  maxEligibleEntries: 500,
  maxEligibleSourceBytes: 1024 * 1024 * 1024,
  maxMeasuredEntries: 4_096,
  maxSingleSourceBytes: 256 * 1024 * 1024,
  maxAggregateLogicalBytes: 2 * 1024 * 1024 * 1024,
  maxCompressedSourceBytes: 256 * 1024 * 1024,
  maxContentBytesPerEntry: 512 * 1024 * 1024,
  maxDecodedBytesPerArchive: 512 * 1024 * 1024,
  maxDecodedBytesPerRun: 2 * 1024 * 1024 * 1024,
  maxJsonlLineBytes: 8 * 1024 * 1024,
  maxJsonlRecordsPerEntry: 500_000,
  maxMultipartManifestBytes: 1024 * 1024,
  maxProjectedMarkdownBytes: 1024 * 1024 * 1024,
  maxZstdWindowLog: 27,
} satisfies QmdSessionExportResourceLimits;

type QmdSessionExporterConfig = {
  dir: string;
  retentionMs?: number;
  collectionName: string;
  protectedRecallOnly?: boolean;
};

type BuildSearchPath = (
  collection: string,
  collectionRelativePath: string,
  workspaceRelativePath: string,
  absolutePath: string,
) => string;

type ExportedSessionState = {
  entryHash: string;
  logicalBytes: number;
  mtimeMs: number;
  projectedMarkdownBytes: number;
  revisionToken: string | null;
  target: string;
  targetRevision: string | null;
};

function resolveQmdSessionExportLimits(
  overrides: Partial<QmdSessionExportResourceLimits> | undefined,
): QmdSessionExportResourceLimits {
  const limits = { ...QMD_SESSION_EXPORT_DEFAULT_LIMITS, ...overrides };
  const integerLimits = Object.entries(limits).filter(([name]) => name !== "maxZstdWindowLog");
  if (
    integerLimits.some(([, value]) => !Number.isSafeInteger(value) || value < 1) ||
    !Number.isInteger(limits.maxZstdWindowLog) ||
    limits.maxZstdWindowLog < 10 ||
    limits.maxZstdWindowLog > 31
  ) {
    throw new Error("invalid QMD session export resource limits");
  }
  return limits;
}

function isMissingExportArtifactError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function removeExportArtifact(
  exportRoot: Awaited<ReturnType<typeof root>>,
  name: string,
): Promise<void> {
  try {
    await exportRoot.remove(name);
  } catch (error) {
    if (!isMissingExportArtifactError(error)) {
      throw error;
    }
  }
}

export class QmdSessionExporter {
  private readonly exportedSessionState = new Map<string, ExportedSessionState>();
  private readonly exportedMultipartSessionState = new Map<string, ExportedMultipartSessionState>();
  private readonly limits: QmdSessionExportResourceLimits;
  private readonly multipartExporter: QmdSessionMultipartExporter;

  constructor(
    readonly config: QmdSessionExporterConfig,
    private readonly agentId: string,
    private readonly workspaceDir: string,
    private readonly indexPath: string,
    private readonly buildSearchPath: BuildSearchPath,
    options: { limits?: Partial<QmdSessionExportResourceLimits> } = {},
  ) {
    this.limits = resolveQmdSessionExportLimits(options.limits);
    this.multipartExporter = new QmdSessionMultipartExporter(
      config.dir,
      this.limits,
      (corpusEntry) => this.sessionExportStem(corpusEntry),
    );
  }

  async exportSessions(lease: PluginStateLeaseContext): Promise<void> {
    const { signal } = lease;
    signal.throwIfAborted();
    const exportDir = this.config.dir;
    const operationStartedAtMs = Date.now();
    const cutoff =
      this.config.retentionMs === undefined ? null : operationStartedAtMs - this.config.retentionMs;
    const protectedRecallSqliteMaxSourceBytes = this.config.protectedRecallOnly
      ? this.limits.maxAggregateLogicalBytes
      : undefined;
    const admissionCorpusEntries = await listSessionTranscriptCorpusEntriesForAgent(this.agentId, {
      includeContentRevisions: false,
      readOnly: true,
    });
    signal.throwIfAborted();
    const admission = planQmdSessionExportEntries({
      corpusEntries: admissionCorpusEntries,
      cutoffMs: cutoff,
      limits: this.limits,
      ...(protectedRecallSqliteMaxSourceBytes !== undefined
        ? { protectedRecallSqliteMaxSourceBytes }
        : {}),
      statSource: (corpusEntry, buildOptions) =>
        statSessionEntryReadOnlySync(corpusEntry.sessionFile, buildOptions),
    });
    if (
      !admission.workload.complete ||
      admission.workload.overBudget ||
      !admission.workload.materializedArchiveBytesBounded
    ) {
      throw new Error(
        `qmd session export admission refused: measured=${admission.workload.measuredCount} ` +
          `eligible=${admission.workload.eligibleCount} unknown=${admission.workload.unknownCount} ` +
          `sourceBytes=${admission.workload.sqliteSourceBytes + admission.workload.archiveSourceBytes} ` +
          `largest=${admission.workload.largestEligibleSourceBytes} ` +
          `compressedArchives=${admission.workload.compressedArchiveCount}`,
      );
    }

    const revisionedCorpusEntries = await listSessionTranscriptCorpusEntriesForAgent(this.agentId);
    signal.throwIfAborted();
    const reconciliationAdmission = planQmdSessionExportEntries({
      corpusEntries: revisionedCorpusEntries,
      cutoffMs: cutoff,
      limits: this.limits,
      ...(protectedRecallSqliteMaxSourceBytes !== undefined
        ? { protectedRecallSqliteMaxSourceBytes }
        : {}),
      statSource: (corpusEntry, buildOptions) =>
        statSessionEntryReadOnlySync(corpusEntry.sessionFile, buildOptions),
    });
    if (!reconciliationAdmission.workload.complete || reconciliationAdmission.workload.overBudget) {
      throw new Error("qmd session export revisioned admission snapshot is incomplete");
    }
    const admittedCorpusEntries = refreshQmdSessionExportCorpusEntries({
      admissionCorpusEntries,
      eligibleEntries: reconciliationAdmission.entries.map(({ corpusEntry }) => corpusEntry),
      revisionedEntries: revisionedCorpusEntries,
    });

    lease.assertOwned();
    await fs.mkdir(exportDir, { recursive: true });
    signal.throwIfAborted();
    const exportRoot = await root(exportDir);
    signal.throwIfAborted();
    const keep = new Set<string>();
    const manifestKeep = new Set<string>();
    const tracked = new Set<string>();
    const artifactMappings: QmdSessionArtifactMapping[] = [];
    let decodedRunBytes = 0;
    let executedLogicalBytes = 0;
    let executedProtectedRecallOversizedSqliteSourceBytes = 0;
    let executedSourceBytes = 0;
    let projectedMarkdownBytes = 0;
    const chargeLogicalBytes = (bytes: number, sessionId: string): void => {
      executedLogicalBytes += bytes;
      if (executedLogicalBytes > this.limits.maxAggregateLogicalBytes) {
        throw new Error(`qmd session export exceeded logical byte budget for session ${sessionId}`);
      }
    };
    const chargeProjectedBytes = (bytes: number, sessionId: string): void => {
      projectedMarkdownBytes += bytes;
      if (projectedMarkdownBytes > this.limits.maxProjectedMarkdownBytes) {
        throw new Error(
          `qmd session export exceeded projected Markdown budget for session ${sessionId}`,
        );
      }
    };

    for (const corpusEntry of admittedCorpusEntries) {
      signal.throwIfAborted();
      const sessionFile = corpusEntry.sessionFile;
      const revisionToken = buildQmdSessionExportRevision(corpusEntry);
      const baseBuildOptions = buildQmdSessionEntryOptions(corpusEntry);
      const sourceState = statSessionEntrySync(sessionFile, baseBuildOptions);
      const retentionDecision = evaluateQmdSessionExportRetention({
        corpusEntry,
        cutoffMs: cutoff,
        sourceState,
      });
      if (!sourceState || retentionDecision === "unknown") {
        throw new Error(
          `cannot establish retention eligibility for session ${corpusEntry.sessionId}`,
        );
      }
      if (retentionDecision === "expired") {
        continue;
      }
      const protectedRecallOversizedSqlite =
        protectedRecallSqliteMaxSourceBytes !== undefined &&
        sourceState.size > this.limits.maxSingleSourceBytes &&
        isQmdMultipartSqliteSession(corpusEntry, sourceState.size);
      const remainingSourceBytes = this.limits.maxEligibleSourceBytes - executedSourceBytes;
      if (protectedRecallOversizedSqlite) {
        executedProtectedRecallOversizedSqliteSourceBytes += sourceState.size;
        if (
          executedProtectedRecallOversizedSqliteSourceBytes > protectedRecallSqliteMaxSourceBytes
        ) {
          throw new Error(
            `qmd session export execution exceeded protected-recall SQLite source budget for session ${corpusEntry.sessionId}`,
          );
        }
      } else {
        if (
          sourceState.size > this.limits.maxSingleSourceBytes ||
          sourceState.size > remainingSourceBytes ||
          (sessionFile.endsWith(".zst") && sourceState.size > this.limits.maxCompressedSourceBytes)
        ) {
          throw new Error(
            `qmd session export execution exceeded source budget for session ${corpusEntry.sessionId}`,
          );
        }
        executedSourceBytes += sourceState.size;
      }
      const maxSourceBytes = protectedRecallOversizedSqlite
        ? sourceState.size
        : Math.min(
            this.limits.maxSingleSourceBytes,
            sessionFile.endsWith(".zst")
              ? this.limits.maxCompressedSourceBytes
              : Number.MAX_SAFE_INTEGER,
            remainingSourceBytes,
          );
      const remainingProjectedBytes =
        this.limits.maxProjectedMarkdownBytes - projectedMarkdownBytes;
      if (remainingProjectedBytes < 1) {
        throw new Error("qmd session export exhausted projected Markdown budget");
      }
      let archiveDecodedBytes = 0;
      const buildOptions = {
        ...baseBuildOptions,
        failClosed: true,
        maxContentBytes: Math.min(this.limits.maxContentBytesPerEntry, remainingProjectedBytes),
        maxDecodedBytes: this.limits.maxDecodedBytesPerArchive,
        maxJsonlLineBytes: this.limits.maxJsonlLineBytes,
        maxJsonlRecords: this.limits.maxJsonlRecordsPerEntry,
        maxSourceBytes,
        maxZstdWindowLog: this.limits.maxZstdWindowLog,
        signal,
        ...(sessionFile.endsWith(".zst")
          ? {
              onArchiveDecodedBytes: (bytes: number) => {
                archiveDecodedBytes += bytes;
                decodedRunBytes += bytes;
                if (decodedRunBytes > this.limits.maxDecodedBytesPerRun) {
                  throw new Error("qmd session export exceeded decoded byte budget");
                }
                chargeLogicalBytes(bytes, corpusEntry.sessionId);
              },
            }
          : {}),
      };

      if (
        sourceState &&
        sourceState.size >= QMD_SESSION_MULTIPART_THRESHOLD_BYTES &&
        corpusEntry.storePath
      ) {
        chargeLogicalBytes(sourceState.size, corpusEntry.sessionId);
        const previous =
          this.exportedMultipartSessionState.get(sessionFile) ??
          (revisionToken
            ? await this.multipartExporter.loadManifest(corpusEntry, revisionToken, exportRoot)
            : undefined);
        if (
          revisionToken &&
          previous?.revisionToken === revisionToken &&
          (await this.multipartExporter.artifactsIntact(exportRoot, previous))
        ) {
          chargeProjectedBytes(previous.projectedMarkdownBytes, corpusEntry.sessionId);
          tracked.add(sessionFile);
          this.exportedSessionState.delete(sessionFile);
          this.exportedMultipartSessionState.set(sessionFile, previous);
          manifestKeep.add(path.join(exportDir, this.multipartExporter.manifestName(corpusEntry)));
          for (const artifact of previous.artifacts) {
            artifactMappings.push(
              this.buildSessionArtifactMapping(
                sessionFile,
                artifact.artifactPath,
                artifact.target,
                corpusEntry,
              ),
            );
            keep.add(artifact.target);
          }
          continue;
        }

        const next = await this.multipartExporter.exportSqliteSession({
          corpusEntry,
          exportRoot,
          lease,
          maxContentBytes: this.limits.maxContentBytesPerEntry,
          maxJsonlRecords: this.limits.maxJsonlRecordsPerEntry,
          maxProjectedBytes: remainingProjectedBytes,
          maxSourceBytes,
          previous,
          revisionToken,
        });
        if (!next) {
          throw new Error(`failed to build admitted multipart session ${corpusEntry.sessionId}`);
        }
        chargeProjectedBytes(next.projectedMarkdownBytes, corpusEntry.sessionId);
        tracked.add(sessionFile);
        this.exportedSessionState.delete(sessionFile);
        this.exportedMultipartSessionState.set(sessionFile, next);
        if (revisionToken) {
          await this.multipartExporter
            .writeManifest(corpusEntry, next, exportRoot, lease)
            .catch((err: unknown) => {
              signal.throwIfAborted();
              log.debug(
                `failed to persist qmd multipart session manifest for ${corpusEntry.sessionId}: ${String(err)}`,
              );
            });
          manifestKeep.add(path.join(exportDir, this.multipartExporter.manifestName(corpusEntry)));
        }
        for (const artifact of next.artifacts) {
          artifactMappings.push(
            this.buildSessionArtifactMapping(
              sessionFile,
              artifact.artifactPath,
              artifact.target,
              corpusEntry,
            ),
          );
          keep.add(artifact.target);
        }
        continue;
      }

      this.exportedMultipartSessionState.delete(sessionFile);
      const targetName = `${this.sessionExportStem(corpusEntry)}.md`;
      const target = path.join(exportDir, targetName);
      const state = this.exportedSessionState.get(sessionFile);
      const targetRevision =
        state?.target === target
          ? await exportRoot
              .stat(targetName)
              .then(pathStatRevision)
              .catch(() => null)
          : null;
      signal.throwIfAborted();
      if (
        revisionToken &&
        state?.revisionToken === revisionToken &&
        state.targetRevision !== null &&
        targetRevision === state.targetRevision
      ) {
        chargeLogicalBytes(state.logicalBytes, corpusEntry.sessionId);
        chargeProjectedBytes(state.projectedMarkdownBytes, corpusEntry.sessionId);
        tracked.add(sessionFile);
        artifactMappings.push(
          this.buildSessionArtifactMapping(sessionFile, targetName, target, corpusEntry),
        );
        keep.add(target);
        continue;
      }

      if (!sessionFile.endsWith(".zst")) {
        chargeLogicalBytes(sourceState.size, corpusEntry.sessionId);
      }
      const entry =
        corpusEntry.transcriptSource === "sqlite"
          ? await buildBoundedQmdSqliteSessionEntry({
              corpusEntry,
              maxContentBytes: buildOptions.maxContentBytes,
              maxJsonlRecords: buildOptions.maxJsonlRecords,
              maxSourceBytes: buildOptions.maxSourceBytes,
              signal,
            })
          : await buildSessionEntry(sessionFile, buildOptions);
      if (!entry) {
        throw new Error(`failed to build admitted session ${corpusEntry.sessionId}`);
      }
      const rendered = renderSessionMarkdown(
        entry,
        this.limits.maxProjectedMarkdownBytes - projectedMarkdownBytes,
      );
      const renderedBytes = Buffer.byteLength(rendered, "utf8");
      chargeProjectedBytes(renderedBytes, corpusEntry.sessionId);
      const needsWrite =
        !state ||
        state.target !== target ||
        state.entryHash !== entry.hash ||
        state.targetRevision === null ||
        targetRevision !== state.targetRevision;
      let nextTargetRevision = targetRevision;
      if (needsWrite) {
        lease.assertOwned();
        await exportRoot.write(targetName, rendered, { encoding: "utf-8" });
        signal.throwIfAborted();
        nextTargetRevision = await exportRoot
          .stat(targetName)
          .then(pathStatRevision)
          .catch(() => null);
        signal.throwIfAborted();
      }
      if (nextTargetRevision === null) {
        throw new Error(`cannot verify qmd session export artifact ${targetName}`);
      }
      lease.assertOwned();
      this.exportedSessionState.set(sessionFile, {
        entryHash: entry.hash,
        logicalBytes: sessionFile.endsWith(".zst") ? archiveDecodedBytes : sourceState.size,
        mtimeMs: entry.mtimeMs,
        projectedMarkdownBytes: renderedBytes,
        revisionToken,
        target,
        targetRevision: nextTargetRevision,
      });
      tracked.add(sessionFile);
      artifactMappings.push(
        this.buildSessionArtifactMapping(sessionFile, targetName, target, corpusEntry),
      );
      keep.add(target);
    }

    const finalCorpusEntries = await listSessionTranscriptCorpusEntriesForAgent(this.agentId, {
      includeContentRevisions: true,
      readOnly: true,
    });
    signal.throwIfAborted();
    const finalSnapshot = planQmdSessionExportEntries({
      corpusEntries: finalCorpusEntries,
      cutoffMs: cutoff,
      limits: this.limits,
      ...(protectedRecallSqliteMaxSourceBytes !== undefined
        ? { protectedRecallSqliteMaxSourceBytes }
        : {}),
      statSource: (corpusEntry, buildOptions) =>
        statSessionEntryReadOnlySync(corpusEntry.sessionFile, buildOptions),
    });
    assertQmdSessionExportReconciliationUnchanged(reconciliationAdmission, finalSnapshot);

    const exported = await exportRoot.list(".");
    signal.throwIfAborted();
    const staleArtifactNames = exported.filter((name) => {
      if (
        (name.startsWith(".") && name.includes(".md.stage-")) ||
        name.endsWith(".multipart.json.stage")
      ) {
        return true;
      }
      if (name.endsWith(".multipart.json")) {
        return !manifestKeep.has(path.join(exportDir, name));
      }
      return name.endsWith(".md") && !keep.has(path.join(exportDir, name));
    });

    for (const [sessionFile, state] of this.exportedSessionState) {
      if (!tracked.has(sessionFile) || !isPathInside(exportDir, state.target)) {
        lease.assertOwned();
        this.exportedSessionState.delete(sessionFile);
      }
    }
    for (const [sessionFile, state] of this.exportedMultipartSessionState) {
      if (
        !tracked.has(sessionFile) ||
        state.artifacts.some((artifact) => !isPathInside(exportDir, artifact.target))
      ) {
        lease.assertOwned();
        this.exportedMultipartSessionState.delete(sessionFile);
      }
    }

    signal.throwIfAborted();
    lease.assertOwned();
    replaceQmdSessionArtifactMappings({
      collection: this.config.collectionName,
      indexPath: this.indexPath,
      mappings: artifactMappings,
    });

    // Publish the verified replacement set before deleting stale content. If cleanup
    // then fails, the manager skips QMD update and leaves only harmless orphan files;
    // it never restores mappings that may reference an artifact already removed here.
    for (const name of staleArtifactNames) {
      signal.throwIfAborted();
      lease.assertOwned();
      await removeExportArtifact(exportRoot, name);
    }
  }

  refreshArtifactDocIds(lease: PluginStateLeaseContext): void {
    const { signal } = lease;
    signal.throwIfAborted();
    lease.assertOwned();
    try {
      refreshQmdSessionArtifactDocIds({
        assertOwned: () => lease.assertOwned(),
        collection: this.config.collectionName,
        indexPath: this.indexPath,
      });
    } catch (err) {
      signal.throwIfAborted();
      log.warn(`failed to refresh qmd session artifact identity docids: ${String(err)}`);
    }
  }

  private buildSessionArtifactMapping(
    sessionFile: string,
    artifactPath: string,
    target: string,
    corpusEntry: SessionTranscriptCorpusEntry,
  ): QmdSessionArtifactMapping {
    return {
      agentId: corpusEntry.agentId,
      archived: isSessionArchiveArtifactName(path.basename(sessionFile)),
      artifactPath,
      collection: this.config.collectionName,
      memoryKey: formatSessionTranscriptMemoryHitKey({
        agentId: corpusEntry.agentId,
        sessionId: corpusEntry.sessionId,
      }),
      searchPath: this.buildSearchPath(
        this.config.collectionName,
        artifactPath,
        path.relative(this.workspaceDir, target),
        target,
      ),
      sessionId: corpusEntry.sessionId,
    };
  }

  private sessionExportStem(corpusEntry: SessionTranscriptCorpusEntry): string {
    return corpusEntry.transcriptSource === "sqlite"
      ? corpusEntry.sessionId
      : path.basename(corpusEntry.sessionFile, ".jsonl");
  }
}

export function resolveQmdSessionExporterConfig(params: {
  qmd: ResolvedQmdConfig;
  agentId: string;
  qmdDir: string;
}): QmdSessionExporterConfig | null {
  if (!params.qmd.sessions.enabled) {
    return null;
  }
  return {
    dir: params.qmd.sessions.exportDir ?? path.join(params.qmdDir, "sessions"),
    ...(params.qmd.sessions.retentionDays
      ? { retentionMs: params.qmd.sessions.retentionDays * 24 * 60 * 60 * 1000 }
      : {}),
    collectionName: pickSessionCollectionName(params.qmd, params.agentId),
    protectedRecallOnly: !params.qmd.sessions.readable,
  };
}

function pickSessionCollectionName(qmd: ResolvedQmdConfig, agentId: string): string {
  const existing = new Set(qmd.collections.map((collection) => collection.name));
  const base = `sessions-${sanitizeQmdCollectionNameSegment(agentId)}`;
  if (!existing.has(base)) {
    return base;
  }
  let counter = 2;
  let candidate = `${base}-${counter}`;
  while (existing.has(candidate)) {
    counter += 1;
    candidate = `${base}-${counter}`;
  }
  return candidate;
}
