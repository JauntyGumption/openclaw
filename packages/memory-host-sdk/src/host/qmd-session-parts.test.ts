import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  afterTranscriptStats: undefined as (() => void) | undefined,
}));

vi.mock("./openclaw-runtime-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openclaw-runtime-session.js")>();
  return {
    ...actual,
    readTranscriptStatsSync: (...args: Parameters<typeof actual.readTranscriptStatsSync>) => {
      const stats = actual.readTranscriptStatsSync(...args);
      runtimeMocks.afterTranscriptStats?.();
      return stats;
    },
  };
});
import {
  readTranscriptStatsSync,
  replaceTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../../../../src/config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../../src/state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../../../src/state/openclaw-state-db.js";
import {
  buildQmdSqliteSessionParts,
  QmdSessionTranscriptGenerationChangedError,
} from "./qmd-session-parts.js";
import { buildSessionEntry } from "./session-files.js";

let tmpDir: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

beforeEach(() => {
  runtimeMocks.afterTranscriptStats = undefined;
  tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "qmd-session-parts-test-"));
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  Reflect.set(process.env, "OPENCLAW_STATE_DIR", tmpDir);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
});

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  if (previousStateDir === undefined) {
    Reflect.deleteProperty(process.env, "OPENCLAW_STATE_DIR");
  } else {
    Reflect.set(process.env, "OPENCLAW_STATE_DIR", previousStateDir);
  }
  if (previousConfigPath === undefined) {
    Reflect.deleteProperty(process.env, "OPENCLAW_CONFIG_PATH");
  } else {
    Reflect.set(process.env, "OPENCLAW_CONFIG_PATH", previousConfigPath);
  }
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  fsSync.rmSync(tmpDir, { recursive: true, force: true });
});

describe("QMD SQLite session parts", () => {
  it("refuses an oversized SQLite source before raw-delta traversal", async () => {
    const scope = {
      agentId: "main",
      sessionId: "oversized",
      sessionKey: "agent:main:chat:oversized",
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    const observedAt = Date.parse("2026-10-08T00:00:00.000Z");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: observedAt });
    expect(
      replaceTranscriptEventsSync(scope, [
        {
          type: "message",
          timestamp: observedAt,
          message: { role: "user", content: "oversized" },
        },
      ]),
    ).toBe(true);

    const iterator = buildQmdSqliteSessionParts(scope.sessionKey, {
      ...scope,
      maxSourceBytes: 1,
      updatedAtMs: observedAt,
    });

    await expect(iterator.next()).rejects.toThrow("SQLite session transcript source is");
  });

  it("rejects below-threshold growth before loading or yielding the oversized row set", async () => {
    const scope = {
      agentId: "main",
      sessionId: "first-page-growth",
      sessionKey: "agent:main:chat:first-page-growth",
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    expect(
      replaceTranscriptEventsSync(scope, [
        { type: "message", message: { role: "user", content: "first" } },
        { type: "message", message: { role: "assistant", content: "second" } },
      ]),
    ).toBe(true);
    expect(readTranscriptStatsSync(scope).sizeBytes).toBeLessThan(8 * 1024 * 1024);

    runtimeMocks.afterTranscriptStats = () => {
      runtimeMocks.afterTranscriptStats = undefined;
      expect(
        replaceTranscriptEventsSync(scope, [
          {
            type: "message",
            message: { role: "user", content: "x".repeat(384 * 1024) },
          },
        ]),
      ).toBe(true);
    };

    let observedMessages = 0;
    const yielded = [];
    const collect = async () => {
      for await (const part of buildQmdSqliteSessionParts(scope.sessionKey, {
        ...scope,
        generatedByDreamingNarrative: false,
        generatedByCronRun: false,
        maxPartBytes: 1,
        onTranscriptMessage: () => {
          observedMessages += 1;
        },
      })) {
        yielded.push(part);
      }
    };

    await expect(collect()).rejects.toThrow("transcript traversal exceeded admitted");
    expect(observedMessages).toBe(0);
    expect(yielded).toEqual([]);
  });

  it("preserves whole-session export semantics across bounded pages and parts", async () => {
    const scope = {
      agentId: "main",
      sessionId: "multipart-parity",
      sessionKey: "agent:main:chat:multipart-parity",
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    const observedAt = Date.parse("2026-10-08T00:00:00.000Z");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: observedAt });

    const records = [
      {
        type: "message",
        id: "user-1",
        timestamp: observedAt,
        message: {
          role: "user",
          content: "Owner preference.",
          __openclaw: { senderIsOwner: true },
        },
      },
      {
        type: "message",
        id: "assistant-1",
        timestamp: observedAt,
        message: { role: "assistant", content: "Derived answer." },
      },
      {
        type: "message",
        id: "heartbeat-user",
        timestamp: observedAt,
        message: {
          role: "user",
          content: "Internal poll.",
          provenance: { kind: "internal_system", sourceTool: "heartbeat" },
        },
      },
      {
        type: "message",
        id: "heartbeat-assistant",
        timestamp: observedAt,
        message: { role: "assistant", content: "Excluded heartbeat output." },
      },
      {
        type: "message",
        id: "memory-user",
        timestamp: observedAt,
        message: {
          role: "user",
          content: "Recalled text.",
          provenance: { kind: "internal_system", sourceTool: "memory_get" },
        },
      },
      {
        type: "message",
        id: "memory-assistant",
        timestamp: observedAt,
        message: { role: "assistant", content: "Excluded recalled output." },
      },
      {
        type: "message",
        id: "user-2",
        timestamp: observedAt,
        message: {
          role: "user",
          content:
            "A deliberately longer ordinary message that forces the multipart builder across several tiny test parts without changing the exported words.",
        },
      },
      {
        type: "message",
        id: "assistant-2",
        timestamp: observedAt,
        message: { role: "assistant", content: "Final ordinary answer." },
      },
    ];
    expect(replaceTranscriptEventsSync(scope, records)).toBe(true);

    const whole = await buildSessionEntry(scope.sessionKey, {
      ...scope,
      updatedAtMs: observedAt,
      generatedByDreamingNarrative: false,
      generatedByCronRun: false,
      sessionKind: "interactive",
    });
    expect(whole).not.toBeNull();

    const parts = [];
    for await (const part of buildQmdSqliteSessionParts(scope.sessionKey, {
      ...scope,
      updatedAtMs: observedAt,
      generatedByDreamingNarrative: false,
      generatedByCronRun: false,
      sessionKind: "interactive",
      maxPartBytes: 70,
      rawPageMaxBytes: 180,
      rawPageMaxEvents: 2,
    })) {
      parts.push(part);
    }

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.content).join("\n")).toBe(whole?.content);
    expect(parts.flatMap((part) => part.lineMap)).toEqual(whole?.lineMap);
    expect(parts.flatMap((part) => part.messageTimestampsMs)).toEqual(whole?.messageTimestampsMs);
    expect(parts.flatMap((part) => part.lineProvenance)).toEqual(whole?.lineProvenance);
  });

  it.each([
    ["exact", 2, false],
    ["plus one", 3, true],
  ])("enforces the raw record limit at %s", async (_label, recordCount, shouldReject) => {
    const scope = {
      agentId: "main",
      sessionId: `record-limit-${recordCount}`,
      sessionKey: `agent:main:chat:record-limit-${recordCount}`,
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    expect(
      replaceTranscriptEventsSync(
        scope,
        Array.from({ length: recordCount }, (_, index) => ({
          type: "message",
          id: `record-${index}`,
          message: { role: "user", content: `record ${index}` },
        })),
      ),
    ).toBe(true);

    const collect = async () => {
      const parts = [];
      for await (const part of buildQmdSqliteSessionParts(scope.sessionKey, {
        ...scope,
        generatedByDreamingNarrative: false,
        generatedByCronRun: false,
        maxJsonlRecords: 2,
      })) {
        parts.push(part);
      }
      return parts;
    };

    if (shouldReject) {
      await expect(collect()).rejects.toThrow("exceeded 2 JSONL records");
    } else {
      await expect(collect()).resolves.toHaveLength(1);
    }
  });

  it.each([
    ["exact", 7, false],
    ["plus one", 6, true],
  ])("enforces projected content bytes at %s", async (_label, maxContentBytes, shouldReject) => {
    const scope = {
      agentId: "main",
      sessionId: `content-limit-${maxContentBytes}`,
      sessionKey: `agent:main:chat:content-limit-${maxContentBytes}`,
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    expect(
      replaceTranscriptEventsSync(scope, [
        {
          type: "message",
          message: { role: "user", content: "x" },
        },
      ]),
    ).toBe(true);

    const iterator = buildQmdSqliteSessionParts(scope.sessionKey, {
      ...scope,
      generatedByDreamingNarrative: false,
      generatedByCronRun: false,
      maxContentBytes,
    });
    if (shouldReject) {
      await expect(iterator.next()).rejects.toThrow("content exceeded 6 bytes");
    } else {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { content: "User: x" },
      });
    }
  });

  it("propagates cancellation during record traversal before yielding a part", async () => {
    const scope = {
      agentId: "main",
      sessionId: "cancel-before-part",
      sessionKey: "agent:main:chat:cancel-before-part",
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    expect(
      replaceTranscriptEventsSync(scope, [
        {
          type: "message",
          message: { role: "user", content: "must not be yielded" },
        },
      ]),
    ).toBe(true);
    const controller = new AbortController();
    const iterator = buildQmdSqliteSessionParts(scope.sessionKey, {
      ...scope,
      generatedByDreamingNarrative: false,
      generatedByCronRun: false,
      maxPartBytes: 1024,
      onTranscriptMessage: () => controller.abort(new Error("cancel traversal")),
      signal: controller.signal,
    });

    await expect(iterator.next()).rejects.toThrow("cancel traversal");
  });

  it("fails the multipart export when the transcript generation changes between pages", async () => {
    const scope = {
      agentId: "main",
      sessionId: "multipart-rewrite",
      sessionKey: "agent:main:chat:multipart-rewrite",
      storePath: path.join(tmpDir, "agents", "main", "sessions", "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const first = {
      type: "message",
      id: "first",
      message: { role: "user", content: "first" },
    };
    const second = {
      type: "message",
      id: "second",
      message: { role: "assistant", content: "second" },
    };
    expect(replaceTranscriptEventsSync(scope, [first, second])).toBe(true);

    let rewrote = false;
    const collect = async () => {
      for await (const part of buildQmdSqliteSessionParts(scope.sessionKey, {
        ...scope,
        generatedByDreamingNarrative: false,
        generatedByCronRun: false,
        maxPartBytes: 1024,
        rawPageMaxBytes: 1024,
        rawPageMaxEvents: 1,
        onTranscriptMessage: () => {
          if (!rewrote) {
            rewrote = true;
            expect(replaceTranscriptEventsSync(scope, [first])).toBe(true);
          }
        },
      })) {
        void part;
        // Consume the generator so the next raw page observes the rewrite.
      }
    };

    await expect(collect()).rejects.toBeInstanceOf(QmdSessionTranscriptGenerationChangedError);
  });
});
