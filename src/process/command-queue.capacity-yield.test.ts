import { beforeEach, describe, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  CommandLaneClearedError,
  enqueueCommandInLane,
  resetCommandLane,
  setCommandLaneConcurrency,
  withCurrentCommandLaneCapacityYielded,
} from "./command-queue.js";
import { resetCommandQueueStateForTest } from "./command-queue.test-support.js";
import { CommandLane } from "./lanes.js";

describe("command queue capacity yielding", () => {
  beforeEach(() => {
    resetCommandQueueStateForTest();
    setCommandLaneConcurrency(CommandLane.Main, 1);
  });

  it("lets other work use lane capacity during a deferred-maintenance wait", async () => {
    const waitStarted = createDeferred();
    const finishWait = createDeferred();
    const calls: string[] = [];
    const deferredTask = enqueueCommandInLane(CommandLane.Main, async () => {
      calls.push("deferred-before");
      await withCurrentCommandLaneCapacityYielded(async () => {
        waitStarted.resolve();
        await finishWait.promise;
      });
      calls.push("deferred-after");
    });

    await waitStarted.promise;
    const foregroundTask = enqueueCommandInLane(CommandLane.Main, async () => {
      calls.push("foreground");
    });
    await foregroundTask;
    expect(calls).toEqual(["deferred-before", "foreground"]);

    finishWait.resolve();
    await deferredTask;
    expect(calls).toEqual(["deferred-before", "foreground", "deferred-after"]);
  });

  it("refuses to resume deferred maintenance after its lane generation is cleared", async () => {
    const waitStarted = createDeferred();
    const finishWait = createDeferred();
    const deferredTask = enqueueCommandInLane(CommandLane.Main, async () => {
      await withCurrentCommandLaneCapacityYielded(async () => {
        waitStarted.resolve();
        await finishWait.promise;
      });
    });

    await waitStarted.promise;
    resetCommandLane(CommandLane.Main);
    finishWait.resolve();

    await expect(deferredTask).rejects.toBeInstanceOf(CommandLaneClearedError);
  });

  it("yields the current nested lane without releasing its parent lane", async () => {
    const outerLane = "capacity-yield-outer";
    const innerLane = "capacity-yield-inner";
    const waitStarted = createDeferred();
    const finishWait = createDeferred();
    const calls: string[] = [];
    const outerTask = enqueueCommandInLane(outerLane, async () => {
      calls.push("outer-before");
      await enqueueCommandInLane(innerLane, async () => {
        calls.push("inner-before");
        await withCurrentCommandLaneCapacityYielded(async () => {
          waitStarted.resolve();
          await finishWait.promise;
        });
        calls.push("inner-after");
      });
      calls.push("outer-after");
    });

    await waitStarted.promise;
    const innerForeground = enqueueCommandInLane(innerLane, async () => {
      calls.push("inner-foreground");
    });
    const outerForeground = enqueueCommandInLane(outerLane, async () => {
      calls.push("outer-foreground");
    });

    await innerForeground;
    expect(calls).toEqual(["outer-before", "inner-before", "inner-foreground"]);

    finishWait.resolve();
    await outerTask;
    await outerForeground;
    expect(calls).toEqual([
      "outer-before",
      "inner-before",
      "inner-foreground",
      "inner-after",
      "outer-after",
      "outer-foreground",
    ]);
  });
});
