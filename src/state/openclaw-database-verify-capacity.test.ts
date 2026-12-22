import { describe, expect, it } from "vitest";
import {
  evaluateOpenClawDatabaseVerifySnapshotCapacity,
  OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES,
  OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER,
} from "./openclaw-database-verify-capacity.js";

describe("evaluateOpenClawDatabaseVerifySnapshotCapacity", () => {
  it("allows two source-sized copies while preserving the free-space floor", () => {
    const sourceBytes = 1024n;
    const requiredAvailableBytes =
      sourceBytes * OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER +
      OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES;

    expect(
      evaluateOpenClawDatabaseVerifySnapshotCapacity({
        availableBytes: requiredAvailableBytes,
        sourceBytes,
      }),
    ).toMatchObject({ ok: true, requiredAvailableBytes });
  });

  it("refuses before staging when the two-copy peak would cross the floor", () => {
    const sourceBytes = 9_585_319_936n;
    const availableBytes = 14_410_084_352n;

    expect(evaluateOpenClawDatabaseVerifySnapshotCapacity({ availableBytes, sourceBytes })).toEqual(
      {
        availableBytes,
        minimumFreeBytes: OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES,
        ok: false,
        requiredAvailableBytes:
          sourceBytes * OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER +
          OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES,
        snapshotBytes: sourceBytes * OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER,
        sourceBytes,
      },
    );
  });
});
