import os from "node:os";
import type {
  PluginStateLeaseContext,
  PluginStateLeaseOptions,
  PluginStateLeaseRunner,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { resolveQmdStoreLeaseKey } from "./qmd-manager-helpers.js";
import {
  afterEach,
  configureQmd,
  createManager,
  createMockChild,
  describe,
  expect,
  fs,
  it,
  path,
  spawnMock,
  vi,
  waitUntil,
  withLeaseMock,
  type MockChild,
} from "./qmd-manager.test.support.js";

type LeaseStats = {
  activeByKey: Map<string, number>;
  maxByKey: Map<string, number>;
};

function createHeldQmdChild(): MockChild {
  const child = createMockChild({ autoClose: false });
  queueMicrotask(() => child.stdout.emit("data", "[]"));
  return child;
}

function installSerialLeaseRunner(): LeaseStats {
  const tails = new Map<string, Promise<void>>();
  const stats: LeaseStats = { activeByKey: new Map(), maxByKey: new Map() };
  const runner: PluginStateLeaseRunner = async <T>(
    options: PluginStateLeaseOptions,
    run: (lease: PluginStateLeaseContext) => Promise<T>,
  ) => {
    const scope =
      options.database.scope === "agent" ? `agent:${options.database.agentId}` : "shared";
    const key = `${scope}:${options.namespace}:${options.key}`;
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(
      () => current,
      () => current,
    );
    tails.set(key, next);
    try {
      await previous;
      if (options.signal?.aborted) {
        throw options.signal.reason;
      }
      const active = (stats.activeByKey.get(key) ?? 0) + 1;
      stats.activeByKey.set(key, active);
      stats.maxByKey.set(key, Math.max(stats.maxByKey.get(key) ?? 0, active));
      try {
        return await run({
          signal: options.signal ?? new AbortController().signal,
          assertOwned: vi.fn(),
        });
      } finally {
        stats.activeByKey.set(key, active - 1);
      }
    } finally {
      release();
      void next.finally(() => {
        if (tails.get(key) === next) {
          tails.delete(key);
        }
      });
    }
  };
  withLeaseMock.mockImplementation(runner);
  return stats;
}

function qmdChildrenFor(command: string, children: MockChild[]): void {
  spawnMock.mockImplementation((_cmd: string, args: string[]) => {
    if (args[0] === command) {
      const child = createHeldQmdChild();
      children.push(child);
      return child;
    }
    return createMockChild();
  });
}

function maxStoreLeaseConcurrency(stats: LeaseStats): number {
  return Math.max(
    0,
    ...Array.from(stats.maxByKey.entries())
      .filter(([key]) => key.includes(":qmd:store:"))
      .map(([, value]) => value),
  );
}

describe("QMD physical-index compatibility lease", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("canonicalizes symlink aliases while keeping distinct indexes independent", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "qmd-store-lease-key-"));
    try {
      const physical = path.join(root, "physical");
      const alias = path.join(root, "alias");
      await fs.mkdir(path.join(physical, "qmd"), { recursive: true });
      await fs.symlink(physical, alias, "dir");

      const physicalKey = await resolveQmdStoreLeaseKey(path.join(physical, "qmd", "index.sqlite"));
      const aliasKey = await resolveQmdStoreLeaseKey(path.join(alias, "qmd", "index.sqlite"));
      const distinctKey = await resolveQmdStoreLeaseKey(
        path.join(root, "other", "qmd", "index.sqlite"),
      );

      expect(aliasKey).toBe(physicalKey);
      expect(distinctKey).not.toBe(physicalKey);
      expect(physicalKey).toMatch(/^store:[a-f0-9]{64}$/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("serializes search with search for one index", async () => {
    configureQmd({ searchMode: "search" });
    const stats = installSerialLeaseRunner();
    const children: MockChild[] = [];
    qmdChildrenFor("search", children);
    const { manager } = await createManager({ mode: "cli" });

    const first = manager.search("first", { sessionKey: "agent:main:test:first" });
    void first.catch(() => undefined);
    await waitUntil(() => children.length === 1);
    const second = manager.search("second", { sessionKey: "agent:main:test:second" });
    await Promise.resolve();
    expect(children).toHaveLength(1);

    children[0]?.closeWith(0);
    await waitUntil(() => children.length === 2);
    children[1]?.closeWith(0);
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
    expect(maxStoreLeaseConcurrency(stats)).toBe(1);
  });

  it("allows searches against distinct physical indexes to overlap", async () => {
    configureQmd({ searchMode: "search" });
    const stats = installSerialLeaseRunner();
    const children: MockChild[] = [];
    qmdChildrenFor("search", children);
    const firstManager = await createManager({ agentId: "first", mode: "cli" });
    const secondManager = await createManager({ agentId: "second", mode: "cli" });

    const first = firstManager.manager.search("first", { sessionKey: "agent:first:test:first" });
    const second = secondManager.manager.search("second", {
      sessionKey: "agent:second:test:second",
    });
    await waitUntil(() => children.length === 2);
    expect(Array.from(stats.activeByKey.values()).filter((value) => value === 1)).toHaveLength(2);

    children[0]?.closeWith(0);
    children[1]?.closeWith(0);
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
    expect(maxStoreLeaseConcurrency(stats)).toBe(1);
  });

  it("serializes search with update", async () => {
    configureQmd({
      searchMode: "search",
      update: { interval: "0s", debounceMs: 0, onBoot: false },
    });
    installSerialLeaseRunner();
    const searchChildren: MockChild[] = [];
    const updateChildren: MockChild[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args[0] === "search") {
        const child = createHeldQmdChild();
        searchChildren.push(child);
        return child;
      }
      if (args[0] === "update") {
        const child = createHeldQmdChild();
        updateChildren.push(child);
        return child;
      }
      return createMockChild();
    });
    const { manager } = await createManager({ mode: "cli" });
    (manager as unknown as { dirty: boolean }).dirty = false;

    const search = manager.search("needle", { sessionKey: "agent:main:test:search" });
    await waitUntil(() => searchChildren.length === 1);
    const update = manager.sync({ reason: "manual", force: true });
    await Promise.resolve();
    expect(updateChildren).toHaveLength(0);

    searchChildren[0]?.closeWith(0);
    await waitUntil(() => updateChildren.length === 1);
    updateChildren[0]?.closeWith(0);
    await expect(Promise.all([search, update])).resolves.toEqual([[], undefined]);
  });

  it("serializes search with embed", async () => {
    configureQmd({
      searchMode: "query",
      update: { interval: "0s", debounceMs: 0, onBoot: false },
    });
    installSerialLeaseRunner();
    const embedChildren: MockChild[] = [];
    const queryChildren: MockChild[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      if (args[0] === "embed") {
        const child = createHeldQmdChild();
        embedChildren.push(child);
        return child;
      }
      if (args[0] === "query") {
        const child = createHeldQmdChild();
        queryChildren.push(child);
        return child;
      }
      return createMockChild();
    });
    const { manager } = await createManager({ mode: "cli" });

    const update = manager.sync({ reason: "manual", force: true });
    await waitUntil(() => embedChildren.length === 1);
    const search = manager.search("needle", { sessionKey: "agent:main:test:search" });
    await Promise.resolve();
    expect(queryChildren).toHaveLength(0);

    embedChildren[0]?.closeWith(0);
    await waitUntil(() => queryChildren.length === 1);
    queryChildren[0]?.closeWith(0);
    await expect(Promise.all([update, search])).resolves.toEqual([undefined, []]);
  });

  it.each([
    { name: "success", finish: (child: MockChild) => child.closeWith(0), rejects: false },
    { name: "failure", finish: (child: MockChild) => child.closeWith(2), rejects: true },
  ])("releases the lease after child $name", async ({ finish, rejects }) => {
    configureQmd({ searchMode: "search" });
    installSerialLeaseRunner();
    const children: MockChild[] = [];
    qmdChildrenFor("search", children);
    const { manager } = await createManager({ mode: "cli" });

    const first = manager.search("first", { sessionKey: "agent:main:test:first" });
    void first.catch(() => undefined);
    await waitUntil(() => children.length === 1);
    const second = manager.search("second", { sessionKey: "agent:main:test:second" });
    finish(children[0]!);
    await waitUntil(() => children.length === 2);
    children[1]?.closeWith(0);

    if (rejects) {
      await expect(first).rejects.toThrow();
    } else {
      await expect(first).resolves.toEqual([]);
    }
    await expect(second).resolves.toEqual([]);
  });

  it("retains the lease after cancellation until the killed child closes, then releases it", async () => {
    configureQmd({ searchMode: "search" });
    installSerialLeaseRunner();
    const children: MockChild[] = [];
    qmdChildrenFor("search", children);
    const { manager } = await createManager({ mode: "cli" });
    const controller = new AbortController();

    const first = manager.search("first", {
      sessionKey: "agent:main:test:first",
      signal: controller.signal,
    });
    void first.catch(() => undefined);
    await waitUntil(() => children.length === 1);
    const second = manager.search("second", { sessionKey: "agent:main:test:second" });
    controller.abort(new Error("cancelled by caller"));
    await waitUntil(() => children[0]?.signalCode === "SIGKILL");
    expect(children).toHaveLength(1);

    children[0]?.closeWith(null);
    await waitUntil(() => children.length === 2);
    children[1]?.closeWith(0);
    await expect(first).rejects.toThrow("cancelled by caller");
    await expect(second).resolves.toEqual([]);
  });

  it("retains the lease after timeout until the killed child closes, then releases it", async () => {
    configureQmd({ searchMode: "search", limits: { timeoutMs: 50 } });
    installSerialLeaseRunner();
    const children: MockChild[] = [];
    qmdChildrenFor("search", children);
    const { manager } = await createManager({ mode: "cli" });

    const first = manager.search("first", { sessionKey: "agent:main:test:first" });
    void first.catch(() => undefined);
    await waitUntil(() => children.length === 1);
    const second = manager.search("second", { sessionKey: "agent:main:test:second" });
    await waitUntil(() => children[0]?.signalCode === "SIGKILL");
    expect(children).toHaveLength(1);

    children[0]?.closeWith(null);
    await waitUntil(() => children.length === 2);
    children[1]?.closeWith(0);
    await expect(first).rejects.toThrow(/timed out after 50ms/);
    await expect(second).resolves.toEqual([]);
  });
});
