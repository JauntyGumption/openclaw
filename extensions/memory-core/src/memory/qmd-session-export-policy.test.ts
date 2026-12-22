import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  corpusEntries: vi.fn(),
  statSessionEntryReadOnlySync: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-qmd", () => ({
  listSessionTranscriptCorpusEntriesForAgent: mocks.corpusEntries,
  statSessionEntryReadOnlySync: mocks.statSessionEntryReadOnlySync,
}));

import {
  evaluateQmdSessionExportRetention,
  planQmdSessionExportEntries,
  projectQmdSessionExportWorkload,
} from "./qmd-session-export-policy.js";

describe("QMD session export policy", () => {
  beforeEach(() => {
    mocks.corpusEntries.mockReset();
    mocks.statSessionEntryReadOnlySync.mockReset();
  });

  it("keeps mixed-corpus retention decisions source-aware", () => {
    const state = (mtimeMs: number) => ({
      absPath: "source",
      mtimeMs,
      path: "sessions/main/session.jsonl",
      size: 100,
    });
    const cases = [
      {
        corpusEntry: {
          agentId: "main",
          artifactKind: "active-session" as const,
          sessionFile: "sqlite:main:eligible",
          sessionId: "eligible",
          storePath: "/state/sessions.sqlite",
          transcriptSource: "sqlite" as const,
          updatedAtMs: 2_000,
        },
        expected: "eligible",
        sourceState: state(2_000),
      },
      {
        corpusEntry: {
          agentId: "main",
          artifactKind: "active-session" as const,
          sessionFile: "sqlite:main:expired",
          sessionId: "expired",
          storePath: "/state/sessions.sqlite",
          transcriptSource: "sqlite" as const,
          updatedAtMs: 500,
        },
        expected: "expired",
        sourceState: state(500),
      },
      {
        corpusEntry: {
          agentId: "main",
          artifactKind: "archive-artifact" as const,
          sessionFile: "/state/eligible.jsonl.reset",
          sessionId: "eligible-archive",
        },
        expected: "eligible",
        sourceState: state(2_000),
      },
      {
        corpusEntry: {
          agentId: "main",
          artifactKind: "archive-artifact" as const,
          sessionFile: "/state/expired.jsonl.reset",
          sessionId: "expired-archive",
        },
        expected: "expired",
        sourceState: state(500),
      },
      {
        corpusEntry: {
          agentId: "main",
          artifactKind: "active-session" as const,
          sessionFile: "sqlite:main:unknown",
          sessionId: "unknown",
          storePath: "/state/sessions.sqlite",
          transcriptSource: "sqlite" as const,
        },
        expected: "unknown",
        sourceState: state(2_471),
      },
    ];

    expect(
      cases.map(({ corpusEntry, sourceState }) =>
        evaluateQmdSessionExportRetention({ corpusEntry, cutoffMs: 1_000, sourceState }),
      ),
    ).toEqual(cases.map(({ expected }) => expected));
  });

  it("projects the exact default exporter corpus through read-only metadata", async () => {
    const entries = [
      {
        agentId: "main",
        artifactKind: "active-session" as const,
        sessionFile: "sqlite:main:eligible",
        sessionId: "eligible",
        storePath: "/state/sessions.sqlite",
        transcriptSource: "sqlite" as const,
        updatedAtMs: 2_000,
      },
      {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        sessionFile: "/state/expired.jsonl.reset",
        sessionId: "expired",
      },
      {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        sessionFile: "/state/eligible.jsonl.reset.zst",
        sessionId: "eligible-archive",
      },
      {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        sessionFile: "/state/unknown.jsonl.reset",
        sessionId: "unknown",
      },
    ];
    mocks.corpusEntries.mockResolvedValue(entries);
    mocks.statSessionEntryReadOnlySync
      .mockReturnValueOnce({
        absPath: entries[0].sessionFile,
        mtimeMs: 2_000,
        path: "sessions/main/eligible.jsonl",
        size: 300,
      })
      .mockReturnValueOnce({
        absPath: entries[1].sessionFile,
        mtimeMs: 500,
        path: "sessions/main/expired.jsonl",
        size: 200,
      })
      .mockReturnValueOnce({
        absPath: entries[2].sessionFile,
        mtimeMs: 2_000,
        path: "sessions/main/eligible-archive.jsonl",
        size: 50,
      })
      .mockReturnValueOnce(null);

    await expect(
      projectQmdSessionExportWorkload({
        agentId: "main",
        limits: {
          maxEligibleEntries: 10,
          maxEligibleSourceBytes: 1_000,
          maxMeasuredEntries: 10,
          maxSingleSourceBytes: 500,
        },
        nowMs: 2_000,
        retentionMs: 1_000,
      }),
    ).resolves.toEqual({
      archiveCount: 1,
      archiveSourceBytes: 50,
      complete: false,
      compressedArchiveCount: 1,
      cutoffMs: 1_000,
      eligibleCount: 2,
      expiredCount: 1,
      largestEligibleSourceBytes: 300,
      materializedArchiveBytesBounded: true,
      measuredCount: 4,
      overBudget: false,
      sqliteSourceBytes: 300,
      unknownCount: 1,
      unknownSourceBytes: 0,
    });
    expect(mocks.corpusEntries).toHaveBeenCalledWith("main", {
      includeContentRevisions: false,
      readOnly: true,
    });
    expect(mocks.statSessionEntryReadOnlySync).toHaveBeenNthCalledWith(
      1,
      entries[0].sessionFile,
      expect.objectContaining({
        agentId: "main",
        sessionId: "eligible",
        storePath: "/state/sessions.sqlite",
        updatedAtMs: 2_000,
      }),
    );
  });

  it("stops metadata measurement after the internal source-byte cap is exceeded", async () => {
    const entries = ["one", "two", "three"].map((sessionId) => ({
      agentId: "main",
      artifactKind: "archive-artifact" as const,
      sessionFile: `/state/${sessionId}.jsonl.reset`,
      sessionId,
    }));
    mocks.corpusEntries.mockResolvedValue(entries);
    mocks.statSessionEntryReadOnlySync.mockImplementation((sessionFile: string) => ({
      absPath: sessionFile,
      mtimeMs: 2_000,
      path: sessionFile,
      size: 70,
    }));

    const workload = await projectQmdSessionExportWorkload({
      agentId: "main",
      limits: {
        maxEligibleEntries: 10,
        maxEligibleSourceBytes: 100,
        maxMeasuredEntries: 10,
        maxSingleSourceBytes: 100,
      },
      nowMs: 2_000,
      retentionMs: 1_000,
    });

    expect(workload).toEqual(
      expect.objectContaining({
        complete: false,
        eligibleCount: 2,
        measuredCount: 2,
        overBudget: true,
      }),
    );
    expect(mocks.statSessionEntryReadOnlySync).toHaveBeenCalledTimes(2);
  });

  it("admits exact byte/count boundaries and rejects boundary plus one", () => {
    const mib = 1024 * 1024;
    const entry = (sessionId: string) => ({
      agentId: "main",
      artifactKind: "archive-artifact" as const,
      sessionFile: `/state/${sessionId}.jsonl.reset`,
      sessionId,
    });
    const limits = {
      maxEligibleEntries: 500,
      maxEligibleSourceBytes: 256 * mib,
      maxMeasuredEntries: 600,
      maxSingleSourceBytes: 256 * mib,
    };
    const plan = (sizes: number[]) =>
      planQmdSessionExportEntries({
        corpusEntries: sizes.map((_, index) => entry(String(index))),
        cutoffMs: 1_000,
        limits,
        statSource: (corpusEntry) => ({
          absPath: corpusEntry.sessionFile,
          mtimeMs: 2_000,
          path: corpusEntry.sessionFile,
          size: sizes[Number(corpusEntry.sessionId)] ?? 0,
        }),
      }).workload;

    expect(plan([256 * mib])).toEqual(
      expect.objectContaining({ complete: true, overBudget: false }),
    );
    expect(plan([256 * mib + 1])).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
    expect(plan([128 * mib, 128 * mib])).toEqual(
      expect.objectContaining({ complete: true, overBudget: false }),
    );
    expect(plan([128 * mib, 128 * mib + 1])).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
    expect(plan(Array.from({ length: 500 }, () => 0))).toEqual(
      expect.objectContaining({ complete: true, eligibleCount: 500, overBudget: false }),
    );
    expect(plan(Array.from({ length: 501 }, () => 0))).toEqual(
      expect.objectContaining({ complete: false, eligibleCount: 501, overBudget: true }),
    );
  });

  it("admits oversized SQLite only under the bounded protected-recall multipart rule", () => {
    const mib = 1024 * 1024;
    const limits = {
      maxEligibleEntries: 10,
      maxEligibleSourceBytes: 32 * mib,
      maxMeasuredEntries: 10,
      maxSingleSourceBytes: 16 * mib,
    };
    const sqliteEntry = {
      agentId: "main",
      artifactKind: "active-session" as const,
      sessionFile: "sqlite:main:oversized",
      sessionId: "oversized",
      storePath: "/state/sessions.sqlite",
      transcriptSource: "sqlite" as const,
      updatedAtMs: 2_000,
    };
    const rawEntry = {
      agentId: "main",
      artifactKind: "archive-artifact" as const,
      sessionFile: "/state/oversized.jsonl.reset",
      sessionId: "oversized-raw",
    };
    const compressedEntry = {
      ...rawEntry,
      sessionFile: "/state/oversized.jsonl.reset.zst",
      sessionId: "oversized-compressed",
    };
    const workload = (
      corpusEntry: typeof sqliteEntry | typeof rawEntry,
      sourceBytes: number,
      protectedRecallSqliteMaxSourceBytes?: number,
    ) =>
      planQmdSessionExportEntries({
        corpusEntries: [corpusEntry],
        cutoffMs: 1_000,
        limits,
        ...(protectedRecallSqliteMaxSourceBytes !== undefined
          ? { protectedRecallSqliteMaxSourceBytes }
          : {}),
        statSource: () => ({
          absPath: corpusEntry.sessionFile,
          mtimeMs: 2_000,
          path: corpusEntry.sessionFile,
          size: sourceBytes,
        }),
      }).workload;

    expect(workload(sqliteEntry, 24 * mib)).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
    expect(workload(sqliteEntry, 24 * mib, 24 * mib)).toEqual(
      expect.objectContaining({ complete: true, overBudget: false }),
    );
    expect(workload(sqliteEntry, 24 * mib + 1, 24 * mib)).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
    expect(workload(rawEntry, 24 * mib, 32 * mib)).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
    expect(workload(compressedEntry, 24 * mib, 32 * mib)).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );

    const mixedWorkload = (ordinarySourceBytes: number) => {
      const ordinaryEntry = {
        ...sqliteEntry,
        sessionFile: "sqlite:main:ordinary",
        sessionId: "ordinary",
      };
      return planQmdSessionExportEntries({
        corpusEntries: [ordinaryEntry, sqliteEntry],
        cutoffMs: 1_000,
        limits,
        protectedRecallSqliteMaxSourceBytes: 32 * mib,
        statSource: (corpusEntry) => ({
          absPath: corpusEntry.sessionFile,
          mtimeMs: 2_000,
          path: corpusEntry.sessionFile,
          size: corpusEntry.sessionId === "ordinary" ? ordinarySourceBytes : 24 * mib,
        }),
      }).workload;
    };

    expect(mixedWorkload(8 * mib)).toEqual(
      expect.objectContaining({ complete: true, overBudget: false }),
    );
    expect(mixedWorkload(8 * mib + 1)).toEqual(
      expect.objectContaining({ complete: false, overBudget: true }),
    );
  });

  it("does not charge expired huge sessions and marks compressed archives as bounded", () => {
    const entries = [
      {
        agentId: "main",
        artifactKind: "active-session" as const,
        sessionFile: "sqlite:main:expired",
        sessionId: "expired",
        storePath: "/state/sessions.sqlite",
        transcriptSource: "sqlite" as const,
        updatedAtMs: 500,
      },
      {
        agentId: "main",
        artifactKind: "archive-artifact" as const,
        sessionFile: "/state/eligible.jsonl.reset.zst",
        sessionId: "eligible",
      },
    ];
    const plan = planQmdSessionExportEntries({
      corpusEntries: entries,
      cutoffMs: 1_000,
      limits: {
        maxEligibleEntries: 500,
        maxEligibleSourceBytes: 256 * 1024 * 1024,
        maxMeasuredEntries: 600,
        maxSingleSourceBytes: 256 * 1024 * 1024,
      },
      statSource: (corpusEntry) => ({
        absPath: corpusEntry.sessionFile,
        mtimeMs: corpusEntry.sessionId === "expired" ? 500 : 2_000,
        path: corpusEntry.sessionFile,
        size: corpusEntry.sessionId === "expired" ? 3_210_000_000 : 10,
      }),
    });

    expect(plan.workload).toEqual(
      expect.objectContaining({
        archiveSourceBytes: 10,
        complete: true,
        compressedArchiveCount: 1,
        expiredCount: 1,
        materializedArchiveBytesBounded: true,
        overBudget: false,
        sqliteSourceBytes: 0,
      }),
    );
  });
});
