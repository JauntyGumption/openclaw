import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ColumnType, Generated, InferResult } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { runSqliteDeferredTransactionSync } from "../../infra/sqlite-transaction.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  shouldProjectActiveEvent,
  transcriptEventContextEligibility,
  type TranscriptIndexEntry,
} from "./session-transcript-projection-entry.js";
import {
  createProjectionOutputSpool,
  type PreparedSessionTranscriptActiveRow,
} from "./session-transcript-projection-output-spool.js";
import {
  isSessionTranscriptLeafControl,
  scanSessionTranscriptNavigation,
  type SessionTranscriptNavigationStorage,
  type SessionTranscriptTreeNode,
} from "./transcript-tree.js";

export {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  shouldProjectActiveEvent,
  transcriptEventContextEligibility,
};
export type { TranscriptIndexEntry };
export type { PreparedSessionTranscriptActiveRow } from "./session-transcript-projection-output-spool.js";

type TranscriptProjectionDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "session_windows" | "session_transcript_index_state" | "transcript_events"
> & {
  session_transcript_active_events: OpenClawAgentKyselyDatabase["session_transcript_active_events"] & {
    rowid: Generated<number>;
  };
  session_transcript_fts: Omit<
    OpenClawAgentKyselyDatabase["session_transcript_fts"],
    "timestamp"
  > & {
    rowid: Generated<number>;
    timestamp: ColumnType<string | null, number | string | null, number | string | null>;
  };
};

export type PreparedSessionTranscriptProjectionMetadata = {
  activeEventCount: number;
  activeMessageCount: number;
  leafEventId: string | null;
  sessionId: string;
  sourceIndexedSeq: number;
  sourceTranscriptUpdatedAt: number | null;
};

export type PreparedSessionTranscriptProjection = PreparedSessionTranscriptProjectionMetadata & {
  dispose: () => void;
  readActiveRows: (offset: number, limit: number) => PreparedSessionTranscriptActiveRow[];
  readFtsRows: (
    cursor: number,
    limits: { maxRows: number; maxTextBytes: number },
  ) => { cursor: number; done: boolean; rows: TranscriptIndexEntry[] };
};

type SessionTranscriptProjectionRow = {
  event_json: string;
  seq: number;
  created_at: number;
};

type SessionTranscriptProjectionSource = {
  db: DatabaseSync;
  sessionId: string;
  transcriptUpdatedAt: number | null;
  rows: () => Iterable<SessionTranscriptProjectionRow>;
  row: (seq: number) => SessionTranscriptProjectionRow | undefined;
};

type ProjectionNavigationEntry = Record<string, unknown> & { seq: number };

type ProjectionNavigationSpoolRow = {
  append_parent_id: string | null;
  event_seq: number;
  id: string;
  is_leaf: number;
  node_index: number;
  parent_id: string | null;
};

const PROJECTION_NAVIGATION_NODE_TABLE = "session_transcript_projection_navigation_nodes";
const PROJECTION_NAVIGATION_RESET_TABLE = "session_transcript_projection_reset_descendants";
const PROJECTION_NAVIGATION_INVALID_TABLE = "session_transcript_projection_invalid_controls";
const PROJECTION_NAVIGATION_SELECTED_TABLE = "session_transcript_projection_selected_path";
const PROJECTION_NAVIGATION_SELECTED_ORDER_INDEX =
  "session_transcript_projection_selected_path_order";

function createProjectionNavigationSet(db: DatabaseSync, table: string) {
  const has = db.prepare(`SELECT 1 FROM temp.${table} WHERE id = ? LIMIT 1`);
  const add = db.prepare(`INSERT OR IGNORE INTO temp.${table} (id) VALUES (?)`);
  const clear = db.prepare(`DELETE FROM temp.${table}`);
  return {
    add: (id: string) => {
      add.run(id);
    },
    clear: () => {
      clear.run();
    },
    has: (id: string) => has.get(id) !== undefined,
  };
}

/**
 * Keeps the full navigation graph in SQLite's disposable temp store instead of
 * retaining one object graph and Map entry for every durable transcript event.
 */
function createProjectionNavigationSpool(db: DatabaseSync): {
  clear: () => void;
  selectedEventRows: (
    leafId: string | null,
    sessionId: string,
  ) => { hasRows: boolean; rows: Iterable<SessionTranscriptProjectionRow> };
  storage: SessionTranscriptNavigationStorage<ProjectionNavigationEntry>;
} {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_NAVIGATION_NODE_TABLE} (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      append_parent_id TEXT,
      event_seq INTEGER NOT NULL,
      node_index INTEGER NOT NULL,
      is_leaf INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_NAVIGATION_RESET_TABLE} (
      id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_NAVIGATION_INVALID_TABLE} (
      id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS ${PROJECTION_NAVIGATION_SELECTED_TABLE} (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      event_seq INTEGER NOT NULL,
      path_depth INTEGER NOT NULL,
      is_leaf INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp.${PROJECTION_NAVIGATION_SELECTED_ORDER_INDEX}
      ON ${PROJECTION_NAVIGATION_SELECTED_TABLE} (is_leaf, path_depth DESC);
    DELETE FROM temp.${PROJECTION_NAVIGATION_NODE_TABLE};
    DELETE FROM temp.${PROJECTION_NAVIGATION_RESET_TABLE};
    DELETE FROM temp.${PROJECTION_NAVIGATION_INVALID_TABLE};
    DELETE FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE};
  `);

  const getNode = db.prepare(
    `SELECT id, parent_id, append_parent_id, event_seq, node_index, is_leaf
       FROM temp.${PROJECTION_NAVIGATION_NODE_TABLE} WHERE id = ?`,
  );
  const hasNode = db.prepare(
    `SELECT 1 FROM temp.${PROJECTION_NAVIGATION_NODE_TABLE} WHERE id = ? LIMIT 1`,
  );
  const putNode = db.prepare(
    `INSERT OR REPLACE INTO temp.${PROJECTION_NAVIGATION_NODE_TABLE}
       (id, parent_id, append_parent_id, event_seq, node_index, is_leaf)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const clearSelected = db.prepare(`DELETE FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE}`);
  const hasSelected = db.prepare(
    `SELECT 1 FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE} WHERE id = ? LIMIT 1`,
  );
  const putSelected = db.prepare(
    `INSERT INTO temp.${PROJECTION_NAVIGATION_SELECTED_TABLE}
       (id, parent_id, event_seq, path_depth, is_leaf) VALUES (?, ?, ?, ?, ?)`,
  );
  const countSelected = db.prepare(
    `SELECT COUNT(*) AS count FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE}
       WHERE is_leaf = 0`,
  );
  const readSelectedRows = db.prepare(
    `SELECT events.event_json, events.seq, events.created_at
       FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE} AS selected
       INDEXED BY ${PROJECTION_NAVIGATION_SELECTED_ORDER_INDEX}
       CROSS JOIN transcript_events AS events
         ON events.session_id = ? AND events.seq = selected.event_seq
      WHERE selected.is_leaf = 0
      ORDER BY selected.path_depth DESC`,
  );

  const readNode = (id: string): ProjectionNavigationSpoolRow | undefined =>
    getNode.get(id) as ProjectionNavigationSpoolRow | undefined;
  const toTreeNode = (
    row: ProjectionNavigationSpoolRow,
  ): SessionTranscriptTreeNode<ProjectionNavigationEntry> => {
    const entry: ProjectionNavigationEntry = row.is_leaf
      ? {
          appendParentId: row.append_parent_id,
          id: row.id,
          parentId: row.parent_id,
          seq: row.event_seq,
          targetId: row.parent_id,
          type: "leaf",
        }
      : { id: row.id, parentId: row.parent_id, seq: row.event_seq, type: "custom" };
    return {
      appendParentId: row.append_parent_id,
      entry,
      id: row.id,
      index: row.node_index,
      leafId: undefined,
      parentId: row.parent_id,
    };
  };
  const clear = () => {
    db.exec(`
      DELETE FROM temp.${PROJECTION_NAVIGATION_SELECTED_TABLE};
      DELETE FROM temp.${PROJECTION_NAVIGATION_INVALID_TABLE};
      DELETE FROM temp.${PROJECTION_NAVIGATION_RESET_TABLE};
      DELETE FROM temp.${PROJECTION_NAVIGATION_NODE_TABLE};
    `);
  };

  return {
    clear,
    selectedEventRows: (leafId, sessionId) => {
      clearSelected.run();
      let currentId = leafId;
      let pathDepth = 0;
      while (currentId) {
        if (hasSelected.get(currentId) !== undefined) {
          clearSelected.run();
          return { hasRows: false, rows: [] };
        }
        const node = readNode(currentId);
        if (!node) {
          break;
        }
        putSelected.run(node.id, node.parent_id, node.event_seq, pathDepth++, node.is_leaf);
        currentId = node.parent_id;
      }
      const selected = countSelected.get() as { count: number };
      return {
        hasRows: selected.count > 0,
        rows: (function* () {
          const iterator = readSelectedRows.iterate(
            sessionId,
          ) as IterableIterator<SessionTranscriptProjectionRow>;
          try {
            yield* iterator;
          } finally {
            iterator.return?.();
          }
        })(),
      };
    },
    storage: {
      addNode: () => undefined,
      byId: {
        get: (id) => {
          const row = readNode(id);
          return row ? toTreeNode(row) : undefined;
        },
        has: (id) => hasNode.get(id) !== undefined,
        set: (id, node) => {
          putNode.run(
            id,
            node.parentId,
            node.appendParentId,
            node.entry.seq,
            node.index,
            isSessionTranscriptLeafControl(node.entry) ? 1 : 0,
          );
        },
      },
      invalidLeafControlIds: createProjectionNavigationSet(db, PROJECTION_NAVIGATION_INVALID_TABLE),
      resetDescendantIds: createProjectionNavigationSet(db, PROJECTION_NAVIGATION_RESET_TABLE),
    },
  };
}

type ProjectionDeleteChunkResult = {
  hasMore: boolean;
  owned: boolean;
};

function getProjectionKysely(db: DatabaseSync) {
  return getNodeSqliteKysely<TranscriptProjectionDatabase>(db);
}

/** Older same-version writers can leave a current watermark over unclassified rows. */
export function hasUnclassifiedSessionTranscriptEvents(
  db: DatabaseSync,
  sessionId: string,
): boolean {
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      getProjectionKysely(db)
        .selectFrom("session_transcript_active_events")
        .select("session_id")
        .where("session_id", "=", sessionId)
        .where("context_eligible", "is", null)
        .limit(1),
    ) !== undefined
  );
}

/** Streams projection payloads; only navigation metadata is retained for branch resolution. */
export function visitSessionTranscriptProjection(
  db: DatabaseSync,
  sessionId: string,
  visitor: {
    activeRow: (row: PreparedSessionTranscriptActiveRow) => void;
    ftsRow: (row: TranscriptIndexEntry, eventSeq: number) => void;
  },
): PreparedSessionTranscriptProjectionMetadata | undefined {
  const source = readProjectionSource(db, sessionId);
  return source ? visitProjectionSource(source, visitor) : undefined;
}

function readProjectionSource(
  db: DatabaseSync,
  sessionId: string,
): SessionTranscriptProjectionSource | undefined {
  const kysely = getProjectionKysely(db);
  const session = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("session_windows")
      .select("transcript_updated_at")
      .where("session_id", "=", sessionId),
  );
  if (!session) {
    return undefined;
  }
  const query = kysely
    .selectFrom("transcript_events")
    .select(["event_json", "seq", "created_at"])
    .where("session_id", "=", sessionId);
  const read = prepareSqliteQuerySync<number, InferResult<typeof query>[number]>(db, (parameter) =>
    query.where(
      "seq",
      "=",
      parameter((seq) => seq),
    ),
  );
  return {
    db,
    sessionId,
    transcriptUpdatedAt: session.transcript_updated_at,
    rows: () => iterateSqliteQuerySync(db, query.orderBy("seq", "asc")),
    row: (seq) => read(seq).rows[0],
  };
}

function visitProjectionSource(
  source: SessionTranscriptProjectionSource,
  visitor: Parameters<typeof visitSessionTranscriptProjection>[2],
): PreparedSessionTranscriptProjectionMetadata | undefined {
  let sourceIndexedSeq = -1;
  const spool = createProjectionNavigationSpool(source.db);
  try {
    const navigation = scanSessionTranscriptNavigation(
      (function* () {
        for (const row of source.rows()) {
          sourceIndexedSeq = row.seq;
          const event: unknown = JSON.parse(row.event_json);
          const entry: ProjectionNavigationEntry = { seq: row.seq };
          if (isRecord(event)) {
            // Preserve own-property presence, including malformed controls, without retaining
            // message/tool/compaction payloads in the ancestry graph.
            for (const key of [
              "type",
              "id",
              "parentId",
              "targetId",
              "appendParentId",
              "appendMode",
            ]) {
              if (Object.hasOwn(event, key)) {
                entry[key] = event[key];
              }
            }
          }
          yield entry;
        }
      })(),
      spool.storage,
    );
    if (sourceIndexedSeq < 0) {
      return undefined;
    }
    const selected = spool.selectedEventRows(navigation.leafId, source.sessionId);
    const rows = selected.hasRows ? selected.rows : navigation.hasLeafControl ? [] : source.rows();
    let activeEventCount = 0;
    let activeMessageCount = 0;
    for (const row of rows) {
      const event: unknown = JSON.parse(row.event_json);
      const indexed = extractTranscriptIndexEntry(event, row.created_at);
      if (indexed) {
        visitor.ftsRow(indexed, row.seq);
      }
      if (!shouldProjectActiveEvent(event)) {
        continue;
      }
      const projectsMessage = hasTranscriptMessage(event);
      visitor.activeRow({
        activePosition: activeEventCount++,
        contextEligible: transcriptEventContextEligibility(event),
        eventSeq: row.seq,
        messagePosition: projectsMessage ? activeMessageCount++ : null,
      });
    }
    return {
      activeEventCount,
      activeMessageCount,
      leafEventId: navigation.appendParentId,
      sessionId: source.sessionId,
      sourceIndexedSeq,
      sourceTranscriptUpdatedAt: source.transcriptUpdatedAt,
    };
  } finally {
    spool.clear();
  }
}

/** Spools row identities to SQLite and reads searchable payloads only under backpressure. */
function prepareProjectionSource(
  source: SessionTranscriptProjectionSource,
): PreparedSessionTranscriptProjection | undefined {
  const spool = createProjectionOutputSpool(source);
  try {
    const metadata = visitProjectionSource(source, {
      activeRow: spool.insertActive,
      ftsRow: (_row, eventSeq) => spool.insertFts(eventSeq),
    });
    if (!metadata) {
      spool.dispose();
      return undefined;
    }
    return {
      ...metadata,
      dispose: spool.dispose,
      readActiveRows: spool.readActiveRows,
      readFtsRows: spool.readFtsRows,
    };
  } catch (error) {
    spool.dispose();
    throw error;
  }
}

/** Reads and resolves one projection on a worker-owned SQLite snapshot. */
export function prepareSessionTranscriptProjection(
  db: DatabaseSync,
  sessionId: string,
): PreparedSessionTranscriptProjection | undefined {
  // The worker connection owns this disposable graph. Force SQLite to spill it
  // to its temp file instead of turning a multi-gigabyte transcript into V8 heap.
  db.exec("PRAGMA temp_store = FILE");
  return runSqliteDeferredTransactionSync(
    db,
    () => {
      const source = readProjectionSource(db, sessionId);
      return source ? prepareProjectionSource(source) : undefined;
    },
    {
      databaseLabel: "agent transcript projection",
      operationLabel: "sessions.transcript-index.prepare",
    },
  );
}

function sourceSnapshotMatches(
  db: DatabaseSync,
  plan: PreparedSessionTranscriptProjectionMetadata,
): boolean {
  const kysely = getProjectionKysely(db);
  const session = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("session_windows")
      .select("transcript_updated_at")
      .where("session_id", "=", plan.sessionId),
  );
  const latest = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("transcript_events")
      .select("seq")
      .where("session_id", "=", plan.sessionId)
      .orderBy("seq", "desc")
      .limit(1),
  );
  return (
    session?.transcript_updated_at === plan.sourceTranscriptUpdatedAt &&
    latest?.seq === plan.sourceIndexedSeq
  );
}

function projectionClaimIsOwned(db: DatabaseSync, sessionId: string, claimId: number): boolean {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getProjectionKysely(db)
      .selectFrom("session_transcript_index_state")
      .select(["needs_rebuild", "updated_at"])
      .where("session_id", "=", sessionId),
  );
  return row?.needs_rebuild !== 0 && row?.updated_at === claimId;
}

/** Claims a prepared snapshot. Later chunks publish only while this claim remains current. */
export function claimPreparedSessionTranscriptProjectionInTransaction(
  db: DatabaseSync,
  plan: PreparedSessionTranscriptProjectionMetadata,
  claimId: number,
): boolean {
  if (!sourceSnapshotMatches(db, plan)) {
    return false;
  }
  const kysely = getProjectionKysely(db);
  const current = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("session_transcript_index_state")
      .select(["indexed_seq", "needs_rebuild"])
      .where("session_id", "=", plan.sessionId),
  );
  if (
    current?.needs_rebuild === 0 &&
    current.indexed_seq === plan.sourceIndexedSeq &&
    !hasUnclassifiedSessionTranscriptEvents(db, plan.sessionId)
  ) {
    return false;
  }
  executeSqliteQuerySync(
    db,
    kysely
      .insertInto("session_transcript_index_state")
      .values({
        active_event_count: 0,
        active_message_count: 0,
        indexed_seq: -1,
        leaf_event_id: null,
        needs_rebuild: 1,
        session_id: plan.sessionId,
        updated_at: claimId,
      })
      .onConflict((conflict) =>
        conflict.column("session_id").doUpdateSet({
          active_event_count: 0,
          active_message_count: 0,
          indexed_seq: -1,
          leaf_event_id: null,
          needs_rebuild: 1,
          updated_at: claimId,
        }),
      ),
  );
  return true;
}

/** Deletes old rows in bounded rowid batches while the prepared claim is current. */
export function deletePreparedSessionTranscriptProjectionChunkInTransaction(
  db: DatabaseSync,
  params: { claimId: number; maxRowsPerTable: number; sessionId: string },
): ProjectionDeleteChunkResult {
  if (!projectionClaimIsOwned(db, params.sessionId, params.claimId)) {
    return { hasMore: false, owned: false };
  }
  // Hidden rowid batching is the narrow SQLite primitive that keeps each
  // writer transaction bounded for both ordinary and FTS5 projection rows.
  const kysely = getProjectionKysely(db);
  const active = Number(
    executeSqliteQuerySync(
      db,
      kysely
        .deleteFrom("session_transcript_active_events")
        .where(
          "rowid",
          "in",
          kysely
            .selectFrom("session_transcript_active_events")
            .select("rowid")
            .where("session_id", "=", params.sessionId)
            .limit(params.maxRowsPerTable),
        ),
    ).numAffectedRows ?? 0n,
  );
  const fts = Number(
    executeSqliteQuerySync(
      db,
      kysely
        .deleteFrom("session_transcript_fts")
        .where(
          "rowid",
          "in",
          kysely
            .selectFrom("session_transcript_fts")
            .select("rowid")
            .where("session_id", "=", params.sessionId)
            .limit(params.maxRowsPerTable),
        ),
    ).numAffectedRows ?? 0n,
  );
  return {
    hasMore: active === params.maxRowsPerTable || fts === params.maxRowsPerTable,
    owned: true,
  };
}

/** Appends one bounded projection chunk while its claim remains current. */
export function appendPreparedSessionTranscriptProjectionChunkInTransaction(
  db: DatabaseSync,
  params: {
    activeRows?: PreparedSessionTranscriptActiveRow[];
    claimId: number;
    ftsRows?: TranscriptIndexEntry[];
    sessionId: string;
  },
): boolean {
  if (!projectionClaimIsOwned(db, params.sessionId, params.claimId)) {
    return false;
  }
  const kysely = getProjectionKysely(db);
  if (params.activeRows && params.activeRows.length > 0) {
    executeSqliteQuerySync(
      db,
      kysely.insertInto("session_transcript_active_events").values(
        params.activeRows.map((row) => ({
          active_position: row.activePosition,
          context_eligible: row.contextEligible,
          event_seq: row.eventSeq,
          message_position: row.messagePosition,
          session_id: params.sessionId,
        })),
      ),
    );
  }
  if (params.ftsRows && params.ftsRows.length > 0) {
    executeSqliteQuerySync(
      db,
      kysely.insertInto("session_transcript_fts").values(
        params.ftsRows.map((row) => ({
          message_id: row.messageId,
          role: row.role,
          session_id: params.sessionId,
          text: row.text,
          timestamp: row.timestamp,
        })),
      ),
    );
  }
  return true;
}

/** Publishes counts and the append cursor only if the transcript snapshot stayed current. */
export function finalizePreparedSessionTranscriptProjectionInTransaction(
  db: DatabaseSync,
  plan: PreparedSessionTranscriptProjectionMetadata,
  claimId: number,
): boolean {
  if (
    !projectionClaimIsOwned(db, plan.sessionId, claimId) ||
    !sourceSnapshotMatches(db, plan) ||
    hasUnclassifiedSessionTranscriptEvents(db, plan.sessionId)
  ) {
    return false;
  }
  executeSqliteQuerySync(
    db,
    getProjectionKysely(db)
      .updateTable("session_transcript_index_state")
      .set({
        active_event_count: plan.activeEventCount,
        active_message_count: plan.activeMessageCount,
        indexed_seq: plan.sourceIndexedSeq,
        leaf_event_id: plan.leafEventId,
        needs_rebuild: 0,
        updated_at: Date.now(),
      })
      .where("session_id", "=", plan.sessionId)
      .where("needs_rebuild", "!=", 0)
      .where("updated_at", "=", claimId),
  );
  return true;
}
