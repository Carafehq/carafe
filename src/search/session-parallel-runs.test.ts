import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { SessionDistillate } from "../format/distillate";
import { writeDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";
import { sealSession } from "../format/sessions";
import { CarafeStore } from "../format/store";
import { extractPieces } from "../handoff/pieces";
import { toolRuns } from "../keymoments/signals";
import { failedCommandRuns } from "../reflex/reflex";
import { SESSION_INDEX_SCHEMA_VERSION, SessionIndex, buildSessionIndex, sessionIndexFreshness, sessionIndexPath } from "./session-index";

// A Claude Code assistant record with several tool_use blocks (parallel tool
// calls) is ONE trace event, so every call in it is a run with the same seq.
// Before schema 9 `runs.seq` was the primary key: the second insert threw, the
// rebuild transaction rolled back, and the session had no index at all.

let root = "";
let oldHome: string | undefined;
const sessionId = "parallel-runs-fixture";
const cwd = "/tmp/parallel-project";

function cc(seq: number, kind: string, raw: unknown): CarafeEvent {
  return { ts: `2026-02-01T00:${String(seq).padStart(2, "0")}:00Z`, tool: "claude-code", sessionId, seq, kind, raw };
}

const FAILING = "bun test src/queue/worker.test.ts";
const PASSING = "bunx tsc --noEmit";

function sameFamilyFailuresSession(): CarafeEvent[] {
  return [
    cc(0, "user", { type: "user", message: { role: "user", content: "Run both test files." } }),
    cc(1, "assistant", { type: "assistant", message: { role: "assistant", content: [
      { type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "bun test a.test.ts" } },
      { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "bun test b.test.ts" } },
    ] } }),
    cc(2, "user", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "Exit code 1\\nFAIL a.test.ts" }] } }),
    cc(3, "user", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "Exit code 1\\nFAIL b.test.ts" }] } }),
  ];
}

function parallelTurnSession(): CarafeEvent[] {
  return [
    cc(0, "user", { type: "user", message: { role: "user", content: "Run the queue worker tests and the typecheck." } }),
    cc(1, "assistant", { type: "assistant", message: { role: "assistant", content: [
      { type: "text", text: "Running both checks in parallel." },
      { type: "tool_use", id: "toolu_a", name: "Bash", input: { command: FAILING } },
      { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: PASSING } },
    ] } }),
    cc(2, "user", { type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_a", is_error: true, content: "Exit code 1\nFAIL src/queue/worker.test.ts — expected 2 retries, got 3" },
    ] } }),
    cc(3, "user", { type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_b", content: "tsc: no errors" },
    ] } }),
    cc(4, "assistant", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The retry test fails and the typecheck is clean; fixing the retry count." }] } }),
    cc(5, "user", { type: "user", message: { role: "user", content: "Good, fix it." } }),
  ];
}

function distillate(events: CarafeEvent[]): SessionDistillate {
  return {
    tool: "claude-code", sessionId, sourcePath: "fixture.jsonl", title: "parallel tool calls", cwd, gitBranch: "main",
    startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length, toolUseCount: 2, sidechain: false, rawBytes: 1, version: 1,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-parallel-runs-"));
  oldHome = process.env.CARAFE_HOME;
  process.env.CARAFE_HOME = root;
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome;
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("parallel tool calls in one assistant turn", () => {
  test("toolRuns yields one run per call, all sharing the turn's seq", () => {
    const events = parallelTurnSession();
    const runs = toolRuns(events, extractPieces(events, {}, {})).filter((run) => run.command);
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.toolSeq)).toEqual([1, 1]);
    expect(runs.map((run) => run.resultSeq)).toEqual([2, 3]);
    expect(runs.map((run) => run.command)).toEqual([FAILING, PASSING]);
    expect(runs.map((run) => run.failed)).toEqual([true, false]);
  });

  test("pairs reverse-order Claude results by tool_use_id", () => {
    const events = parallelTurnSession().map((event) => {
      if (event.seq === 2) return { ...event, raw: { ...(event.raw as any), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b", content: "tsc: no errors" }] } } };
      if (event.seq === 3) return { ...event, raw: { ...(event.raw as any), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", is_error: true, content: "Exit code 1\\nFAIL src/queue/worker.test.ts" }] } } };
      return event;
    });
    const runs = toolRuns(events, extractPieces(events, {}, {})).filter((run) => run.command);
    expect(runs.map((run) => run.command)).toEqual([FAILING, PASSING]);
    expect(runs.map((run) => run.resultSeq)).toEqual([3, 2]);
    expect(runs.map((run) => run.failed)).toEqual([true, false]);
  });

  test("a missing parallel result does not shift a later identified result", () => {
    const events = parallelTurnSession().filter((event) => event.seq !== 2).concat([
      cc(6, "assistant", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_c", name: "Bash", input: { command: "bun test later.test.ts" } }] } }),
      cc(7, "user", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c", content: "Exit code 1\\nFAIL later.test.ts" }] } }),
    ]);
    const runs = toolRuns(events, extractPieces(events, {}, {})).filter((run) => run.command);
    expect(runs.map((run) => [run.command, run.resultSeq])).toEqual([[PASSING, 3], ["bun test later.test.ts", 7]]);
  });

  test("the index keeps both runs and answers --failed with the failing one", () => {
    const events = parallelTurnSession();
    const store = new CarafeStore(root);
    const d = distillate(events);
    sealSession(store, d.tool, d.sessionId, events);
    writeDistillate(store, d);

    const built = buildSessionIndex(store, d, events, { force: true });
    expect(built.rebuilt).toBe(true);
    expect(built.counts.runs).toBe(2);

    const db = new Database(sessionIndexPath(store, d), { readonly: true });
    try {
      const rows = db.query(`SELECT command, ok FROM runs WHERE seq = 1 ORDER BY rowid`).all() as Array<{ command: string; ok: number }>;
      expect(rows).toEqual([{ command: FAILING, ok: 0 }, { command: PASSING, ok: 1 }]);
      expect(db.query(`SELECT count(*) AS n FROM runs`).get()).toEqual({ n: 2 });
    } finally { db.close(); }

    const index = new SessionIndex(store, d);
    try {
      const failed = index.ask({ failed: true }).filter((row) => row.type === "run");
      expect(failed.map((row) => row.command)).toEqual([FAILING]);
      expect(failed[0]!.ok).toBe(0);
      expect(failed[0]!.excerpt).toContain("FAIL src/queue/worker.test.ts");
      expect(index.ask({ command: "bun test" }).filter((row) => row.type === "run")).toHaveLength(1);
      expect(sessionIndexFreshness(store, d)).toBe("fresh");
    } finally { index.close(); }
  });

  test("rowid breaks same-seq run ties for ask and the reflex command lookup", () => {
    const events = sameFamilyFailuresSession();
    const store = new CarafeStore(root);
    const d = distillate(events);
    sealSession(store, d.tool, d.sessionId, events);
    writeDistillate(store, d);
    buildSessionIndex(store, d, events, { force: true });
    const index = new SessionIndex(store, d);
    try {
      expect(index.ask({ failed: true, limit: 10 }).filter((row) => row.type === "run").map((row) => [row.seq, row.command])).toEqual([
        [1, "bun test a.test.ts"], [1, "bun test b.test.ts"],
      ]);
      expect(index.ask({ command: "bun test", limit: 10 }).filter((row) => row.type === "run").map((row) => row.command)).toEqual(["bun test a.test.ts", "bun test b.test.ts"]);
    } finally { index.close(); }
    const db = new Database(sessionIndexPath(store, d), { readonly: true });
    try { expect(failedCommandRuns(db, "bun test").map((row) => [row.seq, row.command])).toEqual([[1, "bun test a.test.ts"], [1, "bun test b.test.ts"]]); }
    finally { db.close(); }
  });

  test("an index built by schema 8 (runs keyed by seq) reads as stale and is rebuilt in the new shape", () => {
    const events = parallelTurnSession();
    const store = new CarafeStore(root);
    const d = distillate(events);
    sealSession(store, d.tool, d.sessionId, events);
    writeDistillate(store, d);

    const path = sessionIndexPath(store, d);
    mkdirSync(dirname(path), { recursive: true });
    const legacy = new Database(path, { create: true });
    legacy.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    legacy.run(`CREATE VIRTUAL TABLE docs USING fts5(startSeq UNINDEXED, endSeq UNINDEXED, firstLine, body, tokenize = 'porter unicode61')`);
    legacy.run(`CREATE TABLE runs (
      seq INTEGER PRIMARY KEY, block_idx INTEGER NOT NULL, chapter_idx INTEGER NOT NULL,
      family TEXT NOT NULL, command TEXT NOT NULL, ok INTEGER NOT NULL, excerpt TEXT NOT NULL
    )`);
    legacy.run(`INSERT INTO runs VALUES (1, 0, 0, 'bun test', 'bun test old.test.ts', 0, 'old row')`);
    legacy.run(`INSERT INTO meta (key, value) VALUES ('eventCount', ?), ('endTs', ?), ('builtWith', '8')`, [String(d.eventCount), d.endTs!]);
    legacy.close();
    expect(SESSION_INDEX_SCHEMA_VERSION).not.toBe("8");
    expect(sessionIndexFreshness(store, d)).toBe("stale");

    const beforeOpen = statSync(path).mtimeMs;
    const index = new SessionIndex(store, d);
    try {
      expect(statSync(path).mtimeMs).toBe(beforeOpen);
      const beforeBuild = new Database(path, { readonly: true });
      expect((beforeBuild.query(`PRAGMA index_list(runs)`).all() as Array<{ name: string }>).map((row) => row.name)).not.toContain("runs_seq");
      beforeBuild.close();
      expect(() => index.reindex({ failAfterInserts: 1 })).toThrow("injected index build failure");
      const failedDb = new Database(path, { readonly: true });
      expect(failedDb.query(`SELECT value FROM meta WHERE key = 'builtWith'`).get()).toEqual({ value: "8" });
      expect(failedDb.query(`SELECT command FROM runs ORDER BY rowid`).all()).toEqual([{ command: "bun test old.test.ts" }]);
      failedDb.close();
      const result = index.reindex();
      expect(result.rebuilt).toBe(true);
      expect(result.counts.runs).toBe(2);
    } finally { index.close(); }

    const db = new Database(path, { readonly: true });
    try {
      const seq = (db.query(`PRAGMA table_info(runs)`).all() as Array<{ name: string; pk: number }>).find((column) => column.name === "seq")!;
      expect(seq.pk).toBe(0);
      const indexes = (db.query(`PRAGMA index_list(runs)`).all() as Array<{ name: string }>).map((row) => row.name);
      expect(indexes).toContain("runs_seq");
      expect(db.query(`SELECT value FROM meta WHERE key = 'builtWith'`).get()).toEqual({ value: SESSION_INDEX_SCHEMA_VERSION });
    } finally { db.close(); }
    expect(sessionIndexFreshness(store, d)).toBe("fresh");
  });
});
