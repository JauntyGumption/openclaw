import fs from "node:fs/promises";
import path from "node:path";
import {
  createSubsystemLogger,
  root,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  buildQmdSqliteSessionParts,
  QmdSessionTranscriptGenerationChangedError,
  type QmdSqliteSessionPart,
  type SessionFileEntry,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-qmd";
import type { PluginStateLeaseContext } from "openclaw/plugin-sdk/plugin-state-runtime";

const log = createSubsystemLogger("memory");
const QMD_SESSION_PART_MAX_BYTES = 4 * 1024 * 1024;
const QMD_SESSION_MULTIPART_MAX_ATTEMPTS = 3;

type BoundedQmdSessionPartsOptions = Parameters<typeof buildQmdSqliteSessionParts>[1] & {
  maxContentBytes: number;
  maxJsonlRecords: number;
  signal: AbortSignal;
};

export type QmdSessionMultipartResourceLimits = {
  maxMultipartManifestBytes: number;
  maxProjectedMarkdownBytes: number;
};

export type ExportedMultipartArtifactState = {
  artifactPath: string;
  target: string;
  targetRevision: string | null;
};

export type ExportedMultipartSessionState = {
  artifacts: ExportedMultipartArtifactState[];
  mtimeMs: number;
  projectedMarkdownBytes: number;
  revisionToken: string | null;
};

type PersistedMultipartSessionManifest = {
  artifacts: Array<{
    artifactPath: string;
    targetRevision: string;
  }>;
  mtimeMs: number;
  revisionToken: string;
  version: 1;
};

export type QmdExportRoot = Awaited<ReturnType<typeof root>>;

export async function buildBoundedQmdSqliteSessionEntry(params: {
  corpusEntry: SessionTranscriptCorpusEntry;
  maxContentBytes: number;
  maxJsonlRecords: number;
  maxSourceBytes: number;
  signal: AbortSignal;
}): Promise<SessionFileEntry | null> {
  const { corpusEntry, maxContentBytes, maxJsonlRecords, maxSourceBytes, signal } = params;
  if (corpusEntry.transcriptSource !== "sqlite" || !corpusEntry.storePath) {
    return null;
  }
  for (let attempt = 0; attempt < QMD_SESSION_MULTIPART_MAX_ATTEMPTS; attempt += 1) {
    try {
      let entry: SessionFileEntry | null = null;
      const partOptions: BoundedQmdSessionPartsOptions = {
        agentId: corpusEntry.agentId,
        sessionId: corpusEntry.sessionId,
        storePath: corpusEntry.storePath,
        ...(corpusEntry.sessionKey ? { sessionKey: corpusEntry.sessionKey } : {}),
        ...(corpusEntry.updatedAtMs !== undefined ? { updatedAtMs: corpusEntry.updatedAtMs } : {}),
        generatedByDreamingNarrative: corpusEntry.generatedByDreamingNarrative === true,
        generatedByCronRun: corpusEntry.generatedByCronRun === true,
        ...(corpusEntry.sessionKind ? { sessionKind: corpusEntry.sessionKind } : {}),
        maxContentBytes,
        maxJsonlRecords,
        maxPartBytes: maxContentBytes,
        maxSourceBytes,
        signal,
      };
      for await (const part of buildQmdSqliteSessionParts(corpusEntry.sessionFile, partOptions)) {
        signal.throwIfAborted();
        if (entry) {
          throw new Error(`bounded QMD session ${corpusEntry.sessionId} produced multiple parts`);
        }
        entry = part;
      }
      return entry;
    } catch (err) {
      if (
        err instanceof QmdSessionTranscriptGenerationChangedError &&
        attempt + 1 < QMD_SESSION_MULTIPART_MAX_ATTEMPTS
      ) {
        log.debug(
          `qmd session export generation changed for ${corpusEntry.sessionId}; retrying bounded export`,
        );
        continue;
      }
      throw err;
    }
  }
  return null;
}

export function pathStatRevision(stat: {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

export function renderSessionMarkdown(
  entry: SessionFileEntry,
  maxBytes = Number.MAX_SAFE_INTEGER,
): string {
  const header = `# Session ${path.basename(entry.path, path.extname(entry.path))}`;
  const body = entry.content?.trim().length ? entry.content.trim() : "(empty)";
  const projectedBytes = Buffer.byteLength(header, "utf8") + Buffer.byteLength(body, "utf8") + 3;
  if (projectedBytes > maxBytes) {
    throw new Error("qmd session export exceeded projected Markdown budget");
  }
  return `${header}\n\n${body}\n`;
}

async function readUtf8FileBounded(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(`qmd manifest exceeds ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalBytes = 0;
    while (totalBytes < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytes,
        buffer.length - totalBytes,
        totalBytes,
      );
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
    }
    if (totalBytes > maxBytes) {
      throw new Error(`qmd manifest exceeds ${maxBytes} bytes`);
    }
    return buffer.subarray(0, totalBytes).toString("utf8");
  } finally {
    await handle.close();
  }
}

export class QmdSessionMultipartExporter {
  constructor(
    private readonly exportDir: string,
    private readonly limits: QmdSessionMultipartResourceLimits,
    private readonly sessionExportStem: (corpusEntry: SessionTranscriptCorpusEntry) => string,
  ) {}

  async artifactsIntact(
    exportRoot: QmdExportRoot,
    state: ExportedMultipartSessionState,
  ): Promise<boolean> {
    for (const artifact of state.artifacts) {
      if (artifact.targetRevision === null) {
        return false;
      }
      const revision = await exportRoot
        .stat(artifact.artifactPath)
        .then(pathStatRevision)
        .catch(() => null);
      if (revision !== artifact.targetRevision) {
        return false;
      }
    }
    return true;
  }

  async exportSqliteSession(params: {
    corpusEntry: SessionTranscriptCorpusEntry;
    exportRoot: QmdExportRoot;
    lease: PluginStateLeaseContext;
    maxContentBytes: number;
    maxJsonlRecords: number;
    maxProjectedBytes: number;
    maxSourceBytes: number;
    previous: ExportedMultipartSessionState | undefined;
    revisionToken: string | null;
  }): Promise<ExportedMultipartSessionState | null> {
    const {
      corpusEntry,
      exportRoot,
      lease,
      maxContentBytes,
      maxJsonlRecords,
      maxProjectedBytes,
      maxSourceBytes,
      previous,
      revisionToken,
    } = params;
    if (corpusEntry.transcriptSource !== "sqlite" || !corpusEntry.storePath) {
      return null;
    }
    const sessionFile = corpusEntry.sessionFile;
    const previousByPath = new Map(
      previous?.artifacts.map((artifact) => [artifact.artifactPath, artifact]) ?? [],
    );

    for (let attempt = 0; attempt < QMD_SESSION_MULTIPART_MAX_ATTEMPTS; attempt += 1) {
      const staged: Array<{
        artifactPath: string;
        stageName: string;
        target: string;
      }> = [];
      const artifacts: ExportedMultipartArtifactState[] = [];
      const maxArtifacts = Math.ceil(maxProjectedBytes / QMD_SESSION_PART_MAX_BYTES) + 1;
      let attemptProjectedBytes = 0;
      let mtimeMs = corpusEntry.updatedAtMs ?? 0;
      try {
        const partOptions: BoundedQmdSessionPartsOptions = {
          agentId: corpusEntry.agentId,
          sessionId: corpusEntry.sessionId,
          storePath: corpusEntry.storePath,
          ...(corpusEntry.sessionKey ? { sessionKey: corpusEntry.sessionKey } : {}),
          ...(corpusEntry.updatedAtMs !== undefined
            ? { updatedAtMs: corpusEntry.updatedAtMs }
            : {}),
          generatedByDreamingNarrative: corpusEntry.generatedByDreamingNarrative === true,
          generatedByCronRun: corpusEntry.generatedByCronRun === true,
          ...(corpusEntry.sessionKind ? { sessionKind: corpusEntry.sessionKind } : {}),
          maxContentBytes,
          maxJsonlRecords,
          maxPartBytes: QMD_SESSION_PART_MAX_BYTES,
          maxSourceBytes,
          signal: lease.signal,
        };
        for await (const part of buildQmdSqliteSessionParts(sessionFile, partOptions)) {
          lease.signal.throwIfAborted();
          if (artifacts.length >= maxArtifacts) {
            throw new Error(`qmd multipart session exceeded ${maxArtifacts} artifacts`);
          }
          mtimeMs = part.mtimeMs;
          const rendered = renderSessionMarkdown(part, maxProjectedBytes - attemptProjectedBytes);
          attemptProjectedBytes += Buffer.byteLength(rendered, "utf8");
          const artifactPath = this.artifactName(corpusEntry, part);
          const target = path.join(this.exportDir, artifactPath);
          const prior = previousByPath.get(artifactPath);
          const currentRevision = await exportRoot
            .stat(artifactPath)
            .then(pathStatRevision)
            .catch(() => null);
          if (prior && prior.targetRevision !== null && currentRevision === prior.targetRevision) {
            artifacts.push({
              artifactPath,
              target,
              targetRevision: prior.targetRevision,
            });
            continue;
          }

          if (!prior && currentRevision !== null) {
            const unchanged = await fs
              .readFile(target, "utf8")
              .then((existing) => existing === rendered)
              .catch(() => false);
            if (unchanged) {
              artifacts.push({
                artifactPath,
                target,
                targetRevision: currentRevision,
              });
              continue;
            }
          }

          const stageName = `.${artifactPath}.stage-${attempt + 1}`;
          lease.assertOwned();
          await exportRoot.write(stageName, rendered, { encoding: "utf-8" });
          staged.push({ artifactPath, stageName, target });
          artifacts.push({ artifactPath, target, targetRevision: null });
        }

        if (artifacts.length === 0) {
          return null;
        }

        for (const stagedArtifact of staged) {
          lease.signal.throwIfAborted();
          lease.assertOwned();
          await fs.rename(
            path.join(this.exportDir, stagedArtifact.stageName),
            stagedArtifact.target,
          );
        }

        const finalized: ExportedMultipartArtifactState[] = [];
        for (const artifact of artifacts) {
          lease.signal.throwIfAborted();
          const targetRevision = await exportRoot
            .stat(artifact.artifactPath)
            .then(pathStatRevision)
            .catch(() => null);
          if (targetRevision === null) {
            throw new Error(`cannot verify qmd multipart artifact ${artifact.artifactPath}`);
          }
          finalized.push({ ...artifact, targetRevision });
        }
        return {
          artifacts: finalized,
          mtimeMs,
          projectedMarkdownBytes: attemptProjectedBytes,
          revisionToken,
        };
      } catch (err) {
        // A renamed content-addressed target is complete and may still be named by
        // the previous mapping set. Clean only uninstalled stages; never roll back
        // installed targets into missing paths after a later install/stat failure.
        for (const stagedArtifact of staged) {
          await exportRoot.remove(stagedArtifact.stageName).catch(() => undefined);
        }
        if (
          err instanceof QmdSessionTranscriptGenerationChangedError &&
          attempt + 1 < QMD_SESSION_MULTIPART_MAX_ATTEMPTS
        ) {
          log.debug(
            `qmd session export generation changed for ${corpusEntry.sessionId}; retrying multipart export`,
          );
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  manifestName(corpusEntry: SessionTranscriptCorpusEntry): string {
    return `.${this.sessionExportStem(corpusEntry)}.multipart.json`;
  }

  async loadManifest(
    corpusEntry: SessionTranscriptCorpusEntry,
    revisionToken: string,
    exportRoot: QmdExportRoot,
  ): Promise<ExportedMultipartSessionState | undefined> {
    const manifestName = this.manifestName(corpusEntry);
    const manifestPath = path.join(this.exportDir, manifestName);
    try {
      const parsed = JSON.parse(
        await readUtf8FileBounded(manifestPath, this.limits.maxMultipartManifestBytes),
      ) as Partial<PersistedMultipartSessionManifest>;
      if (
        parsed.version !== 1 ||
        parsed.revisionToken !== revisionToken ||
        typeof parsed.mtimeMs !== "number" ||
        !Number.isFinite(parsed.mtimeMs) ||
        !Array.isArray(parsed.artifacts)
      ) {
        return undefined;
      }
      const maxArtifacts =
        Math.ceil(this.limits.maxProjectedMarkdownBytes / QMD_SESSION_PART_MAX_BYTES) + 1;
      if (parsed.artifacts.length > maxArtifacts) {
        return undefined;
      }
      const artifacts: ExportedMultipartArtifactState[] = [];
      const stem = `${this.sessionExportStem(corpusEntry)}.part-`;
      for (const artifact of parsed.artifacts) {
        const expectedPrefix = `${stem}${String(artifacts.length + 1).padStart(6, "0")}.`;
        if (
          !artifact ||
          typeof artifact.artifactPath !== "string" ||
          typeof artifact.targetRevision !== "string" ||
          path.basename(artifact.artifactPath) !== artifact.artifactPath ||
          !artifact.artifactPath.startsWith(expectedPrefix) ||
          !/^[a-f0-9]{16}\.md$/.test(artifact.artifactPath.slice(expectedPrefix.length))
        ) {
          return undefined;
        }
        artifacts.push({
          artifactPath: artifact.artifactPath,
          target: path.join(this.exportDir, artifact.artifactPath),
          targetRevision: artifact.targetRevision,
        });
      }
      if (artifacts.length === 0) {
        return undefined;
      }
      const state: ExportedMultipartSessionState = {
        artifacts,
        mtimeMs: parsed.mtimeMs,
        projectedMarkdownBytes: 0,
        revisionToken,
      };
      if (!(await this.artifactsIntact(exportRoot, state))) {
        return undefined;
      }
      state.projectedMarkdownBytes = await this.projectedBytes(exportRoot, state);
      return state;
    } catch {
      return undefined;
    }
  }

  async writeManifest(
    corpusEntry: SessionTranscriptCorpusEntry,
    state: ExportedMultipartSessionState,
    exportRoot: QmdExportRoot,
    lease: PluginStateLeaseContext,
  ): Promise<void> {
    if (!state.revisionToken || state.artifacts.some((artifact) => !artifact.targetRevision)) {
      return;
    }
    const manifestName = this.manifestName(corpusEntry);
    const stageName = `${manifestName}.stage`;
    const manifest: PersistedMultipartSessionManifest = {
      artifacts: state.artifacts.map((artifact) => ({
        artifactPath: artifact.artifactPath,
        targetRevision: artifact.targetRevision as string,
      })),
      mtimeMs: state.mtimeMs,
      revisionToken: state.revisionToken,
      version: 1,
    };
    const serialized = `${JSON.stringify(manifest)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > this.limits.maxMultipartManifestBytes) {
      throw new Error(`qmd manifest exceeds ${this.limits.maxMultipartManifestBytes} bytes`);
    }
    lease.assertOwned();
    await exportRoot.write(stageName, serialized, { encoding: "utf-8" });
    lease.signal.throwIfAborted();
    lease.assertOwned();
    await fs.rename(path.join(this.exportDir, stageName), path.join(this.exportDir, manifestName));
  }

  private artifactName(
    corpusEntry: SessionTranscriptCorpusEntry,
    part: QmdSqliteSessionPart,
  ): string {
    const partNumber = String(part.partIndex).padStart(6, "0");
    const contentKey = part.hash.slice(0, 16);
    return `${this.sessionExportStem(corpusEntry)}.part-${partNumber}.${contentKey}.md`;
  }

  private async projectedBytes(
    exportRoot: QmdExportRoot,
    state: ExportedMultipartSessionState,
  ): Promise<number> {
    let bytes = 0;
    for (const artifact of state.artifacts) {
      bytes += (await exportRoot.stat(artifact.artifactPath)).size;
      if (bytes > this.limits.maxProjectedMarkdownBytes) {
        throw new Error("qmd multipart artifacts exceeded projected Markdown budget");
      }
    }
    return bytes;
  }
}
