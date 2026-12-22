import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  extractTranscriptIndexEntry,
  type TranscriptIndexEntry,
} from "./session-transcript-projection-entry.js";

export type PreparedSessionTranscriptActiveRow = {
  activePosition: number;
  contextEligible: 0 | 1;
  eventSeq: number;
  messagePosition: number | null;
};

type ProjectionOutputSource = {
  db: DatabaseSync;
  row: (seq: number) => { created_at: number; event_json: string } | undefined;
};

const PROJECTION_OUTPUT_ACTIVE_TABLE = "session_transcript_projection_output_active";
const PROJECTION_OUTPUT_FTS_TABLE = "session_transcript_projection_output_fts";

function normalizePageLimit(value: number, label: string): number {
  const normalized = Math.floor(value);
  if (!Number.isFinite(normalized) || normalized <= 0) {
    throw new Error(`${label} must be a positive finite integer`);
  }
  return normalized;
}

export function createProjectionOutputSpool(source: ProjectionOutputSource) {
  const { db } = source;
  const planId = randomUUID();
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_OUTPUT_ACTIVE_TABLE} (
      plan_id TEXT NOT NULL,
      active_position INTEGER NOT NULL,
      context_eligible INTEGER NOT NULL,
      event_seq INTEGER NOT NULL,
      message_position INTEGER,
      PRIMARY KEY (plan_id, active_position)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_OUTPUT_FTS_TABLE} (
      plan_id TEXT NOT NULL,
      fts_position INTEGER NOT NULL,
      event_seq INTEGER NOT NULL,
      PRIMARY KEY (plan_id, fts_position)
    ) WITHOUT ROWID;
  `);
  const insertActive = db.prepare(
    `INSERT INTO temp.${PROJECTION_OUTPUT_ACTIVE_TABLE}
       (plan_id, active_position, context_eligible, event_seq, message_position)
       VALUES (?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    `INSERT INTO temp.${PROJECTION_OUTPUT_FTS_TABLE}
       (plan_id, fts_position, event_seq) VALUES (?, ?, ?)`,
  );
  const readActive = db.prepare(
    `SELECT active_position, context_eligible, event_seq, message_position
       FROM temp.${PROJECTION_OUTPUT_ACTIVE_TABLE}
      WHERE plan_id = ? AND active_position >= ?
      ORDER BY active_position LIMIT ?`,
  );
  const readFtsCandidates = db.prepare(
    `SELECT fts_position, event_seq
       FROM temp.${PROJECTION_OUTPUT_FTS_TABLE}
      WHERE plan_id = ? AND fts_position >= ?
      ORDER BY fts_position LIMIT ?`,
  );
  const hasFtsCandidate = db.prepare(
    `SELECT 1 FROM temp.${PROJECTION_OUTPUT_FTS_TABLE}
      WHERE plan_id = ? AND fts_position >= ? LIMIT 1`,
  );
  const deleteActive = db.prepare(
    `DELETE FROM temp.${PROJECTION_OUTPUT_ACTIVE_TABLE} WHERE plan_id = ?`,
  );
  const deleteFts = db.prepare(`DELETE FROM temp.${PROJECTION_OUTPUT_FTS_TABLE} WHERE plan_id = ?`);
  let ftsPosition = 0;
  let disposed = false;
  const assertLive = () => {
    if (disposed) {
      throw new Error("Prepared transcript projection has been disposed");
    }
  };
  const hasMoreFts = (cursor: number) => hasFtsCandidate.get(planId, cursor) !== undefined;

  return {
    insertActive: (row: PreparedSessionTranscriptActiveRow) => {
      insertActive.run(
        planId,
        row.activePosition,
        row.contextEligible,
        row.eventSeq,
        row.messagePosition,
      );
    },
    insertFts: (eventSeq: number) => {
      insertFts.run(planId, ftsPosition++, eventSeq);
    },
    readActiveRows: (offset: number, limit: number): PreparedSessionTranscriptActiveRow[] => {
      assertLive();
      const start = Math.max(0, Math.floor(offset));
      const pageSize = normalizePageLimit(limit, "Active projection page size");
      const rawRows = readActive.all(planId, start, pageSize);
      // SAFETY: insertActive is the sole writer of this fixed row shape.
      const activeRows = rawRows as Array<{
        active_position: number;
        context_eligible: 0 | 1;
        event_seq: number;
        message_position: number | null;
      }>;
      return activeRows.map((row) => ({
        activePosition: row.active_position,
        contextEligible: row.context_eligible,
        eventSeq: row.event_seq,
        messagePosition: row.message_position,
      }));
    },
    readFtsRows: (
      cursor: number,
      limits: { maxRows: number; maxTextBytes: number },
    ): { cursor: number; done: boolean; rows: TranscriptIndexEntry[] } => {
      assertLive();
      const maxRows = normalizePageLimit(limits.maxRows, "FTS projection page size");
      const maxTextBytes = normalizePageLimit(limits.maxTextBytes, "FTS projection byte size");
      let nextCursor = Math.max(0, Math.floor(cursor));
      let textBytes = 0;
      const rows: TranscriptIndexEntry[] = [];
      while (rows.length < maxRows) {
        const rawCandidates = readFtsCandidates.all(
          planId,
          nextCursor,
          Math.max(1, maxRows - rows.length),
        );
        // SAFETY: insertFts is the sole writer of this fixed row shape.
        const candidates = rawCandidates as Array<{ event_seq: number; fts_position: number }>;
        if (candidates.length === 0) {
          return { cursor: nextCursor, done: true, rows };
        }
        for (const candidate of candidates) {
          const sourceRow = source.row(candidate.event_seq);
          const indexed = sourceRow
            ? extractTranscriptIndexEntry(JSON.parse(sourceRow.event_json), sourceRow.created_at)
            : undefined;
          if (!indexed) {
            nextCursor = candidate.fts_position + 1;
            continue;
          }
          const rowBytes = Buffer.byteLength(indexed.text, "utf8");
          if (rows.length > 0 && textBytes + rowBytes > maxTextBytes) {
            return { cursor: candidate.fts_position, done: false, rows };
          }
          rows.push(indexed);
          textBytes += rowBytes;
          nextCursor = candidate.fts_position + 1;
          if (rows.length >= maxRows || textBytes >= maxTextBytes) {
            return { cursor: nextCursor, done: !hasMoreFts(nextCursor), rows };
          }
        }
      }
      return { cursor: nextCursor, done: !hasMoreFts(nextCursor), rows };
    },
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      deleteActive.run(planId);
      deleteFts.run(planId);
    },
  };
}
