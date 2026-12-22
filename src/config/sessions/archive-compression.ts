// Zstd compression for archived transcript artifacts (Codex-style cold tier).
// Archives are kept long-term by default, so compressing them is what keeps
// "never delete conversations" cheap: JSONL transcripts compress ~10:1.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";

export const SESSION_ARCHIVE_ZSTD_SUFFIX = ".zst";

type ZstdCodec = {
  compress: (data: Buffer) => Buffer;
  decompress: (data: Buffer) => Buffer;
};

// node:zlib ships zstd since Node 22.15/23.8; Bun may not implement it yet.
// Feature-detect so the Bun path writes plain JSONL archives instead of
// crashing, and mixed plain/compressed archives always stay readable.
function resolveZstdCodec(): ZstdCodec | null {
  const candidate = zlib as Partial<{
    zstdCompressSync: (data: Buffer) => Buffer;
    zstdDecompressSync: (data: Buffer) => Buffer;
  }>;
  if (
    typeof candidate.zstdCompressSync !== "function" ||
    typeof candidate.zstdDecompressSync !== "function"
  ) {
    return null;
  }
  return {
    compress: candidate.zstdCompressSync.bind(zlib),
    decompress: candidate.zstdDecompressSync.bind(zlib),
  };
}

const zstdCodec = resolveZstdCodec();

export type SessionArchiveDecodedStreamOptions = {
  maxCompressedBytes: number;
  maxDecodedBytes: number;
  maxWindowLog: number;
  onDecodedBytes?: (bytes: number) => void;
  signal?: AbortSignal;
};

const ZSTD_FRAME_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

class SingleZstdFrameTransform extends Transform {
  private blockHeader = 0;
  private blockHeaderBytes = 0;
  private blockPayloadBytes = 0;
  private checksumBytes = 0;
  private frameHeaderBytes = 0;
  private magicBytes = 0;
  private phase:
    | "magic"
    | "descriptor"
    | "frame-header"
    | "block-header"
    | "block"
    | "checksum"
    | "done" = "magic";

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error) => void,
  ): void {
    try {
      for (const byte of chunk) {
        this.consumeByte(byte);
      }
      this.push(chunk);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: (error?: Error) => void): void {
    callback(
      this.phase === "done"
        ? undefined
        : new Error("compressed transcript archive contains a truncated zstd frame"),
    );
  }

  private consumeByte(byte: number): void {
    switch (this.phase) {
      case "magic": {
        if (byte !== ZSTD_FRAME_MAGIC[this.magicBytes]) {
          throw new Error("compressed transcript archive has an invalid zstd frame magic");
        }
        this.magicBytes += 1;
        if (this.magicBytes === ZSTD_FRAME_MAGIC.length) {
          this.phase = "descriptor";
        }
        return;
      }
      case "descriptor": {
        if ((byte & 0x18) !== 0) {
          throw new Error("compressed transcript archive has invalid zstd frame flags");
        }
        const contentSizeFlag = byte >>> 6;
        const singleSegment = (byte & 0x20) !== 0;
        const dictionaryIdFlag = byte & 0x03;
        const dictionaryIdBytes = [0, 1, 2, 4][dictionaryIdFlag] ?? 0;
        const contentSizeBytes =
          contentSizeFlag === 0
            ? singleSegment
              ? 1
              : 0
            : contentSizeFlag === 1
              ? 2
              : contentSizeFlag === 2
                ? 4
                : 8;
        this.frameHeaderBytes = (singleSegment ? 0 : 1) + dictionaryIdBytes + contentSizeBytes;
        this.checksumBytes = (byte & 0x04) !== 0 ? 4 : 0;
        this.phase = this.frameHeaderBytes === 0 ? "block-header" : "frame-header";
        return;
      }
      case "frame-header": {
        this.frameHeaderBytes -= 1;
        if (this.frameHeaderBytes === 0) {
          this.phase = "block-header";
        }
        return;
      }
      case "block-header": {
        this.blockHeader |= byte << (8 * this.blockHeaderBytes);
        this.blockHeaderBytes += 1;
        if (this.blockHeaderBytes < 3) {
          return;
        }
        const lastBlock = (this.blockHeader & 1) !== 0;
        const blockType = (this.blockHeader >>> 1) & 0x03;
        const blockSize = this.blockHeader >>> 3;
        this.blockHeader = 0;
        this.blockHeaderBytes = 0;
        if (blockType === 3) {
          throw new Error("compressed transcript archive has a reserved zstd block type");
        }
        this.blockPayloadBytes = blockType === 1 ? 1 : blockSize;
        if (this.blockPayloadBytes > 0) {
          this.phase = "block";
          if (lastBlock) {
            this.blockHeader = -1;
          }
        } else if (lastBlock) {
          this.phase = this.checksumBytes > 0 ? "checksum" : "done";
        }
        return;
      }
      case "block": {
        this.blockPayloadBytes -= 1;
        if (this.blockPayloadBytes === 0) {
          const lastBlock = this.blockHeader === -1;
          this.blockHeader = 0;
          this.phase = lastBlock ? (this.checksumBytes > 0 ? "checksum" : "done") : "block-header";
        }
        return;
      }
      case "checksum": {
        this.checksumBytes -= 1;
        if (this.checksumBytes === 0) {
          this.phase = "done";
        }
        return;
      }
      case "done":
        throw new Error("compressed transcript archive contains trailing data or appended frames");
    }
  }
}

function assertPositiveArchiveLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`invalid ${name} archive limit`);
  }
}

type OpenedArchiveIdentity = {
  ctimeNs: bigint;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
};

function archiveIdentity(stat: fs.BigIntStats): OpenedArchiveIdentity {
  return {
    ctimeNs: stat.ctimeNs,
    dev: stat.dev,
    ino: stat.ino,
    mtimeNs: stat.mtimeNs,
    size: stat.size,
  };
}

function archiveIdentityEquals(left: OpenedArchiveIdentity, right: OpenedArchiveIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/**
 * Opens one zstd frame as a bounded stream. The caller owns the returned stream;
 * destroying it cancels the full pipeline and closes the source descriptor.
 */
export function openSessionArchiveDecodedStream(
  filePath: string,
  options: SessionArchiveDecodedStreamOptions,
): Readable {
  if (!filePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
    throw new Error(`compressed transcript archive must end with ${SESSION_ARCHIVE_ZSTD_SUFFIX}`);
  }
  assertPositiveArchiveLimit("compressed-byte", options.maxCompressedBytes);
  assertPositiveArchiveLimit("decoded-byte", options.maxDecodedBytes);
  if (
    !Number.isInteger(options.maxWindowLog) ||
    options.maxWindowLog < 10 ||
    options.maxWindowLog > 31
  ) {
    throw new Error("invalid zstd decoder window limit");
  }
  const candidate = zlib as typeof zlib & {
    createZstdDecompress?: typeof zlib.createZstdDecompress;
  };
  if (typeof candidate.createZstdDecompress !== "function") {
    throw new Error(
      `Cannot read compressed transcript archive ${filePath}: this runtime lacks streaming node:zlib zstd support`,
    );
  }
  const sourceFd = fs.openSync(filePath, "r");
  let sourceClosed = false;
  const closeSource = () => {
    if (sourceClosed) {
      return;
    }
    sourceClosed = true;
    try {
      fs.closeSync(sourceFd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBADF") {
        throw error;
      }
    }
  };
  const openedStat = fs.fstatSync(sourceFd, { bigint: true });
  if (!openedStat.isFile()) {
    closeSource();
    throw new Error("compressed transcript archive is not a regular file");
  }
  const openedIdentity = archiveIdentity(openedStat);
  const sourceSize = Number(openedStat.size);
  if (!Number.isSafeInteger(sourceSize)) {
    closeSource();
    throw new Error("compressed transcript archive size is not safely representable");
  }
  if (sourceSize > options.maxCompressedBytes) {
    closeSource();
    throw new Error(
      `compressed transcript archive is ${sourceSize} bytes, above limit ${options.maxCompressedBytes}`,
    );
  }

  let compressedBytes = 0;
  const compressedLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        options.signal?.throwIfAborted();
        compressedBytes += chunk.length;
        if (compressedBytes > options.maxCompressedBytes) {
          throw new Error(
            `compressed transcript archive exceeded ${options.maxCompressedBytes} bytes while reading`,
          );
        }
        callback(null, chunk);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  let decodedBytes = 0;
  const decodedLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        options.signal?.throwIfAborted();
        decodedBytes += chunk.length;
        if (decodedBytes > options.maxDecodedBytes) {
          throw new Error(
            `compressed transcript archive decoded above limit ${options.maxDecodedBytes}`,
          );
        }
        options.onDecodedBytes?.(chunk.length);
        callback(null, chunk);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  const output = new PassThrough();
  let decoder: ReturnType<typeof zlib.createZstdDecompress>;
  let source: fs.ReadStream;
  try {
    decoder = candidate.createZstdDecompress({
      params: {
        [zlib.constants.ZSTD_d_windowLogMax]: options.maxWindowLog,
      },
    });
    source = fs.createReadStream(filePath, {
      autoClose: true,
      fd: sourceFd,
      signal: options.signal,
    });
    sourceClosed = true;
  } catch (error) {
    closeSource();
    throw error;
  }
  const verifySourceIdentity = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, chunk);
    },
    flush(callback) {
      try {
        const pathIdentity = archiveIdentity(fs.statSync(filePath, { bigint: true }));
        if (!archiveIdentityEquals(openedIdentity, pathIdentity)) {
          throw new Error("compressed transcript archive changed while it was being read");
        }
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  void pipeline(
    source,
    compressedLimit,
    new SingleZstdFrameTransform(),
    decoder,
    decodedLimit,
    verifySourceIdentity,
    output,
  ).catch((error: unknown) => {
    output.destroy(error as Error);
  });
  return output;
}

/** Strips the optional zstd suffix so archive name parsers see one shape. */
export function stripSessionArchiveCompressionSuffix(fileName: string): string {
  return fileName.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)
    ? fileName.slice(0, -SESSION_ARCHIVE_ZSTD_SUFFIX.length)
    : fileName;
}

/** Compresses archive content when the runtime supports zstd. */
export function encodeSessionArchiveContent(content: string): {
  bytes: Buffer;
  suffix: "" | typeof SESSION_ARCHIVE_ZSTD_SUFFIX;
} {
  const plain = Buffer.from(content, "utf8");
  if (!zstdCodec || plain.length === 0) {
    return { bytes: plain, suffix: "" };
  }
  // Default zstd level (3) matches the ratio/speed point Codex uses for cold
  // rollouts; archives are write-once so speed matters less than footprint.
  return { bytes: zstdCodec.compress(plain), suffix: SESSION_ARCHIVE_ZSTD_SUFFIX };
}

/** Reads an archived transcript, transparently decompressing zstd artifacts. */
export function readSessionArchiveContentSync(filePath: string): string {
  if (!filePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
    return fs.readFileSync(filePath, "utf8");
  }
  if (!zstdCodec) {
    throw new Error(
      `Cannot read compressed transcript archive ${filePath}: this runtime lacks node:zlib zstd support`,
    );
  }
  return zstdCodec.decompress(fs.readFileSync(filePath)).toString("utf8");
}

/** Decodes staged archive bytes using the source archive's codec. */
export function decodeSessionArchiveBytes(bytes: Uint8Array, compressed: boolean): string {
  if (!compressed) {
    return Buffer.from(bytes).toString("utf8");
  }
  if (!zstdCodec) {
    throw new Error("Cannot decode compressed transcript archive: this runtime lacks zstd support");
  }
  return zstdCodec.decompress(Buffer.from(bytes)).toString("utf8");
}

/**
 * Materializes a compressed archive as a plain JSONL cache file and returns
 * the readable path; plain archives pass through untouched. Archives are
 * write-once (timestamped names), so a cache hit never needs revalidation —
 * this lets every downstream transcript reader (index, tail chunks, header
 * probes) work on archives without learning about compression.
 */
export function materializeSessionArchiveForRead(filePath: string): string {
  if (!filePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
    return filePath;
  }
  const cacheDir = path.join(resolvePreferredOpenClawTmpDir(), "session-archive-read-cache");
  const pathKey = createHash("sha256").update(filePath).digest("hex").slice(0, 32);
  // Source identity gates every hit: a deleted or replaced archive must never
  // keep serving plaintext from the cache (budget eviction deletes archives).
  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(filePath);
  } catch (error) {
    removeMaterializedArchiveCacheEntries(cacheDir, pathKey);
    throw error;
  }
  const cachePath = path.join(
    cacheDir,
    `${pathKey}-${sourceStat.size}-${Math.trunc(sourceStat.mtimeMs)}.jsonl`,
  );
  sweepMaterializedArchiveCache(cacheDir);
  if (fs.existsSync(cachePath)) {
    return cachePath;
  }
  const content = readSessionArchiveContentSync(filePath);
  removeMaterializedArchiveCacheEntries(cacheDir, pathKey, path.basename(cachePath));
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
  // Concurrent readers may race to the same identity; last rename wins with
  // identical content, so neither can observe a torn or missing cache file.
  fs.renameSync(tempPath, cachePath);
  return cachePath;
}

// Bounded plaintext exposure: cache entries expire on age so archives deleted
// by budget eviction cannot leave decompressed copies behind indefinitely,
// and the cache itself cannot outgrow the archives it mirrors for long.
const MATERIALIZED_ARCHIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let lastMaterializedArchiveCacheSweepMs = 0;

function sweepMaterializedArchiveCache(cacheDir: string): void {
  const now = Date.now();
  if (now - lastMaterializedArchiveCacheSweepMs < MATERIALIZED_ARCHIVE_CACHE_TTL_MS / 24) {
    return;
  }
  lastMaterializedArchiveCacheSweepMs = now;
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(cacheDir, entry);
    try {
      if (now - fs.statSync(entryPath).mtimeMs > MATERIALIZED_ARCHIVE_CACHE_TTL_MS) {
        fs.rmSync(entryPath, { force: true });
      }
    } catch {
      // Another sweep may have removed it first; nothing to do.
    }
  }
}

// Scrubs stale identities for one archive path while leaving the current
// identity and any in-flight temp files (unique per writer) untouched, so
// concurrent readers can never delete each other's live materialization.
function removeMaterializedArchiveCacheEntries(
  cacheDir: string,
  pathKey: string,
  keepName?: string,
): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(`${pathKey}-`) || entry === keepName || entry.endsWith(".tmp")) {
      continue;
    }
    fs.rmSync(path.join(cacheDir, entry), { force: true });
  }
}
