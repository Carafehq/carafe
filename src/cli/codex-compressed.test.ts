import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { tmpdir } from "os";
import { join } from "path";
import { decompressCodexZstd, parseCodexZstdHeader, setCodexCompressionReadObserver } from "../adapters/codex-compression";
import { readSession } from "../format/sessions";
import { CarafeStore } from "../format/store";
import { writeDistillate } from "../format/distillate";
import { listSessions } from "../query/sessions";
import { runImport } from "./import";
import { runList } from "./list";

const THREAD = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const cwd = "/synthetic/codex-compressed";
let root = "";
let oldHome: string | undefined;
let oldCodexRoot: string | undefined;

function record(type: string, payload: unknown, timestamp = "2026-11-20T10:00:00Z"): string {
  return JSON.stringify({ timestamp, type, payload });
}
function meta(id: string, historyBase?: Record<string, unknown>): string {
  return record("session_meta", { id, cwd, history_mode: "paginated", ...(historyBase ? { history_base: historyBase } : {}) });
}
function user(text: string): string {
  return record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
}
function assistant(text: string): string {
  return record("event_msg", { type: "agent_message", message: text });
}
function eventTextSequence(events: Array<{ raw: any }>): string[] {
  return events.map(({ raw }) => {
    const payload = raw?.payload ?? {};
    if (typeof payload.message === "string") return payload.message;
    if (Array.isArray(payload.content)) return payload.content.map((part: any) => part?.text ?? "").join("\n");
    return `<${raw?.type ?? "unknown"}>`;
  });
}
function sourcePath(stem: string): string {
  const filenameStem = /^\d{4}-\d{2}-\d{2}T/.test(stem) ? stem : `2026-11-20T10-00-00-${stem}`;
  const path = join(root, "codex", "sessions", "2026", "11", "20", `rollout-${filenameStem}.jsonl`);
  mkdirSync(join(path, ".."), { recursive: true });
  return path;
}
function writePlain(stem: string, lines: string[]): string {
  const path = sourcePath(stem);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}
function compress(path: string, noDeclaredSize = false): string {
  const bytes = Buffer.from(Bun.zstdCompressSync(readFileSync(path)));
  if (noDeclaredSize) bytes[4] = bytes[4]! & ~0x20; // add the window descriptor; omit FCS
  const next = `${path}.zst`;
  writeFileSync(next, bytes);
  unlinkSync(path);
  return next;
}
function truncateCompressed(path: string, fraction: number): void {
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.subarray(0, Math.floor(bytes.length * fraction)));
}
function compressWithZlib(path: string, check: boolean, stdin: boolean): Buffer {
  return zstdCompressSync(readFileSync(path), {
    params: {
      [zlibConstants.ZSTD_c_checksumFlag]: check ? 1 : 0,
      [zlibConstants.ZSTD_c_contentSizeFlag]: stdin ? 0 : 1,
    },
  });
}
function page2(lines: string[], compressed = false): string {
  const p1Bytes = Buffer.byteLength(lines.join("\n") + "\n");
  const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, [
    meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: lines.length, end_byte_offset: p1Bytes }),
    assistant("page two"),
  ]);
  return compressed ? compress(p2) : p2;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-codex-zst-"));
  oldHome = process.env.CARAFE_HOME;
  oldCodexRoot = process.env.CARAFE_CODEX_ROOT;
  process.env.CARAFE_HOME = join(root, "store");
  process.env.CARAFE_CODEX_ROOT = join(root, "codex");
  setCodexCompressionReadObserver(null);
});
afterEach(() => {
  setCodexCompressionReadObserver(null);
  if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome;
  if (oldCodexRoot === undefined) delete process.env.CARAFE_CODEX_ROOT; else process.env.CARAFE_CODEX_ROOT = oldCodexRoot;
  rmSync(root, { recursive: true, force: true });
});

describe("Codex compressed rollouts", () => {
  test("accepts checksum frames and parses every content-size width", () => {
    const small = Buffer.from("small\n");
    for (const check of [true, false]) for (const stdin of [true, false]) {
      const input = Buffer.alloc(stdin ? 70_000 : small.length, 0x61);
      const source = writePlain(`cli-${check ? "check" : "nocheck"}-${stdin ? "stdin" : "file"}`, [input.toString()]);
      const frame = compressWithZlib(source, check, stdin);
      expect((frame[4]! & 4) !== 0).toBe(check);
      const header = parseCodexZstdHeader(frame);
      expect(header?.declaredSize).toBe(stdin ? null : input.length + 1);
      expect(decompressCodexZstd(frame)).toEqual(Buffer.from(readFileSync(source)));
    }
    // An 8-byte content-size field would require a multi-gigabyte real payload here;
    // keep that parser-width case covered with a hand-built header.
    const makeHeader = (flag: number, value: number): Uint8Array => {
      const dict = [0xde, 0xad, 0xbe, 0xef];
      const fcsBytes = flag === 0 ? 1 : flag === 1 ? 2 : flag === 2 ? 4 : 8;
      const stored = flag === 1 ? value - 256 : value;
      const fcs = Array.from({ length: fcsBytes }, (_, i) => Math.floor(stored / 2 ** (8 * i)) & 0xff);
      return Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, (flag << 6) | 0x20 | 0x03, ...dict, ...fcs]);
    };
    expect(parseCodexZstdHeader(makeHeader(0, 7))).toMatchObject({ declaredSize: 7, headerBytes: 10 });
    expect(parseCodexZstdHeader(makeHeader(1, 300))).toMatchObject({ declaredSize: 300, headerBytes: 11 });
    expect(parseCodexZstdHeader(makeHeader(2, 65_537))).toMatchObject({ declaredSize: 65_537, headerBytes: 13 });
    expect(parseCodexZstdHeader(makeHeader(3, 65_537))).toMatchObject({ declaredSize: 65_537, headerBytes: 17 });
  });

  test("rejects a decompressed result above the configured limit during decoding", () => {
    const frame = Buffer.from(Bun.zstdCompressSync(Buffer.alloc(10_000, 0x61)));
    expect(() => decompressCodexZstd(frame, "synthetic.zst", 100)).toThrow();
  });

  test("bounded upgrade caps declared-size mismatches and drains no-size frames across ticks", async () => {
    const paths: string[] = [];
    for (let i = 0; i < 30; i++) paths.push(writePlain(`bounded-${String(i).padStart(2, "0")}`, [meta(`bounded-${i}`), assistant(`original-${i}`)]));
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    const manifestPath = join(store.root, "state", "import-manifest.json");
    const oldManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const path of paths) oldManifest[path] = { size: oldManifest[path].size, mtimeMs: oldManifest[path].mtimeMs };
    writeFileSync(manifestPath, JSON.stringify(oldManifest));
    rmSync(join(store.root, "state", "codex-pages.json"));
    for (const [i, path] of paths.entries()) {
      writeFileSync(`${path}.zst`, Bun.zstdCompressSync(Buffer.from(`${meta(`bounded-${i}`)}\n${assistant(`changed-${i}`)}\n`)));
      unlinkSync(path);
    }
    const declaredReads: string[] = [];
    setCodexCompressionReadObserver((kind) => { if (kind === "content") declaredReads.push(kind); });
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(declaredReads.length).toBeLessThanOrEqual(25);

    const noSizePaths = paths.map((path) => `${path}.zst`);
    for (const [i, path] of noSizePaths.entries()) {
      const bytes = Buffer.from(Bun.zstdCompressSync(Buffer.from(`${meta(`bounded-${i}`)}\n${assistant(`changed-again-${i}`)}\n`)));
      bytes[4] = bytes[4]! & ~0x20;
      writeFileSync(path, bytes);
    }
    const firstNoSize: string[] = [];
    setCodexCompressionReadObserver((kind) => { if (kind === "content") firstNoSize.push(kind); });
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(firstNoSize.length).toBeLessThanOrEqual(25);
    const secondNoSize: string[] = [];
    setCodexCompressionReadObserver((kind) => { if (kind === "content") secondNoSize.push(kind); });
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(secondNoSize.length).toBeLessThanOrEqual(25);
    const idle: string[] = [];
    setCodexCompressionReadObserver((kind) => { if (kind === "content") idle.push(kind); });
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(idle).toEqual([]);
  });

  test("an old-shape store upgrades 2,500 declared-size compressed rollouts stat-only", async () => {
    const paths: string[] = [];
    for (let i = 0; i < 2_500; i++) paths.push(writePlain(`bulk-${String(i).padStart(4, "0")}`, [meta(`bulk-${i}`), assistant(`bulk-${i}`)]));
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    const manifestPath = join(store.root, "state", "import-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const path of paths) manifest[path] = { size: manifest[path].size, mtimeMs: manifest[path].mtimeMs };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    rmSync(join(store.root, "state", "codex-pages.json"));
    for (const path of paths) compress(path);
    const result = await runImport({ quiet: true, tool: "codex", compressed: "all" });
    expect(result.sourcesRead).toBe(0);
    expect(result.filesImported).toBe(0);
    expect(result.compressedSkipped).toBe(0);
  });

  test("a checksum-compressed page still merges at a byte cut", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 6 }, (_, i) => assistant(`check-one${i}`)), assistant("check-tail")];
    const cut = Buffer.byteLength(first.slice(0, 7).join("\n") + "\n");
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = `${p1}.zst`;
    writeFileSync(p1z, compressWithZlib(p1, true, false));
    unlinkSync(p1);
    writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 7, end_byte_offset: cut }), assistant("check-two"),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual([
      "<session_meta>", "check-one0", "check-one1", "check-one2", "check-one3", "check-one4", "check-one5", "<session_meta>", "check-two",
    ]);
  });

  test("compressed page one is cut and merged when page two appears", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 6 }, (_, i) => assistant(`one${i}`)), assistant("tail0"), assistant("tail1"), assistant("tail2")];
    const cut = Buffer.byteLength(first.slice(0, 7).join("\n") + "\n");
    const plain = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    compress(plain);
    const second = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 7, end_byte_offset: cut }),
      ...Array.from({ length: 4 }, (_, i) => assistant(`two${i}`)),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    const sequence = eventTextSequence(readSession(new CarafeStore(), "codex", THREAD));
    expect(sequence).toEqual(["<session_meta>", "one0", "one1", "one2", "one3", "one4", "one5", "<session_meta>", "two0", "two1", "two2", "two3"]);
    expect(sequence).not.toContain("tail0");
    expect(sequence).not.toContain("tail1");
    expect(sequence).not.toContain("tail2");
    expect(second.endsWith(".jsonl")).toBe(true);
  });

  test("a damaged compressed page is skipped once and stays idle without reopening either page", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 8 }, (_, i) => assistant(`damaged-one${i}`))];
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = compress(p1);
    const expectedPageOne = eventTextSequence(first.map((line) => ({ raw: JSON.parse(line) })));
    truncateCompressed(p1z, 0.5);
    const second = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: Buffer.byteLength(first.join("\n") + "\n") }), assistant("damaged-two0"), assistant("damaged-two1"), assistant("damaged-two2")];
    const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, second);

    const reads: Array<{ kind: string; path: string }> = [];
    setCodexCompressionReadObserver((kind, path) => reads.push({ kind, path }));
    const tick1 = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(tick1.filesImported).toBe(1);
    expect(tick1.compressedSkipped).toBe(1);
    expect(readSession(new CarafeStore(), "codex", THREAD)).toHaveLength(first.length);
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", `${THREAD}_turn-2`))).toEqual(eventTextSequence(second.map((line) => ({ raw: JSON.parse(line) }))));
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual(expectedPageOne);

    const pageOneReads = reads.filter((read) => read.path === p1z && read.kind === "content");
    expect(pageOneReads).toHaveLength(1);
    reads.length = 0;
    const tick2 = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    const tick3 = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(tick2.filesImported).toBe(0);
    expect(tick2.sourcesRead).toBe(0);
    expect(tick3.filesImported).toBe(0);
    expect(tick3.sourcesRead).toBe(0);
    expect(reads).toEqual([]);
    expect(p2.endsWith(".jsonl")).toBe(true);
  });

  test("page two growth is captured without retrying a damaged page one", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 8 }, (_, i) => assistant(`growth-one${i}`))];
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = compress(p1);
    truncateCompressed(p1z, 0.5);
    const second = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: Buffer.byteLength(first.join("\n") + "\n") }), assistant("growth-two0"), assistant("growth-two1"), assistant("growth-two2")];
    const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, second);
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    writeFileSync(p2, `${readFileSync(p2, "utf8")}${assistant("growth-two3")}\n`);

    const reads: Array<{ kind: string; path: string }> = [];
    setCodexCompressionReadObserver((kind, path) => reads.push({ kind, path }));
    const result = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(result.filesImported).toBe(1);
    expect(reads.filter((read) => read.path === p1z && read.kind === "content")).toEqual([]);
    expect(readSession(new CarafeStore(), "codex", THREAD)).toHaveLength(first.length);
    expect(readSession(new CarafeStore(), "codex", `${THREAD}_turn-2`)).toHaveLength(second.length + 1);
  });

  test("a repaired compressed page one merges with the temporary page-two session", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 8 }, (_, i) => assistant(`repair-one${i}`))];
    const firstBytes = Buffer.from(first.join("\n") + "\n");
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = compress(p1);
    truncateCompressed(p1z, 0.5);
    const second = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: firstBytes.length }), assistant("repair-two0"), assistant("repair-two1"), assistant("repair-two2")];
    const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, second);
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });

    writeFileSync(p1z, Bun.zstdCompressSync(firstBytes));
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    const expected = eventTextSequence([...first, ...second].map((line) => ({ raw: JSON.parse(line) })));
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual(expected);
    expect(listSessions(new CarafeStore()).map((session) => session.sessionId)).toEqual([THREAD]);
    expect(JSON.parse(readFileSync(new CarafeStore().distillatePath("codex", `${THREAD}_turn-2`), "utf8")).supersededBy).toBe(THREAD);
    expect(p2.endsWith(".jsonl")).toBe(true);
  });

  test("a rewritten damaged page one is tried exactly once", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 8 }, (_, i) => assistant(`retry-one${i}`))];
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = compress(p1);
    truncateCompressed(p1z, 0.5);
    const second = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: Buffer.byteLength(first.join("\n") + "\n") }), assistant("retry-two0"), assistant("retry-two1"), assistant("retry-two2")];
    writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, second);
    await runImport({ quiet: true, tool: "codex", compressed: "bounded" });

    truncateCompressed(p1z, 0.4);
    const reads: Array<{ kind: string; path: string }> = [];
    setCodexCompressionReadObserver((kind, path) => reads.push({ kind, path }));
    const result = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(result.compressedSkipped).toBe(1);
    expect(reads.filter((read) => read.path === p1z && read.kind === "content")).toHaveLength(1);
    reads.length = 0;
    const idle = await runImport({ quiet: true, tool: "codex", compressed: "bounded" });
    expect(idle.filesImported).toBe(0);
    expect(idle.sourcesRead).toBe(0);
    expect(reads).toEqual([]);
  });

  test("the old plain-manifest shape also cuts a compressed page before merging", async () => {
    const first = [meta(THREAD), ...Array.from({ length: 6 }, (_, i) => assistant(`old-one${i}`)), assistant("old-tail0"), assistant("old-tail1"), assistant("old-tail2")];
    const cut = Buffer.byteLength(first.slice(0, 7).join("\n") + "\n");
    const plain = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    compress(plain);
    const manifestPath = join(store.root, "state", "import-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest[plain] = { size: manifest[plain].size, mtimeMs: manifest[plain].mtimeMs };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    rmSync(join(store.root, "state", "codex-pages.json"));
    writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 7, end_byte_offset: cut }),
      ...Array.from({ length: 4 }, (_, i) => assistant(`old-two${i}`)),
    ]);
    const result = await runImport({ quiet: true, tool: "codex" });
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual([
      "<session_meta>", "old-one0", "old-one1", "old-one2", "old-one3", "old-one4", "old-one5",
      "<session_meta>", "old-two0", "old-two1", "old-two2", "old-two3",
    ]);
    expect(result.filesImported).toBe(2);
  });

  for (const order of ["page one then page two", "page two then page one"] as const) {
    test(`compressing both pages after a merge (${order}) preserves the exact sequence`, async () => {
      const first = [meta(THREAD), assistant("merged-one")];
      const p1 = writePlain(THREAD, first);
      const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, [
        meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: Buffer.byteLength(first.join("\n") + "\n") }), assistant("merged-two"),
      ]);
      await runImport({ quiet: true, tool: "codex" });
      if (order === "page one then page two") { compress(p1); compress(p2); }
      else { compress(p2); compress(p1); }
      await runImport({ quiet: true, tool: "codex" });
      expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual(["<session_meta>", "merged-one", "<session_meta>", "merged-two"]);
      expect(listSessions(new CarafeStore()).find((d) => d.sessionId === THREAD)?.pages?.map((page) => page.path.endsWith(".zst"))).toEqual([true, true]);
    });
  }

  test("page three cuts a compressed page two after page one was already compressed", async () => {
    const first = [meta(THREAD), assistant("three-one"), assistant("three-tail")];
    const firstCut = Buffer.byteLength(first.slice(0, 2).join("\n") + "\n");
    const p1 = writePlain(THREAD, first);
    await runImport({ quiet: true, tool: "codex" });
    compress(p1);
    const second = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 2, end_byte_offset: firstCut }), assistant("three-two"), assistant("three-tail-two")];
    const p2 = writePlain("2026-11-21T10-00-00-" + `${THREAD}_turn-2`, second);
    await runImport({ quiet: true, tool: "codex" });
    const secondCut = Buffer.byteLength(second.slice(0, 2).join("\n") + "\n");
    compress(p2);
    writePlain("2026-11-22T10-00-00-" + `${THREAD}_turn-3`, [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 4, end_byte_offset: secondCut }), assistant("three-three"),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    expect(eventTextSequence(readSession(new CarafeStore(), "codex", THREAD))).toEqual([
      "<session_meta>", "three-one", "<session_meta>", "three-two", "<session_meta>", "three-three",
    ]);
  });

  test("compression keeps the same id, sealed events, tokens, and source metadata", async () => {
    const plain = writePlain(THREAD, [meta(THREAD), user("keep the identity"), assistant("answer")]);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    const beforeSession = readFileSync(store.sessionPath("codex", THREAD));
    const zst = compress(plain);
    const reads: string[] = [];
    setCodexCompressionReadObserver((kind) => reads.push(kind));
    const result = await runImport({ quiet: true, tool: "codex" });
    expect(result.filesImported).toBe(0);
    expect(reads).toEqual(["header"]);
    expect(readFileSync(store.sessionPath("codex", THREAD))).toEqual(beforeSession);
    expect(readSession(store, "codex", THREAD)).toHaveLength(3);
    expect(listSessions(store).filter((d) => d.tool === "codex")).toHaveLength(1);
    expect(JSON.parse(readFileSync(store.distillatePath("codex", THREAD), "utf8")).sourcePath).toBe(zst);
    expect(JSON.parse(readFileSync(join(store.root, "state", "import-manifest.json"), "utf8"))[plain]).toBeUndefined();
  });

  test("a compressed-only first sighting is equivalent to importing plain JSONL", async () => {
    const lines = [meta(THREAD), user("compressed from birth"), assistant("answer")];
    compress(writePlain(THREAD, lines));
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    expect(readSession(store, "codex", THREAD)).toHaveLength(lines.length);
    expect(listSessions(store).map((d) => d.sessionId)).toEqual([THREAD]);
  });

  for (const [p2Compressed, label] of [[false, "compressed page one + plain page two"], [true, "compressed page one + compressed page two"]] as const) {
    test(label, async () => {
      const p1Lines = [meta(THREAD), user("page one"), assistant("page one answer")];
      compress(writePlain(THREAD, p1Lines));
      const p2 = page2(p1Lines, p2Compressed);
      await runImport({ quiet: true, tool: "codex" });
      const store = new CarafeStore();
      const events = readSession(store, "codex", THREAD);
      expect(events).toHaveLength(p1Lines.length + 2);
      expect(events.map((e) => e.seq)).toEqual([...Array(events.length).keys()]);
      expect(JSON.stringify(events)).toContain("page two");
      expect(listSessions(store).filter((d) => d.tool === "codex")).toHaveLength(1);
      expect(listSessions(store).find((d) => d.sessionId === THREAD)?.pages?.map((p) => p.path)).toEqual([
        join(root, "codex", "sessions", "2026", "11", "20", `rollout-2026-11-20T10-00-00-${THREAD}.jsonl.zst`), p2,
      ]);
    });
  }

  test("a compressed page after an earlier merge remains recoverable for a later page", async () => {
    const p1Lines = [meta(THREAD), user("page one"), assistant("one")];
    const p1 = writePlain(THREAD, p1Lines);
    const p2 = page2(p1Lines);
    await runImport({ quiet: true, tool: "codex" });
    const p1z = compress(p1);
    const p3 = writePlain("2026-11-22T10-00-00-" + `${THREAD}_turn-3`, [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 5, end_byte_offset: readFileSync(p2).length }), assistant("page three"),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    const events = readSession(new CarafeStore(), "codex", THREAD);
    expect(events).toHaveLength(7);
    expect(JSON.stringify(events)).toContain("page three");
    expect(p1z.endsWith(".zst")).toBe(true);
    expect(p3.endsWith(".jsonl")).toBe(true);
  });

  test("growth is imported under the original id and a no-size frame is checked once", async () => {
    const plain = writePlain(THREAD, [meta(THREAD), user("grow me"), assistant("first")]);
    const original = readFileSync(plain, "utf8");
    await runImport({ quiet: true, tool: "codex" });
    const zst = compress(plain, true);
    const reads: string[] = [];
    setCodexCompressionReadObserver((kind) => reads.push(kind));
    await runImport({ quiet: true, tool: "codex" });
    expect(reads).toEqual(["header", "content"]);
    const expanded = Buffer.from(Bun.zstdCompressSync(Buffer.from(original + assistant("second") + "\n")));
    writeFileSync(zst, expanded);
    setCodexCompressionReadObserver((kind) => reads.push(kind));
    await runImport({ quiet: true, tool: "codex" });
    expect(reads).toContain("content");
    expect(readSession(new CarafeStore(), "codex", THREAD)).toHaveLength(4);
    expect(listSessions(new CarafeStore()).map((d) => d.sessionId)).toEqual([THREAD]);
  });

  test("corrupt compressed input is safe, stat-retried, and idle work does not open zstd", async () => {
    const plain = writePlain(THREAD, [meta(THREAD), user("preserve me")]);
    await runImport({ quiet: true, tool: "codex" });
    const zst = `${plain}.zst`;
    unlinkSync(plain);
    writeFileSync(zst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0xff]));
    const before = readSession(new CarafeStore(), "codex", THREAD);
    const firstReads: string[] = [];
    setCodexCompressionReadObserver((kind) => firstReads.push(kind));
    await runImport({ quiet: true, tool: "codex" });
    expect(readSession(new CarafeStore(), "codex", THREAD)).toEqual(before);
    expect(firstReads).toEqual(["header", "content"]);
    const idleReads: string[] = [];
    setCodexCompressionReadObserver((kind) => idleReads.push(kind));
    await runImport({ quiet: true, tool: "codex" });
    expect(idleReads).toEqual([]);
    writeFileSync(zst, Buffer.concat([readFileSync(zst), Buffer.from([0]) ]));
    const retryReads: string[] = [];
    setCodexCompressionReadObserver((kind) => retryReads.push(kind));
    await runImport({ quiet: true, tool: "codex" });
    expect(retryReads).toEqual(["header", "content"]);
    expect(readSession(new CarafeStore(), "codex", THREAD)).toEqual(before);
  });

  test("plain and compressed duplicates are discovered once", async () => {
    const plain = writePlain(THREAD, [meta(THREAD), user("one source")]);
    const zst = `${plain}.zst`;
    writeFileSync(zst, Bun.zstdCompressSync(readFileSync(plain)));
    await runImport({ quiet: true, tool: "codex" });
    expect(readSession(new CarafeStore(), "codex", THREAD)).toHaveLength(2);
    expect(listSessions(new CarafeStore()).filter((d) => d.tool === "codex")).toHaveLength(1);
  });

  test("a moved copy points to the current location in list output", () => {
    const store = new CarafeStore();
    const base = { tool: "codex", cwd: cwd, gitBranch: null, startTs: null, endTs: null, eventCount: 0, toolUseCount: 0, sidechain: false, rawBytes: 0, version: 1 as const };
    writeDistillate(store, { ...base, sessionId: "current", sourcePath: "/synthetic/current.jsonl", title: "current" });
    writeDistillate(store, { ...base, sessionId: "old", sourcePath: "/synthetic/old.jsonl", title: "old", copyOf: "current", copyReason: "moved" });
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try { runList({ all: true }); } finally { console.log = originalLog; }
    expect(lines.join("\n")).toContain("↳ moved to current");
    expect(lines.join("\n")).not.toContain("moved from");
  });
});
