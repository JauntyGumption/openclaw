import { describe, expect, it } from "vitest";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  prepareSessionTranscriptProjection,
  type PreparedSessionTranscriptProjection,
} from "./session-transcript-projection-rebuild.js";

type SessionTranscriptProjectionSourceRow = { seq: number; event: unknown; createdAt: number };

const SESSION_ID = "projection-session";

function row(
  seq: number,
  event: Record<string, unknown>,
  createdAt = seq * 1_000,
): SessionTranscriptProjectionSourceRow {
  return { createdAt, event, seq };
}

function projection(rows: SessionTranscriptProjectionSourceRow[]) {
  const db = openNodeSqliteDatabase(":memory:");
  try {
    db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, transcript_updated_at INTEGER);
      CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
        PRIMARY KEY (session_id, seq));`);
    db.prepare("INSERT INTO session_windows VALUES (?, ?)").run(SESSION_ID, 42);
    const insert = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)");
    for (const sourceRow of rows) {
      insert.run(SESSION_ID, sourceRow.seq, JSON.stringify(sourceRow.event), sourceRow.createdAt);
    }
    const plan = prepareSessionTranscriptProjection(db, SESSION_ID)!;
    const activeRows = plan.readActiveRows(0, Math.max(1, plan.activeEventCount));
    const ftsRows: ReturnType<typeof plan.readFtsRows>["rows"] = [];
    let cursor = 0;
    while (true) {
      const page = plan.readFtsRows(cursor, {
        maxRows: 128,
        maxTextBytes: 256 * 1024,
      });
      ftsRows.push(...page.rows);
      cursor = page.cursor;
      if (page.done) {
        break;
      }
    }
    plan.dispose();
    return { ...plan, activeRows, ftsRows };
  } finally {
    db.close();
  }
}

describe("canonical session transcript projection", () => {
  it("projects one deterministic active branch for both rebuild owners", () => {
    const result = projection([
      row(0, { id: SESSION_ID, type: "session", version: 3 }),
      row(1, {
        id: "root",
        message: { content: "root text", role: "user" },
        parentId: null,
        type: "message",
      }),
      row(2, {
        id: "abandoned",
        message: { content: "abandoned text", role: "assistant" },
        parentId: "root",
        type: "message",
      }),
      row(3, {
        id: "active",
        message: { content: "active text", role: "assistant" },
        parentId: "root",
        type: "message",
      }),
    ]);

    expect(result).toMatchObject({
      activeEventCount: 2,
      activeMessageCount: 2,
      leafEventId: "active",
      sessionId: SESSION_ID,
      sourceIndexedSeq: 3,
      sourceTranscriptUpdatedAt: 42,
    });
    expect(result.activeRows).toEqual([
      { activePosition: 0, contextEligible: 1, eventSeq: 1, messagePosition: 0 },
      { activePosition: 1, contextEligible: 1, eventSeq: 3, messagePosition: 1 },
    ]);
    expect(result.ftsRows).toEqual([
      { messageId: "root", role: "user", text: "root text", timestamp: 1_000 },
      { messageId: "active", role: "assistant", text: "active text", timestamp: 3_000 },
    ]);
  });

  it("keeps persisted row timestamps for timestamp-less and invalid-timestamp messages", () => {
    const result = projection([
      row(0, { id: SESSION_ID, type: "session", version: 3 }),
      row(
        1,
        {
          id: "old-user",
          message: { content: [{ text: "old content", type: "text" }], role: "user" },
          parentId: null,
          type: "message",
        },
        1_700_000_000_000,
      ),
      row(
        2,
        {
          id: "invalid-timestamp",
          message: { content: "still old", role: "assistant" },
          parentId: "old-user",
          timestamp: "not a date",
          type: "message",
        },
        1_700_000_001_000,
      ),
    ]);

    expect(result.ftsRows.map(({ messageId, timestamp }) => ({ messageId, timestamp }))).toEqual([
      { messageId: "old-user", timestamp: 1_700_000_000_000 },
      { messageId: "invalid-timestamp", timestamp: 1_700_000_001_000 },
    ]);
  });

  it("respects a leaf-control rewind without indexing the abandoned continuation", () => {
    const result = projection([
      row(0, { id: SESSION_ID, type: "session", version: 3 }),
      row(1, {
        id: "root",
        message: { content: "keep", role: "user" },
        parentId: null,
        type: "message",
      }),
      row(2, {
        id: "abandoned",
        message: { content: "remove", role: "assistant" },
        parentId: "root",
        type: "message",
      }),
      row(3, {
        appendParentId: "root",
        id: "rewind",
        parentId: "abandoned",
        targetId: "root",
        type: "leaf",
      }),
    ]);

    expect(result.leafEventId).toBe("root");
    expect(result.activeRows).toEqual([
      { activePosition: 0, contextEligible: 1, eventSeq: 1, messagePosition: 0 },
    ]);
    expect(result.ftsRows.map((entry) => entry.messageId)).toEqual(["root"]);
  });

  it("keeps legacy flat-message ordering and searchable identities", () => {
    const result = projection([
      row(0, { id: SESSION_ID, type: "session", version: 1 }),
      row(1, {
        id: "legacy-user",
        message: { content: "first", role: "user" },
        type: "message",
      }),
      row(2, {
        id: "legacy-assistant",
        message: { content: "second", role: "assistant" },
        type: "message",
      }),
    ]);

    expect(result.activeRows).toEqual([
      { activePosition: 0, contextEligible: 1, eventSeq: 1, messagePosition: 0 },
      { activePosition: 1, contextEligible: 1, eventSeq: 2, messagePosition: 1 },
    ]);
    expect(result.ftsRows.map((entry) => entry.messageId)).toEqual([
      "legacy-user",
      "legacy-assistant",
    ]);
    expect(result.sourceIndexedSeq).toBe(2);
  });

  it("reads prepared FTS payloads only as the consumer advances", () => {
    const db = openNodeSqliteDatabase(":memory:");
    try {
      db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, transcript_updated_at INTEGER);
        CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
          PRIMARY KEY (session_id, seq));`);
      db.prepare("INSERT INTO session_windows VALUES (?, ?)").run(SESSION_ID, 42);
      const event = (id: string, parentId: string | null, text: string) => ({
        id,
        message: { content: text, role: "user" },
        parentId,
        type: "message",
      });
      const insert = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)");
      insert.run(SESSION_ID, 1, JSON.stringify(event("first", null, "first")), 10);
      insert.run(SESSION_ID, 2, JSON.stringify(event("second", "first", "second")), 20);
      insert.run(SESSION_ID, 3, JSON.stringify(event("third", "second", "third")), 30);

      const plan = prepareSessionTranscriptProjection(db, SESSION_ID)!;
      const firstPage = plan.readFtsRows(0, { maxRows: 1, maxTextBytes: 1024 });
      expect(firstPage.rows[0]).toMatchObject({
        messageId: "first",
        text: "first",
      });
      db.prepare(
        "UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 2",
      ).run(JSON.stringify(event("second", "first", "updated")), SESSION_ID);
      db.prepare("UPDATE session_windows SET transcript_updated_at = 43 WHERE session_id = ?").run(
        SESSION_ID,
      );
      const secondPage = plan.readFtsRows(firstPage.cursor, {
        maxRows: 1,
        maxTextBytes: 1024,
      });
      expect(secondPage.rows[0]).toMatchObject({
        messageId: "second",
        text: "updated",
      });
      const thirdPage = plan.readFtsRows(secondPage.cursor, {
        maxRows: 1,
        maxTextBytes: 1024,
      });
      expect(thirdPage.rows[0]).toMatchObject({
        messageId: "third",
        text: "third",
      });
      expect(thirdPage.done).toBe(true);
      plan.dispose();
    } finally {
      db.close();
    }
  });

  it("streams a large leaf-selected path through cleared SQLite temp tables", () => {
    const db = openNodeSqliteDatabase(":memory:");
    try {
      db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, transcript_updated_at INTEGER);
        CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
          PRIMARY KEY (session_id, seq));`);
      db.prepare("INSERT INTO session_windows VALUES (?, ?)").run(SESSION_ID, 42);
      const insert = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)");
      let parentId: string | null = null;
      for (let seq = 0; seq < 5_000; seq += 1) {
        const id = `event-${seq}`;
        insert.run(
          SESSION_ID,
          seq,
          JSON.stringify({
            id,
            message: { content: `message-${seq}`, role: seq % 2 === 0 ? "user" : "assistant" },
            parentId,
            type: "message",
          }),
          seq,
        );
        parentId = id;
      }
      insert.run(
        SESSION_ID,
        5_000,
        JSON.stringify({
          appendParentId: parentId,
          id: "selected-leaf",
          parentId,
          targetId: parentId,
          type: "leaf",
        }),
        5_000,
      );

      const plan = prepareSessionTranscriptProjection(db, SESSION_ID)!;
      expect(plan.activeEventCount).toBe(5_000);
      expect(plan.leafEventId).toBe("event-4999");
      expect(plan.sourceIndexedSeq).toBe(5_000);
      expect(plan.readActiveRows(0, 5_000)).toHaveLength(5_000);
      expect(plan.readFtsRows(0, { maxRows: 5_000, maxTextBytes: 1024 * 1024 }).rows).toHaveLength(
        5_000,
      );

      const tables = db
        .prepare(
          `SELECT name FROM sqlite_temp_master
             WHERE type = 'table'
               AND name LIKE 'session_transcript_projection_%'
               AND name NOT LIKE 'session_transcript_projection_output_%'
             ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      expect(tables.map((entry) => entry.name)).toEqual([
        "session_transcript_projection_invalid_controls",
        "session_transcript_projection_navigation_nodes",
        "session_transcript_projection_reset_descendants",
        "session_transcript_projection_selected_path",
      ]);
      expect(
        db
          .prepare(
            `SELECT name FROM sqlite_temp_master
               WHERE type = 'index'
                 AND name = 'session_transcript_projection_selected_path_order'`,
          )
          .get(),
      ).toEqual({ name: "session_transcript_projection_selected_path_order" });
      for (const { name } of tables) {
        const count = db.prepare(`SELECT COUNT(*) AS count FROM temp.${name}`).get() as {
          count: number;
        };
        expect(count.count).toBe(0);
      }
      plan.dispose();
    } finally {
      db.close();
    }
  });

  it("spools prepared output rows behind bounded readers and disposes partial plans", () => {
    const db = openNodeSqliteDatabase(":memory:");
    try {
      db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, transcript_updated_at INTEGER);
        CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
          PRIMARY KEY (session_id, seq));`);
      db.prepare("INSERT INTO session_windows VALUES (?, ?)").run(SESSION_ID, 42);
      const insert = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)");
      let parentId: string | null = null;
      for (let seq = 0; seq < 5_000; seq += 1) {
        const id = `event-${seq}`;
        insert.run(
          SESSION_ID,
          seq,
          JSON.stringify({
            id,
            message: { content: `message-${seq}`, role: seq % 2 === 0 ? "user" : "assistant" },
            parentId,
            type: "message",
          }),
          seq,
        );
        parentId = id;
      }

      const plan: PreparedSessionTranscriptProjection = prepareSessionTranscriptProjection(
        db,
        SESSION_ID,
      )!;
      expect(typeof plan.readActiveRows).toBe("function");
      expect(typeof plan.readFtsRows).toBe("function");
      expect(typeof plan.dispose).toBe("function");
      expect(plan.activeEventCount).toBe(5_000);
      expect(plan.readActiveRows(0, 3)).toHaveLength(3);
      expect(plan.readFtsRows(0, { maxRows: 3, maxTextBytes: 1024 }).rows).toHaveLength(3);

      const populatedOutputTables = db
        .prepare(
          `SELECT name FROM sqlite_temp_master
             WHERE type = 'table'
               AND name LIKE 'session_transcript_projection_output_%'
             ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      expect(populatedOutputTables).toHaveLength(2);
      for (const { name } of populatedOutputTables) {
        const count = db.prepare(`SELECT COUNT(*) AS count FROM temp.${name}`).get() as {
          count: number;
        };
        expect(count.count).toBe(5_000);
      }

      plan.dispose();
      plan.dispose();
      for (const { name } of populatedOutputTables) {
        const count = db.prepare(`SELECT COUNT(*) AS count FROM temp.${name}`).get() as {
          count: number;
        };
        expect(count.count).toBe(0);
      }
      expect(() => plan.readActiveRows(0, 1)).toThrow(/disposed/i);
    } finally {
      db.close();
    }
  });
});
