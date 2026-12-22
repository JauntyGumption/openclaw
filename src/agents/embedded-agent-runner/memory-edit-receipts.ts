// A restricted memory flush can see evidence from its own current history without
// reenabling the edit tool. Never open a transcript or expand an existing window.
import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { AgentMessage } from "../runtime/index.js";

const LOOKBACK = 64;
const MAX_RECEIPTS = 8;
type Result = Extract<AgentMessage, { role: "toolResult" }>;
type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Call = Extract<Assistant["content"][number], { type: "toolCall" }>;

function outcome(call: Call, result: Result): string {
  const unknown = "outcome unknown";
  if (result.isError === true) {
    return "tool reported an error";
  }
  const d = result.details;
  if (
    result.isError !== false ||
    !isRecord(d) ||
    !isRecord(call.arguments) ||
    "partialJson" in call ||
    "partial" in result ||
    "truncated" in result ||
    "isPartial" in result ||
    "isTruncated" in result ||
    !Array.isArray(result.content) ||
    result.content.length !== 1 ||
    result.content[0]?.type !== "text"
  ) {
    return unknown;
  }
  if (d.changed === false && Object.keys(d).length === 1) {
    return "tool reported no change";
  }
  // Only the complete native edit result attests to a verified write. Persisted
  // truncation, extra status fields and text-only success claims stay inconclusive.
  if (
    d.changed !== true ||
    typeof d.diff !== "string" ||
    typeof d.patch !== "string" ||
    Object.keys(d).some((k) => !["changed", "diff", "patch", "firstChangedLine"].includes(k))
  ) {
    return unknown;
  }
  const { path, edits } = call.arguments;
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4096 ||
    !Array.isArray(edits) ||
    !edits.length ||
    edits.length > 256 ||
    !edits.every(
      (edit) =>
        isRecord(edit) && typeof edit.oldText === "string" && typeof edit.newText === "string",
    )
  ) {
    return unknown;
  }
  const count = /^Successfully replaced ([1-9][0-9]*) block\(s\) in /.exec(result.content[0].text);
  if (
    !count ||
    Number(count[1]) > edits.length ||
    result.content[0].text !== count[0] + path + "."
  ) {
    return unknown;
  }
  return "change confirmed";
}

/** Replacements for the existing normalization pass. A null entry consumes the
 * matched result. Never create a new turn or copy an inactive history prefix. */
export function memoryEditReceipts(
  messages: AgentMessage[],
): ReadonlyMap<number, AgentMessage | null> {
  const changes = new Map<number, AgentMessage | null>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let start = Math.max(0, messages.length - LOOKBACK);
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (m?.role === "compactionSummary") {
      start = i + 1;
      break;
    }
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type !== "toolCall") {
          continue;
        }
        if (seen.has(b.id)) {
          duplicates.add(b.id);
        }
        seen.add(b.id);
      }
    }
  }
  let remaining = MAX_RECEIPTS;
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (m?.role !== "assistant" || m.stopReason !== "toolUse" || !Array.isArray(m.content)) {
      continue;
    }
    if (remaining === 0) {
      break;
    }
    const owner = readSessionTranscriptRunId(m);
    if (!owner || owner.length > 512) {
      continue;
    }
    const results = new Map<string, number>();
    for (let j = i + 1; j < messages.length; j++) {
      const r = messages[j];
      if (r?.role !== "toolResult") {
        break;
      }
      results.set(r.toolCallId, results.has(r.toolCallId) ? -1 : j);
    }
    let changed = false;
    const content = m.content.map((b) => {
      if (
        !remaining ||
        b?.type !== "toolCall" ||
        b.name !== "edit" ||
        typeof b.id !== "string" ||
        !b.id.trim() ||
        b.id.length > 512 ||
        duplicates.has(b.id)
      ) {
        return b;
      }
      const j = results.get(b.id);
      const r = j === undefined ? undefined : messages[j];
      if (
        j === undefined ||
        r?.role !== "toolResult" ||
        r.toolName !== "edit" ||
        readSessionTranscriptRunId(r) !== owner
      ) {
        return b;
      }
      const ref = createHash("sha256")
        .update(JSON.stringify([owner, b.id]))
        .digest("hex")
        .slice(0, 12);
      changes.set(j, null);
      changed = true;
      remaining--;
      return {
        type: "text" as const,
        text:
          "[OpenClaw historical edit #" +
          ref +
          " · " +
          outcome(b, r) +
          " · current contents unknown]",
      };
    });
    if (changed) {
      changes.set(i, {
        ...m,
        content,
        stopReason: content.some((b) => b?.type === "toolCall") ? "toolUse" : "stop",
      });
    }
  }
  return changes;
}
