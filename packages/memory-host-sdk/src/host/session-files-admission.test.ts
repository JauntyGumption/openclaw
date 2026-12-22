import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { describe, expect, it } from "vitest";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../../../src/config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../../src/state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../../../src/state/openclaw-state-db.js";
import {
  buildSessionEntry,
  listSessionTranscriptCorpusEntriesForAgent,
  statSessionEntryReadOnlySync,
} from "./session-files.js";

async function withStateDir(run: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "session-admission-test-"));
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  try {
    Reflect.set(process.env, "OPENCLAW_STATE_DIR", stateDir);
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    await run(stateDir);
  } finally {
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    if (previousStateDir === undefined) {
      Reflect.deleteProperty(process.env, "OPENCLAW_STATE_DIR");
    } else {
      Reflect.set(process.env, "OPENCLAW_STATE_DIR", previousStateDir);
    }
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    fsSync.rmSync(stateDir, { recursive: true, force: true });
  }
}

describe("session export admission metadata", () => {
  it("supports strict read-only enumeration without computing content revisions", async () => {
    await withStateDir(async (stateDir) => {
      const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
      const storePath = path.join(sessionsDir, "sessions.json");
      const sessionKey = "agent:main:main";
      fsSync.mkdirSync(sessionsDir, { recursive: true });
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        { sessionId: "session-1", updatedAt: 100 },
      );
      await appendTranscriptMessage(
        { agentId: "main", sessionId: "session-1", sessionKey, storePath },
        { message: { role: "assistant", content: "read-only transcript" } },
      );
      fsSync.writeFileSync(
        path.join(sessionsDir, "session-1.jsonl.reset.2026-02-16T22-26-33.000Z"),
        '{"type":"message","message":{"role":"assistant","content":"archived"}}\n',
      );

      const entries = await listSessionTranscriptCorpusEntriesForAgent("main", {
        includeContentRevisions: false,
        readOnly: true,
      });

      expect(entries).toHaveLength(2);
      expect(entries.every((entry) => entry.contentRevision === undefined)).toBe(true);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ artifactKind: "active-session", sessionId: "session-1" }),
          expect.objectContaining({ artifactKind: "archive-artifact", sessionId: "session-1" }),
        ]),
      );
    });
  });

  it("uses authoritative updatedAt for read-only SQLite freshness", async () => {
    await withStateDir(async (stateDir) => {
      const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
      const storePath = path.join(sessionsDir, "sessions.json");
      const sessionKey = "agent:main:main";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        { sessionId: "session-1", updatedAt: 1234 },
      );
      await appendTranscriptMessage(
        { agentId: "main", sessionId: "session-1", sessionKey, storePath },
        { message: { role: "assistant", content: "metadata only" } },
      );
      closeOpenClawAgentDatabasesForTest();

      expect(
        statSessionEntryReadOnlySync(sessionKey, {
          agentId: "main",
          sessionId: "session-1",
          sessionKey,
          storePath,
          updatedAtMs: 1234,
        }),
      ).toEqual(expect.objectContaining({ mtimeMs: 1234, size: expect.any(Number) }));
      expect(
        statSessionEntryReadOnlySync(sessionKey, {
          agentId: "main",
          sessionId: "session-1",
          sessionKey,
          storePath,
        }),
      ).toEqual(expect.objectContaining({ mtimeMs: 0 }));
    });
  });

  it("refuses an oversized file before transcript materialization", async () => {
    await withStateDir(async (stateDir) => {
      const filePath = path.join(stateDir, "oversized.jsonl");
      fsSync.writeFileSync(
        filePath,
        `${JSON.stringify({ type: "message", message: { role: "user", content: "oversized" } })}\n`,
      );

      await expect(buildSessionEntry(filePath, { maxSourceBytes: 1 })).rejects.toThrow(
        "session transcript source is",
      );
    });
  });
});
