import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-transcript.js";
import { AgentHarnessPreflightError } from "../../harness/errors.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
type LlmBoundaryOptions = NonNullable<Parameters<typeof normalizeMessagesForLlmBoundary>[1]>;

// Only correlate separately admitted owner DMs. Text equality is not identity.
export function discordSource(message: AgentMessage | undefined, sessionKey: string | undefined) {
  if (message?.role !== "user") {
    return;
  }
  const row = message as PersistedUserTurnMessage;
  const meta = row["__openclaw"];
  const transport = meta?.transport as Record<string, unknown> | undefined;
  const peer = /^agent:[^:]+:discord:direct:(\d+)$/.exec(sessionKey ?? "")?.[1];
  if (
    !peer ||
    meta?.senderIsOwner !== true ||
    meta.senderId !== peer ||
    transport?.channel !== "discord" ||
    typeof transport.messageId !== "string" ||
    !transport.messageId ||
    typeof transport.conversationRef !== "string" ||
    !transport.conversationRef ||
    !row.idempotencyKey?.startsWith("channel-user:") ||
    row.display === false ||
    row.provenance ||
    meta.steerTargetRunId
  ) {
    return;
  }
  return { key: row.idempotencyKey, id: transport.messageId, ref: transport.conversationRef };
}

function distinctSources(a: ReturnType<typeof discordSource>, b: ReturnType<typeof discordSource>) {
  return a !== undefined && b !== undefined && a.ref === b.ref && a.id !== b.id && a.key !== b.key;
}

// Project after timestamp, sender and media handling. Retain both originals for
// interruption, retry and subsequent history. Never infer a pairing from prose.
export function projectDiscordTurns(
  messages: AgentMessage[],
  original: AgentMessage[],
  sessionKey: string,
  contexts: LlmBoundaryOptions["userTranscriptContexts"],
) {
  const sources = new Map(contexts?.map((c) => [c.runtimeMessage, c.transcriptMessage]));
  const users = original.filter((m) => m.role === "user");
  let i = 0;
  const out: AgentMessage[] = [];
  let previous: ReturnType<typeof discordSource>;
  for (const message of messages) {
    const raw = message.role === "user" ? users[i++] : undefined;
    const source = raw && discordSource(sources.get(raw) ?? raw, sessionKey);
    const tail = out.at(-1);
    if (message.role === "user" && tail?.role === "user" && distinctSources(previous, source)) {
      const left = tail.content;
      const right = message.content;
      out[out.length - 1] = {
        ...message,
        content:
          typeof left === "string" && typeof right === "string"
            ? left + "\n\n" + right
            : [
                ...(typeof left === "string" ? [{ type: "text" as const, text: left }] : left),
                { type: "text", text: "\n\n" },
                ...(typeof right === "string" ? [{ type: "text" as const, text: right }] : right),
              ],
      };
    } else {
      out.push(message);
    }
    previous = source;
  }
  return out;
}

export function distinctDm(
  previous: AgentMessage | undefined,
  current: AgentMessage | undefined,
  key: string | undefined,
) {
  return distinctSources(discordSource(previous, key), discordSource(current, key));
}
// Under the transcript write claim, an unanswered owner DM still belongs to
// the foreground. A child announcement is a separate synthetic user, even
// when its gateway trigger is "user". Reject before any merge or leaf change.
export function protectDiscordForeground(
  attempt: { sessionKey?: string; inputProvenance?: InputProvenance },
  message: AgentMessage | undefined,
  abortSignal?: AbortSignal,
) {
  if (
    attempt.inputProvenance?.kind === "inter_session" &&
    attempt.inputProvenance.sourceTool === "subagent_announce" &&
    discordSource(message, attempt.sessionKey)
  ) {
    abortSignal?.throwIfAborted();
    throw new AgentHarnessPreflightError(
      "Subagent announcement deferred for foreground Discord input",
    );
  }
}
