// Memory Host SDK module implements session files behavior.
import fsSync, { type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { TextDecoder } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { openSessionArchiveDecodedStream } from "../../../../src/config/sessions/archive-compression.js";
import { normalizeAgentId } from "./config-utils.js";
import { statRegularFile } from "./fs-utils.js";
import { hashText } from "./hash.js";
import { createSubsystemLogger, redactSensitiveText } from "./openclaw-runtime-io.js";
import {
  DREAMING_NARRATIVE_RUN_PREFIX,
  isDreamingNarrativeSessionStoreKey,
  extractAgentIdFromSessionPath,
  extractAgentIdFromSessionsDir,
  HEARTBEAT_PROMPT,
  HEARTBEAT_TOKEN,
  hasInterSessionUserProvenance,
  isCompactionCheckpointTranscriptFileName,
  isCronRunSessionKey,
  isExecCompletionEvent,
  isHeartbeatUserMessage,
  isSessionArchiveArtifactName,
  isSilentReplyPayloadText,
  isUsageCountedSessionTranscriptFileName,
  loadTranscriptEventsSync,
  parseUsageCountedSessionIdFromFileName,
  parseSqliteSessionFileMarker,
  readTranscriptStatsReadOnlySync,
  readTranscriptStatsSync,
  resolveTranscriptSessionKeyBySessionId,
  resolveSessionTranscriptsDirForAgent,
  stripInboundMetadata,
  stripInternalRuntimeContext,
} from "./openclaw-runtime-session.js";
import { collectRawSessionText, projectSessionEntryRecord } from "./session-entry-projection.js";
import { classifySessionMessageOrigin } from "./session-provenance.js";
import { resolveSessionResetRecallCutoff } from "./session-reset-recall.js";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  listSessionTranscriptCorpusEntriesForAgentSync,
  type SessionTranscriptCorpusEntry,
} from "./session-transcript-corpus.js";
import type {
  MemorySessionSyncTarget,
  MemoryEntryProvenance,
  MemoryOriginClass,
  MemorySessionKind,
} from "./types.js";

export {
  listSessionTranscriptCorpusEntriesForAgent,
  type SessionTranscriptCorpusEntry,
  type SessionTranscriptCorpusOptions,
} from "./session-transcript-corpus.js";

// Keep the historical one-line-per-message export shape for normal turns, but
// wrap pathological long messages so downstream indexers never ingest a single
// toxic line. Wrapped continuation lines still map back to the same JSONL line.
// This limit applies to content only; the role label adds up to 11 chars.
const SESSION_EXPORT_CONTENT_WRAP_CHARS = 800;
const SESSION_ENTRY_PARSE_YIELD_LINES = 250;
const SESSION_ARCHIVE_DEFAULT_MAX_DECODED_BYTES = 512 * 1024 * 1024;
const SESSION_ARCHIVE_DEFAULT_MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
const SESSION_ENTRY_DEFAULT_MAX_CONTENT_BYTES = 512 * 1024 * 1024;
const SESSION_ENTRY_DEFAULT_MAX_JSONL_RECORDS = 5_000_000;
const SESSION_ENTRY_DEFAULT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const SESSION_ARCHIVE_DEFAULT_MAX_WINDOW_LOG = 27;
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000;
const DIRECT_CRON_PROMPT_RE = /^\[cron:[^\]]+\]\s*/;

export type SessionFileEntry = {
  path: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  hash: string;
  content: string;
  /** Maps each content line (0-indexed) to its 1-indexed JSONL source line. */
  lineMap: number[];
  /** Maps each content line (0-indexed) to epoch ms; 0 means unknown timestamp. */
  messageTimestampsMs: number[];
  /** Provenance aligned one-for-one with exported content lines. */
  lineProvenance: MemoryEntryProvenance[];
  /** True when this transcript belongs to an internal dreaming narrative run. */
  generatedByDreamingNarrative?: boolean;
  /** True when this transcript belongs to an isolated cron run session. */
  generatedByCronRun?: boolean;
  sessionKind: MemorySessionKind;
};

export type SessionFileState = Pick<SessionFileEntry, "path" | "absPath" | "mtimeMs" | "size">;

export type BuildSessionEntryOptions = {
  /** Optional preclassification from a caller-managed dreaming transcript lookup. */
  generatedByDreamingNarrative?: boolean;
  /** Optional preclassification from a caller-managed cron transcript lookup. */
  generatedByCronRun?: boolean;
  sessionKind?: MemorySessionKind;
  /** Session key for identity-backed transcript readers. */
  sessionKey?: string;
  /** Direct SQLite identity for live runtime transcripts. */
  agentId?: string;
  sessionId?: string;
  storePath?: string;
  /** Activity timestamp for transcript sources that do not have filesystem stats. */
  updatedAtMs?: number;
  /** Abort before transcript materialization when the source exceeds this byte limit. */
  maxSourceBytes?: number;
  /** Abort compressed archive decoding above this expanded-byte limit. */
  maxDecodedBytes?: number;
  /** Abort projected content collection above this UTF-8 byte limit. */
  maxContentBytes?: number;
  /** Abort when one expanded archive JSONL line exceeds this byte limit. */
  maxJsonlLineBytes?: number;
  /** Abort after this many parsed JSONL records. */
  maxJsonlRecords?: number;
  /** Maximum zstd decoder windowLog accepted for compressed archives. */
  maxZstdWindowLog?: number;
  /** Observe expanded archive bytes as they stream from the decoder. */
  onArchiveDecodedBytes?: (bytes: number) => void;
  /** Observe plain-source bytes as they are read from the opened descriptor. */
  onSourceReadBytes?: (bytes: number) => void;
  /** Propagate cancellation through archive reads and parse yields. */
  signal?: AbortSignal;
  /** Propagate all read/decode/parse failures instead of returning null or skipping malformed JSONL. */
  failClosed?: boolean;
  /** Override for tests or specialized callers that need a tighter parse yield cadence. */
  parseYieldEveryLines?: number;
  /** Observe persisted messages before memory indexing drops tool-only content. */
  onTranscriptMessage?: (message: unknown, observedAt: number) => void;
};

export type SessionTranscriptClassification = {
  dreamingNarrativeTranscriptPaths: ReadonlySet<string>;
  cronRunTranscriptPaths: ReadonlySet<string>;
};

export type ResolvedMemorySessionSyncTarget = {
  agentId: string;
  sessionFile: string;
  sessionId: string;
};

export type ResolvedSessionTranscriptIdentity = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
};

type SessionTranscriptStoreEntry = {
  sessionFile?: unknown;
  sessionId?: unknown;
};

function shouldSkipTranscriptFileForDreaming(absPath: string): boolean {
  const fileName = path.basename(absPath);
  // Compaction checkpoints are always skipped: they are derived snapshots of an
  // active session and would double-index the same content.
  if (isCompactionCheckpointTranscriptFileName(fileName)) {
    return true;
  }
  // Legacy backups and `.jsonl.bak.<iso>` rotations are opaque pre-archive
  // copies, not a user-facing session artifact; skip them too.
  if (
    isSessionArchiveArtifactName(fileName) &&
    !isUsageCountedSessionTranscriptFileName(fileName)
  ) {
    return true;
  }
  // Usage-counted archives (`.jsonl.reset.<iso>` / `.jsonl.deleted.<iso>`) are
  // the rotated-but-retained copies of real sessions and must stay indexed so
  // `memory_search` can surface hits on post-reset / post-delete history.
  return false;
}

function isUsageCountedSessionArchiveTranscriptPath(absPath: string): boolean {
  const fileName = path.basename(absPath);
  return (
    isUsageCountedSessionTranscriptFileName(fileName) &&
    isSessionArchiveArtifactName(fileName) &&
    parseUsageCountedSessionIdFromFileName(fileName) !== null
  );
}

function isDreamingNarrativeBootstrapRecord(record: unknown): boolean {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  const candidate = record as {
    type?: unknown;
    customType?: unknown;
    data?: unknown;
  };
  if (
    candidate.type !== "custom" ||
    candidate.customType !== "openclaw:bootstrap-context:full" ||
    !candidate.data ||
    typeof candidate.data !== "object" ||
    Array.isArray(candidate.data)
  ) {
    return false;
  }
  const runId = (candidate.data as { runId?: unknown }).runId;
  return typeof runId === "string" && runId.startsWith(DREAMING_NARRATIVE_RUN_PREFIX);
}

function hasDreamingNarrativeIdentity(value: unknown): boolean {
  return typeof value === "string" && isDreamingNarrativeSessionStoreKey(value);
}

function isDreamingNarrativeGeneratedRecord(record: unknown): boolean {
  if (isDreamingNarrativeBootstrapRecord(record)) {
    return true;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  const candidate = record as {
    type?: unknown;
    runId?: unknown;
    sessionKey?: unknown;
    data?: unknown;
    message?: unknown;
  };
  if (
    hasDreamingNarrativeIdentity(candidate.runId) ||
    hasDreamingNarrativeIdentity(candidate.sessionKey)
  ) {
    return true;
  }
  const message = candidate.type === "message" ? asOptionalRecord(candidate.message) : undefined;
  if (message) {
    const metadata = asOptionalRecord(message["__openclaw"]);
    if (
      (message.role === "assistant" || message.role === "toolResult") &&
      hasDreamingNarrativeIdentity(metadata?.runId)
    ) {
      return true;
    }
  }
  if (!candidate.data || typeof candidate.data !== "object" || Array.isArray(candidate.data)) {
    return false;
  }
  const nested = candidate.data as {
    runId?: unknown;
    sessionKey?: unknown;
  };
  return (
    hasDreamingNarrativeIdentity(nested.runId) || hasDreamingNarrativeIdentity(nested.sessionKey)
  );
}

function hasCronRunSessionKey(value: unknown): boolean {
  return typeof value === "string" && isCronRunSessionKey(value);
}

function isCronRunGeneratedRecord(record: unknown): boolean {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  const candidate = record as {
    sessionKey?: unknown;
    data?: unknown;
  };
  if (hasCronRunSessionKey(candidate.sessionKey)) {
    return true;
  }
  if (!candidate.data || typeof candidate.data !== "object" || Array.isArray(candidate.data)) {
    return false;
  }
  const nested = candidate.data as {
    sessionKey?: unknown;
  };
  return hasCronRunSessionKey(nested.sessionKey);
}

function normalizeComparablePath(pathname: string): string {
  const resolved = path.resolve(pathname);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function normalizeSessionTranscriptPathForComparison(pathname: string): string {
  return normalizeComparablePath(pathname);
}

function resolveSessionStoreTranscriptPath(
  sessionsDir: string,
  entry: { sessionFile?: unknown; sessionId?: unknown } | undefined,
): string | null {
  const resolved = resolveSessionStoreTranscriptResolvedPath(sessionsDir, entry);
  return resolved ? normalizeComparablePath(resolved) : null;
}

function resolveSessionStoreTranscriptResolvedPath(
  sessionsDir: string,
  entry: { sessionFile?: unknown; sessionId?: unknown } | undefined,
): string | null {
  if (typeof entry?.sessionFile === "string" && entry.sessionFile.trim().length > 0) {
    const sessionFile = entry.sessionFile.trim();
    return path.isAbsolute(sessionFile) ? sessionFile : path.resolve(sessionsDir, sessionFile);
  }
  if (typeof entry?.sessionId === "string" && entry.sessionId.trim().length > 0) {
    return path.join(sessionsDir, `${entry.sessionId.trim()}.jsonl`);
  }
  return null;
}

function isCanonicalSessionsDirForAgent(sessionsDir: string, agentId: string): boolean {
  return (
    normalizeComparablePath(sessionsDir) ===
    normalizeComparablePath(resolveSessionTranscriptsDirForAgent(agentId))
  );
}

function loadSessionTranscriptClassificationForSessionsDir(
  sessionsDir: string,
): SessionTranscriptClassification {
  const agentId = extractAgentIdFromSessionsDir(sessionsDir);
  if (agentId && isCanonicalSessionsDirForAgent(sessionsDir, agentId)) {
    return classifySessionTranscriptCorpusEntries(
      listSessionTranscriptCorpusEntriesForAgentSync(agentId),
    );
  }
  const storePath = path.join(sessionsDir, "sessions.json");
  const store = readSessionTranscriptClassificationStore(storePath);
  const dreamingTranscriptPaths = new Set<string>();
  const cronRunTranscriptPaths = new Set<string>();
  for (const [sessionKey, entry] of Object.entries(store)) {
    const transcriptPath = resolveSessionStoreTranscriptPath(sessionsDir, entry);
    if (!transcriptPath) {
      continue;
    }
    if (isDreamingNarrativeSessionStoreKey(sessionKey)) {
      dreamingTranscriptPaths.add(transcriptPath);
    }
    if (isCronRunSessionKey(sessionKey)) {
      cronRunTranscriptPaths.add(transcriptPath);
    }
  }
  return {
    dreamingNarrativeTranscriptPaths: dreamingTranscriptPaths,
    cronRunTranscriptPaths,
  };
}

function readSessionTranscriptClassificationStore(
  storePath: string,
): Record<string, SessionTranscriptStoreEntry> {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(storePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, SessionTranscriptStoreEntry>;
  } catch {
    return {};
  }
}

function classifySessionTranscriptCorpusEntries(
  corpusEntries: readonly SessionTranscriptCorpusEntry[],
): SessionTranscriptClassification {
  const dreamingTranscriptPaths = new Set<string>();
  const cronRunTranscriptPaths = new Set<string>();
  for (const entry of corpusEntries) {
    if (entry.transcriptSource === "sqlite") {
      continue;
    }
    const normalizedPath = normalizeComparablePath(entry.sessionFile);
    if (entry.generatedByDreamingNarrative) {
      dreamingTranscriptPaths.add(normalizedPath);
    }
    if (entry.generatedByCronRun) {
      cronRunTranscriptPaths.add(normalizedPath);
    }
  }
  return {
    dreamingNarrativeTranscriptPaths: dreamingTranscriptPaths,
    cronRunTranscriptPaths,
  };
}

export function loadDreamingNarrativeTranscriptPathSetForAgent(
  agentId: string,
): ReadonlySet<string> {
  return loadSessionTranscriptClassificationForAgent(agentId).dreamingNarrativeTranscriptPaths;
}

export function loadSessionTranscriptClassificationForAgent(
  agentId: string,
): SessionTranscriptClassification {
  return classifySessionTranscriptCorpusEntries(
    listSessionTranscriptCorpusEntriesForAgentSync(agentId),
  );
}

function classifySessionTranscriptFromSessionStore(absPath: string): {
  generatedByDreamingNarrative: boolean;
  generatedByCronRun: boolean;
} {
  const sessionsDir = path.dirname(absPath);
  const normalizedAbsPath = normalizeComparablePath(absPath);
  const primarySessionId = parseUsageCountedSessionIdFromFileName(path.basename(absPath));
  const normalizedPrimaryPath =
    primarySessionId && isSessionArchiveArtifactName(path.basename(absPath))
      ? normalizeComparablePath(path.join(sessionsDir, `${primarySessionId}.jsonl`))
      : null;
  const classification = loadSessionTranscriptClassificationForSessionsDir(sessionsDir);
  const hasClassifiedPath = (paths: ReadonlySet<string>) =>
    paths.has(normalizedAbsPath) ||
    (normalizedPrimaryPath !== null && paths.has(normalizedPrimaryPath));
  return {
    generatedByDreamingNarrative: hasClassifiedPath(
      classification.dreamingNarrativeTranscriptPaths,
    ),
    generatedByCronRun: hasClassifiedPath(classification.cronRunTranscriptPaths),
  };
}

export async function listSessionFilesForAgent(agentId: string): Promise<string[]> {
  return (await listSessionTranscriptCorpusEntriesForAgent(agentId))
    .filter((entry) => entry.transcriptSource !== "sqlite")
    .map((entry) => entry.sessionFile);
}

export function sessionPathForFile(absPath: string): string {
  const agentId = extractAgentIdFromSessionPath(absPath);
  return path
    .join("sessions", ...(agentId ? [agentId] : []), path.basename(absPath))
    .replace(/\\/g, "/");
}

/** Returns the logical memory path for a live SQLite-backed session transcript. */
export function sessionPathForSessionIdentity(agentId: string, sessionId: string): string {
  return path.join("sessions", normalizeAgentId(agentId), `${sessionId}.jsonl`).replace(/\\/g, "/");
}

/**
 * Parses a deprecated path-shaped memory sync hint only when it points at an
 * OpenClaw-owned usage-counted transcript in the canonical agent sessions dir.
 */
export function parseCanonicalSessionSyncTargetFromPath(
  sessionFile: string,
): MemorySessionSyncTarget | null {
  const trimmed = sessionFile.trim();
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  const fileName = path.basename(resolved);
  const sessionId = parseUsageCountedSessionIdFromFileName(fileName);
  if (!sessionId || !isUsageCountedSessionTranscriptFileName(fileName)) {
    return null;
  }
  const agentId = extractAgentIdFromSessionPath(resolved);
  if (!agentId) {
    return null;
  }
  const canonicalSessionsDir = normalizeComparablePath(
    resolveSessionTranscriptsDirForAgent(agentId),
  );
  if (normalizeComparablePath(path.dirname(resolved)) !== canonicalSessionsDir) {
    return null;
  }
  return { agentId, sessionId };
}

/**
 * Resolves a current transcript path back to the canonical session-store
 * identity when available, falling back to the usage-counted file identity.
 */
export function resolveSessionIdentityForTranscriptFile(
  sessionFile: string,
): ResolvedSessionTranscriptIdentity | null {
  const parsed = parseCanonicalSessionSyncTargetFromPath(sessionFile);
  if (!parsed?.agentId) {
    return null;
  }
  const sessionsDir = resolveSessionTranscriptsDirForAgent(parsed.agentId);
  const normalizedSessionFile = normalizeComparablePath(sessionFile);
  const store = readSessionTranscriptClassificationStore(path.join(sessionsDir, "sessions.json"));
  for (const [sessionKey, entry] of Object.entries(store)) {
    const transcriptPath = resolveSessionStoreTranscriptPath(sessionsDir, entry);
    if (transcriptPath !== normalizedSessionFile) {
      continue;
    }
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
    if (!sessionId) {
      continue;
    }
    return {
      agentId: parsed.agentId,
      sessionId,
      ...(sessionKey.trim() ? { sessionKey } : {}),
    };
  }
  return {
    agentId: parsed.agentId,
    sessionId: parsed.sessionId,
  };
}

/** Resolves only deprecated path-shaped sync targets; live identity uses corpus entries. */
export function resolveSessionFileForSyncTarget(
  target: MemorySessionSyncTarget,
  defaultAgentId?: string,
): ResolvedMemorySessionSyncTarget | null {
  const sessionId = target.sessionId.trim();
  const rawAgentId = (target.agentId ?? defaultAgentId ?? "").trim();
  if (!rawAgentId || !sessionId) {
    return null;
  }
  return null;
}

async function logSessionFileReadFailure(absPath: string, err: unknown): Promise<void> {
  createSubsystemLogger("memory").debug(`Failed reading session file ${absPath}: ${String(err)}`);
}

function normalizeSessionText(value: string): string {
  return value
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function* splitLongSessionLine(
  text: string,
  maxChars: number = SESSION_EXPORT_CONTENT_WRAP_CHARS,
): Generator<string> {
  const normalized = text.trim();
  if (!normalized) {
    return;
  }
  if (normalized.length <= maxChars) {
    yield normalized;
    return;
  }

  let cursor = 0;
  while (cursor < normalized.length) {
    const remaining = normalized.length - cursor;
    if (remaining <= maxChars) {
      const segment = normalized.slice(cursor).trim();
      if (segment) {
        yield segment;
      }
      break;
    }

    const limit = cursor + maxChars;
    let splitAt = limit;
    for (let index = limit; index > cursor; index -= 1) {
      if (normalized[index] === " ") {
        splitAt = index;
        break;
      }
    }
    if (
      splitAt < normalized.length &&
      splitAt > cursor &&
      isHighSurrogate(normalized.charCodeAt(splitAt - 1)) &&
      isLowSurrogate(normalized.charCodeAt(splitAt))
    ) {
      splitAt -= 1;
    }
    const segment = normalized.slice(cursor, splitAt).trim();
    if (segment) {
      yield segment;
    }
    cursor = splitAt;
    while (cursor < normalized.length && normalized[cursor] === " ") {
      cursor += 1;
    }
  }
}

function* renderSessionExportLines(label: string, text: string): Generator<string> {
  for (const segment of splitLongSessionLine(text)) {
    yield `${label}: ${segment}`;
  }
}

/**
 * Strip OpenClaw-injected inbound metadata envelopes from a raw text block.
 *
 * User-role messages arriving from external channels (Telegram, Discord,
 * Slack, …) are stored with a multi-line prefix containing Conversation info,
 * Sender info, and other AI-facing metadata blocks. These envelopes must be
 * removed BEFORE normalization, because `stripInboundMetadata` relies on
 * newline structure and fenced `json` code fences to locate sentinels; once
 * `normalizeSessionText` collapses newlines into spaces, stripping is
 * impossible.
 *
 * See: https://github.com/openclaw/openclaw/issues/63921
 */
function stripInboundMetadataForUserRole(text: string, role: "user" | "assistant"): string {
  if (role !== "user") {
    return text;
  }
  return stripInboundMetadata(text);
}

const GENERATED_SYSTEM_MESSAGE_RE = /^System(?: \(untrusted\))?: \[[^\]]+\]\s*/;

function isGeneratedSystemWrapperMessage(text: string, role: "user" | "assistant"): boolean {
  if (role !== "user") {
    return false;
  }
  return GENERATED_SYSTEM_MESSAGE_RE.test(text);
}

function isGeneratedCronPromptMessage(text: string, role: "user" | "assistant"): boolean {
  if (role !== "user") {
    return false;
  }
  return DIRECT_CRON_PROMPT_RE.test(text);
}

function isGeneratedHeartbeatPromptMessage(text: string, role: "user" | "assistant"): boolean {
  return role === "user" && isHeartbeatUserMessage({ role, content: text }, HEARTBEAT_PROMPT);
}

function sanitizeSessionText(text: string, role: "user" | "assistant"): string | null {
  const strippedInbound = stripInboundMetadataForUserRole(text, role);
  const strippedInternal = stripInternalRuntimeContext(strippedInbound);
  const normalized = normalizeSessionText(strippedInternal);
  if (!normalized) {
    return null;
  }
  if (isGeneratedSystemWrapperMessage(normalized, role)) {
    return null;
  }
  if (isGeneratedCronPromptMessage(normalized, role)) {
    return null;
  }
  if (isGeneratedHeartbeatPromptMessage(normalized, role)) {
    return null;
  }
  if (isSilentReplyPayloadText(normalized)) {
    return null;
  }
  // Assistant-side machinery acks: HEARTBEAT_OK is the canonical "all clear,
  // nothing to do" reply to a heartbeat tick. Drop on the assistant side
  // directly so we do not have to rely on cross-message coupling with the
  // preceding user message (which a real user could spoof).
  if (role === "assistant" && normalized === HEARTBEAT_TOKEN) {
    return null;
  }
  const withoutSystemEnvelope = normalized.replace(GENERATED_SYSTEM_MESSAGE_RE, "").trim();
  if (isExecCompletionEvent(withoutSystemEnvelope)) {
    return null;
  }
  return normalized;
}

function isRecalledMemoryMessage(message: { provenance?: unknown }): boolean {
  const provenance = message.provenance as { kind?: unknown; sourceTool?: unknown } | undefined;
  return (
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "memory_search" || provenance.sourceTool === "memory_get")
  );
}

function parseSessionTimestampMs(
  record: { timestamp?: unknown },
  message: { timestamp?: unknown },
): number {
  const candidates = [message.timestamp, record.timestamp];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) {
      const ms = value > 0 && value < 1e11 ? value * 1000 : value;
      if (Number.isFinite(ms) && ms > 0 && ms <= MAX_DATE_TIMESTAMP_MS) {
        return Math.floor(ms);
      }
    }
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return 0;
}

class SessionTranscriptSourceLimitError extends Error {
  constructor(size: number, maxSourceBytes: number) {
    super(`session transcript source is ${size} bytes, above limit ${maxSourceBytes}`);
    this.name = "SessionTranscriptSourceLimitError";
  }
}

function assertSessionSourceWithinLimit(size: number, maxSourceBytes: number | undefined): void {
  if (
    maxSourceBytes !== undefined &&
    Number.isFinite(maxSourceBytes) &&
    size > Math.max(0, maxSourceBytes)
  ) {
    throw new SessionTranscriptSourceLimitError(size, maxSourceBytes);
  }
}

type OpenedSessionFileIdentity = {
  ctimeNs: bigint;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
};

function openedSessionFileIdentity(stat: BigIntStats): OpenedSessionFileIdentity {
  return {
    ctimeNs: stat.ctimeNs,
    dev: stat.dev,
    ino: stat.ino,
    mtimeNs: stat.mtimeNs,
    size: stat.size,
  };
}

function sameOpenedSessionFileIdentity(
  left: OpenedSessionFileIdentity,
  right: OpenedSessionFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function resolveBoundedEntryLimit(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new Error(`invalid session transcript ${name} limit`);
  }
  return resolved;
}

async function readPlainSessionFileBounded(params: {
  filePath: string;
  maxSourceBytes: number;
  onReadBytes?: (bytes: number) => void;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mtimeMs: number; size: number }> {
  const handle = await fs.open(params.filePath, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      throw new Error("session transcript source is not a regular file");
    }
    const size = Number(before.size);
    if (!Number.isSafeInteger(size)) {
      throw new Error("session transcript source size is not safely representable");
    }
    assertSessionSourceWithinLimit(size, params.maxSourceBytes);
    const openedIdentity = openedSessionFileIdentity(before);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      params.signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, params.maxSourceBytes - totalBytes + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      assertSessionSourceWithinLimit(totalBytes, params.maxSourceBytes);
      params.onReadBytes?.(bytesRead);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const descriptorIdentity = openedSessionFileIdentity(await handle.stat({ bigint: true }));
    const pathIdentity = openedSessionFileIdentity(
      await fs.stat(params.filePath, { bigint: true }),
    );
    if (
      !sameOpenedSessionFileIdentity(openedIdentity, descriptorIdentity) ||
      !sameOpenedSessionFileIdentity(openedIdentity, pathIdentity)
    ) {
      throw new Error("session transcript source changed while it was being read");
    }
    return {
      buffer: Buffer.concat(chunks, totalBytes),
      mtimeMs: Number(before.mtimeNs) / 1_000_000,
      size,
    };
  } finally {
    await handle.close();
  }
}

function decodePlainSessionUtf8(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch (error) {
    throw new Error("plain session transcript is not valid UTF-8", { cause: error });
  }
}

function resolveSessionEntryParseYieldLines(opts: BuildSessionEntryOptions): number {
  const configured = opts.parseYieldEveryLines;
  if (typeof configured === "number" && Number.isFinite(configured)) {
    return Math.max(1, Math.floor(configured));
  }
  return SESSION_ENTRY_PARSE_YIELD_LINES;
}

function resolveBuildSessionSqliteIdentity(absPath: string, opts: BuildSessionEntryOptions) {
  if (opts.agentId && opts.sessionId && opts.storePath) {
    return {
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
      storePath: opts.storePath,
    };
  }
  const marker = parseSqliteSessionFileMarker(absPath);
  return marker && opts.sessionKey ? { ...marker, sessionKey: opts.sessionKey } : marker;
}

function resolveAuthoritativeSessionMtimeMs(updatedAtMs: number | undefined): number {
  return Number.isFinite(updatedAtMs) && (updatedAtMs ?? 0) > 0 ? (updatedAtMs ?? 0) : 0;
}

function statRegularSessionFileSync(absPath: string): SessionFileState | null {
  try {
    const stat = fsSync.statSync(absPath);
    return stat.isFile()
      ? {
          absPath,
          path: sessionPathForFile(absPath),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        }
      : null;
  } catch {
    return null;
  }
}

export function statSessionEntrySync(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
): SessionFileState | null {
  const sqliteIdentity = resolveBuildSessionSqliteIdentity(absPath, opts);
  if (sqliteIdentity) {
    const stats = readTranscriptStatsSync({
      ...sqliteIdentity,
    });
    return {
      absPath,
      path: sessionPathForSessionIdentity(sqliteIdentity.agentId, sqliteIdentity.sessionId),
      mtimeMs: resolveAuthoritativeSessionMtimeMs(opts.updatedAtMs),
      size: stats.sizeBytes,
    };
  }
  return statRegularSessionFileSync(absPath);
}

export function statSessionEntryReadOnlySync(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
): SessionFileState | null {
  const sqliteIdentity = resolveBuildSessionSqliteIdentity(absPath, opts);
  if (sqliteIdentity) {
    const stats = readTranscriptStatsReadOnlySync({
      ...sqliteIdentity,
    });
    if (!stats) {
      return null;
    }
    return {
      absPath,
      path: sessionPathForSessionIdentity(sqliteIdentity.agentId, sqliteIdentity.sessionId),
      mtimeMs: resolveAuthoritativeSessionMtimeMs(opts.updatedAtMs),
      size: stats.sizeBytes,
    };
  }
  return statRegularSessionFileSync(absPath);
}

async function yieldSessionEntryParseIfNeeded(
  lineIndex: number,
  everyLines: number,
): Promise<void> {
  if (lineIndex > 0 && lineIndex % everyLines === 0) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

type SessionRecordSource = {
  jsonlIdx: number;
  record: unknown;
};

async function* iterateDecodedArchiveLines(
  stream: Readable,
  maxLineBytes: number,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let pendingBytes = 0;
  const appendPending = (text: string) => {
    const bytes = Buffer.byteLength(text, "utf8");
    if (pendingBytes + bytes > maxLineBytes) {
      throw new Error(`session transcript JSONL line exceeded ${maxLineBytes} bytes`);
    }
    pending += text;
    pendingBytes += bytes;
  };
  try {
    for await (const chunk of stream) {
      let decoded: string;
      try {
        decoded = decoder.decode(chunk as Buffer, { stream: true });
      } catch (error) {
        throw new Error("compressed session transcript is not valid UTF-8", { cause: error });
      }
      const segments = decoded.split("\n");
      appendPending(segments[0] ?? "");
      for (let index = 1; index < segments.length; index += 1) {
        yield pending;
        pending = "";
        pendingBytes = 0;
        appendPending(segments[index] ?? "");
      }
    }
    try {
      appendPending(decoder.decode());
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("session transcript JSONL line")) {
        throw error;
      }
      throw new Error("compressed session transcript is not valid UTF-8", { cause: error });
    }
    yield pending;
  } finally {
    stream.destroy();
  }
}

async function* iterateSessionRecordSource(params: {
  archiveStream: Readable | null;
  failClosed: boolean;
  maxJsonlLineBytes: number;
  raw: string;
  sqliteRecords: readonly unknown[] | null;
}): AsyncGenerator<SessionRecordSource> {
  const parseLine = (line: string, jsonlIdx: number): SessionRecordSource | null => {
    if (Buffer.byteLength(line, "utf8") > params.maxJsonlLineBytes) {
      throw new Error(`session transcript JSONL line exceeded ${params.maxJsonlLineBytes} bytes`);
    }
    if (!line.trim()) {
      return null;
    }
    try {
      return { jsonlIdx, record: JSON.parse(line) };
    } catch (error) {
      if (params.failClosed) {
        throw new Error(`malformed session transcript JSONL at line ${jsonlIdx + 1}`, {
          cause: error,
        });
      }
      return null;
    }
  };

  if (params.sqliteRecords) {
    for (let jsonlIdx = 0; jsonlIdx < params.sqliteRecords.length; jsonlIdx += 1) {
      yield { jsonlIdx, record: params.sqliteRecords[jsonlIdx] };
    }
    return;
  }
  if (params.archiveStream) {
    let jsonlIdx = 0;
    for await (const line of iterateDecodedArchiveLines(
      params.archiveStream,
      params.maxJsonlLineBytes,
    )) {
      const parsed = parseLine(line, jsonlIdx);
      if (parsed) {
        yield parsed;
      }
      jsonlIdx += 1;
    }
    return;
  }
  for (let jsonlIdx = 0, lineStart = 0; lineStart <= params.raw.length; jsonlIdx += 1) {
    const newlineIndex = params.raw.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? params.raw.length : newlineIndex;
    const line = params.raw.slice(lineStart, lineEnd);
    lineStart = newlineIndex === -1 ? params.raw.length + 1 : newlineIndex + 1;
    const parsed = parseLine(line, jsonlIdx);
    if (parsed) {
      yield parsed;
    }
  }
}

export async function buildSessionEntry(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
): Promise<SessionFileEntry | null> {
  try {
    const maxContentBytes = resolveBoundedEntryLimit(
      opts.maxContentBytes,
      SESSION_ENTRY_DEFAULT_MAX_CONTENT_BYTES,
      "content-byte",
    );
    const maxJsonlLineBytes = resolveBoundedEntryLimit(
      opts.maxJsonlLineBytes,
      SESSION_ARCHIVE_DEFAULT_MAX_JSONL_LINE_BYTES,
      "JSONL-line-byte",
    );
    const maxJsonlRecords = resolveBoundedEntryLimit(
      opts.maxJsonlRecords,
      SESSION_ENTRY_DEFAULT_MAX_JSONL_RECORDS,
      "JSONL-record",
    );
    const maxSourceBytes = resolveBoundedEntryLimit(
      opts.maxSourceBytes,
      SESSION_ENTRY_DEFAULT_MAX_SOURCE_BYTES,
      "source-byte",
    );
    const sqliteIdentity = resolveBuildSessionSqliteIdentity(absPath, opts);
    const sqliteSource = sqliteIdentity
      ? (() => {
          const stats = readTranscriptStatsSync(sqliteIdentity);
          assertSessionSourceWithinLimit(stats.sizeBytes, maxSourceBytes);
          const records = loadTranscriptEventsSync(sqliteIdentity, {
            // Observers require original messages and run only after the snapshot closes.
            projectEvent: opts.onTranscriptMessage ? undefined : projectSessionEntryRecord,
          });
          if (records.length > maxJsonlRecords) {
            throw new Error(`session transcript exceeded ${maxJsonlRecords} JSONL records`);
          }
          const resetRecallCutoff = resolveSessionResetRecallCutoff(records);
          return {
            mtimeMs: resolveAuthoritativeSessionMtimeMs(opts.updatedAtMs),
            path: sessionPathForSessionIdentity(sqliteIdentity.agentId, sqliteIdentity.sessionId),
            records,
            resetRecallCutoff,
            size: stats.sizeBytes,
          };
        })()
      : null;
    let raw = "";
    let archiveStream: Readable | null = null;
    let mtimeMs: number;
    let size: number;
    let memoryPath: string;
    if (sqliteSource) {
      mtimeMs = sqliteSource.mtimeMs;
      size = sqliteSource.size;
      memoryPath = sqliteSource.path;
    } else {
      const regularFile = await statRegularFile(absPath);
      if (regularFile.missing) {
        return null;
      }
      const stat = regularFile.stat;
      assertSessionSourceWithinLimit(stat.size, maxSourceBytes);
      if (shouldSkipTranscriptFileForDreaming(absPath)) {
        return {
          path: sessionPathForFile(absPath),
          absPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          hash: hashText("\n\n"),
          content: "",
          lineMap: [],
          messageTimestampsMs: [],
          lineProvenance: [],
          sessionKind: opts.sessionKind ?? "unknown",
        };
      }
      if (isUsageCountedSessionArchiveTranscriptPath(absPath) && absPath.endsWith(".zst")) {
        archiveStream = openSessionArchiveDecodedStream(absPath, {
          maxCompressedBytes: maxSourceBytes,
          maxDecodedBytes: opts.maxDecodedBytes ?? SESSION_ARCHIVE_DEFAULT_MAX_DECODED_BYTES,
          maxWindowLog: opts.maxZstdWindowLog ?? SESSION_ARCHIVE_DEFAULT_MAX_WINDOW_LOG,
          ...(opts.onArchiveDecodedBytes ? { onDecodedBytes: opts.onArchiveDecodedBytes } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        mtimeMs = stat.mtimeMs;
        size = stat.size;
      } else {
        const source = await readPlainSessionFileBounded({
          filePath: absPath,
          maxSourceBytes,
          ...(opts.onSourceReadBytes ? { onReadBytes: opts.onSourceReadBytes } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        raw = decodePlainSessionUtf8(source.buffer);
        mtimeMs = source.mtimeMs;
        size = source.size;
      }
      memoryPath = sessionPathForFile(absPath);
    }
    const collected: string[] = [];
    const lineMap: number[] = [];
    const messageTimestampsMs: number[] = [];
    const lineProvenance: MemoryEntryProvenance[] = [];
    const parseYieldEveryLines = resolveSessionEntryParseYieldLines(opts);
    const sqliteSessionKey =
      sqliteIdentity && !opts.sessionKey
        ? resolveTranscriptSessionKeyBySessionId({
            agentId: sqliteIdentity.agentId,
            sessionId: sqliteIdentity.sessionId,
            storePath: sqliteIdentity.storePath,
          })
        : undefined;
    const sessionStoreClassification =
      !sqliteIdentity &&
      (opts.generatedByDreamingNarrative === undefined || opts.generatedByCronRun === undefined)
        ? classifySessionTranscriptFromSessionStore(absPath)
        : null;
    let generatedByDreamingNarrative =
      opts.generatedByDreamingNarrative ??
      (sqliteSessionKey ? isDreamingNarrativeSessionStoreKey(sqliteSessionKey) : undefined) ??
      sessionStoreClassification?.generatedByDreamingNarrative ??
      false;
    let generatedByCronRun =
      opts.generatedByCronRun ??
      (sqliteSessionKey ? isCronRunSessionKey(sqliteSessionKey) : undefined) ??
      sessionStoreClassification?.generatedByCronRun ??
      false;
    const sessionKind = opts.sessionKind ?? "unknown";
    const allowArchiveRecordCronClassification =
      isUsageCountedSessionArchiveTranscriptPath(absPath);
    // A heartbeat owns every generated response until the next user turn. The
    // persisted runtime provenance makes this coupling safe from text spoofing.
    let insideHeartbeatTurn = false;
    let insideRecalledMemoryTurn = false;
    let turnOrigin: MemoryOriginClass = "untrusted";
    let collectedContentBytes = 0;
    let parsedRecords = 0;
    // SQLite is fully snapshotted before yielding or invoking observers. Archives
    // retain raw line ordinals, including blank and malformed JSONL entries.
    for await (const { jsonlIdx, record } of iterateSessionRecordSource({
      archiveStream,
      failClosed: opts.failClosed === true,
      maxJsonlLineBytes,
      raw,
      sqliteRecords: sqliteSource?.records ?? null,
    })) {
      opts.signal?.throwIfAborted();
      parsedRecords += 1;
      if (parsedRecords > maxJsonlRecords) {
        throw new Error(`session transcript exceeded ${maxJsonlRecords} JSONL records`);
      }
      await yieldSessionEntryParseIfNeeded(jsonlIdx, parseYieldEveryLines);
      const identifiesDreamingNarrative =
        !generatedByDreamingNarrative && isDreamingNarrativeGeneratedRecord(record);
      const identifiesCronRun =
        !generatedByCronRun &&
        allowArchiveRecordCronClassification &&
        isCronRunGeneratedRecord(record);
      if (identifiesDreamingNarrative || identifiesCronRun) {
        generatedByDreamingNarrative ||= identifiesDreamingNarrative;
        generatedByCronRun ||= identifiesCronRun;
        collected.length = 0;
        lineMap.length = 0;
        messageTimestampsMs.length = 0;
        lineProvenance.length = 0;
        collectedContentBytes = 0;
      }
      if (
        !record ||
        typeof record !== "object" ||
        (record as { type?: unknown }).type !== "message"
      ) {
        continue;
      }
      const message = (record as { message?: unknown }).message as
        | { role?: unknown; content?: unknown; provenance?: unknown }
        | undefined;
      if (!message || typeof message.role !== "string") {
        continue;
      }
      if (message.role !== "user" && message.role !== "assistant") {
        continue;
      }
      const timestampMs = parseSessionTimestampMs(
        record as { timestamp?: unknown },
        message as { timestamp?: unknown },
      );
      opts.onTranscriptMessage?.(message, Math.max(0, Math.floor(timestampMs || mtimeMs)));
      const inputProvenance = message.provenance as
        | { kind?: unknown; sourceTool?: unknown }
        | undefined;
      const isHeartbeatUser =
        message.role === "user" &&
        inputProvenance?.kind === "internal_system" &&
        inputProvenance.sourceTool === "heartbeat";
      if (message.role === "user") {
        insideHeartbeatTurn = isHeartbeatUser;
        insideRecalledMemoryTurn = isRecalledMemoryMessage(message);
        turnOrigin = classifySessionMessageOrigin(message, turnOrigin);
      }
      if (message.role === "user" && hasInterSessionUserProvenance(message)) {
        continue;
      }
      // Observers and turn provenance still see excluded messages; text export does not.
      if (
        insideHeartbeatTurn ||
        insideRecalledMemoryTurn ||
        generatedByDreamingNarrative ||
        generatedByCronRun
      ) {
        continue;
      }
      const rawText = collectRawSessionText(message.content);
      if (rawText === null) {
        continue;
      }

      // User text is not trusted archive-wide provenance. Per-message sanitization
      // drops cron prompts without clearing unrelated content from the archive.
      const text = sanitizeSessionText(rawText, message.role);
      if (!text) {
        continue;
      }
      const safe = redactSensitiveText(text, { mode: "tools" });
      const label = message.role === "user" ? "User" : "Assistant";
      const memoryProvenance: MemoryEntryProvenance = {
        originClass: classifySessionMessageOrigin(message, turnOrigin),
        sessionKind,
        observedAt: Math.max(0, Math.floor(timestampMs || mtimeMs)),
      };
      for (const renderedLine of renderSessionExportLines(label, safe)) {
        const projectedBytes =
          collectedContentBytes +
          (collected.length > 0 ? 1 : 0) +
          Buffer.byteLength(renderedLine, "utf8");
        if (projectedBytes > maxContentBytes) {
          throw new Error(`session transcript content exceeded ${maxContentBytes} bytes`);
        }
        collectedContentBytes = projectedBytes;
        collected.push(renderedLine);
        lineMap.push(jsonlIdx + 1);
        messageTimestampsMs.push(timestampMs);
        lineProvenance.push(memoryProvenance);
      }
    }
    const content = collected.join("\n");
    const entry: SessionFileEntry = {
      path: memoryPath,
      absPath,
      mtimeMs,
      size,
      hash: hashText(
        content +
          "\n" +
          lineMap.join(",") +
          "\n" +
          messageTimestampsMs.join(",") +
          "\n" +
          JSON.stringify(lineProvenance) +
          "\n" +
          JSON.stringify(sqliteSource?.resetRecallCutoff ?? { state: "absent" }),
      ),
      content,
      lineMap,
      messageTimestampsMs,
      lineProvenance,
      sessionKind,
      ...(generatedByDreamingNarrative ? { generatedByDreamingNarrative: true } : {}),
      ...(generatedByCronRun ? { generatedByCronRun: true } : {}),
    };
    Object.defineProperty(entry, Symbol.for("openclaw.memory.sessionResetRecallCutoff"), {
      configurable: false,
      enumerable: false,
      value: sqliteSource?.resetRecallCutoff ?? { state: "absent" },
      writable: false,
    });
    return entry;
  } catch (err) {
    if (opts.failClosed || err instanceof SessionTranscriptSourceLimitError) {
      throw err;
    }
    void logSessionFileReadFailure(absPath, err);
    return null;
  }
}
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
