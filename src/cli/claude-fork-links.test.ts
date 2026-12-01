import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { runImport } from "./import";
import { listRows } from "./list";
import { findSession, isNoise, latestSession, listWithHierarchy } from "../query/sessions";
import { forkIndexDeleteQueryPlan, forkIndexQueryPlan, backfillForkLinks, reconcileForkLinks, setForkBackfillChunkObserver, setForkBackfillEventsObserver, setForkLinkCycleObserver, setForkLinkReadObserver } from "../query/fork-links";
import { CarafeStore } from "../format/store";
import { sealSession } from "../format/sessions";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";
import { SearchIndex } from "../search/index";
import { forkPredecessorLine, runHandoff } from "../handoff/handoff";

let root = "";
let ccRoot = "";
let oldHome: string | undefined;
let oldCc: string | undefined;
let oldCodex: string | undefined;

const O = "00000000-0000-4000-8000-000000000000";
const R = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const D = "33333333-3333-4333-8333-333333333333";
const AGENT = "agent-44444444";
const ts = (n: number) => `2026-11-01T10:00:${String(n).padStart(2, "0")}Z`;

function raw(uuid: string, sessionId: string, timestamp: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "user", uuid, sessionId, timestamp, cwd: "/synthetic/forks", message: { role: "user", content: text }, ...extra };
}

function transcript(id: string, rows: Array<[string, string, string]>, extra: Record<string, unknown> = {}): string {
  return rows.map(([uuid, at, text]) => JSON.stringify(raw(uuid, id, at, text, extra))).join("\n") + "\n";
}

function sourcePath(id: string): string { return join(ccRoot, "projects", "synthetic", `${id}.jsonl`); }

function putSyntheticSession(store: CarafeStore, id: string, rows: Array<[string, string, string]>, path = `/gone/${id}.jsonl`, bornAtMs = 1): void {
  const events = rows.map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
  sealSession(store, "claude-code", id, events);
  writeDistillate(store, { tool: "claude-code", sessionId: id, sourcePath: path, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, bornAtMs, version: 1 });
}

function linkFields(store: CarafeStore, ids: string[]): Array<Record<string, unknown>> {
  return ids.map((id) => {
    const d = findSession(new CarafeStore(store.root), id)!;
    return { id, copyOf: d.copyOf, copyReason: d.copyReason, forkOf: d.forkOf, forkAtTs: d.forkAtTs };
  });
}

async function importAll(): Promise<void> { await runImport({ quiet: true, force: true, relations: "all" }); }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-claude-forks-"));
  ccRoot = mkdtempSync(join(tmpdir(), "claude-synthetic-"));
  mkdirSync(join(ccRoot, "projects", "synthetic"), { recursive: true });
  oldHome = process.env.CARAFE_HOME; oldCc = process.env.CARAFE_CC_ROOT; oldCodex = process.env.CARAFE_CODEX_ROOT;
  process.env.CARAFE_HOME = root; process.env.CARAFE_CC_ROOT = ccRoot; process.env.CARAFE_CODEX_ROOT = join(ccRoot, "codex");
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome;
  if (oldCc === undefined) delete process.env.CARAFE_CC_ROOT; else process.env.CARAFE_CC_ROOT = oldCc;
  if (oldCodex === undefined) delete process.env.CARAFE_CODEX_ROOT; else process.env.CARAFE_CODEX_ROOT = oldCodex;
  rmSync(root, { recursive: true, force: true }); rmSync(ccRoot, { recursive: true, force: true });
});

describe("Claude desktop fork links", () => {
  test("rewind is a fork, pure copies are hidden, and subagents are skipped", async () => {
    writeFileSync(sourcePath(O), transcript(O, [["a", ts(0), "Build the parser"], ["b", ts(1), "compact boundary"], ["c", ts(2), "old direction"], ["d", ts(3), "old tail"]]));
    writeFileSync(sourcePath(R), transcript(R, [["b", ts(1), "compact boundary"], ["c", ts(2), "old direction"], ["e", ts(10), "new direction"] ]));
    writeFileSync(sourcePath(C), transcript(C, [["a", ts(0), "Build the parser"], ["b", ts(1), "compact boundary"], ["c", ts(2), "old direction"], ["d", ts(3), "old tail"]]));
    writeFileSync(sourcePath(AGENT), transcript(AGENT, [["a", ts(0), "helper copy"]], { isSidechain: true }));
    await importAll();

    const store = new CarafeStore(root);
    const rewind = findSession(store, R)!;
    const copy = findSession(store, C)!;
    expect(rewind.forkOf).toBe(O);
    expect(rewind.forkAtTs).toBe(ts(10));
    expect(copy.copyOf).toBe(O);
    expect(findSession(store, C)!.sessionId).toBe(C); // no supersededBy redirect
    expect(isNoise(copy, store)).toBe(true);
    expect(listRows({ limit: 20 }).map((row) => row.id)).toContain(O);
    expect(listRows({ limit: 20 }).map((row) => row.id)).toContain(R);
    expect(listRows({ limit: 20 }).map((row) => row.id)).not.toContain(C);
    expect(listRows({ limit: 20, all: true }).find((row) => row.id === C)?.copyOf).toBe(O);
    expect(listRows({ limit: 20, all: true }).find((row) => row.id === O)?.forks).toContain(R);
    expect(listWithHierarchy(store).forksOf[O]!.map((d) => d.sessionId)).toContain(R);
    expect(listRows({ limit: 20, all: true }).find((row) => row.id === AGENT)?.copyOf).toBeUndefined();

    const plan = forkIndexQueryPlan(store, R).map((row) => JSON.stringify(row)).join(" ");
    expect(plan).toMatch(/SEARCH a/);
    expect(plan).not.toMatch(/SCAN a/);
    const deletePlan = forkIndexDeleteQueryPlan(store, R).map((row) => JSON.stringify(row)).join(" ");
    expect(deletePlan).toMatch(/SEARCH record_index/);
    expect(deletePlan).not.toMatch(/SCAN record_index/);
  });

  test("a deleted fork remains readable but is absent from default list and search", async () => {
    writeFileSync(sourcePath(O), transcript(O, [["a", ts(0), "shared deletion search token"], ["b", ts(1), "more history"]]));
    writeFileSync(sourcePath(D), transcript(D, [["a", ts(0), "shared deletion search token"], ["b", ts(1), "more history"]]));
    await importAll();
    unlinkSync(sourcePath(D));
    writeFileSync(join(ccRoot, "projects", "synthetic", `${D}.desktop-released.json`), JSON.stringify({ v: 1, releasedAt: "2026-11-02T00:00:00Z", reason: "delete" }));
    await runImport({ quiet: true, relations: "all" });

    const store = new CarafeStore(root);
    const deleted = findSession(store, D)!;
    expect(deleted.releasedReason).toBe("delete");
    expect(deleted.eventCount).toBe(2);
    expect(listRows({ limit: 20 }).map((row) => row.id)).not.toContain(D);
    expect(listRows({ limit: 20, all: true }).find((row) => row.id === D)?.releasedAt).toBe("2026-11-02T00:00:00Z");
    const index = new SearchIndex(store);
    index.reindex({ force: true });
    expect(index.search("shared deletion search token").map((hit) => hit.sessionId)).not.toContain(D);
    expect(index.search("shared deletion search token", { includeHidden: true }).map((hit) => hit.sessionId)).toContain(D);
    index.close();
  });

  test("when the original is deleted, its surviving copy is visible", async () => {
    writeFileSync(sourcePath(O), transcript(O, [["a", ts(0), "surviving line"], ["b", ts(1), "history"]]));
    writeFileSync(sourcePath(C), transcript(C, [["a", ts(0), "surviving line"], ["b", ts(1), "history"]]));
    await importAll();
    unlinkSync(sourcePath(O));
    writeFileSync(join(ccRoot, "projects", "synthetic", `${O}.desktop-released.json`), JSON.stringify({ v: 1, releasedAt: "2026-11-03T00:00:00Z", reason: "delete" }));
    await runImport({ quiet: true, relations: "all" });
    const store = new CarafeStore(root);
    expect(isNoise(findSession(store, O)!, store)).toBe(true);
    expect(isNoise(findSession(store, C)!, store)).toBe(false);
    expect(listRows({ limit: 20 }).map((row) => row.id)).toContain(C);
  });

  test("link direction is deterministic when source import order is reversed", async () => {
    writeFileSync(sourcePath(O), transcript(O, [["a", ts(0), "same work"], ["b", ts(1), "same history"]]));
    writeFileSync(sourcePath(C), transcript(C, [["a", ts(0), "same work"], ["b", ts(1), "same history"]]));
    await importAll();
    const first = JSON.parse(await Bun.file(join(root, "distillate", "claude-code", `${C}.json`)).text()).copyOf;
    rmSync(root, { recursive: true, force: true });
    root = mkdtempSync(join(tmpdir(), "carafe-claude-forks-reverse-")); process.env.CARAFE_HOME = root;
    writeFileSync(sourcePath(C), transcript(C, [["a", ts(0), "same work"], ["b", ts(1), "same history"]]));
    writeFileSync(sourcePath(O), transcript(O, [["a", ts(0), "same work"], ["b", ts(1), "same history"]]));
    await importAll();
    const second = JSON.parse(await Bun.file(join(root, "distillate", "claude-code", `${C}.json`)).text()).copyOf;
    expect(first).toBe(O); expect(second).toBe(O);
  });

  test("two forks keep the same parent regardless of reconciliation order", () => {
    const store = new CarafeStore(root);
    const make = (id: string, own: string): CarafeEvent[] => [["a", ts(0), "old"], ["b", ts(1), "old"], [own, ts(10), "own"]].map(([uuid, at, text], seq) => ({ ts: at!, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid!, id, at!, text!) }));
    const original: CarafeEvent[] = [["a", ts(0), "old"], ["b", ts(1), "old"], ["c", ts(2), "tail"]].map(([uuid, at, text], seq) => ({ ts: at!, tool: "claude-code", sessionId: O, seq, kind: "user", raw: raw(uuid!, O, at!, text!) }));
    for (const [id, events] of [[O, original], [R, make(R, "r-own")], [D, make(D, "d-own")] ] as Array<[string, CarafeEvent[]]>) {
      sealSession(store, "claude-code", id, events);
      writeDistillate(store, { tool: "claude-code", sessionId: id, sourcePath: `/gone/${id}.jsonl`, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1 });
    }
    // The reversed list is the important part: parent selection must use birth
    // order/id order, never the order the watcher happened to observe files.
    reconcileForkLinks(store, [{ tool: "claude-code", id: D }, { tool: "claude-code", id: R }, { tool: "claude-code", id: O }]);
    expect(findSession(store, R)!.forkOf).toBe(O);
    expect(findSession(store, D)!.forkOf).toBe(O);
    expect(findSession(store, R)!.forkOf).not.toBe(D);
  });

  test("store-only backfill works after the source root disappears, and handoff names the fork boundary", async () => {
    const store = new CarafeStore(root);
    const events = (id: string): CarafeEvent[] => [["a", ts(0), "old"], ["b", ts(1), "old"], ["e", ts(10), "own"]].map(([uuid, at, text], seq) => ({ ts: at!, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid!, id, at!, text!) }));
    const originalEvents: CarafeEvent[] = [["a", ts(0), "old"], ["b", ts(1), "old"], ["c", ts(2), "tail"]].map(([uuid, at, text], seq) => ({ ts: at!, tool: "claude-code", sessionId: O, seq, kind: "user", raw: raw(uuid!, O, at!, text!) }));
    const make = (id: string, ev: CarafeEvent[]): SessionDistillate => ({ tool: "claude-code", sessionId: id, sourcePath: "/gone/source.jsonl", title: id === O ? "Original history" : "Rewound work", cwd: "/synthetic/forks", gitBranch: null, startTs: ev[0]!.ts, endTs: ev.at(-1)!.ts, eventCount: ev.length, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1 });
    sealSession(store, "claude-code", O, originalEvents); writeDistillate(store, make(O, originalEvents));
    const forkEvents = events(R); sealSession(store, "claude-code", R, forkEvents); writeDistillate(store, make(R, forkEvents));
    rmSync(ccRoot, { recursive: true, force: true });
    const result = backfillForkLinks(store, { apply: true });
    expect(result.done).toBe(true);
    const fork = findSession(store, R)!;
    expect(fork.forkOf).toBe(O); expect(fork.forkAtTs).toBe(ts(10));
    expect(forkPredecessorLine(store, fork)).toContain(`own work begins at ${ts(10)}`);
    const handoffPath = join(root, "handoffs", `${R}.md`);
    await runHandoff(R, { store, noLive: true, noArm: true, interactive: false });
    expect(existsSync(handoffPath)).toBe(true);
    expect(await Bun.file(handoffPath).text()).toContain("This fork starts from");
  });

  test("moved transcript rules distinguish identical, grown, deleted-location and diverged files", () => {
    const store = new CarafeStore(root);
    const make = (id: string, path: string, rows: Array<[string, string, string]>, bornAtMs: number): SessionDistillate => {
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "synthetic source\n");
      const events = rows.map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
      sealSession(store, "claude-code", id, events);
      const d: SessionDistillate = { tool: "claude-code", sessionId: id, sourcePath: path, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, bornAtMs, version: 1 };
      writeDistillate(store, d); return d;
    };
    const sameA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sameB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const grownA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const grownB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const divA = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const divB = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const deletedA = "12121212-1212-4121-8121-121212121212";
    const deletedB = "34343434-3434-4434-8434-343434343434";
    const shared = join(ccRoot, "projects", "moved");
    make(sameA, join(shared, "old", "same.jsonl"), [["same-a", ts(0), "old"], ["same-b", ts(1), "history"]], 10);
    make(sameB, join(shared, "new", "same.jsonl"), [["same-a", ts(0), "old"], ["same-b", ts(1), "history"]], 20);
    make(grownA, join(shared, "old", "grown.jsonl"), [["grown-a", ts(0), "old"], ["grown-b", ts(1), "history"]], 30);
    make(grownB, join(shared, "new", "grown.jsonl"), [["grown-a", ts(0), "old"], ["grown-b", ts(1), "history"], ["grown-c", ts(10), "continued"]], 40);
    make(divA, join(shared, "old", "diverged.jsonl"), [["div-a", ts(0), "old"], ["div-b", ts(1), "history"], ["div-c", ts(2), "old tail"]], 50);
    make(divB, join(shared, "new", "diverged.jsonl"), [["div-a", ts(0), "old"], ["div-b", ts(1), "history"], ["div-d", ts(10), "new tail"]], 60);
    const deletedPath = join(shared, "old", "deleted.jsonl");
    make(deletedA, deletedPath, [["deleted-a", ts(0), "old"], ["deleted-b", ts(1), "history"]], 70);
    make(deletedB, join(shared, "new", "deleted.jsonl"), [["deleted-a", ts(0), "old"], ["deleted-b", ts(1), "history"]], 80);
    unlinkSync(deletedPath);
    let result = backfillForkLinks(store, { limit: 1 });
    while (!result.done) result = backfillForkLinks(new CarafeStore(root), { limit: 1 });
    expect(findSession(store, sameA)!.copyOf).toBe(sameB);
    expect(findSession(store, sameA)!.copyReason).toBe("moved");
    expect(findSession(store, sameB)!.copyOf).toBeUndefined();
    expect(findSession(store, grownA)!.copyOf).toBe(grownB);
    expect(findSession(store, grownA)!.copyReason).toBe("moved");
    expect(findSession(store, grownB)!.copyOf).toBeUndefined();
    expect(findSession(store, divB)!.forkOf).toBe(divA);
    expect(findSession(store, divB)!.copyOf).toBeUndefined();
    expect(findSession(store, deletedA)!.copyOf).toBe(deletedB);
    expect(findSession(store, deletedB)!.copyOf).toBeUndefined();
  });

  test("moved groups resolve before fork parents, including forks on both sides of the move", () => {
    const store = new CarafeStore(root);
    const shared = join(ccRoot, "projects", "moved-group");
    const history = Array.from({ length: 6 }, (_, i) => [`history-${i}`, ts(i), `history ${i}`] as [string, string, string]);
    const make = (id: string, path: string, own: string | null, bornAtMs: number): void => {
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "live source\n");
      const rows = own ? [...history, [own, ts(20), own] as [string, string, string]] : history;
      const events = rows.map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
      sealSession(store, "claude-code", id, events);
      writeDistillate(store, { tool: "claude-code", sessionId: id, sourcePath: path, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1, bornAtMs });
    };
    const old = "aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa";
    const forkBeforeMove = "bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb";
    const forkAfterMove = "cccccccc-0000-4000-8000-cccccccccccc";
    const moved = "dddddddd-0000-4000-8000-dddddddddddd";
    make(old, join(shared, "old", "M.jsonl"), null, 10);
    make(forkBeforeMove, join(shared, "old", "F-before.jsonl"), "fork-before", 20);
    make(moved, join(shared, "new", "M.jsonl"), "moved-own", 30);
    make(forkAfterMove, join(shared, "new", "F-after.jsonl"), "fork-after", 40);
    const cycles: string[] = [];
    setForkLinkCycleObserver(() => cycles.push("cycle"));
    try {
      let result = backfillForkLinks(store, { apply: true });
      while (!result.done) result = backfillForkLinks(new CarafeStore(root), { apply: true });
    } finally { setForkLinkCycleObserver(null); }

    expect(findSession(store, old)!.copyOf).toBe(moved);
    expect(findSession(store, old)!.copyReason).toBe("moved");
    expect(findSession(store, moved)!.copyOf).toBeUndefined();
    expect(findSession(store, moved)!.forkOf).toBeUndefined();
    expect(findSession(store, forkBeforeMove)!.forkOf).toBe(moved);
    expect(findSession(store, forkAfterMove)!.forkOf).toBe(moved);
    expect(cycles).toEqual([]);
  });

  test("numeric birth ordering keeps fractional originals ahead of later whole times", () => {
    const store = new CarafeStore(root);
    const fractional = "zzzzzzzz-0000-4000-8000-zzzzzzzzzzzz";
    const whole = "aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa";
    const make = (id: string, path: string, bornAtMs: number): void => {
      const events = [["numeric-a", ts(0), "same"] as [string, string, string]].map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
      sealSession(store, "claude-code", id, events);
      writeDistillate(store, { tool: "claude-code", sessionId: id, sourcePath: path, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events[0]!.ts, eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1, bornAtMs });
    };
    make(fractional, "/gone/fractional.jsonl", 1780000000000.5);
    make(whole, "/gone/whole.jsonl", 1780000000001);
    const result = backfillForkLinks(store, { apply: true });
    expect(result.done).toBe(true);
    expect(findSession(store, whole)!.copyOf).toBe(fractional);
    expect(findSession(store, fractional)!.copyOf).toBeUndefined();
  });

  test("an appended fork does not read partners, while an appended copy becomes a fork", () => {
    const store = new CarafeStore(root);
    const parent = "10000000-0000-4000-8000-100000000000";
    const fork = "20000000-0000-4000-8000-200000000000";
    const copy = "30000000-0000-4000-8000-300000000000";
    const makeEvents = (id: string, own: string | null): CarafeEvent[] => {
      const rows = [["prefix-a", ts(0), "prefix a"], ["prefix-b", ts(1), "prefix b"], ...(own ? [[own, ts(10), own]] : [])] as Array<[string, string, string]>;
      return rows.map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
    };
    const put = (id: string, events: CarafeEvent[], path: string, bornAtMs: number): void => {
      sealSession(store, "claude-code", id, events);
      writeDistillate(store, { tool: "claude-code", sessionId: id, sourcePath: path, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1, bornAtMs });
    };
    const parentEvents = makeEvents(parent, null);
    put(parent, parentEvents, "/gone/parent.jsonl", 10);
    put(fork, makeEvents(fork, "fork-own"), "/gone/fork.jsonl", 20);
    put(copy, parentEvents, "/gone/copy.jsonl", 30);
    let result = backfillForkLinks(store, { apply: true });
    while (!result.done) result = backfillForkLinks(new CarafeStore(root), { apply: true });
    expect(findSession(store, fork)!.forkOf).toBe(parent);
    expect(findSession(store, copy)!.copyOf).toBe(parent);

    const grownFork = [...makeEvents(fork, "fork-own"), { ts: ts(11), tool: "claude-code", sessionId: fork, seq: 3, kind: "user", raw: raw("fork-more", fork, ts(11), "more fork work") } satisfies CarafeEvent];
    sealSession(store, "claude-code", fork, grownFork);
    writeDistillate(store, { ...findSession(store, fork)!, endTs: ts(11), eventCount: grownFork.length, rawBytes: 2 });
    const reads: string[] = [];
    setForkLinkReadObserver((id) => reads.push(id));
    try { reconcileForkLinks(store, [{ tool: "claude-code", id: fork }]); } finally { setForkLinkReadObserver(null); }
    expect(reads).toEqual([fork]);
    expect(findSession(store, fork)!.forkOf).toBe(parent);

    const grownCopy = [...parentEvents, { ts: ts(12), tool: "claude-code", sessionId: copy, seq: 2, kind: "user", raw: raw("copy-own", copy, ts(12), "copy became a fork") } satisfies CarafeEvent];
    sealSession(store, "claude-code", copy, grownCopy);
    writeDistillate(store, { ...findSession(store, copy)!, endTs: ts(12), eventCount: grownCopy.length, rawBytes: 2 });
    reconcileForkLinks(store, [{ tool: "claude-code", id: copy }]);
    expect(findSession(store, copy)!.copyOf).toBeUndefined();
    expect(findSession(store, copy)!.forkOf).toBe(parent);
  });

  test("a copy cycle cannot hide every member and latest can resolve a live copy", () => {
    const store = new CarafeStore(root);
    const ids = ["cycle-a", "cycle-b", "cycle-c"];
    for (const [index, id] of ids.entries()) writeDistillate(store, {
      tool: "claude-code", sessionId: id, sourcePath: join(ccRoot, `${id}.jsonl`), title: id, cwd: "/synthetic/forks", gitBranch: null,
      startTs: ts(index), endTs: ts(index), eventCount: 10, toolUseCount: 0, sidechain: false, rawBytes: 1, copyOf: ids[(index + 1) % ids.length], version: 1,
    });
    const rows = ids.map((id) => isNoise(findSession(store, id)!, store));
    expect(rows.some((hidden) => !hidden)).toBe(true);
    writeDistillate(store, { ...findSession(store, "cycle-a")!, copyOf: "cycle-b", sourcePath: join(ccRoot, "cycle-a.jsonl") });
    writeFileSync(join(ccRoot, "cycle-a.jsonl"), "live\n");
    expect(latestSession(store)?.sessionId).toBe("cycle-a");
  });

  test("a stale superseded redirect is cleared by re-import", async () => {
    writeFileSync(sourcePath(O), transcript(O, [["stale-a", ts(0), "ordinary session"]]));
    await runImport({ quiet: true, force: true, relations: "none" });
    const store = new CarafeStore(root);
    const d = findSession(store, O)!;
    writeDistillate(store, { ...d, supersededBy: "some-old-page" });
    await runImport({ quiet: true, force: true, relations: "none" });
    expect(findSession(store, O)!.sessionId).toBe(O);
    expect((JSON.parse(await Bun.file(join(root, "distillate", "claude-code", `${O}.json`)).text()) as SessionDistillate).supersededBy).toBeUndefined();
  });

  test("unbounded indexing holds only one event chunk at once", () => {
    const store = new CarafeStore(root);
    const eventAt = (index: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, index)).toISOString();
    for (let session = 0; session < 200; session++) {
      const id = `bulk-${String(session).padStart(3, "0")}`;
      const rows = Array.from({ length: 500 }, (_, index) => [`${id}-event-${index}`, eventAt(index), `event ${index}`] as [string, string, string]);
      putSyntheticSession(store, id, rows, `/gone/${id}.jsonl`, session + 1);
    }
    let peak = 0;
    setForkBackfillEventsObserver((held) => { peak = Math.max(peak, held); });
    try {
      expect(backfillForkLinks(store, { apply: true }).done).toBe(true);
    } finally { setForkBackfillEventsObserver(null); }
    expect(peak).toBeLessThanOrEqual(32 * 500);
    expect(peak).toBeLessThan(200 * 500);
  });

  test("a session that changes after its chunk was indexed is re-indexed, and the backfill finishes", () => {
    const store = new CarafeStore(root);
    const eventAt = (index: number) => new Date(Date.UTC(2026, 10, 1, 10, 0, index)).toISOString();
    const rowsOf = (id: string, n: number) => Array.from({ length: n }, (_, index) => [`${id}-event-${index}`, eventAt(index), `event ${index}`] as [string, string, string]);
    for (let session = 0; session < 40; session++) {
      const id = `live-${String(session).padStart(3, "0")}`;
      putSyntheticSession(store, id, rowsOf(id, 5), `/gone/${id}.jsonl`, session + 1);
    }
    // A watcher tick indexes the first chunk only.
    expect(backfillForkLinks(store, { apply: true, limit: 10 }).done).toBe(false);
    // A live session from that chunk grows, and a new session sorts before every indexed one.
    putSyntheticSession(store, "live-000", rowsOf("live-000", 9), "/gone/live-000.jsonl", 1);
    putSyntheticSession(store, "aaa-new", rowsOf("aaa-new", 3), "/gone/aaa-new.jsonl", 100);
    let done = false;
    for (let tick = 0; tick < 20 && !done; tick++) done = backfillForkLinks(store, { apply: true, limit: 10 }).done;
    expect(done).toBe(true);
  });

  test("chunked links preserve the full fork, rewind, moved, and deleted-source result", () => {
    const store = new CarafeStore(root);
    const movedOldPath = join(ccRoot, "projects", "moved", "old", "work.jsonl");
    const movedNewPath = join(ccRoot, "projects", "moved", "new", "work.jsonl");
    const deletedPath = join(ccRoot, "projects", "deleted", "source.jsonl");
    mkdirSync(dirname(movedOldPath), { recursive: true }); mkdirSync(dirname(movedNewPath), { recursive: true }); mkdirSync(dirname(deletedPath), { recursive: true });
    writeFileSync(movedOldPath, "old"); writeFileSync(movedNewPath, "new"); writeFileSync(deletedPath, "deleted");
    const history = [["history-a", ts(0), "history a"], ["history-b", ts(1), "history b"]] as Array<[string, string, string]>;
    const movedHistory = [["moved-a", ts(0), "moved a"], ["moved-b", ts(1), "moved b"]] as Array<[string, string, string]>;
    const deletedHistory = [["deleted-a", ts(0), "deleted a"], ["deleted-b", ts(1), "deleted b"]] as Array<[string, string, string]>;
    putSyntheticSession(store, "base", [...history, ["history-c", ts(2), "tail"]], "/gone/base.jsonl", 10);
    putSyntheticSession(store, "fork", [...history, ["fork-own", ts(10), "fork work"]], "/gone/fork.jsonl", 20);
    putSyntheticSession(store, "rewind", [["history-a", ts(0), "history a"], ["rewind-own", ts(10), "rewound work"]], "/gone/rewind.jsonl", 30);
    putSyntheticSession(store, "moved-old", movedHistory, movedOldPath, 40);
    putSyntheticSession(store, "moved-new", movedHistory, movedNewPath, 50);
    putSyntheticSession(store, "deleted-source", deletedHistory, deletedPath, 60);
    putSyntheticSession(store, "deleted-copy", deletedHistory, "/gone/deleted-copy.jsonl", 70);
    unlinkSync(movedOldPath); unlinkSync(deletedPath);

    expect(backfillForkLinks(store, { apply: true }).done).toBe(true);
    const ids = ["base", "fork", "rewind", "moved-old", "moved-new", "deleted-source", "deleted-copy"];
    // This is the complete reference result produced by the pre-chunked
    // algorithm for the same sealed envelopes.
    expect(linkFields(store, ids)).toEqual([
      { id: "base", copyOf: undefined, copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
      { id: "fork", copyOf: undefined, copyReason: undefined, forkOf: "base", forkAtTs: ts(10) },
      { id: "rewind", copyOf: undefined, copyReason: undefined, forkOf: "base", forkAtTs: ts(10) },
      { id: "moved-old", copyOf: "moved-new", copyReason: "moved", forkOf: undefined, forkAtTs: undefined },
      { id: "moved-new", copyOf: undefined, copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
      { id: "deleted-source", copyOf: undefined, copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
      { id: "deleted-copy", copyOf: "deleted-source", copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
    ]);
  });

  test("a crash after an index chunk resumes with the same links", () => {
    const store = new CarafeStore(root);
    const history = [["resume-a", ts(0), "history a"], ["resume-b", ts(1), "history b"]] as Array<[string, string, string]>;
    putSyntheticSession(store, "base", [...history, ["resume-c", ts(2), "tail"]], "/gone/base.jsonl", 1);
    putSyntheticSession(store, "copy", [...history, ["resume-c", ts(2), "tail"]], "/gone/copy.jsonl", 2);
    putSyntheticSession(store, "fork", [...history, ["resume-own", ts(10), "own work"]], "/gone/fork.jsonl", 3);
    const ids = ["base", "copy", "fork"];
    for (let index = 0; index < 37; index++) {
      const id = `resume-filler-${String(index).padStart(2, "0")}`;
      ids.push(id);
      putSyntheticSession(store, id, [[`${id}-only`, ts(0), "独立"]], `/gone/${id}.jsonl`, 10 + index);
    }
    let chunks = 0;
    setForkBackfillChunkObserver(() => { if (++chunks === 1) throw new Error("synthetic interruption"); });
    try { expect(() => backfillForkLinks(store, { apply: true })).toThrow("synthetic interruption"); }
    finally { setForkBackfillChunkObserver(null); }
    let result = backfillForkLinks(new CarafeStore(root), { apply: true });
    while (!result.done) result = backfillForkLinks(new CarafeStore(root), { apply: true });
    expect(linkFields(store, ids.slice(0, 3))).toEqual([
      { id: "base", copyOf: undefined, copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
      { id: "copy", copyOf: "base", copyReason: undefined, forkOf: undefined, forkAtTs: undefined },
      { id: "fork", copyOf: undefined, copyReason: undefined, forkOf: "base", forkAtTs: ts(10) },
    ]);
  });

  test("bounded backfill is order- and restart-independent", () => {
    const ids = ["base", "copy", "fork", "moved-old", "moved-new"];
    const rows: Record<string, Array<[string, string, string]>> = {
      base: [["line-a", ts(0), "old"], ["line-b", ts(1), "history"], ["line-c", ts(2), "tail"]],
      copy: [["line-a", ts(0), "old"], ["line-b", ts(1), "history"], ["line-c", ts(2), "tail"]],
      fork: [["line-a", ts(0), "old"], ["line-b", ts(1), "history"], ["line-own", ts(10), "new work"]],
      "moved-old": [["move-a", ts(0), "old"], ["move-b", ts(1), "history"]],
      "moved-new": [["move-a", ts(0), "old"], ["move-b", ts(1), "history"]],
    };
    const runVariant = (name: string, limit?: number): Record<string, unknown> => {
      const variantRoot = join(root, name); const variant = new CarafeStore(variantRoot);
      for (const id of [...ids].reverse()) {
        const events = rows[id]!.map(([uuid, at, text], seq) => ({ ts: at, tool: "claude-code", sessionId: id, seq, kind: "user", raw: raw(uuid, id, at, text) } satisfies CarafeEvent));
        sealSession(variant, "claude-code", id, events);
        writeDistillate(variant, { tool: "claude-code", sessionId: id, sourcePath: id.startsWith("moved") ? `/gone/${id}/same.jsonl` : `/gone/${id}.jsonl`, title: id, cwd: "/synthetic/forks", gitBranch: null, startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 1, bornAtMs: ids.indexOf(id) + 1, version: 1 });
      }
      let result = backfillForkLinks(variant, limit === undefined ? {} : { limit });
      while (!result.done) result = backfillForkLinks(new CarafeStore(variantRoot), limit === undefined ? {} : { limit });
      const out: Record<string, unknown> = {};
      for (const id of ids) { const d = findSession(new CarafeStore(variantRoot), id)!; out[id] = { copyOf: d.copyOf, copyReason: d.copyReason, forkOf: d.forkOf, forkAtTs: d.forkAtTs }; }
      return out;
    };
    const full = runVariant("full");
    expect(runVariant("limit-one", 1)).toEqual(full);
    expect(runVariant("limit-three", 3)).toEqual(full);
  });
});
