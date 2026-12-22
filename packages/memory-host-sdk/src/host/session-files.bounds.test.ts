import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeSessionArchiveContent } from "../../../../src/config/sessions/archive-compression.js";
import { buildSessionEntry, type SessionFileEntry } from "./session-files.js";

function requireSessionEntry(entry: SessionFileEntry | null): SessionFileEntry {
  if (!entry) {
    throw new Error("expected session entry");
  }
  return entry;
}

let fixtureRoot: string;
let tmpDir: string;
let fixtureId = 0;

beforeAll(() => {
  fixtureRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), "session-entry-bounds-test-"));
});

afterAll(() => {
  fsSync.rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  tmpDir = path.join(fixtureRoot, `case-${fixtureId++}`);
  fsSync.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fsSync.rmSync(tmpDir, { recursive: true, force: true });
});

describe("buildSessionEntry bounds", () => {
  it("enforces exact and plus-one compressed JSONL line bounds", async () => {
    const raw = JSON.stringify({
      type: "message",
      message: { role: "user", content: "Bound one decoded line" },
    });
    const encoded = encodeSessionArchiveContent(raw);
    if (!encoded.suffix) {
      return;
    }
    const archivePath = path.join(
      tmpDir,
      `line-bound.jsonl.deleted.2026-07-11T00-00-00.000Z${encoded.suffix}`,
    );
    fsSync.writeFileSync(archivePath, encoded.bytes);
    const exactBytes = Buffer.byteLength(raw);

    await expect(
      buildSessionEntry(archivePath, { failClosed: true, maxJsonlLineBytes: exactBytes }),
    ).resolves.toEqual(expect.objectContaining({ content: "User: Bound one decoded line" }));
    await expect(
      buildSessionEntry(archivePath, { failClosed: true, maxJsonlLineBytes: exactBytes - 1 }),
    ).rejects.toThrow("session transcript JSONL line exceeded");
  });

  it("enforces exact and plus-one plain source byte bounds", async () => {
    const raw = JSON.stringify({
      type: "message",
      message: { role: "user", content: "Plain source boundary" },
    });
    const filePath = path.join(tmpDir, "plain-source-boundary.jsonl");
    fsSync.writeFileSync(filePath, raw);
    const exactBytes = Buffer.byteLength(raw);

    await expect(
      buildSessionEntry(filePath, { failClosed: true, maxSourceBytes: exactBytes }),
    ).resolves.toEqual(expect.objectContaining({ content: "User: Plain source boundary" }));
    await expect(
      buildSessionEntry(filePath, { failClosed: true, maxSourceBytes: exactBytes - 1 }),
    ).rejects.toThrow("session transcript source is");
  });

  it.each([false, true])(
    "enforces exact and plus-one JSONL record bounds (compressed=%s)",
    async (compressed) => {
      const raw = [
        JSON.stringify({ type: "message", message: { role: "user", content: "First" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: "Second" } }),
      ].join("\n");
      const encoded = compressed ? encodeSessionArchiveContent(raw) : { bytes: raw, suffix: "" };
      const filePath = path.join(
        tmpDir,
        `record-bound.jsonl.deleted.2026-07-11T00-00-00.000Z${encoded.suffix}`,
      );
      fsSync.writeFileSync(filePath, encoded.bytes);

      await expect(
        buildSessionEntry(filePath, { failClosed: true, maxJsonlRecords: 2 }),
      ).resolves.toEqual(expect.objectContaining({ content: "User: First\nAssistant: Second" }));
      await expect(
        buildSessionEntry(filePath, { failClosed: true, maxJsonlRecords: 1 }),
      ).rejects.toThrow("session transcript exceeded 1 JSONL records");
    },
  );

  it("enforces projected content bytes before collecting another line", async () => {
    const raw = [
      JSON.stringify({ type: "message", message: { role: "user", content: "First" } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: "Second" } }),
    ].join("\n");
    const filePath = path.join(tmpDir, "content-boundary.jsonl");
    fsSync.writeFileSync(filePath, raw);
    const expected = "User: First\nAssistant: Second";
    const exactBytes = Buffer.byteLength(expected);

    await expect(
      buildSessionEntry(filePath, { failClosed: true, maxContentBytes: exactBytes }),
    ).resolves.toEqual(expect.objectContaining({ content: expected }));
    await expect(
      buildSessionEntry(filePath, { failClosed: true, maxContentBytes: exactBytes - 1 }),
    ).rejects.toThrow("session transcript content exceeded");
  });

  it.each(["replacement", "rewrite"])(
    "rejects a same-size plain source %s during descriptor-bound reading",
    async (mutation) => {
      const raw = `${JSON.stringify({
        type: "message",
        message: { role: "user", content: "Identity-bound plain source" },
      })}\n`.repeat(4_000);
      const filePath = path.join(tmpDir, "plain-identity.jsonl");
      const replacementPath = path.join(tmpDir, "plain-identity-replacement.jsonl");
      fsSync.writeFileSync(filePath, raw);
      let mutated = false;

      await expect(
        buildSessionEntry(filePath, {
          failClosed: true,
          maxSourceBytes: Buffer.byteLength(raw),
          onSourceReadBytes: () => {
            if (mutated) {
              return;
            }
            mutated = true;
            if (mutation === "replacement") {
              fsSync.writeFileSync(replacementPath, raw);
              fsSync.renameSync(replacementPath, filePath);
            } else {
              fsSync.writeFileSync(filePath, raw);
            }
          },
        }),
      ).rejects.toThrow("session transcript source changed while it was being read");
    },
  );

  it("fails closed on invalid UTF-8 in a compressed archive", async () => {
    const codec = zlib as typeof zlib & {
      zstdCompressSync?: (data: Buffer) => Buffer;
    };
    if (!codec.zstdCompressSync) {
      return;
    }
    const archivePath = path.join(
      tmpDir,
      "invalid-utf8.jsonl.deleted.2026-07-11T00-00-00.000Z.zst",
    );
    fsSync.writeFileSync(archivePath, codec.zstdCompressSync(Buffer.from([0xff])));

    await expect(buildSessionEntry(archivePath, { failClosed: true })).rejects.toThrow(
      "compressed session transcript is not valid UTF-8",
    );
  });

  it("fails closed on invalid UTF-8 in a plain transcript before replacement decoding", async () => {
    const filePath = path.join(tmpDir, "plain-invalid-utf8.jsonl");
    const invalidButReplacementParseable = Buffer.concat([
      Buffer.from('{"type":"message","message":{"role":"user","content":"'),
      Buffer.from([0xff]),
      Buffer.from('"}}'),
    ]);
    fsSync.writeFileSync(filePath, invalidButReplacementParseable);

    await expect(buildSessionEntry(filePath, { failClosed: true })).rejects.toThrow(
      "plain session transcript is not valid UTF-8",
    );
  });

  it.each([false, true])(
    "preserves blank/malformed archive line ordinals (compressed=%s)",
    async (compressed) => {
      const jsonlLines = [
        "",
        "not valid json",
        JSON.stringify({ type: "message", message: { role: "user", content: "First" } }),
        "",
        JSON.stringify({ type: "message", message: { role: "assistant", content: "Second" } }),
        "",
      ];
      const raw = jsonlLines.join("\n");
      const encoded = compressed ? encodeSessionArchiveContent(raw) : { bytes: raw, suffix: "" };
      const filePath = path.join(
        tmpDir,
        `gaps.jsonl.reset.2026-07-01T10-00-00.000Z${encoded.suffix}`,
      );
      fsSync.writeFileSync(filePath, encoded.bytes);

      const entry = requireSessionEntry(await buildSessionEntry(filePath));
      expect(entry.lineMap).toStrictEqual([3, 5]);
    },
  );

  it.each([false, true])(
    "fails closed on malformed archive JSONL (compressed=%s)",
    async (compressed) => {
      const raw = [
        JSON.stringify({ type: "message", message: { role: "user", content: "First" } }),
        "not valid json",
      ].join("\n");
      const encoded = compressed ? encodeSessionArchiveContent(raw) : { bytes: raw, suffix: "" };
      const filePath = path.join(
        tmpDir,
        `malformed.jsonl.reset.2026-07-01T10-00-00.000Z${encoded.suffix}`,
      );
      fsSync.writeFileSync(filePath, encoded.bytes);

      await expect(buildSessionEntry(filePath, { failClosed: true })).rejects.toThrow(
        "malformed session transcript JSONL at line 2",
      );
    },
  );
});
