// Round-trip and naming coverage for the archived-transcript zstd cold tier.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  decodeSessionArchiveBytes,
  encodeSessionArchiveContent,
  materializeSessionArchiveForRead,
  openSessionArchiveDecodedStream,
  readSessionArchiveContentSync,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
  stripSessionArchiveCompressionSuffix,
} from "./archive-compression.js";
import {
  parseSessionArchiveTimestamp,
  parseUsageCountedSessionIdFromFileName,
} from "./artifacts.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function readDecodedArchive(
  archivePath: string,
  overrides: Partial<Parameters<typeof openSessionArchiveDecodedStream>[1]> = {},
): Promise<Buffer> {
  const sourceBytes = fs.statSync(archivePath).size;
  const chunks: Buffer[] = [];
  for await (const chunk of openSessionArchiveDecodedStream(archivePath, {
    maxCompressedBytes: sourceBytes,
    maxDecodedBytes: 8 * 1024 * 1024,
    maxWindowLog: 27,
    ...overrides,
  })) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe("archive compression", () => {
  it("decodes both plain bytes and runtime-supported compressed archive bytes", () => {
    const content = `${JSON.stringify({ type: "message", body: "archive round trip" })}\n`;
    const encoded = encodeSessionArchiveContent(content);

    expect(decodeSessionArchiveBytes(Buffer.from(content, "utf8"), false)).toBe(content);
    expect(decodeSessionArchiveBytes(encoded.bytes, encoded.suffix !== "")).toBe(content);
  });

  it("invalidates a materialized cache when its source archive is removed", () => {
    const encoded = encodeSessionArchiveContent("cached archive contents\n");
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-");
    const archivePath = path.join(dir, `removed.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);
    const cachePath = materializeSessionArchiveForRead(archivePath);
    expect(fs.existsSync(cachePath)).toBe(true);

    fs.rmSync(archivePath);

    expect(() => materializeSessionArchiveForRead(archivePath)).toThrow();
    expect(fs.existsSync(cachePath)).toBe(false);
  });

  it("round-trips archived transcript content through encode and read", () => {
    const content = `${JSON.stringify({ type: "message", body: "hello" })}\n`.repeat(200);
    const encoded = encodeSessionArchiveContent(content);
    const dir = tempDirs.make("openclaw-archive-zstd-");
    const archivePath = path.join(
      dir,
      `sess.jsonl.deleted.2026-07-11T00-00-00.000Z${encoded.suffix}`,
    );
    fs.writeFileSync(archivePath, encoded.bytes);

    expect(readSessionArchiveContentSync(archivePath)).toBe(content);
    if (encoded.suffix === SESSION_ARCHIVE_ZSTD_SUFFIX) {
      // Compression must actually pay for itself on repetitive JSONL.
      expect(encoded.bytes.length).toBeLessThan(Buffer.byteLength(content, "utf8") / 2);
    }
  });

  it("keeps plain archives readable regardless of runtime zstd support", () => {
    const dir = tempDirs.make("openclaw-archive-zstd-");
    const archivePath = path.join(dir, "sess.jsonl.reset.2026-07-11T00-00-00.000Z");
    fs.writeFileSync(archivePath, "plain\n", "utf8");

    expect(readSessionArchiveContentSync(archivePath)).toBe("plain\n");
  });

  it("materializes compressed archives to a stable plain JSONL cache path", () => {
    const content = `${JSON.stringify({ type: "message", body: "cold" })}\n`;
    const encoded = encodeSessionArchiveContent(content);
    const dir = tempDirs.make("openclaw-archive-zstd-");
    const archivePath = path.join(
      dir,
      `sess.jsonl.deleted.2026-07-11T00-00-00.000Z${encoded.suffix}`,
    );
    fs.writeFileSync(archivePath, encoded.bytes);

    const first = materializeSessionArchiveForRead(archivePath);
    const second = materializeSessionArchiveForRead(archivePath);

    expect(second).toBe(first);
    expect(fs.readFileSync(first, "utf8")).toBe(content);
    if (encoded.suffix === "") {
      // Plain archives pass through untouched.
      expect(first).toBe(archivePath);
    } else {
      expect(first.endsWith(".jsonl")).toBe(true);
    }
  });

  it("strips the zstd suffix so archive name parsers see one shape", () => {
    const plain = "sess.jsonl.deleted.2026-07-11T00-00-00.000Z";
    const compressed = `${plain}${SESSION_ARCHIVE_ZSTD_SUFFIX}`;

    expect(stripSessionArchiveCompressionSuffix(compressed)).toBe(plain);
    expect(parseSessionArchiveTimestamp(compressed, "deleted")).toBe(
      parseSessionArchiveTimestamp(plain, "deleted"),
    );
    expect(parseUsageCountedSessionIdFromFileName(compressed)).toBe("sess");
  });

  it("streams exact compressed and decoded byte boundaries and rejects plus one", async () => {
    const content = Buffer.from("bounded archive payload\n".repeat(2_000));
    const encoded = encodeSessionArchiveContent(content.toString("utf8"));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-bounds-");
    const archivePath = path.join(dir, `bounded.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);

    await expect(
      readDecodedArchive(archivePath, {
        maxCompressedBytes: encoded.bytes.length,
        maxDecodedBytes: content.length,
      }),
    ).resolves.toEqual(content);
    expect(() =>
      openSessionArchiveDecodedStream(archivePath, {
        maxCompressedBytes: encoded.bytes.length - 1,
        maxDecodedBytes: content.length,
        maxWindowLog: 27,
      }),
    ).toThrow("above limit");
    await expect(
      readDecodedArchive(archivePath, { maxDecodedBytes: content.length - 1 }),
    ).rejects.toThrow("decoded above limit");
  });

  it("stops a high-expansion archive at the decoded-byte limit", async () => {
    const content = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const encoded = encodeSessionArchiveContent(content.toString("utf8"));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    expect(encoded.bytes.length).toBeLessThan(content.length / 100);
    const dir = tempDirs.make("openclaw-archive-zstd-bomb-");
    const archivePath = path.join(dir, `bomb.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);

    await expect(readDecodedArchive(archivePath, { maxDecodedBytes: 64 * 1024 })).rejects.toThrow(
      "decoded above limit",
    );
  });

  it("enforces the zstd decoder window limit", async () => {
    const codec = zlib as typeof zlib & {
      zstdCompressSync?: (data: Buffer, options?: zlib.ZstdOptions) => Buffer;
    };
    if (!codec.zstdCompressSync) {
      return;
    }
    const content = Buffer.alloc(128 * 1024, 0x61);
    const encoded = codec.zstdCompressSync(content, {
      params: { [zlib.constants.ZSTD_c_windowLog]: 17 },
    });
    const dir = tempDirs.make("openclaw-archive-zstd-window-");
    const archivePath = path.join(dir, "window.jsonl.deleted.2026-07-11.zst");
    fs.writeFileSync(archivePath, encoded);

    await expect(readDecodedArchive(archivePath, { maxWindowLog: 10 })).rejects.toThrow();
  });

  it.each([
    ["bad magic", (frame: Buffer) => Buffer.concat([Buffer.from([0]), frame.subarray(1)])],
    ["truncated", (frame: Buffer) => frame.subarray(0, -1)],
    ["trailing garbage", (frame: Buffer) => Buffer.concat([frame, Buffer.from("garbage")])],
    ["appended frame", (frame: Buffer) => Buffer.concat([frame, frame])],
  ])("rejects %s instead of returning partial plaintext", async (_label, mutate) => {
    const encoded = encodeSessionArchiveContent("single frame\n");
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-malformed-");
    const archivePath = path.join(dir, `malformed.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, mutate(encoded.bytes));

    await expect(readDecodedArchive(archivePath)).rejects.toThrow();
  });

  it("rejects a same-size path replacement during decode", async () => {
    const encoded = encodeSessionArchiveContent("identity replacement\n".repeat(100_000));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-identity-");
    const archivePath = path.join(dir, `identity.jsonl.deleted.2026-07-11${encoded.suffix}`);
    const replacementPath = path.join(dir, "replacement.zst");
    fs.writeFileSync(archivePath, encoded.bytes);
    let replaced = false;

    await expect(
      readDecodedArchive(archivePath, {
        onDecodedBytes: () => {
          if (replaced) {
            return;
          }
          replaced = true;
          fs.writeFileSync(replacementPath, encoded.bytes);
          fs.renameSync(replacementPath, archivePath);
        },
      }),
    ).rejects.toThrow("changed while it was being read");
  });

  it("rejects an in-place same-size rewrite during decode", async () => {
    const encoded = encodeSessionArchiveContent("identity rewrite\n".repeat(100_000));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-identity-");
    const archivePath = path.join(dir, `identity.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);
    let rewritten = false;

    await expect(
      readDecodedArchive(archivePath, {
        onDecodedBytes: () => {
          if (rewritten) {
            return;
          }
          rewritten = true;
          fs.writeFileSync(archivePath, encoded.bytes);
        },
      }),
    ).rejects.toThrow("changed while it was being read");
  });

  it("rejects same-size in-place mutation even when mtime is restored", async () => {
    const encoded = encodeSessionArchiveContent("identity mutation\n".repeat(10_000));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-identity-");
    const archivePath = path.join(dir, `mutate.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);
    const before = fs.statSync(archivePath);
    let mutated = false;

    await expect(
      readDecodedArchive(archivePath, {
        onDecodedBytes: () => {
          if (mutated) {
            return;
          }
          mutated = true;
          fs.writeFileSync(archivePath, encoded.bytes);
          fs.utimesSync(archivePath, before.atime, before.mtime);
        },
      }),
    ).rejects.toThrow("changed while it was being read");
  });

  it("propagates cancellation and closes the streaming pipeline", async () => {
    const encoded = encodeSessionArchiveContent("cancel me\n".repeat(100_000));
    if (encoded.suffix !== SESSION_ARCHIVE_ZSTD_SUFFIX) {
      return;
    }
    const dir = tempDirs.make("openclaw-archive-zstd-cancel-");
    const archivePath = path.join(dir, `cancel.jsonl.deleted.2026-07-11${encoded.suffix}`);
    fs.writeFileSync(archivePath, encoded.bytes);
    const controller = new AbortController();
    const stream = openSessionArchiveDecodedStream(archivePath, {
      maxCompressedBytes: encoded.bytes.length,
      maxDecodedBytes: 2 * 1024 * 1024,
      maxWindowLog: 27,
      signal: controller.signal,
    });
    controller.abort();

    await expect(
      (async () => {
        for await (const chunk of stream) {
          void chunk;
        }
      })(),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.destroyed).toBe(true);
  });
});
