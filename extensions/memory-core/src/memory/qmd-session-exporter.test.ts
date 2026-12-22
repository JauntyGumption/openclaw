import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildQmdSqliteSessionParts: vi.fn(),
  buildSessionEntry: vi.fn(),
  corpusEntries: vi.fn(),
  replaceArtifactMappings: vi.fn(),
  statSessionEntryReadOnlySync: vi.fn(),
  statSessionEntrySync: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-qmd", () => ({
  buildQmdSqliteSessionParts: mocks.buildQmdSqliteSessionParts,
  buildSessionEntry: mocks.buildSessionEntry,
  isSessionArchiveArtifactName: () => false,
  listSessionTranscriptCorpusEntriesForAgent: mocks.corpusEntries,
  QmdSessionTranscriptGenerationChangedError: class QmdSessionTranscriptGenerationChangedError extends Error {},
  resolveSessionIdentityForTranscriptFile: () => null,
  statSessionEntryReadOnlySync: mocks.statSessionEntryReadOnlySync,
  statSessionEntrySync: mocks.statSessionEntrySync,
}));

vi.mock("../qmd-session-artifacts.js", () => ({
  refreshQmdSessionArtifactDocIds: vi.fn(),
  replaceQmdSessionArtifactMappings: mocks.replaceArtifactMappings,
}));

import { QmdSessionExporter } from "./qmd-session-exporter.js";

const createLease = () => ({
  assertOwned: vi.fn(),
  signal: new AbortController().signal,
});

function smallSqliteState(sessionFile: string, size = 100) {
  return {
    absPath: sessionFile,
    mtimeMs: 1,
    path: "sessions/main/session-1.jsonl",
    size,
  };
}

function createBasicExporter(tempDir: string, exportDir: string) {
  return new QmdSessionExporter(
    { collectionName: "sessions-main", dir: exportDir },
    "main",
    tempDir,
    path.join(tempDir, "index.sqlite"),
    () => "unused",
  );
}

function multipartPart(params: { content: string; hash: string; partIndex: number }) {
  return {
    absPath: "agent:main:session-1",
    content: params.content,
    hash: params.hash,
    lineMap: [params.partIndex],
    lineProvenance: [],
    messageTimestampsMs: [1],
    mtimeMs: 1,
    partIndex: params.partIndex,
    path: "sessions/main/session-1.jsonl",
    sessionKind: "interactive" as const,
    size: 16 * 1024 * 1024,
  };
}

describe("QmdSessionExporter", () => {
  beforeEach(() => {
    mocks.buildQmdSqliteSessionParts.mockReset();
    mocks.buildSessionEntry.mockReset();
    mocks.buildQmdSqliteSessionParts.mockImplementation(async function* (
      sessionFile: string,
      options: unknown,
    ) {
      const entry = await mocks.buildSessionEntry(sessionFile, options);
      if (entry) {
        yield { ...entry, partIndex: 1 };
      }
    });
    mocks.corpusEntries.mockReset();
    mocks.replaceArtifactMappings.mockReset();
    mocks.statSessionEntryReadOnlySync.mockReset();
    mocks.statSessionEntrySync.mockReset();
    mocks.statSessionEntrySync.mockImplementation((sessionFile: string) =>
      smallSqliteState(sessionFile),
    );
    mocks.statSessionEntryReadOnlySync.mockImplementation(
      (...args: Parameters<typeof mocks.statSessionEntrySync>) =>
        mocks.statSessionEntrySync(...args),
    );
  });

  it("filters expired small sessions and archives before parsing transcript content", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const sqliteEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      const archiveEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:1:1:100:1:1",
        sessionFile: path.join(tempDir, "session-2.jsonl.reset.2026-01-01T00-00-00Z"),
        sessionId: "session-2",
      };
      mocks.corpusEntries.mockResolvedValue([sqliteEntry, archiveEntry]);
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: sqliteEntry.sessionFile,
        content: "User: expired",
        hash: "expired",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 1 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );

      await exporter.exportSessions(createLease());

      expect(mocks.corpusEntries).toHaveBeenNthCalledWith(1, "main", {
        includeContentRevisions: false,
        readOnly: true,
      });
      expect(mocks.corpusEntries).toHaveBeenNthCalledWith(2, "main");
      expect(mocks.statSessionEntryReadOnlySync).toHaveBeenCalledTimes(6);
      expect(mocks.statSessionEntrySync).toHaveBeenCalledTimes(6);
      expect(mocks.statSessionEntrySync).toHaveBeenCalledWith(
        sqliteEntry.sessionFile,
        expect.objectContaining({
          agentId: "main",
          sessionId: "session-1",
        }),
      );
      expect(mocks.statSessionEntrySync).toHaveBeenCalledWith(
        archiveEntry.sessionFile,
        expect.not.objectContaining({ agentId: "main" }),
      );
      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [],
      });
    });
  });

  it("aborts before writes when the corpus changes after admission", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const firstEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      const addedEntry = {
        ...firstEntry,
        contentRevision: "sqlite:2:100:1:1",
        sessionFile: "sqlite:main:session-2",
        sessionId: "session-2",
      };
      mocks.corpusEntries
        .mockResolvedValueOnce([firstEntry])
        .mockResolvedValueOnce([firstEntry, addedEntry]);
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export corpus changed after admission",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.stat(exportDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("aborts retention reconciliation when source eligibility is unknown", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const archiveEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:1:1:100:1:1",
        sessionFile: path.join(tempDir, "session-2.jsonl.reset.2026-01-01T00-00-00Z"),
        sessionId: "session-2",
      };
      mocks.corpusEntries.mockResolvedValue([archiveEntry]);
      mocks.statSessionEntrySync.mockReturnValue(null);
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "existing.md"), "preserve", "utf8");
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 1 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export admission refused",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(exportDir, "existing.md"), "utf8")).resolves.toBe(
        "preserve",
      );
    });
  });

  it("filters expired multipart SQLite sessions before transcript traversal", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:16777216:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, 16 * 1024 * 1024),
      );
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 1 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );

      await exporter.exportSessions(createLease());

      expect(mocks.buildQmdSqliteSessionParts).not.toHaveBeenCalled();
      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [],
      });
    });
  });

  it("refuses an over-budget source before creating the export directory", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:314572800:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, 300 * 1024 * 1024),
      );
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export admission refused",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.buildQmdSqliteSessionParts).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.stat(exportDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("rechecks the source budget before execution", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile))
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile))
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile, 300 * 1024 * 1024));
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export execution exceeded source budget for session session-1",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.buildQmdSqliteSessionParts).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readdir(exportDir)).resolves.toEqual([]);
    });
  });

  it("admits a compressed archive with fail-closed streaming bounds", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:1:1:100:1:1",
        sessionFile: path.join(tempDir, "eligible.jsonl.reset.zst"),
        sessionId: "eligible",
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue({
        ...smallSqliteState(corpusEntry.sessionFile),
        mtimeMs: Date.now(),
      });
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: compressed",
        hash: "compressed",
        lineMap: [1],
        messageTimestampsMs: [Date.now()],
        mtimeMs: Date.now(),
        path: "sessions/main/eligible.jsonl",
        size: 100,
      });
      const exporter = createBasicExporter(tempDir, exportDir);

      await exporter.exportSessions(createLease());

      expect(mocks.buildSessionEntry).toHaveBeenCalledWith(
        corpusEntry.sessionFile,
        expect.objectContaining({
          failClosed: true,
          maxDecodedBytes: 512 * 1024 * 1024,
          maxSourceBytes: 256 * 1024 * 1024,
          maxZstdWindowLog: 27,
        }),
      );
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(1);
    });
  });

  it("aborts when the content revision changes during execution", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:2097152:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      mocks.corpusEntries
        .mockResolvedValueOnce([corpusEntry])
        .mockResolvedValueOnce([corpusEntry])
        .mockResolvedValueOnce([{ ...corpusEntry, contentRevision: "sqlite:2:2097152:1:1" }]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, 2 * 1024 * 1024),
      );
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: bounded",
        hash: "bounded",
        lineMap: [1],
        messageTimestampsMs: [Date.now()],
        mtimeMs: Date.now(),
        path: "sessions/main/session-1.jsonl",
        size: 1024 * 1024,
      });
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export reconciliation snapshot changed during execution",
      );

      expect(mocks.buildSessionEntry).toHaveBeenCalledWith(
        corpusEntry.sessionFile,
        expect.objectContaining({ maxSourceBytes: 256 * 1024 * 1024 }),
      );
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
    });
  });

  it("aborts reconciliation when a processed source grows beyond the final budget", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntryReadOnlySync
        .mockReset()
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile))
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile))
        .mockReturnValueOnce(smallSqliteState(corpusEntry.sessionFile, 300 * 1024 * 1024));
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: bounded before growth",
        hash: "bounded-before-growth",
        lineMap: [1],
        messageTimestampsMs: [Date.now()],
        mtimeMs: Date.now(),
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "existing.md"), "preserve", "utf8");
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export reconciliation snapshot changed during execution",
      );

      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(1);
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(exportDir, "existing.md"), "utf8")).resolves.toBe(
        "preserve",
      );
    });
  });

  it("aborts reconciliation when a new corpus identity appears after materialization", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: Date.now(),
      };
      const addedEntry = {
        ...corpusEntry,
        contentRevision: undefined,
        sessionFile: "sqlite:main:session-2",
        sessionId: "session-2",
      };
      mocks.corpusEntries
        .mockResolvedValueOnce([corpusEntry])
        .mockResolvedValueOnce([corpusEntry])
        .mockResolvedValueOnce([corpusEntry, addedEntry]);
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: bounded",
        hash: "bounded",
        lineMap: [1],
        messageTimestampsMs: [Date.now()],
        mtimeMs: Date.now(),
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "existing.md"), "preserve", "utf8");
      const exporter = createBasicExporter(tempDir, exportDir);

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export reconciliation snapshot changed during execution",
      );

      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(exportDir, "existing.md"), "utf8")).resolves.toBe(
        "preserve",
      );
    });
  });

  it("fails closed when a SQLite retention timestamp is absent", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:2471:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue({
        ...smallSqliteState(corpusEntry.sessionFile),
        mtimeMs: 2_471,
      });
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 1 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export admission refused",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
    });
  });

  it("matches mixed-corpus policy and refuses reconciliation when one entry is unknown", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const nowMs = Date.now();
      const storePath = path.join(tempDir, "sessions.json");
      const entries = [
        {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:1:100:1:1",
          sessionFile: "sqlite:main:eligible",
          sessionId: "eligible",
          storePath,
          transcriptSource: "sqlite" as const,
          updatedAtMs: nowMs,
        },
        {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:1:100:1:1",
          sessionFile: "sqlite:main:expired",
          sessionId: "expired",
          storePath,
          transcriptSource: "sqlite" as const,
          updatedAtMs: nowMs - 2_000,
        },
        {
          agentId: "main",
          artifactKind: "archive-artifact" as const,
          contentRevision: "file:1:1:100:1:1",
          sessionFile: path.join(tempDir, "eligible.jsonl.reset"),
          sessionId: "eligible-archive",
        },
        {
          agentId: "main",
          artifactKind: "archive-artifact" as const,
          contentRevision: "file:1:1:100:1:1",
          sessionFile: path.join(tempDir, "expired.jsonl.reset"),
          sessionId: "expired-archive",
        },
        {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:2471:100:1:1",
          sessionFile: "sqlite:main:unknown",
          sessionId: "unknown",
          storePath,
          transcriptSource: "sqlite" as const,
        },
      ];
      mocks.corpusEntries.mockResolvedValue(entries);
      mocks.statSessionEntrySync.mockImplementation((sessionFile: string) => ({
        ...smallSqliteState(sessionFile),
        mtimeMs:
          sessionFile.includes("expired") && !sessionFile.includes("eligible")
            ? nowMs - 2_000
            : nowMs,
      }));
      mocks.buildSessionEntry.mockImplementation(async (sessionFile: string) => ({
        absPath: sessionFile,
        content: `User: ${sessionFile}`,
        hash: sessionFile,
        lineMap: [1],
        messageTimestampsMs: [nowMs],
        mtimeMs: nowMs,
        path: `sessions/main/${path.basename(sessionFile)}.jsonl`,
        size: 100,
      }));
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "existing.md"), "preserve", "utf8");
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 1_000 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        "qmd session export admission refused",
      );

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(exportDir, "existing.md"), "utf8")).resolves.toBe(
        "preserve",
      );
    });
  });

  it("uses current source eligibility instead of a stale cached mtime", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const nowMs = Date.now();
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: nowMs,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue({
        ...smallSqliteState(corpusEntry.sessionFile),
        mtimeMs: nowMs,
      });
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: current",
        hash: "current",
        lineMap: [1],
        messageTimestampsMs: [nowMs],
        mtimeMs: 1,
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir, retentionMs: 60_000 },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
      );
      const lease = createLease();

      await exporter.exportSessions(lease);
      await exporter.exportSessions(lease);

      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(1);
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(2);
      await expect(fs.readFile(path.join(exportDir, "session-1.md"), "utf8")).resolves.toContain(
        "User: current",
      );
    });
  });

  it("preserves archive export behavior when retention is disabled", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:1:1:100:1:1",
        sessionFile: path.join(tempDir, "session-2.jsonl.reset.2026-01-01T00-00-00Z"),
        sessionId: "session-2",
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: archived",
        hash: "archived",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/session-2.jsonl",
        size: 100,
      });
      const exporter = createBasicExporter(tempDir, exportDir);

      await exporter.exportSessions(createLease());

      expect(mocks.statSessionEntrySync).toHaveBeenCalledTimes(4);
      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(1);
      await expect(
        fs.readFile(
          path.join(exportDir, `${path.basename(corpusEntry.sessionFile, ".jsonl")}.md`),
          "utf8",
        ),
      ).resolves.toContain("User: archived");
    });
  });

  it("skips unchanged transcript parsing by canonical corpus revision", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockImplementation(async () => [corpusEntry]);
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: first",
        hash: "first",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      const exporter = createBasicExporter(tempDir, exportDir);
      const lease = createLease();

      await exporter.exportSessions(lease);
      await exporter.exportSessions(lease);

      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(1);
      await expect(fs.readFile(path.join(exportDir, "session-1.md"), "utf8")).resolves.toContain(
        "User: first",
      );

      corpusEntry.contentRevision = "sqlite:2:200:2:2";
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: second",
        hash: "second",
        lineMap: [1],
        messageTimestampsMs: [2],
        mtimeMs: 2,
        path: "sessions/main/session-1.jsonl",
        size: 200,
      });
      await exporter.exportSessions(lease);

      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(2);
      await expect(fs.readFile(path.join(exportDir, "session-1.md"), "utf8")).resolves.toContain(
        "User: second",
      );
    });
  });

  it("atomically repairs a missing or replaced export without hashing the transcript", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:1:100:1:1",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: canonical",
        hash: "canonical",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/session-1.jsonl",
        size: 100,
      });
      const exporter = createBasicExporter(tempDir, exportDir);
      const target = path.join(exportDir, "session-1.md");
      const lease = createLease();

      await exporter.exportSessions(lease);
      await fs.writeFile(target, "corrupt", "utf8");
      await exporter.exportSessions(lease);
      await fs.rm(target);
      await exporter.exportSessions(lease);

      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(3);
      await expect(fs.readFile(target, "utf8")).resolves.toContain("User: canonical");
    });
  });

  it("skips multipart transcript traversal from a persisted manifest after restart", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:10:16777216:10:1",
        sessionFile: "agent:main:session-1",
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockImplementation(async () => [corpusEntry]);
      mocks.statSessionEntrySync.mockImplementation((sessionFile: string) =>
        smallSqliteState(sessionFile, 16 * 1024 * 1024),
      );
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart({
          content: "User: first part",
          hash: "aaaaaaaaaaaaaaaa1111111111111111",
          partIndex: 1,
        });
        yield multipartPart({
          content: "Assistant: tail",
          hash: "bbbbbbbbbbbbbbbb2222222222222222",
          partIndex: 2,
        });
      });
      const createExporter = () =>
        new QmdSessionExporter(
          { collectionName: "sessions-main", dir: exportDir },
          "main",
          tempDir,
          path.join(tempDir, "index.sqlite"),
          (collection, artifactPath) => `qmd/${collection}/${artifactPath}`,
        );
      const lease = createLease();

      await createExporter().exportSessions(lease);
      expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
      await expect(
        fs.readFile(path.join(exportDir, ".session-1.multipart.json"), "utf8"),
      ).resolves.toContain(corpusEntry.contentRevision);

      await createExporter().exportSessions(lease);

      expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
      expect(mocks.replaceArtifactMappings).toHaveBeenLastCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [
          expect.objectContaining({
            artifactPath: "session-1.part-000001.aaaaaaaaaaaaaaaa.md",
            sessionId: "session-1",
          }),
          expect.objectContaining({
            artifactPath: "session-1.part-000002.bbbbbbbbbbbbbbbb.md",
            sessionId: "session-1",
          }),
        ],
      });
    });
  });

  it("reuses intact multipart artifacts across exporter restarts", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:10:16777216:10:1",
        sessionFile: "agent:main:session-1",
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockImplementation(async () => [corpusEntry]);
      mocks.statSessionEntrySync.mockImplementation((sessionFile: string) =>
        smallSqliteState(sessionFile, 16 * 1024 * 1024),
      );
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart({
          content: "User: first part",
          hash: "aaaaaaaaaaaaaaaa1111111111111111",
          partIndex: 1,
        });
        yield multipartPart({
          content: "Assistant: tail",
          hash: "bbbbbbbbbbbbbbbb2222222222222222",
          partIndex: 2,
        });
      });

      const createExporter = () =>
        new QmdSessionExporter(
          { collectionName: "sessions-main", dir: exportDir },
          "main",
          tempDir,
          path.join(tempDir, "index.sqlite"),
          (collection, artifactPath) => `qmd/${collection}/${artifactPath}`,
        );
      const lease = createLease();

      await createExporter().exportSessions(lease);

      const firstPath = path.join(exportDir, "session-1.part-000001.aaaaaaaaaaaaaaaa.md");
      const secondPath = path.join(exportDir, "session-1.part-000002.bbbbbbbbbbbbbbbb.md");
      const historicalTime = new Date("2000-01-01T00:00:00.000Z");
      await fs.utimes(firstPath, historicalTime, historicalTime);
      await fs.utimes(secondPath, historicalTime, historicalTime);
      const beforeFirst = await fs.stat(firstPath);
      const beforeSecond = await fs.stat(secondPath);

      await createExporter().exportSessions(lease);

      expect((await fs.stat(firstPath)).mtimeMs).toBe(beforeFirst.mtimeMs);
      expect((await fs.stat(secondPath)).mtimeMs).toBe(beforeSecond.mtimeMs);
      await expect(fs.readFile(firstPath, "utf8")).resolves.toContain("User: first part");
      await expect(fs.readFile(secondPath, "utf8")).resolves.toContain("Assistant: tail");
    });
  });

  it("exports large SQLite transcripts as multiple mapped artifacts and removes stale parts", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:10:16777216:10:1",
        sessionFile: "agent:main:session-1",
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockImplementation(async () => [corpusEntry]);
      mocks.statSessionEntrySync.mockImplementation((sessionFile: string) =>
        smallSqliteState(sessionFile, 16 * 1024 * 1024),
      );
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart({
          content: "User: first part",
          hash: "aaaaaaaaaaaaaaaa1111111111111111",
          partIndex: 1,
        });
        yield multipartPart({
          content: "Assistant: old tail",
          hash: "bbbbbbbbbbbbbbbb2222222222222222",
          partIndex: 2,
        });
      });

      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        (collection, artifactPath) => `qmd/${collection}/${artifactPath}`,
      );
      const lease = createLease();

      await exporter.exportSessions(lease);

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect((await fs.readdir(exportDir)).toSorted()).toEqual([
        ".session-1.multipart.json",
        "session-1.part-000001.aaaaaaaaaaaaaaaa.md",
        "session-1.part-000002.bbbbbbbbbbbbbbbb.md",
      ]);
      expect(mocks.replaceArtifactMappings).toHaveBeenLastCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [
          expect.objectContaining({
            artifactPath: "session-1.part-000001.aaaaaaaaaaaaaaaa.md",
            sessionId: "session-1",
          }),
          expect.objectContaining({
            artifactPath: "session-1.part-000002.bbbbbbbbbbbbbbbb.md",
            sessionId: "session-1",
          }),
        ],
      });

      corpusEntry.contentRevision = "sqlite:11:16777300:11:2";
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart({
          content: "User: first part",
          hash: "aaaaaaaaaaaaaaaa1111111111111111",
          partIndex: 1,
        });
        yield multipartPart({
          content: "Assistant: new tail",
          hash: "cccccccccccccccc3333333333333333",
          partIndex: 2,
        });
      });

      await exporter.exportSessions(lease);

      expect((await fs.readdir(exportDir)).toSorted()).toEqual([
        ".session-1.multipart.json",
        "session-1.part-000001.aaaaaaaaaaaaaaaa.md",
        "session-1.part-000002.cccccccccccccccc.md",
      ]);
      expect(mocks.replaceArtifactMappings).toHaveBeenLastCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [
          expect.objectContaining({
            artifactPath: "session-1.part-000001.aaaaaaaaaaaaaaaa.md",
            sessionId: "session-1",
          }),
          expect.objectContaining({
            artifactPath: "session-1.part-000002.cccccccccccccccc.md",
            sessionId: "session-1",
          }),
        ],
      });
    });
  });
});
