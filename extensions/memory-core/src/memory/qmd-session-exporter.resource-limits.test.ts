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

import { QmdSessionExporter, resolveQmdSessionExporterConfig } from "./qmd-session-exporter.js";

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

function createProtectedRecallExporter(
  tempDir: string,
  exportDir: string,
  limits: ConstructorParameters<typeof QmdSessionExporter>[5]["limits"],
) {
  return new QmdSessionExporter(
    { collectionName: "sessions-main", dir: exportDir, protectedRecallOnly: true },
    "main",
    tempDir,
    path.join(tempDir, "index.sqlite"),
    () => "unused",
    { limits },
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

describe("QmdSessionExporter resource limits", () => {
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

  it.each([
    [false, true],
    [true, false],
  ])("resolves sessions.readable=%s to protectedRecallOnly=%s", (readable, protectedRecallOnly) => {
    const qmd = {
      collections: [],
      sessions: { enabled: true, readable },
    } as unknown as Parameters<typeof resolveQmdSessionExporterConfig>[0]["qmd"];

    expect(resolveQmdSessionExporterConfig({ agentId: "main", qmd, qmdDir: "/state/qmd" })).toEqual(
      expect.objectContaining({ protectedRecallOnly }),
    );
  });

  it("treats an admitted null entry as fatal and does not publish mappings", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const entries = ["first", "second"].map((sessionId) => ({
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: `file:${sessionId}`,
        sessionFile: path.join(tempDir, `${sessionId}.jsonl.reset`),
        sessionId,
      }));
      mocks.corpusEntries.mockResolvedValue(entries);
      mocks.buildSessionEntry
        .mockResolvedValueOnce({
          absPath: entries[0].sessionFile,
          content: "User: materialized before failure",
          hash: "first",
          lineMap: [1],
          messageTimestampsMs: [1],
          mtimeMs: 1,
          path: "sessions/main/first.jsonl",
          size: 100,
        })
        .mockResolvedValueOnce(null);
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "existing.md"), "preserve", "utf8");

      await expect(
        createBasicExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow("failed to build admitted session second");

      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.readFile(path.join(exportDir, "existing.md"), "utf8")).resolves.toBe(
        "preserve",
      );
    });
  });

  it.each([
    ["exact", 100, false],
    ["plus one", 101, true],
  ])("enforces aggregate logical bytes at %s", async (_label, sourceBytes, shouldReject) => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:bounded",
        sessionFile: path.join(tempDir, "bounded.jsonl.reset"),
        sessionId: "bounded",
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, sourceBytes),
      );
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: bounded",
        hash: "bounded",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/bounded.jsonl",
        size: sourceBytes,
      });
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
        { limits: { maxAggregateLogicalBytes: 100 } },
      );

      if (shouldReject) {
        await expect(exporter.exportSessions(createLease())).rejects.toThrow(
          "qmd session export exceeded logical byte budget",
        );
        expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
        expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      } else {
        await exporter.exportSessions(createLease());
        expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(1);
      }
    });
  });

  it.each([
    ["exact", 0, false],
    ["plus one", -1, true],
  ])("enforces projected Markdown bytes at %s", async (_label, adjustment, shouldReject) => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        contentRevision: "file:projected",
        sessionFile: path.join(tempDir, "projected.jsonl.reset"),
        sessionId: "projected",
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(smallSqliteState(corpusEntry.sessionFile, 1));
      mocks.buildSessionEntry.mockResolvedValue({
        absPath: corpusEntry.sessionFile,
        content: "User: x",
        hash: "projected",
        lineMap: [1],
        messageTimestampsMs: [1],
        mtimeMs: 1,
        path: "sessions/main/projected.jsonl",
        size: 1,
      });
      const renderedBytes = Buffer.byteLength("# Session projected\n\nUser: x\n", "utf8");
      const exporter = new QmdSessionExporter(
        { collectionName: "sessions-main", dir: exportDir },
        "main",
        tempDir,
        path.join(tempDir, "index.sqlite"),
        () => "unused",
        { limits: { maxProjectedMarkdownBytes: renderedBytes + adjustment } },
      );

      if (shouldReject) {
        await expect(exporter.exportSessions(createLease())).rejects.toThrow(
          "qmd session export exceeded projected Markdown budget",
        );
        expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      } else {
        await exporter.exportSessions(createLease());
        expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(1);
      }
    });
  });

  it("routes a below-threshold SQLite export through bounded raw traversal", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:growth",
        sessionFile: "agent:main:session-growth",
        sessionId: "session-growth",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(smallSqliteState(corpusEntry.sessionFile, 1024));
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield* [];
        throw new Error("SQLite session transcript traversal exceeded admitted 1024 source bytes");
      });

      await expect(
        createBasicExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow("transcript traversal exceeded admitted 1024 source bytes");
      expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(exportDir, "session-growth.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("routes an oversized protected-recall SQLite session only through bounded multipart streaming", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const mib = 1024 * 1024;
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:oversized",
        sessionFile: "agent:main:oversized",
        sessionId: "oversized",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, 24 * mib),
      );
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart({
          content: "User: bounded oversized session",
          hash: "aaaaaaaaaaaaaaaa1111111111111111",
          partIndex: 1,
        });
      });
      const limits = {
        maxAggregateLogicalBytes: 32 * mib,
        maxEligibleSourceBytes: 16 * mib,
        maxSingleSourceBytes: 16 * mib,
      };

      await createProtectedRecallExporter(tempDir, exportDir, limits).exportSessions(createLease());

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
      expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledWith(
        corpusEntry.sessionFile,
        expect.objectContaining({
          maxContentBytes: 512 * mib,
          maxJsonlRecords: 500_000,
          maxPartBytes: 4 * mib,
          maxSourceBytes: 24 * mib,
        }),
      );
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(1);
    });
  });

  it("refuses a mixed corpus above the protected aggregate cap before traversal", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const mib = 1024 * 1024;
      const exportDir = path.join(tempDir, "exports");
      const entries = [
        {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:ordinary",
          sessionFile: "agent:main:ordinary",
          sessionId: "ordinary",
          storePath: path.join(tempDir, "sessions.json"),
          transcriptSource: "sqlite" as const,
          updatedAtMs: 1,
        },
        {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:oversized",
          sessionFile: "agent:main:oversized",
          sessionId: "oversized",
          storePath: path.join(tempDir, "sessions.json"),
          transcriptSource: "sqlite" as const,
          updatedAtMs: 1,
        },
      ];
      mocks.corpusEntries.mockResolvedValue(entries);
      mocks.statSessionEntrySync.mockImplementation((sessionFile: string) =>
        smallSqliteState(sessionFile, sessionFile.endsWith(":ordinary") ? 8 * mib + 1 : 24 * mib),
      );

      await expect(
        createProtectedRecallExporter(tempDir, exportDir, {
          maxAggregateLogicalBytes: 32 * mib,
          maxEligibleSourceBytes: 16 * mib,
          maxSingleSourceBytes: 16 * mib,
        }).exportSessions(createLease()),
      ).rejects.toThrow("qmd session export admission refused");

      expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
      expect(mocks.buildQmdSqliteSessionParts).not.toHaveBeenCalled();
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["explicit export", false, "active-session", "agent:main:oversized"],
    ["raw source", true, "archive-artifact", "/state/oversized.jsonl.reset"],
    ["compressed archive", true, "archive-artifact", "/state/oversized.jsonl.reset.zst"],
  ])(
    "refuses an oversized %s before materialization",
    async (_label, protectedRecallOnly, artifactKind, sessionFile) => {
      await withTempDir("qmd-session-exporter-", async (tempDir) => {
        const mib = 1024 * 1024;
        const exportDir = path.join(tempDir, "exports");
        const sqlite = artifactKind === "active-session";
        const corpusEntry = {
          agentId: "main",
          artifactKind: artifactKind as "active-session" | "archive-artifact",
          contentRevision: "oversized",
          sessionFile,
          sessionId: "oversized",
          ...(sqlite
            ? {
                storePath: path.join(tempDir, "sessions.json"),
                transcriptSource: "sqlite" as const,
                updatedAtMs: 1,
              }
            : {}),
        };
        mocks.corpusEntries.mockResolvedValue([corpusEntry]);
        mocks.statSessionEntrySync.mockReturnValue(smallSqliteState(sessionFile, 24 * mib));
        const exporter = new QmdSessionExporter(
          {
            collectionName: "sessions-main",
            dir: exportDir,
            ...(protectedRecallOnly ? { protectedRecallOnly: true } : {}),
          },
          "main",
          tempDir,
          path.join(tempDir, "index.sqlite"),
          () => "unused",
          {
            limits: {
              maxAggregateLogicalBytes: 32 * mib,
              maxEligibleSourceBytes: 16 * mib,
              maxSingleSourceBytes: 16 * mib,
            },
          },
        );

        await expect(exporter.exportSessions(createLease())).rejects.toThrow(
          "qmd session export admission refused",
        );
        expect(mocks.buildSessionEntry).not.toHaveBeenCalled();
        expect(mocks.buildQmdSqliteSessionParts).not.toHaveBeenCalled();
        expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
      });
    },
  );

  it("fails closed when an admitted multipart session produces no parts", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:empty",
        sessionFile: "agent:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: 1,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntrySync.mockReturnValue(
        smallSqliteState(corpusEntry.sessionFile, 16 * 1024 * 1024),
      );
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {});

      await expect(
        createBasicExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow("failed to build admitted multipart session session-1");
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
    });
  });

  it.each(["oversized", "duplicate", "excessive"])(
    "rejects a %s persisted multipart manifest and rebuilds it",
    async (caseName) => {
      await withTempDir("qmd-session-exporter-", async (tempDir) => {
        const exportDir = path.join(tempDir, "exports");
        const corpusEntry = {
          agentId: "main",
          artifactKind: "active-session" as const,
          contentRevision: "sqlite:manifest",
          sessionFile: "agent:main:session-1",
          sessionId: "session-1",
          sessionKey: "agent:main:session-1",
          storePath: path.join(tempDir, "sessions.json"),
          transcriptSource: "sqlite" as const,
          updatedAtMs: 1,
        };
        mocks.corpusEntries.mockResolvedValue([corpusEntry]);
        mocks.statSessionEntrySync.mockReturnValue(
          smallSqliteState(corpusEntry.sessionFile, 16 * 1024 * 1024),
        );
        mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
          yield multipartPart({
            content: "User: manifest part",
            hash: "aaaaaaaaaaaaaaaa1111111111111111",
            partIndex: 1,
          });
        });
        const createExporter = (
          limits: Partial<{
            maxMultipartManifestBytes: number;
            maxProjectedMarkdownBytes: number;
          }> = {},
        ) =>
          new QmdSessionExporter(
            { collectionName: "sessions-main", dir: exportDir },
            "main",
            tempDir,
            path.join(tempDir, "index.sqlite"),
            () => "unused",
            { limits },
          );

        await createExporter().exportSessions(createLease());
        const manifestPath = path.join(exportDir, ".session-1.multipart.json");
        if (caseName === "oversized") {
          await fs.writeFile(manifestPath, "x".repeat(129), "utf8");
        } else {
          const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
            artifacts: Array<{ artifactPath: string; targetRevision: string }>;
          };
          if (caseName === "duplicate") {
            parsed.artifacts.push({ ...parsed.artifacts[0] });
          } else {
            parsed.artifacts = Array.from({ length: 3 }, (_, index) => ({
              artifactPath: `session-1.part-${String(index + 1).padStart(6, "0")}.${String(index).padStart(16, "0")}.md`,
              targetRevision: `revision-${index}`,
            }));
          }
          await fs.writeFile(manifestPath, `${JSON.stringify(parsed)}\n`, "utf8");
        }
        mocks.buildQmdSqliteSessionParts.mockClear();
        const limits =
          caseName === "oversized"
            ? { maxMultipartManifestBytes: 128 }
            : caseName === "excessive"
              ? { maxProjectedMarkdownBytes: 4 * 1024 * 1024 }
              : {};

        await createExporter(limits).exportSessions(createLease());

        expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
        expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(2);
      });
    },
  );
});
