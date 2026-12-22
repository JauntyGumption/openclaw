import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildQmdSqliteSessionParts: vi.fn(),
  buildSessionEntry: vi.fn(),
  corpusEntries: vi.fn(),
  replaceArtifactMappings: vi.fn(),
  rootTransform: vi.fn(),
  statSessionEntryReadOnlySync: vi.fn(),
  statSessionEntrySync: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-foundation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-engine-foundation")>();
  return {
    ...actual,
    root: async (...args: Parameters<typeof actual.root>) =>
      mocks.rootTransform(await actual.root(...args)),
  };
});

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-qmd", () => ({
  buildQmdSqliteSessionParts: mocks.buildQmdSqliteSessionParts,
  buildSessionEntry: mocks.buildSessionEntry,
  isSessionArchiveArtifactName: () => false,
  listSessionTranscriptCorpusEntriesForAgent: mocks.corpusEntries,
  QmdSessionTranscriptGenerationChangedError: class QmdSessionTranscriptGenerationChangedError extends Error {},
  statSessionEntryReadOnlySync: mocks.statSessionEntryReadOnlySync,
  statSessionEntrySync: mocks.statSessionEntrySync,
}));

vi.mock("../qmd-session-artifacts.js", () => ({
  refreshQmdSessionArtifactDocIds: vi.fn(),
  replaceQmdSessionArtifactMappings: mocks.replaceArtifactMappings,
}));

import type { QmdExportRoot } from "./qmd-session-exporter-multipart.js";
import { QmdSessionExporter } from "./qmd-session-exporter.js";

type ExportRootOverrides = Partial<Pick<QmdExportRoot, "list" | "remove" | "stat" | "write">>;

const createLease = () => ({
  assertOwned: vi.fn(),
  signal: new AbortController().signal,
});

function sourceState(sessionFile: string, mtimeMs: number, size = 100) {
  return {
    absPath: sessionFile,
    mtimeMs,
    path: "sessions/main/session-1.jsonl",
    size,
  };
}

function createExporter(tempDir: string, exportDir: string) {
  return new QmdSessionExporter(
    { collectionName: "sessions-main", dir: exportDir, retentionMs: 1_000 },
    "main",
    tempDir,
    path.join(tempDir, "index.sqlite"),
    () => "unused",
  );
}

function createMultipartEntry(tempDir: string) {
  return {
    agentId: "main",
    artifactKind: "active-session" as const,
    contentRevision: "sqlite:manifest",
    sessionFile: "agent:main:session-1",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    storePath: path.join(tempDir, "sessions.json"),
    transcriptSource: "sqlite" as const,
    updatedAtMs: Date.now(),
  };
}

function multipartPart() {
  return {
    absPath: "agent:main:session-1",
    content: "User: multipart",
    hash: "aaaaaaaaaaaaaaaa1111111111111111",
    lineMap: [1],
    lineProvenance: [],
    messageTimestampsMs: [1],
    mtimeMs: 1,
    partIndex: 1,
    path: "sessions/main/session-1.jsonl",
    sessionKind: "interactive" as const,
    size: 16 * 1024 * 1024,
  };
}

function overrideExportRoot(
  exportRoot: QmdExportRoot,
  overrides: ExportRootOverrides,
): QmdExportRoot {
  return new Proxy(exportRoot, {
    get(target, property, receiver) {
      if (Object.hasOwn(overrides, property)) {
        return Reflect.get(overrides, property);
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("QmdSessionExporter adversarial reconciliation", () => {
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
    mocks.rootTransform.mockReset();
    mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) => exportRoot);
    mocks.statSessionEntryReadOnlySync.mockReset();
    mocks.statSessionEntrySync.mockReset();
  });

  it("executes the revisioned admission set after a stable expired-to-eligible transition", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const nowMs = Date.now();
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:eligible",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: nowMs,
      };
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntryReadOnlySync
        .mockReturnValueOnce(sourceState(corpusEntry.sessionFile, nowMs - 2_000))
        .mockReturnValueOnce(sourceState(corpusEntry.sessionFile, nowMs))
        .mockReturnValueOnce(sourceState(corpusEntry.sessionFile, nowMs));
      mocks.statSessionEntrySync.mockReturnValue(sourceState(corpusEntry.sessionFile, nowMs));
      mocks.buildSessionEntry.mockResolvedValue({
        ...sourceState(corpusEntry.sessionFile, nowMs),
        content: "User: newly eligible",
        hash: "newly-eligible",
        lineMap: [1],
        lineProvenance: [],
        messageTimestampsMs: [nowMs],
        sessionKind: "interactive",
      });

      await createExporter(tempDir, exportDir).exportSessions(createLease());

      expect(mocks.statSessionEntryReadOnlySync).toHaveBeenCalledTimes(3);
      expect(mocks.buildSessionEntry).toHaveBeenCalledTimes(1);
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [expect.objectContaining({ sessionId: "session-1" })],
      });
      await expect(fs.readFile(path.join(exportDir, "session-1.md"), "utf8")).resolves.toContain(
        "User: newly eligible",
      );
    });
  });

  it("does not replace mappings when the authoritative export listing fails", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      mocks.corpusEntries.mockResolvedValue([]);
      mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) =>
        overrideExportRoot(exportRoot, {
          list: vi.fn().mockRejectedValue(new Error("list fault")),
        }),
      );

      await expect(
        createExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow("list fault");
      expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["manifest", ".stale.multipart.json"],
    ["Markdown", "stale.md"],
  ])("publishes empty mappings before a stale %s removal failure", async (_kind, staleName) => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, staleName), "stale", "utf8");
      mocks.corpusEntries.mockResolvedValue([]);
      const remove = vi.fn().mockRejectedValue(new Error(`remove fault: ${staleName}`));
      mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) =>
        overrideExportRoot(exportRoot, { remove }),
      );

      await expect(
        createExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow(`remove fault: ${staleName}`);
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledWith({
        collection: "sessions-main",
        indexPath: path.join(tempDir, "index.sqlite"),
        mappings: [],
      });
      expect(mocks.replaceArtifactMappings.mock.invocationCallOrder[0]).toBeLessThan(
        remove.mock.invocationCallOrder[0]!,
      );
      await expect(fs.readFile(path.join(exportDir, staleName), "utf8")).resolves.toBe("stale");
    });
  });

  it("keeps new mappings after partial stale cleanup fails", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const nowMs = Date.now();
      const corpusEntry = {
        agentId: "main",
        artifactKind: "active-session" as const,
        contentRevision: "sqlite:active",
        sessionFile: "sqlite:main:session-1",
        sessionId: "session-1",
        storePath: path.join(tempDir, "sessions.json"),
        transcriptSource: "sqlite" as const,
        updatedAtMs: nowMs,
      };
      await fs.mkdir(exportDir, { recursive: true });
      await fs.writeFile(path.join(exportDir, "stale-first.md"), "first", "utf8");
      await fs.writeFile(path.join(exportDir, "stale-second.md"), "second", "utf8");
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntryReadOnlySync.mockReturnValue(
        sourceState(corpusEntry.sessionFile, nowMs),
      );
      mocks.statSessionEntrySync.mockReturnValue(sourceState(corpusEntry.sessionFile, nowMs));
      mocks.buildSessionEntry.mockResolvedValue({
        ...sourceState(corpusEntry.sessionFile, nowMs),
        content: "User: active",
        hash: "active",
        lineMap: [1],
        lineProvenance: [],
        messageTimestampsMs: [nowMs],
        sessionKind: "interactive",
      });
      let remove: ReturnType<typeof vi.fn>;
      mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) => {
        remove = vi.fn(async (name: string) => {
          if (name === "stale-first.md") {
            await exportRoot.remove(name);
            return;
          }
          throw new Error(`remove fault: ${name}`);
        });
        return overrideExportRoot(exportRoot, {
          list: vi.fn().mockResolvedValue(["stale-first.md", "stale-second.md", "session-1.md"]),
          remove,
        });
      });

      await expect(
        createExporter(tempDir, exportDir).exportSessions(createLease()),
      ).rejects.toThrow("remove fault: stale-second.md");
      const published = mocks.replaceArtifactMappings.mock.calls.at(-1)?.[0] as {
        mappings: Array<{ artifactPath: string }>;
      };
      expect(published.mappings.map((mapping) => mapping.artifactPath)).toEqual(["session-1.md"]);
      expect(mocks.replaceArtifactMappings.mock.invocationCallOrder[0]).toBeLessThan(
        remove!.mock.invocationCallOrder[0]!,
      );
      await expect(fs.stat(path.join(exportDir, "stale-first.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.readFile(path.join(exportDir, "stale-second.md"), "utf8")).resolves.toBe(
        "second",
      );
      await expect(
        fs.stat(path.join(exportDir, published.mappings[0]!.artifactPath)),
      ).resolves.toBeDefined();
    });
  });

  it.each(["single", "multipart"])(
    "fails when the final %s artifact cannot be statted",
    async (kind) => {
      await withTempDir("qmd-session-exporter-", async (tempDir) => {
        const exportDir = path.join(tempDir, "exports");
        const nowMs = Date.now();
        const multipart = kind === "multipart";
        const corpusEntry = multipart
          ? createMultipartEntry(tempDir)
          : {
              agentId: "main",
              artifactKind: "active-session" as const,
              contentRevision: "sqlite:single",
              sessionFile: "sqlite:main:session-1",
              sessionId: "session-1",
              storePath: path.join(tempDir, "sessions.json"),
              transcriptSource: "sqlite" as const,
              updatedAtMs: nowMs,
            };
        const size = multipart ? 16 * 1024 * 1024 : 100;
        mocks.corpusEntries.mockResolvedValue([corpusEntry]);
        mocks.statSessionEntryReadOnlySync.mockReturnValue(
          sourceState(corpusEntry.sessionFile, nowMs, size),
        );
        mocks.statSessionEntrySync.mockReturnValue(
          sourceState(corpusEntry.sessionFile, nowMs, size),
        );
        mocks.buildSessionEntry.mockResolvedValue({
          ...sourceState(corpusEntry.sessionFile, nowMs),
          content: "User: single",
          hash: "single",
          lineMap: [1],
          lineProvenance: [],
          messageTimestampsMs: [nowMs],
          sessionKind: "interactive",
        });
        mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
          yield multipartPart();
        });
        mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) =>
          overrideExportRoot(exportRoot, {
            stat: vi.fn().mockRejectedValue(new Error("post-write stat fault")),
          }),
        );

        await expect(
          createExporter(tempDir, exportDir).exportSessions(createLease()),
        ).rejects.toThrow(
          multipart
            ? "cannot verify qmd multipart artifact"
            : "cannot verify qmd session export artifact",
        );
        expect(mocks.replaceArtifactMappings).not.toHaveBeenCalled();
        if (multipart) {
          expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledWith(
            corpusEntry.sessionFile,
            expect.objectContaining({
              maxContentBytes: 512 * 1024 * 1024,
              maxJsonlRecords: 500_000,
              signal: expect.any(AbortSignal),
            }),
          );
        }
      });
    },
  );

  it("leaves an installed multipart target statable when later verification fails", async () => {
    await withTempDir("qmd-session-exporter-", async (tempDir) => {
      const exportDir = path.join(tempDir, "exports");
      const corpusEntry = createMultipartEntry(tempDir);
      const state = sourceState(corpusEntry.sessionFile, Date.now(), 16 * 1024 * 1024);
      mocks.corpusEntries.mockResolvedValue([corpusEntry]);
      mocks.statSessionEntryReadOnlySync.mockReturnValue(state);
      mocks.statSessionEntrySync.mockReturnValue(state);
      mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
        yield multipartPart();
      });
      const exporter = createExporter(tempDir, exportDir);
      await exporter.exportSessions(createLease());

      const artifactPath = "session-1.part-000001.aaaaaaaaaaaaaaaa.md";
      const target = path.join(exportDir, artifactPath);
      await fs.writeFile(target, "force replacement", "utf8");
      corpusEntry.contentRevision = "sqlite:replacement";
      mocks.rootTransform.mockImplementation((exportRoot: QmdExportRoot) => {
        let statCalls = 0;
        return overrideExportRoot(exportRoot, {
          stat: vi.fn(async (name: string) => {
            statCalls += 1;
            if (statCalls === 2) {
              throw new Error("later stat fault");
            }
            return await exportRoot.stat(name);
          }),
        });
      });

      await expect(exporter.exportSessions(createLease())).rejects.toThrow(
        `cannot verify qmd multipart artifact ${artifactPath}`,
      );
      expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(1);
      await expect(fs.stat(target)).resolves.toBeDefined();
      await expect(fs.readFile(target, "utf8")).resolves.toContain("User: multipart");
    });
  });

  it.each(["traversal", "absolute", "nested", "short-part", "bad-key", "gap"])(
    "rejects a %s persisted artifact path and safely rebuilds",
    async (caseName) => {
      await withTempDir("qmd-session-exporter-", async (tempDir) => {
        const exportDir = path.join(tempDir, "exports");
        const corpusEntry = createMultipartEntry(tempDir);
        const state = sourceState(corpusEntry.sessionFile, Date.now(), 16 * 1024 * 1024);
        mocks.corpusEntries.mockResolvedValue([corpusEntry]);
        mocks.statSessionEntryReadOnlySync.mockReturnValue(state);
        mocks.statSessionEntrySync.mockReturnValue(state);
        mocks.buildQmdSqliteSessionParts.mockImplementation(async function* () {
          yield multipartPart();
        });
        const firstExporter = createExporter(tempDir, exportDir);
        await firstExporter.exportSessions(createLease());

        const manifestPath = path.join(exportDir, ".session-1.multipart.json");
        const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
          artifacts: Array<{ artifactPath: string; targetRevision: string }>;
        };
        const canonical = "session-1.part-000001.aaaaaaaaaaaaaaaa.md";
        const invalidPaths: Record<string, string> = {
          absolute: path.join(tempDir, canonical),
          "bad-key": "session-1.part-000001.gggggggggggggggg.md",
          gap: "session-1.part-000002.aaaaaaaaaaaaaaaa.md",
          nested: `nested/${canonical}`,
          "short-part": "session-1.part-1.aaaaaaaaaaaaaaaa.md",
          traversal: `../${canonical}`,
        };
        parsed.artifacts[0].artifactPath = invalidPaths[caseName];
        await fs.writeFile(manifestPath, `${JSON.stringify(parsed)}\n`, "utf8");
        mocks.buildQmdSqliteSessionParts.mockClear();

        await createExporter(tempDir, exportDir).exportSessions(createLease());

        expect(mocks.buildQmdSqliteSessionParts).toHaveBeenCalledTimes(1);
        expect(mocks.replaceArtifactMappings).toHaveBeenCalledTimes(2);
        await expect(fs.readFile(manifestPath, "utf8")).resolves.toContain(canonical);
      });
    },
  );
});
