import fs from "node:fs";
import path from "node:path";
import { resolvePrivateSqliteSnapshotStagingRoot } from "../infra/sqlite-private-directory.js";
import { cleanupStaleSqliteSnapshotDirectories } from "../infra/sqlite-readonly-stale-cleanup.js";
import { evaluateOpenClawDatabaseVerifySnapshotCapacity } from "./openclaw-database-verify-capacity.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";

const DATABASE_VERIFY_CHILD_ARG = "--openclaw-database-verify-child";

export type OpenClawDatabaseVerifyTarget = {
  path: string;
  kind: "agent" | "state";
  label: string;
};

export type OpenClawDatabaseVerifyResult = {
  path: string;
  ok: boolean;
  error?: string;
  terminal?: boolean;
};

function isVerifyTarget(value: unknown): value is OpenClawDatabaseVerifyTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const target = value as Record<string, unknown>;
  return (
    typeof target.path === "string" &&
    (target.kind === "agent" || target.kind === "state") &&
    typeof target.label === "string"
  );
}

function formatVerifyError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function resolveExistingFilesystemPath(pathname: string): string {
  let candidate = pathname;
  while (!fs.existsSync(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return candidate;
    }
    candidate = parent;
  }
  return candidate;
}

function inspectSnapshotCapacity(pathname: string): { ok: true } | { error: string; ok: false } {
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot();
  cleanupStaleSqliteSnapshotDirectories(stagingRoot);
  const sourceBytes = fs.statSync(pathname, { bigint: true }).size;
  const stats = fs.statfsSync(resolveExistingFilesystemPath(stagingRoot), { bigint: true });
  const capacity = evaluateOpenClawDatabaseVerifySnapshotCapacity({
    availableBytes: stats.bavail * stats.bsize,
    sourceBytes,
  });
  if (capacity.ok) {
    return { ok: true };
  }
  return {
    error: `SQLite integrity verification snapshot skipped before staging: sourceBytes=${capacity.sourceBytes} snapshotBytes=${capacity.snapshotBytes} minimumFreeBytes=${capacity.minimumFreeBytes} requiredAvailableBytes=${capacity.requiredAvailableBytes} availableBytes=${capacity.availableBytes} stagingRoot=${stagingRoot}`,
    ok: false,
  };
}

async function verifyOpenClawDatabase(
  target: OpenClawDatabaseVerifyTarget,
): Promise<OpenClawDatabaseVerifyResult> {
  const [sqlite, integrity, location] = await Promise.all([
    import("../infra/node-sqlite.js"),
    import("../infra/sqlite-integrity.js"),
    import("../infra/sqlite-readonly-location.js"),
  ]);
  let cleanup: (() => boolean) | undefined;
  let database: import("node:sqlite").DatabaseSync | undefined;
  let result = await (async (): Promise<OpenClawDatabaseVerifyResult> => {
    try {
      const capacity = inspectSnapshotCapacity(target.path);
      if (!capacity.ok) {
        return {
          path: target.path,
          ok: false,
          error: capacity.error,
          terminal: false,
        };
      }
      const prepared = await location.prepareSqliteReadOnlyLocationInProcess(target.path, {
        ownerPid: process.ppid,
      });
      cleanup = prepared.cleanup;
      database = sqlite.openNodeSqliteDatabase(prepared.location, {
        readOnly: true,
      });
      database.exec(`PRAGMA busy_timeout = ${OPENCLAW_SQLITE_BUSY_TIMEOUT_MS};`);
      integrity.assertSqliteIntegrity(database, target.label);
      return { path: target.path, ok: true };
    } catch (error) {
      const terminal = error instanceof Error && integrity.isTerminalSqliteIntegrityError(error);
      return {
        path: target.path,
        ok: false,
        error: formatVerifyError(error),
        terminal,
      };
    }
  })();
  try {
    database?.close();
  } catch (error) {
    if (result.ok) {
      result = {
        path: target.path,
        ok: false,
        error: formatVerifyError(error),
        terminal: false,
      };
    }
  } finally {
    cleanup?.();
  }
  return result;
}

/** Verify database files serially so large agent scans never compete for I/O. */
export async function verifyOpenClawDatabases(
  targets: readonly OpenClawDatabaseVerifyTarget[],
): Promise<OpenClawDatabaseVerifyResult[]> {
  const results: OpenClawDatabaseVerifyResult[] = [];
  for (const target of targets) {
    results.push(await verifyOpenClawDatabase(target));
  }
  return results;
}

// This module is also imported for its verifier function. Only the dedicated
// child may consume and disconnect the process-wide IPC channel.
const sendToParent =
  process.argv[2] === DATABASE_VERIFY_CHILD_ARG ? process.send?.bind(process) : undefined;
if (sendToParent) {
  process.once("message", (message: unknown) => {
    void (async () => {
      try {
        const targets = Array.isArray(message) ? message.filter(isVerifyTarget) : [];
        const results = await verifyOpenClawDatabases(targets);
        await new Promise<void>((resolve, reject) => {
          sendToParent(results, (error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      } catch {
        process.exitCode = 1;
      } finally {
        process.disconnect?.();
      }
    })();
  });
}
