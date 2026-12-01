import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findSession, listSessions } from "../query/sessions";
import { readSession } from "../format/sessions";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import { CarafeStore } from "../format/store";
import { sealSession } from "../format/sessions";
import { SearchIndex } from "../search/index";
import { listRows } from "./list";
import { runImport } from "./import";
import { runShow } from "../query/inspect";

const THREAD = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const cwd = "/synthetic/codex-project";

let root = "";
let oldHome: string | undefined;
let oldCodexRoot: string | undefined;

function record(type: string, payload: unknown, timestamp = "2026-10-31T19:17:47Z"): string {
  return JSON.stringify({ timestamp, type, payload });
}

function meta(id: string, historyBase?: Record<string, unknown>): string {
  return record("session_meta", {
    id, cwd, history_mode: "paginated", ...(historyBase ? { history_base: historyBase } : {}),
  });
}

function legacyMeta(id: string): string {
  return record("session_meta", { id, cwd });
}

function user(text: string, timestamp = "2026-10-31T19:17:48Z"): string {
  return record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] }, timestamp);
}

function assistant(text: string, timestamp = "2026-10-31T19:17:49Z"): string {
  return record("event_msg", { type: "agent_message", message: text }, timestamp);
}

function rollout(stem: string, lines: string[]): string {
  const path = join(root, "codex", "sessions", "2026", "10", "31", `rollout-${stem}.jsonl`);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

function pageName(ts: string, stem: string): string {
  return `${ts}-${stem}`;
}

function distillate(id: string, sourcePath: string, eventCount: number): SessionDistillate {
  return {
    tool: "codex", sessionId: id, sourcePath, title: "legacy page", cwd, gitBranch: null,
    startTs: "2026-10-31T19:17:47Z", endTs: "2026-10-31T19:17:49Z", eventCount,
    toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-codex-pages-"));
  oldHome = process.env.CARAFE_HOME;
  oldCodexRoot = process.env.CARAFE_CODEX_ROOT;
  process.env.CARAFE_HOME = join(root, "store");
  process.env.CARAFE_CODEX_ROOT = join(root, "codex");
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome;
  if (oldCodexRoot === undefined) delete process.env.CARAFE_CODEX_ROOT; else process.env.CARAFE_CODEX_ROOT = oldCodexRoot;
  rmSync(root, { recursive: true, force: true });
});

describe("Codex paginated threads", () => {
  test("two pages merge, drop the five-record tail, expose boundaries, and keep the thread title", async () => {
    const first = [legacyMeta(THREAD), user("Canonical thread work")];
    const firstPrefix = first.join("\n") + "\n";
    const page1 = rollout(pageName("2026-10-31T19-17-47", THREAD), [
      ...first,
      assistant("tail 1"), assistant("tail 2"), assistant("tail 3"), assistant("tail 4"), assistant("tail 5"),
    ]);
    const page2 = rollout(pageName("2026-11-02T18-28-35", `${THREAD}_turn-2`), [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: first.length, end_byte_offset: Buffer.byteLength(firstPrefix) }),
      user("<codex_internal_context>machine context</codex_internal_context>"),
      assistant("page two answer"),
    ]);
    mkdirSync(join(root, "codex"), { recursive: true });
    writeFileSync(join(root, "codex", "session_index.jsonl"), JSON.stringify({ id: THREAD, thread_name: "Canonical thread title", updated_at: "2026-11-02T18:28:35Z" }) + "\n");

    const imported = await runImport({ quiet: true, tool: "codex" });
    expect(imported.filesImported).toBe(2);
    const store = new CarafeStore();
    const events = readSession(store, "codex", THREAD);
    expect(events).toHaveLength(first.length + 3);
    expect(events.map((event) => event.seq)).toEqual([...Array(first.length + 3).keys()]);
    expect(events.map((event) => (event.raw as any)?.payload?.message ?? (event.raw as any)?.payload?.message)).toContain("page two answer");
    const d = listSessions(store).find((session) => session.sessionId === THREAD)!;
    expect(d.title).toBe("Canonical thread title");
    expect(d.pages).toEqual([
      { startSeq: 0, path: page1, endByteOffset: Buffer.byteLength(firstPrefix), droppedTailRecords: 5 },
      { startSeq: first.length, path: page2, droppedTailRecords: 0 },
    ]);
    expect(listRows({ tool: "codex", all: true })[0]?.pages?.[0]?.droppedTailRecords).toBe(5);
  });

  test("three pages arriving in separate imports preserve page-one sequence numbers", async () => {
    const p1Lines = [legacyMeta(THREAD), user("three page thread"), assistant("page one")];
    const p1 = rollout(pageName("2026-10-31T19-17-47", THREAD), p1Lines);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    const firstSeqs = readSession(store, "codex", THREAD).map((event) => [event.seq, JSON.stringify(event.raw)]);

    const p2Lines = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: p1Lines.length, end_byte_offset: Buffer.byteLength(p1Lines.join("\n") + "\n") }), assistant("page two")];
    const p2 = rollout(pageName("2026-11-01T18-00-00", `${THREAD}_turn-2`), p2Lines);
    await runImport({ quiet: true, tool: "codex" });
    const afterTwo = readSession(store, "codex", THREAD);
    expect(afterTwo.slice(0, firstSeqs.length).map((event) => [event.seq, JSON.stringify(event.raw)])).toEqual(firstSeqs);

    const p3Lines = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: p1Lines.length + p2Lines.length, end_byte_offset: Buffer.byteLength(p2Lines.join("\n") + "\n") }), assistant("page three")];
    const p3 = rollout(pageName("2026-11-02T18-00-00", `${THREAD}_turn-3`), p3Lines);
    await runImport({ quiet: true, tool: "codex" });
    const final = readSession(store, "codex", THREAD);
    expect(final.slice(0, firstSeqs.length).map((event) => [event.seq, JSON.stringify(event.raw)])).toEqual(firstSeqs);
    expect(final.at(-1)?.seq).toBe(final.length - 1);
    expect(listSessions(store).find((session) => session.sessionId === THREAD)?.pages?.map((page) => page.path)).toEqual([p1, p2, p3]);
  });

  test("upgrade marks the old page-only distillate, keeps files, resolves old ids, and hides old search rows", async () => {
    const p1Lines = [legacyMeta(THREAD), user("upgrade thread"), assistant("first page")];
    const p1 = rollout(pageName("2026-10-31T19-17-47", THREAD), p1Lines);
    const p2Lines = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: p1Lines.length, end_byte_offset: Buffer.byteLength(p1Lines.join("\n") + "\n") }), assistant("second page")];
    const p2 = rollout(pageName("2026-11-02T18-28-35", `${THREAD}_turn-2`), p2Lines);
    const store = new CarafeStore();
    const oldId = `${THREAD}_turn-2`;
    const oldEvents = p2Lines.map((line, seq) => ({ ts: null, tool: "codex", sessionId: oldId, seq, kind: line.includes("second page") ? "assistant" : "meta", raw: JSON.parse(line) }));
    sealSession(store, "codex", oldId, oldEvents);
    writeDistillate(store, distillate(oldId, p2, oldEvents.length));
    const checkpointMarker = join(store.root, "state", "codex", oldId, "1", "marker");
    mkdirSync(join(checkpointMarker, ".."), { recursive: true });
    writeFileSync(checkpointMarker, "preserve");
    store.saveManifest({ [p1]: { size: Buffer.byteLength(p1Lines.join("\n") + "\n"), mtimeMs: statSync(p1).mtimeMs }, [p2]: { size: Buffer.byteLength(p2Lines.join("\n") + "\n"), mtimeMs: statSync(p2).mtimeMs } });
    const oldIndex = new SearchIndex(store);
    oldIndex.reindex({ force: true });
    oldIndex.close();

    await runImport({ quiet: true, tool: "codex" });
    const superseded = JSON.parse(readFileSync(store.distillatePath("codex", oldId), "utf8")) as SessionDistillate;
    expect(superseded.supersededBy).toBe(THREAD);
    expect(existsSync(store.sessionPath("codex", oldId))).toBe(true);
    expect(existsSync(checkpointMarker)).toBe(true);
    expect(findSession(store, oldId)?.sessionId).toBe(THREAD);
    expect(findSession(store, oldId)?.legacySeqOffsets?.[oldId]).toBe(p1Lines.length);
    const shown: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => shown.push(args.join(" "));
    try { runShow(oldId, { seq: "1" }); } finally { console.log = log; }
    expect(shown.join("\n")).toContain("second page");
    expect(listSessions(store).map((session) => session.sessionId)).not.toContain(oldId);
    const search = new SearchIndex(store);
    expect(search.search("second page").map((hit) => hit.sessionId)).not.toContain(oldId);
    search.close();
  });

  test("the exact legacy page-one shape merges with a paginated page two", async () => {
    const p1 = rollout(pageName("2026-11-04T10-00-00", THREAD), [legacyMeta(THREAD), user("legacy first page"), assistant("first answer")]);
    const p1Prefix = readFileSync(p1, "utf8");
    const p2 = rollout(pageName("2026-11-05T10-00-00", `${THREAD}_turn-2`), [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(p1Prefix) }),
      user("second page owner text"), assistant("second answer"),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    expect(listSessions(store).filter((session) => session.tool === "codex").map((session) => session.sessionId)).toEqual([THREAD]);
    expect(readSession(store, "codex", THREAD).map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(listSessions(store).find((session) => session.sessionId === THREAD)?.pages?.map((page) => page.path)).toEqual([p1, p2]);
  });

  test("a removed page-one source is recovered from the sealed range before page two grows", async () => {
    const p1Lines = [legacyMeta(THREAD), user("keep this history"), assistant("old answer"), assistant("old tail")];
    const p1 = rollout(pageName("2026-11-06T10-00-00", THREAD), p1Lines);
    const p2Lines = [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: p1Lines.length, end_byte_offset: Buffer.byteLength(readFileSync(p1, "utf8")) }), assistant("new page answer")];
    const p2 = rollout(pageName("2026-11-07T10-00-00", `${THREAD}_turn-2`), p2Lines);
    await runImport({ quiet: true, tool: "codex" });
    const before = readSession(new CarafeStore(), "codex", THREAD);
    rmSync(p1);
    writeFileSync(p2, `${readFileSync(p2, "utf8")}${assistant("new line after page one disappeared")}\n`);
    const result = await runImport({ quiet: true, tool: "codex" });
    const after = readSession(new CarafeStore(), "codex", THREAD);
    expect(result.dataLossAvoided).toBe(0);
    expect(after.length).toBe(before.length + 1);
    expect(after.slice(0, before.length).map((event) => JSON.stringify(event.raw))).toEqual(before.map((event) => JSON.stringify(event.raw)).slice(0, before.length));
    expect(after.at(-1)?.seq).toBe(before.length);
  });

  test("a later-only first import stays under its file id until the base page appears", async () => {
    const oldId = `${THREAD}_turn-later-only`;
    const p1Lines = [legacyMeta(THREAD), user("base arrives later")];
    const p2 = rollout(pageName("2026-11-07T12-00-00", oldId), [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: p1Lines.length, end_byte_offset: Buffer.byteLength(p1Lines.join("\n") + "\n") }), assistant("suffix seen first")]);
    await runImport({ quiet: true, tool: "codex" });
    expect(listSessions(new CarafeStore()).map((session) => session.sessionId)).toContain(oldId);
    const p1 = rollout(pageName("2026-11-06T12-00-00", THREAD), p1Lines);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    expect(listSessions(store).map((session) => session.sessionId)).toContain(THREAD);
    expect(JSON.parse(readFileSync(store.distillatePath("codex", oldId), "utf8")).supersededBy).toBe(THREAD);
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);
  });

  test("raw-byte cuts back up from a mid-line offset and retain multibyte text plus page two metadata", async () => {
    const first = [legacyMeta(THREAD), user("قبل القطع 😀"), assistant("tail that must be dropped")];
    const p1 = rollout(pageName("2026-11-08T10-00-00", THREAD), first);
    const full = Buffer.from(readFileSync(p1));
    const completePrefix = Buffer.byteLength(first.slice(0, 2).join("\n") + "\n");
    const p2 = rollout(pageName("2026-11-09T10-00-00", `${THREAD}_turn-2`), [
      meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 2, end_byte_offset: completePrefix + 3 }), assistant("page two survives the cut")
    ]);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    const d = listSessions(store).find((session) => session.sessionId === THREAD)!;
    expect(d.pages?.[0]?.droppedTailRecords).toBe(1);
    expect(readSession(store, "codex", THREAD).map((event) => JSON.stringify(event.raw)).join(" ")).toContain("page two survives the cut");
    expect(full.length).toBeGreaterThan(completePrefix);
  });

  test("usage meters cumulative token counts across the boundary even when a dropped tail has a reading", async () => {
    const token = (input_tokens: number, output_tokens: number) => record("event_msg", { type: "token_count", info: { total_token_usage: { input_tokens, output_tokens, cached_input_tokens: 0 } } });
    const p1Lines = [legacyMeta(THREAD), token(10, 2), token(20, 4), assistant("tail")];
    const p1 = rollout(pageName("2026-11-10T10-00-00", THREAD), p1Lines);
    const p1Cut = Buffer.byteLength(p1Lines.slice(0, 2).join("\n") + "\n");
    rollout(pageName("2026-11-11T10-00-00", `${THREAD}_turn-2`), [meta(THREAD, { thread_id: THREAD, end_ordinal_exclusive: 2, end_byte_offset: p1Cut }), token(30, 6), assistant("usage continues")]);
    await runImport({ quiet: true, tool: "codex" });
    const usage = listSessions(new CarafeStore()).find((session) => session.sessionId === THREAD)?.usage?.["gpt-unknown"];
    expect(usage).toMatchObject({ in: 30, out: 6, calls: 2 });
  });

  test("after old-rule import, ordinary bare-UUID rollouts are skipped with zero source reads and no page state", async () => {
    for (let i = 0; i < 25; i++) {
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(4, "0")}00000000`.slice(0, 36);
      rollout(pageName(`2026-12-${String(i + 1).padStart(2, "0")}T10-00-00`, id), [record("session_meta", { id, cwd }), user(`ordinary ${i}`)]);
    }
    await runImport({ quiet: true, tool: "codex" });
    const second = await runImport({ quiet: true, tool: "codex" });
    expect(second.sourcesRead).toBe(0);
    expect(second.filesImported).toBe(0);
    expect(JSON.parse(readFileSync(join(new CarafeStore().root, "state", "codex-pages.json"), "utf8"))).toEqual({});
  });

  test("a paginated-looking filename with different metadata remains an independent session", async () => {
    const stem = `${THREAD}_turn-wrong`;
    const path = rollout(pageName("2026-11-03T18-00-00", stem), [
      meta(OTHER, { thread_id: OTHER, end_ordinal_exclusive: 1, end_byte_offset: 0 }),
      user("independent rollout"),
    ]);
    await runImport({ quiet: true, tool: "codex" });
    const store = new CarafeStore();
    expect(listSessions(store).map((session) => session.sessionId)).toContain(stem);
    expect(listSessions(store).map((session) => session.sessionId)).not.toContain(THREAD);
    expect(JSON.parse(readFileSync(store.distillatePath("codex", stem), "utf8")).sourcePath).toBe(path);
  });
});
