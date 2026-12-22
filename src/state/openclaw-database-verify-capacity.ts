export const OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER = 2n;
export const OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES = 4n * 1024n * 1024n * 1024n;

type OpenClawDatabaseVerifySnapshotCapacity = {
  availableBytes: bigint;
  minimumFreeBytes: bigint;
  requiredAvailableBytes: bigint;
  snapshotBytes: bigint;
  sourceBytes: bigint;
};

export type OpenClawDatabaseVerifySnapshotCapacityResult =
  | (OpenClawDatabaseVerifySnapshotCapacity & { ok: true })
  | (OpenClawDatabaseVerifySnapshotCapacity & { ok: false });

/**
 * The stable-copy path can hold two source-sized files while comparing an
 * otherwise idle SQLite database. Preserve an additional floor so a daily
 * background verifier cannot consume space required by the live Gateway.
 */
export function evaluateOpenClawDatabaseVerifySnapshotCapacity(options: {
  availableBytes: bigint;
  minimumFreeBytes?: bigint;
  sourceBytes: bigint;
}): OpenClawDatabaseVerifySnapshotCapacityResult {
  const minimumFreeBytes = options.minimumFreeBytes ?? OPENCLAW_DATABASE_VERIFY_MINIMUM_FREE_BYTES;
  const snapshotBytes = options.sourceBytes * OPENCLAW_DATABASE_VERIFY_SNAPSHOT_COPY_MULTIPLIER;
  const requiredAvailableBytes = snapshotBytes + minimumFreeBytes;
  const capacity = {
    availableBytes: options.availableBytes,
    minimumFreeBytes,
    requiredAvailableBytes,
    snapshotBytes,
    sourceBytes: options.sourceBytes,
  };
  if (options.availableBytes < requiredAvailableBytes) {
    return { ...capacity, ok: false };
  }
  return { ...capacity, ok: true };
}
