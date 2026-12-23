import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  SessionTranscriptProjectionUnavailableError,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore } from "../../config/sessions/session-accessor.sqlite-active-context.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { SessionManager } from "./session-manager.js";

const { uuidQueue } = vi.hoisted(() => ({ uuidQueue: [] as string[] }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () =>
      (uuidQueue.shift() ??
        actual.randomUUID()) as `${string}-${string}-${string}-${string}-${string}`,
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  uuidQueue.length = 0;
});

it("keeps generated entry ids unique outside a bounded transcript tail", async () => {
  const dir = tempDirs.make("openclaw-session-manager-bounded-id-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-id-session",
    sessionKey: "agent:main:bounded-id-session",
    storePath: path.join(dir, "sessions.json"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "deadbeef",
    message: { role: "user", content: "omitted" },
  });
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "tail",
    parentId: "deadbeef",
    message: { role: "user", content: "retained" },
  });

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 1,
  });
  expect(manager.getEntry("deadbeef")).toBeUndefined();

  const messageId = "deadbeef-0000-4000-8000-000000000000";
  const thinkingId = "deadbeef-0000-4000-8000-000000000001";
  uuidQueue.push(messageId);
  const appended = manager.appendMessageWithTranscriptAnchor({
    role: "user",
    content: "persisted",
    timestamp: 2,
  });

  expect(appended).toMatchObject({ entryId: messageId, anchor: { effectiveParentId: "tail" } });
  uuidQueue.push(thinkingId);
  expect(manager.appendThinkingLevelChange("high")).toBe(thinkingId);
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: messageId, parentId: "tail" }),
      expect.objectContaining({ id: thinkingId, parentId: messageId }),
    ]),
  );
});

it("excludes interleaved display payloads without inventing events or losing fenced append ancestry", async () => {
  const dir = tempDirs.make("openclaw-bounded-display-");
  const scope = {
    agentId: "main",
    sessionId: "display",
    sessionKey: "agent:main:display",
    storePath: path.join(dir, "sessions.json"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const manager = SessionManager.open(scope, dir);
  const userId = manager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  const display = () =>
    manager.appendMessage({
      role: "custom",
      customType: "display-test",
      content: "x".repeat(20_000),
      display: true,
      excludeFromContext: true,
      timestamp: 1,
    });
  display();
  manager.appendMessage({ role: "user", content: "also retained", timestamp: 1 });
  manager.appendCompaction("summary", userId, 100);
  const tailId = display();
  const limits = { maxEvents: 3, maxBytes: 4096 };
  const read = () => readSessionTranscriptBoundedActiveContextCore(scope, limits);
  const context = read();
  expect(context.events).toHaveLength(4); // Header plus the three real context events.
  expect(context.serializedBytes).toBe(
    context.events.reduce<number>(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)) + 1,
      0,
    ),
  );
  expect(context.serializedBytes).toBeLessThan(limits.maxBytes);
  expect(context.activeLeafEntryId).toBe(tailId);
  const bounded = SessionManager.openBounded(scope, limits);
  expect(bounded.getAppendParentId()).toBe(tailId);
  expect(bounded.buildSessionContext()).toEqual(manager.buildSessionContext());
  const appended = bounded.appendMessageWithTranscriptAnchor({
    role: "user",
    content: "current",
    timestamp: 2,
  });
  expect(appended.anchor?.effectiveParentId).toBe(tailId);
  if (!appended.anchor) {
    throw new Error("missing admission anchor");
  }
  runWithSessionTranscriptReadFence(
    { ...appended.anchor, logicalTurnId: "display-turn", role: "user" },
    () => {
      expect(read().events).toEqual(context.events);
      const fenced = SessionManager.openBounded(scope, limits);
      expect(fenced.getAppendParentId()).toBe(tailId);
      expect(fenced.buildSessionContext()).toEqual(manager.buildSessionContext());
    },
  );
  expect(SessionManager.open(scope, dir).getBranch().at(-1)?.id).toBe(appended.entryId);
});

it.each([1, 2])("retains the forward cut after %i excluded first-kept entries", async (count) => {
  const dir = tempDirs.make("openclaw-bounded-excluded-cut-");
  const scope = {
    agentId: "main",
    sessionId: "excluded-cut",
    sessionKey: "agent:main:excluded-cut",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({ role: "user", content: "summarized away", timestamp: 1 });
  const excluded = Array.from({ length: count }, () =>
    manager.appendMessage({
      role: "custom",
      customType: "display-test",
      content: "display only",
      display: true,
      excludeFromContext: true,
      timestamp: 2,
    }),
  );
  const firstKept = excluded.at(0);
  if (!firstKept) {
    throw new Error("missing first-kept fixture");
  }
  manager.appendMessage({ role: "user", content: "retained", timestamp: 3 });
  manager.appendCompaction("summary", firstKept, 100);
  const expected = manager.buildSessionContext();
  expect(expected.messages).toMatchObject([
    { role: "compactionSummary", summary: "summary" },
    { role: "user", content: "retained" },
  ]);
  const bounded = SessionManager.openBounded(scope, { maxEvents: 4, maxBytes: 4096 });
  expect(bounded.buildSessionContext()).toEqual(expected);
  bounded.appendMessage({ role: "user", content: "after reopen", timestamp: 4 });
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    ...expected.messages,
    { role: "user", content: "after reopen" },
  ]);
});

it("bounds runtime hydration while preserving older durable transcript rows on rewrites", async () => {
  const dir = tempDirs.make("openclaw-session-manager-bounded-");
  const storePath = path.join(dir, "sessions.json");
  const scope = {
    agentId: "main",
    sessionId: "bounded-runtime-session",
    sessionKey: "agent:main:bounded-runtime-session",
    storePath,
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  for (const content of ["oldest", "middle", "latest"]) {
    await appendTranscriptMessage(scope, { cwd: dir, message: { role: "user", content } });
  }

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 2,
  });

  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "middle" },
    { content: "latest" },
  ]);
  expect(manager.getEntries()).toHaveLength(2);
  expect(
    manager.rewindTrailingEntries(
      (entry) =>
        entry.type === "message" &&
        "content" in entry.message &&
        entry.message.content === "latest",
    ),
  ).toBe(1);
  expect(manager.buildSessionContext().messages).toMatchObject([{ content: "middle" }]);
  expect(manager.getEntries()).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: expect.objectContaining({ content: "oldest" }) }),
    ]),
  );
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "session" }),
      expect.objectContaining({ message: expect.objectContaining({ content: "oldest" }) }),
      expect.objectContaining({ message: expect.objectContaining({ content: "middle" }) }),
      expect.objectContaining({ message: expect.objectContaining({ content: "latest" }) }),
      expect.objectContaining({ type: "leaf" }),
    ]),
  );
});

it("grows only through the complete retained range when stored bytes crowd out a summary", async () => {
  const dir = tempDirs.make("openclaw-bounded-retained-range-");
  const scope = {
    agentId: "main",
    sessionId: "adaptive",
    sessionKey: "agent:main:adaptive",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const manager = SessionManager.open(scope, dir);
  const prior = manager.appendMessage({
    role: "user",
    content: "already summarized",
    timestamp: 1,
  });
  const kept = manager.appendMessage({ role: "user", content: "first kept", timestamp: 2 });
  manager.appendCompaction("s".repeat(1600), kept, 100);
  manager.appendMessage({ role: "user", content: "tail".repeat(300), timestamp: 3 });
  const soft = { maxBytes: 2100, maxEvents: 8 };
  const baseline = readSessionTranscriptBoundedActiveContextCore(scope, soft);
  expect(baseline.semanticContextComplete).toBe(false);
  expect(baseline.events).not.toContainEqual(expect.objectContaining({ type: "compaction" }));
  const limits = { ...soft, maxBytes: 8192, targetBytes: soft.maxBytes };
  const selected = readSessionTranscriptBoundedActiveContextCore(scope, limits);
  expect(selected.semanticContextComplete).toBe(true);
  expect(selected.serializedBytes).toBeGreaterThan(soft.maxBytes);
  expect(selected.serializedBytes).toBeLessThanOrEqual(limits.maxBytes);
  expect(selected.events).not.toContainEqual(expect.objectContaining({ id: prior }));
  expect(SessionManager.open(scope, dir, limits).buildSessionContext()).toEqual(
    manager.buildSessionContext(),
  );
  const exact = { ...limits, maxBytes: selected.serializedBytes };
  expect(readSessionTranscriptBoundedActiveContextCore(scope, exact).events).toEqual(
    selected.events,
  );
  for (const small of [
    { ...exact, maxBytes: exact.maxBytes - 1 },
    { ...exact, maxEvents: 2 },
  ]) {
    const bounded = readSessionTranscriptBoundedActiveContextCore(scope, small);
    expect(bounded.semanticContextComplete).toBe(false);
    expect(bounded.serializedBytes).toBeLessThanOrEqual(small.maxBytes);
    expect(bounded.events.at(-1)).toEqual(baseline.events.at(-1));
  }
});

it("keeps the small target on uncompact sessions even with spare headroom", async () => {
  const dir = tempDirs.make("openclaw-bounded-no-cut-");
  const scope = {
    agentId: "main",
    sessionId: "no-cut",
    sessionKey: "agent:main:no-cut",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({ role: "user", content: "earlier".repeat(500), timestamp: 1 });
  manager.appendMessage({ role: "user", content: "recent", timestamp: 2 });
  const options = { maxEvents: 8, maxBytes: 8192, targetBytes: 2048 };
  const bounded = readSessionTranscriptBoundedActiveContextCore(scope, options);
  expect(bounded.serializedBytes).toBeLessThanOrEqual(options.targetBytes);
  expect(bounded.semanticContextComplete).toBe(false);
});

it("accepts raw truncation when the complete post-compaction semantic window fits", async () => {
  const dir = tempDirs.make("openclaw-bounded-semantic-complete-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-semantic-complete",
    sessionKey: "agent:main:bounded-semantic-complete",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });

  const manager = SessionManager.open(scope, dir);
  for (let index = 0; index < 5; index++) {
    manager.appendMessage({
      role: "user",
      content: `summarized-${index}`,
      timestamp: index + 1,
    });
  }

  const firstKept = manager.appendMessage({
    role: "user",
    content: "retained",
    timestamp: 10,
  });
  manager.appendCompaction("summary", firstKept, 100);
  manager.appendMessage({
    role: "user",
    content: "current",
    timestamp: 11,
  });

  const limits = { maxEvents: 3, maxBytes: 4096 };
  const context = readSessionTranscriptBoundedActiveContextCore(scope, limits);

  expect(context.truncated).toBe(true);
  expect(context.semanticContextComplete).toBe(true);

  const onTruncated = vi.fn(
    (bounded: ReturnType<typeof readSessionTranscriptBoundedActiveContextCore>) => {
      expect(bounded.semanticContextComplete).toBe(true);
    },
  );

  const reopened = SessionManager.openBounded(scope, {
    ...limits,
    onTruncated,
  });

  expect(onTruncated).toHaveBeenCalledOnce();
  expect(reopened.buildSessionContext()).toEqual(manager.buildSessionContext());
});

it("opens a bounded clear-reset window without hydrating discarded durable history", async () => {
  const dir = tempDirs.make("openclaw-bounded-clear-reset-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-clear-reset",
    sessionKey: "agent:main:bounded-clear-reset",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });

  const manager = SessionManager.open(scope, dir);
  for (let index = 0; index < 5; index++) {
    manager.appendMessage({
      role: "user",
      content: `discarded-${index}`,
      timestamp: index + 1,
    });
  }
  manager.appendResetBoundary("new");
  manager.appendMessage({ role: "user", content: "fresh", timestamp: 10 });

  const limits = { maxEvents: 2, maxBytes: 4096 };
  const context = readSessionTranscriptBoundedActiveContextCore(scope, limits);
  expect(context.truncated).toBe(true);
  expect(context.semanticContextComplete).toBe(true);

  const onTruncated = vi.fn(
    (bounded: ReturnType<typeof readSessionTranscriptBoundedActiveContextCore>) => {
      expect(bounded.semanticContextComplete).toBe(true);
    },
  );
  const reopened = SessionManager.openBounded(scope, { ...limits, onTruncated });

  expect(onTruncated).toHaveBeenCalledOnce();
  expect(reopened.buildSessionContext()).toEqual(manager.buildSessionContext());
  await expect(loadTranscriptEvents(scope)).resolves.toHaveLength(8);
});

it("keeps genuinely oversized post-compaction semantic context fail-closed", async () => {
  const dir = tempDirs.make("openclaw-bounded-semantic-incomplete-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-semantic-incomplete",
    sessionKey: "agent:main:bounded-semantic-incomplete",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });

  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({
    role: "user",
    content: "summarized",
    timestamp: 1,
  });

  const firstKept = manager.appendMessage({
    role: "user",
    content: "retained",
    timestamp: 2,
  });
  manager.appendCompaction("summary", firstKept, 100);

  for (let index = 0; index < 3; index++) {
    manager.appendMessage({
      role: "user",
      content: `live-${index}`,
      timestamp: index + 3,
    });
  }

  const limits = { maxEvents: 3, maxBytes: 4096 };
  const context = readSessionTranscriptBoundedActiveContextCore(scope, limits);

  expect(context.truncated).toBe(true);
  expect(context.semanticContextComplete).toBe(false);

  expect(() =>
    SessionManager.openBounded(scope, {
      ...limits,
      onTruncated: (bounded) => {
        if (!bounded.semanticContextComplete) {
          throw new Error("semantic context incomplete");
        }
      },
    }),
  ).toThrow("semantic context incomplete");
});

it("preserves inactive siblings when the bounded active branch fits its limits", async () => {
  const dir = tempDirs.make("openclaw-session-manager-bounded-branch-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-branch-session",
    sessionKey: "agent:main:bounded-branch-session",
    storePath: path.join(dir, "sessions.json"),
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const root = await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "root",
    message: { role: "user", content: "root" },
  });
  const inactive = await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "inactive",
    message: { role: "assistant", content: "inactive" },
    parentId: root.messageId,
  });
  const branchManager = SessionManager.open(scope, dir);
  branchManager.branch(root.messageId);
  const activeId = branchManager.appendMessage({ role: "user", content: "active", timestamp: 3 });

  const openBounded = () =>
    SessionManager.openBounded(scope, {
      cwd: dir,
      maxBytes: 4096,
      maxEvents: 3,
    });
  expect(openBounded).toThrow(SessionTranscriptProjectionUnavailableError);
  await waitForSessionTranscriptIndexReconcile({
    agentId: scope.agentId,
    path: path.join(dir, "openclaw-agent.sqlite"),
  });
  const manager = openBounded();

  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "root" },
    { content: "active" },
  ]);
  expect(manager.removeTrailingEntries((entry) => entry.id === activeId)).toBe(1);
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: inactive.messageId,
        message: { role: "assistant", content: "inactive" },
      }),
    ]),
  );
});

it("appends a compaction boundary from a bounded view without losing omitted durable history", async () => {
  const dir = tempDirs.make("openclaw-bounded-compaction-");
  const scope = {
    agentId: "main",
    sessionId: "bounded-compaction-session",
    sessionKey: "agent:main:bounded-compaction",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };

  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
  });

  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "oldest",
    message: { role: "user", content: "old durable history" },
  });

  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "summarized",
    parentId: "oldest",
    message: { role: "assistant", content: "history to summarize" },
  });

  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "kept",
    parentId: "summarized",
    message: { role: "user", content: "retained tail" },
  });

  const bounded = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 2,
  });

  expect(bounded.getEntry("oldest")).toBeUndefined();
  expect(bounded.getEntry("kept")).toBeDefined();

  bounded.appendCompaction("bounded summary", "kept", 123);

  const durable = await loadTranscriptEvents(scope);

  expect(durable).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "oldest" }),
      expect.objectContaining({ id: "summarized" }),
      expect.objectContaining({ id: "kept" }),
      expect.objectContaining({
        type: "compaction",
        summary: "bounded summary",
        firstKeptEntryId: "kept",
      }),
    ]),
  );

  const reopened = SessionManager.open(scope, dir);

  expect(reopened.buildSessionContext().messages).toMatchObject([
    {
      role: "compactionSummary",
      summary: "bounded summary",
    },
    {
      role: "user",
      content: "retained tail",
    },
  ]);
});
