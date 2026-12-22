import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../../test/helpers/temp-dir.js";
import { MID_TURN_PRECHECK_ERROR_MESSAGE } from "../../shared/midturn-precheck-marker.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  markSessionTranscriptIndexDirtyInTransaction,
  reconcileSessionTranscriptIndexInTransaction,
} from "./session-transcript-index.js";

const tempDirs: string[] = [];

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  cleanupTempDirs(tempDirs);
});

describe("SQLite transcript append", () => {
  it("canonicalizes assistant media at the generic transcript append owner", async () => {
    const stateDir = makeTempDir(tempDirs, "media-persistence-append-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    runOpenClawAgentWriteTransaction(
      (database) => {
        expect(
          appendTranscriptEventInTransaction(
            database,
            {
              agentId: "main",
              env,
              sessionId: "append-session",
              sessionKey: "agent:main:append-session",
            },
            {
              type: "message",
              id: "event-1",
              parentId: null,
              timestamp: 1000,
              message: {
                role: "assistant",
                content: "append",
                MediaPaths: ["/media/a.png"],
                MediaTypes: ["image/png"],
              },
            },
          ),
        ).toBe(true);
      },
      { agentId: "main", env },
    );
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    const row = database.db
      .prepare("SELECT event_json FROM transcript_events WHERE session_id = ? AND seq = 0")
      .get("append-session") as { event_json: string };
    const message = (JSON.parse(row.event_json) as { message: Record<string, unknown> }).message;
    expect(message).toMatchObject({ role: "assistant", content: "append" });
    expect(message).not.toHaveProperty("MediaPaths");
    expect(message).not.toHaveProperty("MediaTypes");
    expect(message["__openclaw"]).toMatchObject({
      media: [expect.objectContaining({ path: "/media/a.png", contentType: "image/png" })],
    });
  });
});

describe("mid-turn precheck rewind", () => {
  it("preserves the full history, identities and FTS through rollback, reopen and an exact rewind", () => {
    const env = { OPENCLAW_STATE_DIR: makeTempDir(tempDirs, "precheck-rollback-") };
    const opts = { agentId: "main", env };
    const scope = { ...opts, sessionId: "precheck", sessionKey: "agent:main:precheck" };
    const append = (
      event: Parameters<typeof appendTranscriptEventInTransaction>[2],
      fail = false,
    ) => {
      let rebuild = false;
      runOpenClawAgentWriteTransaction((database) => {
        expect(
          appendTranscriptEventInTransaction(database, scope, event, {
            scheduleProjectionReconcile: false,
            onProjectionReconcileNeeded: () => {
              rebuild = true;
            },
          }),
        ).toBe(true);
        if (fail) {
          throw new Error("abort transaction");
        }
      }, opts);
      return rebuild;
    };
    function snapshot() {
      const db = openOpenClawAgentDatabase(opts).db;
      const read = (sql: string) => db.prepare(sql).all(scope.sessionId);
      return {
        source: read(
          "SELECT seq,event_json FROM transcript_events WHERE session_id=? ORDER BY seq",
        ),
        identities: read(
          "SELECT event_id FROM transcript_event_identities WHERE session_id=? ORDER BY event_id",
        ),
        active: read(
          "SELECT active_position,event_seq,message_position,context_eligible FROM session_transcript_active_events WHERE session_id=? ORDER BY active_position",
        ),
        hits: read(
          "SELECT message_id,text,role,timestamp FROM session_transcript_fts WHERE session_id=? ORDER BY message_id",
        ),
        state: read(
          "SELECT leaf_event_id,active_message_count,active_event_count,indexed_seq,needs_rebuild FROM session_transcript_index_state WHERE session_id=?",
        ),
      };
    }
    expect(
      append({
        type: "message",
        id: "u",
        parentId: null,
        timestamp: 1000,
        message: { role: "user", content: "keep me" },
      }),
    ).toBe(false);
    expect(
      append({
        type: "message",
        id: "t",
        parentId: "u",
        timestamp: 1001,
        message: {
          role: "toolResult",
          toolName: "web_fetch",
          toolCallId: "call",
          isError: false,
          content: [{ type: "text", text: "x".repeat(3600) }],
        },
      }),
    ).toBe(false);
    const kept = snapshot();
    expect(
      append({
        type: "message",
        id: "e",
        parentId: "t",
        timestamp: 1002,
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: MID_TURN_PRECHECK_ERROR_MESSAGE,
          content: [{ type: "text", text: "" }],
        },
      }),
    ).toBe(false);
    const before = snapshot();
    const leaf = { type: "leaf", id: "l", targetId: "t", parentId: "e", timestamp: 1003 };
    expect(() => append(leaf, true)).toThrow("abort transaction");
    expect(snapshot()).toEqual(before);
    closeOpenClawAgentDatabasesForTest();
    expect(append(leaf)).toBe(false);
    const after = snapshot();
    expect(after.source).toHaveLength(4);
    expect(after.identities.map((x) => x.event_id)).toEqual(["e", "l", "t", "u"]);
    expect(after.active).toEqual(kept.active);
    expect(after.hits).toEqual(kept.hits);
    expect(after.state).toEqual([
      {
        leaf_event_id: "t",
        active_message_count: 2,
        active_event_count: 2,
        indexed_seq: 3,
        needs_rebuild: 0,
      },
    ]);
    expect(
      append({
        type: "message",
        id: "a",
        parentId: "t",
        timestamp: 1004,
        message: { role: "assistant", content: "continued" },
      }),
    ).toBe(false);
    const fast = snapshot();
    runOpenClawAgentWriteTransaction(({ db }) => {
      markSessionTranscriptIndexDirtyInTransaction(db, scope.sessionId);
      expect(reconcileSessionTranscriptIndexInTransaction(db, scope.sessionId)).toBe(true);
    }, opts);
    expect(snapshot()).toEqual(fast);
  });
});
