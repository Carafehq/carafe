import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "os";
import { join } from "path";
import type { SessionDistillate } from "../format/distillate";
import { writeDistillate } from "../format/distillate";
import { CarafeStore } from "../format/store";
import type { CarafeEvent } from "../format/events";
import { sealSession } from "../format/sessions";
import { SearchIndex } from "./index";
import { runSearch } from "../cli/search";
import { newHeartbeat, writeHeartbeat } from "../cli/watch-heartbeat";
import { listSessions } from "../query/sessions";

let root = "";
let oldHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-fresh-search-"));
  oldHome = process.env.CARAFE_HOME;
  process.env.CARAFE_HOME = root;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome;
  rmSync(root, { recursive: true, force: true });
});

const distillate = (sessionId: string): SessionDistillate => ({
  tool: "codex", sessionId, sourcePath: "fixture.jsonl", title: "fresh store fixture",
  cwd: "/tmp/project", gitBranch: "main", startTs: "2026-01-01T00:00:00Z", endTs: "2026-01-01T00:05:00Z",
  eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1,
});

test("opening an index skips ordinary distillates when refreshing superseded pages", () => {
  const store = new CarafeStore();
  mkdirSync(join(root, "distillate", "codex"), { recursive: true });
  writeFileSync(join(root, "distillate", "codex", "ordinary-session.json"), "not json");
  const reads: string[] = [];
  let index: SearchIndex | undefined;
  expect(() => { index = new SearchIndex(store, { onSupersededDistillateRead: (path) => reads.push(path) }); }).not.toThrow();
  expect(reads).toEqual([]);
  index?.close();
});

test("reopening an index with the same superseded set performs no write", () => {
  const store = new CarafeStore();
  const first = new SearchIndex(store);
  first.close();

  const observer = new Database(join(root, "state", "search.db"));
  const before = (observer.query(`PRAGMA data_version`).get() as { data_version: number }).data_version;
  const second = new SearchIndex(store);
  const after = (observer.query(`PRAGMA data_version`).get() as { data_version: number }).data_version;
  expect(after).toBe(before);
  second.close();
  observer.close();
});

test("search still works when a superseded refresh meets a write lock", () => {
  const store = new CarafeStore();
  const d = distillate("search-locked");
  sealSession(store, d.tool, d.sessionId, [{ ts: d.endTs!, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: "fresh store" } } }]);
  writeDistillate(store, d);
  const first = new SearchIndex(store);
  first.reindex();
  first.close();

  writeDistillate(store, { ...distillate("11111111-1111-1111-1111-111111111111_turn-2"), supersededBy: d.sessionId });
  const lock = new Database(join(root, "state", "search.db"));
  lock.run(`BEGIN IMMEDIATE`);
  try {
    const index = new SearchIndex(store);
    expect(index.search("fresh store").map((hit) => hit.sessionId)).toContain(d.sessionId);
    index.close();
  } finally {
    lock.run(`ROLLBACK`);
    lock.close();
  }
});

test("first search after visibility upgrade works while a writer holds the lock", () => {
  const store = new CarafeStore();
  const d = { ...distillate("visibility-locked"), title: "visibility upgrade token" };
  sealSession(store, d.tool, d.sessionId, [{ ts: d.endTs!, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { message: { role: "user", content: "visibility upgrade token" } } }]);
  writeDistillate(store, d);
  const first = new SearchIndex(store); first.reindex(); first.close();
  const schema = new Database(join(root, "state", "search.db"));
  schema.run("DROP TABLE visibility");
  schema.run("BEGIN IMMEDIATE");
  try {
    expect(() => {
      const index = new SearchIndex(store);
      expect(index.search("visibility upgrade token").map((hit) => hit.sessionId)).toContain(d.sessionId);
      index.close();
    }).not.toThrow();
  } finally { schema.run("ROLLBACK"); schema.close(); }
});

test("a visibility-only change does not reread the session body", () => {
  const store = new CarafeStore();
  const d = distillate("visibility-only");
  sealSession(store, d.tool, d.sessionId, [{ ts: d.endTs!, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { message: { role: "user", content: "body remains indexed" } } }]);
  writeDistillate(store, d);
  const first = new SearchIndex(store); first.reindex(); first.close();
  writeDistillate(store, { ...d, internal: true });
  const bodyReads: string[] = [];
  const index = new SearchIndex(store, { onBodyRead: (id) => bodyReads.push(id) });
  index.reindex();
  expect(bodyReads).toEqual([]);
  expect(index.search("body remains indexed")).toEqual([]);
  index.close();
});

/** Replays the pre-fix reindex accounting on this synthetic fixture. It is
 * intentionally test-only: the production implementation must not retain
 * this per-session FTS ownership scan. */
function legacyReindexForBenchmark(store: CarafeStore, path: string, maxSessions: number): { indexed: number; remaining: number; elapsed: number } {
  const db = new Database(path);
  const started = performance.now();
  const sessions = listSessions(store);
  const known = new Map<string, string>();
  const docRowids = new Map<string, number>();
  for (const row of db.query(`SELECT m.sessionId, m.indexedEndTs, x.docRowid FROM meta m LEFT JOIN doc_rowids x ON x.sessionId = m.sessionId`).all() as Array<{ sessionId: string; indexedEndTs?: string | null; docRowid?: number | null }>) {
    known.set(row.sessionId, row.indexedEndTs ?? "");
    if (row.docRowid != null) docRowids.set(row.sessionId, Number(row.docRowid));
  }
  const verifyRowid = db.query(`SELECT sessionId FROM docs WHERE rowid = ?`);
  const pending = sessions.filter((d) => {
    const stamp = d.endTs ?? d.startTs ?? "";
    const prior = known.get(d.sessionId);
    const rowid = docRowids.get(d.sessionId);
    const owner = rowid == null ? null : (verifyRowid.get(rowid) as { sessionId: string } | null);
    return !prior || prior !== stamp || owner?.sessionId !== d.sessionId;
  }).sort((a, b) => (b.endTs ?? b.startTs ?? "").localeCompare(a.endTs ?? a.startTs ?? ""));
  const selected = pending.slice(0, maxSessions);
  const deleteByRowid = db.query(`DELETE FROM docs WHERE rowid = ?`);
  const deleteBySession = db.query(`DELETE FROM docs WHERE sessionId = ?`);
  const insertDoc = db.query(`INSERT INTO docs (sessionId, title, body) VALUES (?, ?, ?)`);
  const upMeta = db.query(`INSERT OR REPLACE INTO meta (sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs) VALUES (?,?,?,?,?,?,?,?,?)`);
  const upRowid = db.query(`INSERT OR REPLACE INTO doc_rowids (sessionId, docRowid) VALUES (?, ?)`);
  const tx = db.transaction((batch: SessionDistillate[]) => {
    for (const d of batch) {
      const stamp = d.endTs ?? d.startTs ?? "";
      const oldRowid = docRowids.get(d.sessionId);
      const owner = oldRowid == null ? null : (verifyRowid.get(oldRowid) as { sessionId: string } | null);
      if (owner?.sessionId === d.sessionId) deleteByRowid.run(oldRowid!);
      else deleteBySession.run(d.sessionId);
      const inserted = insertDoc.run(d.sessionId, d.title ?? "", d.title ?? "");
      const rowid = Number(inserted.lastInsertRowid);
      upMeta.run(d.sessionId, d.tool, d.title ?? d.firstUserLine ?? null, d.cwd ?? null, d.gitBranch ?? null, d.endTs ?? null, d.eventCount, d.sidechain ? 1 : 0, stamp);
      upRowid.run(d.sessionId, rowid);
    }
  });
  tx(selected);

  // This is the old `return { remaining: this.pendingCount() }` call.
  const remainingSessions = listSessions(store);
  const remainingKnown = new Map<string, { stamp: string; docRowid: number | null }>();
  for (const row of db.query(`SELECT m.sessionId, m.indexedEndTs, r.docRowid FROM meta m LEFT JOIN doc_rowids r ON r.sessionId = m.sessionId`).all() as Array<{ sessionId: string; indexedEndTs?: string | null; docRowid?: number | null }>) {
    remainingKnown.set(row.sessionId, { stamp: row.indexedEndTs ?? "", docRowid: row.docRowid == null ? null : Number(row.docRowid) });
  }
  const remainingOwner = db.query(`SELECT sessionId FROM docs WHERE rowid = ?`);
  const remaining = remainingSessions.filter((d) => {
    const stamp = d.endTs ?? d.startTs ?? "";
    const prior = remainingKnown.get(d.sessionId);
    const owner = prior?.docRowid == null ? null : (remainingOwner.get(prior.docRowid) as { sessionId: string } | null);
    return !prior || prior.stamp !== stamp || owner?.sessionId !== d.sessionId;
  }).length;
  const elapsed = performance.now() - started;
  db.close();
  return { indexed: selected.length, remaining, elapsed };
}

function legacyPendingCountForBenchmark(store: CarafeStore, path: string): { count: number; elapsed: number } {
  const started = performance.now();
  const db = new Database(path, { readonly: true });
  const sessions = listSessions(store);
  const known = new Map<string, { stamp: string; docRowid: number | null }>();
  for (const row of db.query(`SELECT m.sessionId, m.indexedEndTs, r.docRowid FROM meta m LEFT JOIN doc_rowids r ON r.sessionId = m.sessionId`).all() as Array<{ sessionId: string; indexedEndTs?: string | null; docRowid?: number | null }>) {
    known.set(row.sessionId, { stamp: row.indexedEndTs ?? "", docRowid: row.docRowid == null ? null : Number(row.docRowid) });
  }
  const owner = db.query(`SELECT sessionId FROM docs WHERE rowid = ?`);
  const count = sessions.filter((d) => {
    const stamp = d.endTs ?? d.startTs ?? "";
    const prior = known.get(d.sessionId);
    const rowOwner = prior?.docRowid == null ? null : (owner.get(prior.docRowid) as { sessionId: string } | null);
    return !prior || prior.stamp !== stamp || rowOwner?.sessionId !== d.sessionId;
  }).length;
  db.close();
  return { count, elapsed: performance.now() - started };
}

// A brand-new user: `carafe import` writes every distillate, THEN the first `carafe search`
// creates the database. The database is newer than the distillates, so a date comparison
// alone called the empty index current and search found nothing.
test("an empty index is stale even when the database is newer than every distillate", () => {
  const store = new CarafeStore();
  writeDistillate(store, distillate("s1"));
  // Make the distillate tree unmistakably OLDER than the database created next.
  const old = new Date(Date.now() - 60_000);
  for (const dir of [join(root, "distillate"), join(root, "distillate", "codex")]) utimesSync(dir, old, old);

  const idx = new SearchIndex(store);
  expect(idx.isStale()).toBe(true);
  const r = idx.reindex();
  expect(r.indexed).toBe(1);
  expect(idx.search("fresh store", {}).length).toBe(1);
  idx.close();

  // Reopened with rows and nothing newer on disk, it is current.
  const again = new SearchIndex(store);
  expect(again.isStale()).toBe(false);
  again.close();
});

test("a new distillate inside a per-tool folder makes the index stale", () => {
  const store = new CarafeStore();
  writeDistillate(store, distillate("s1"));
  const idx = new SearchIndex(store);
  idx.reindex();
  idx.close();
  const future = new Date(Date.now() + 60_000);
  writeDistillate(store, distillate("s2"));
  utimesSync(join(root, "distillate", "codex"), future, future);
  const again = new SearchIndex(store);
  expect(again.isStale()).toBe(true);
  again.close();
});

test("migrates legacy FTS rows to doc_rowids and preserves the nine-column meta shape", () => {
  const store = new CarafeStore();
  const d = distillate("legacy-rowid");
  writeDistillate(store, d);
  const path = join(root, "state", "search.db");
  const legacy = new Database(path, { create: true });
  legacy.run(`CREATE TABLE meta (sessionId TEXT PRIMARY KEY, tool TEXT, title TEXT, cwd TEXT, branch TEXT, endTs TEXT, events INTEGER, sidechain INTEGER, indexedEndTs TEXT)`);
  legacy.run(`CREATE VIRTUAL TABLE docs USING fts5(sessionId UNINDEXED, title, body, tokenize = 'porter unicode61')`);
  legacy.run(`INSERT INTO meta VALUES ('legacy-rowid', 'codex', 'legacy', '/tmp/project', 'main', ?, 1, 0, ?)`, [d.endTs, d.endTs]);
  legacy.run(`INSERT INTO docs (sessionId, title, body) VALUES ('legacy-rowid', 'legacy', 'old body one')`);
  legacy.run(`INSERT INTO docs (sessionId, title, body) VALUES ('legacy-rowid', 'legacy', 'stale duplicate')`);
  legacy.close();

  const first = new SearchIndex(store);
  const migrated = new Database(path, { readonly: true });
  expect((migrated.query(`PRAGMA table_info(meta)`).all() as Array<{ name: string }>).map((column) => column.name)).toEqual(["sessionId", "tool", "title", "cwd", "branch", "endTs", "events", "sidechain", "indexedEndTs"]);
  expect((migrated.query(`PRAGMA table_info(doc_rowids)`).all() as Array<{ name: string }>).map((column) => column.name)).toEqual(["sessionId", "docRowid"]);
  expect(migrated.query(`SELECT count(*) AS n FROM docs WHERE sessionId = 'legacy-rowid'`).get()).toEqual({ n: 1 });
  expect((migrated.query(`SELECT docRowid FROM doc_rowids WHERE sessionId = 'legacy-rowid'`).get() as { docRowid: number }).docRowid).toBeGreaterThan(0);
  migrated.close(); first.close();

  const second = new SearchIndex(store);
  const reopened = new Database(path, { readonly: true });
  expect(reopened.query(`SELECT count(*) AS n FROM docs WHERE sessionId = 'legacy-rowid'`).get()).toEqual({ n: 1 });
  reopened.close(); second.close();
});

test("old nine-value metadata writes and old session-key replacement remain safe after migration", () => {
  const store = new CarafeStore();
  const d = distillate("old-writer");
  sealSession(store, d.tool, d.sessionId, [{ ts: d.endTs!, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: "old body" } } }]);
  writeDistillate(store, d);
  const index = new SearchIndex(store);
  index.reindex();
  const db = new Database(index.path);
  // This is the exact old INSERT OR REPLACE shape.
  db.query(`INSERT OR REPLACE INTO meta VALUES (?,?,?,?,?,?,?,?,?)`).run("old-writer", "codex", "old", "/tmp/project", "main", d.endTs, 1, 0, d.endTs);
  db.query(`DELETE FROM docs WHERE sessionId = ?`).run("old-writer");
  db.query(`INSERT INTO docs (sessionId, title, body) VALUES (?,?,?)`).run("old-writer", "old", "stale body");
  db.close();
  const changed = { ...d, endTs: "2026-01-02T00:05:00Z" };
  writeDistillate(store, changed);
  expect(index.reindex().indexed).toBe(1);
  expect(index.search("old body").length).toBe(1);
  index.close();
});

test("counts a session-key fallback when metadata has no rowid mapping", () => {
  const store = new CarafeStore();
  const d = distillate("missing-rowid");
  sealSession(store, d.tool, d.sessionId, [{ ts: d.endTs!, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: "old body" } } }]);
  writeDistillate(store, d);
  let sessionKeyDeletes = 0;
  const index = new SearchIndex(store, { onSessionKeyDelete: () => { sessionKeyDeletes++; } });
  index.reindex();
  const db = new Database(index.path);
  db.query(`DELETE FROM doc_rowids WHERE sessionId = ?`).run(d.sessionId);
  db.close();
  const changed = { ...d, endTs: "2026-01-02T00:05:00Z" };
  writeDistillate(store, changed);
  expect(index.reindex()).toMatchObject({ indexed: 1, fallbackDeletes: 1 });
  expect(sessionKeyDeletes).toBe(1);
  index.close();
});

test("one changed large session refreshes without a table-wide delete scan", () => {
  const store = new CarafeStore();
  const body = "parallel tool calls large body ".repeat(500);
  const total = 2_000;
  const make = (id: string, stamp: string): { d: SessionDistillate; events: CarafeEvent[] } => {
    const events: CarafeEvent[] = [{ ts: stamp, tool: "codex", sessionId: id, seq: 0, kind: "user", raw: { payload: { message: body } } }];
    const d: SessionDistillate = { ...distillate(id), startTs: stamp, endTs: stamp, eventCount: 1 };
    sealSession(store, d.tool, id, events); writeDistillate(store, d);
    return { d, events };
  };
  for (let i = 0; i < total; i++) make(`large-${String(i).padStart(4, "0")}`, `2026-01-01T00:${String(i % 60).padStart(2, "0")}:00Z`);
  const index = new SearchIndex(store);
  const freshStart = performance.now();
  expect(index.reindex({ force: true }).indexed).toBe(total);
  const freshMs = performance.now() - freshStart;
  const changed = make("large-0001", "2026-01-02T00:00:00Z");
  const changedStart = performance.now();
  expect(index.reindex().indexed).toBe(1);
  const changedMs = performance.now() - changedStart;
  expect(changedMs).toBeLessThan(Math.max(1000, freshMs / 2));
  const inspect = new Database(index.path, { readonly: true });
  const row = inspect.query(`SELECT docRowid FROM doc_rowids WHERE sessionId = ?`).get(changed.d.sessionId) as { docRowid: number };
  expect(row.docRowid).toBeGreaterThan(0);
  inspect.close();
  console.log(`search index ${total} large sessions: fresh ${freshMs.toFixed(1)}ms, one changed ${changedMs.toFixed(1)}ms`);
  index.close();
});

test("pendingCount stays metadata-only on a 5,000-session index", () => {
  const store = new CarafeStore();
  const total = 5_000;
  for (let i = 0; i < total; i++) {
    const stamp = `2026-04-${String(1 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`;
    writeDistillate(store, { ...distillate(`pending-large-${i}`), startTs: stamp, endTs: stamp });
  }

  const index = new SearchIndex(store);
  const db = new Database(index.path);
  const body = "large synthetic body ".repeat(512);
  const addMeta = db.query(`INSERT INTO meta (sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addDoc = db.query(`INSERT INTO docs (sessionId, title, body) VALUES (?, ?, ?)`);
  const addRowid = db.query(`INSERT INTO doc_rowids (sessionId, docRowid) VALUES (?, ?)`);
  db.run("BEGIN");
  for (let i = 0; i < total; i++) {
    const sessionId = `pending-large-${i}`;
    const stamp = `2026-04-${String(1 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`;
    const inserted = addDoc.run(sessionId, "large fixture", `${body} ${i}`);
    addMeta.run(sessionId, "codex", "large fixture", "/tmp/search-pending", "main", stamp, 1, 0, stamp);
    addRowid.run(sessionId, Number(inserted.lastInsertRowid));
  }
  db.run("COMMIT");
  db.close();

  const pendingQueries: string[] = [];
  index.close();
  const observed = new SearchIndex(store, { onPendingQuery: (sql) => pendingQueries.push(sql) });
  const listStart = performance.now();
  const listed = listSessions(store);
  const listMs = performance.now() - listStart;
  const pendingStart = performance.now();
  expect(observed.pendingCount()).toBe(0);
  const pendingMs = performance.now() - pendingStart;
  const legacyPending = legacyPendingCountForBenchmark(store, observed.path);
  expect(legacyPending.count).toBe(0);
  expect(pendingMs).toBeLessThan(1_000);
  expect(pendingQueries).toHaveLength(1);
  expect(pendingQueries.every((sql) => !/\bdocs\b/i.test(sql))).toBe(true);

  // Change 25 distillates without creating raw traces. bodyFor intentionally
  // falls back to metadata for these synthetic records.
  for (let i = 0; i < 25; i++) {
    const stamp = `2026-05-01T${String(i).padStart(2, "0")}:00:00Z`;
    writeDistillate(store, { ...distillate(`pending-large-${i}`), startTs: stamp, endTs: stamp });
  }
  const reindexStart = performance.now();
  const result = observed.reindex({ maxSessions: 25 });
  const reindexMs = performance.now() - reindexStart;
  expect(result).toEqual({ indexed: 25, total, remaining: 0, fallbackDeletes: 0 });
  expect(observed.pendingCount()).toBe(0);

  for (let i = 0; i < 25; i++) {
    const stamp = `2026-06-01T${String(i).padStart(2, "0")}:00:00Z`;
    writeDistillate(store, { ...distillate(`pending-large-${i}`), startTs: stamp, endTs: stamp });
  }
  const legacy = legacyReindexForBenchmark(store, observed.path, 25);
  expect(legacy).toMatchObject({ indexed: 25, remaining: 0 });

  console.log(`search-pending synthetic ${total}: listSessions ${listMs.toFixed(1)}ms; pendingCount fixed ${pendingMs.toFixed(1)}ms vs legacy ${legacyPending.elapsed.toFixed(1)}ms; reindex({maxSessions:25}) fixed ${reindexMs.toFixed(1)}ms vs legacy ${legacy.elapsed.toFixed(1)}ms`);
  observed.close();
});

test("new sessions do not issue session-key deletes on a large index", () => {
  const store = new CarafeStore();
  const total = 5_000;
  const body = "large synthetic body ".repeat(512);
  for (let i = 0; i < total; i++) {
    const stamp = `2026-07-${String(1 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`;
    writeDistillate(store, { ...distillate(`indexed-large-${i}`), startTs: stamp, endTs: stamp });
  }

  const index = new SearchIndex(store);
  const db = new Database(index.path);
  const addMeta = db.query(`INSERT INTO meta (sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addDoc = db.query(`INSERT INTO docs (sessionId, title, body) VALUES (?, ?, ?)`);
  const addRowid = db.query(`INSERT INTO doc_rowids (sessionId, docRowid) VALUES (?, ?)`);
  db.run("BEGIN");
  for (let i = 0; i < total; i++) {
    const sessionId = `indexed-large-${i}`;
    const stamp = `2026-07-${String(1 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`;
    const inserted = addDoc.run(sessionId, "large fixture", `${body} ${i}`);
    addMeta.run(sessionId, "codex", "large fixture", "/tmp/search-new", "main", stamp, 1, 0, stamp);
    addRowid.run(sessionId, Number(inserted.lastInsertRowid));
  }
  db.run("COMMIT");
  db.close();

  const newSessions = 200;
  for (let i = 0; i < newSessions; i++) {
    const stamp = `2026-08-01T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`;
    writeDistillate(store, { ...distillate(`never-indexed-${i}`), startTs: stamp, endTs: stamp });
  }

  let sessionKeyDeletes = 0;
  const observed = new SearchIndex(store, { onSessionKeyDelete: () => { sessionKeyDeletes++; } });
  const started = performance.now();
  const result = observed.reindex({ maxSessions: 25 });
  const elapsed = performance.now() - started;
  expect(result).toEqual({ indexed: 25, total: total + newSessions, remaining: newSessions - 25, fallbackDeletes: 0 });
  expect(sessionKeyDeletes).toBe(0);
  expect(elapsed).toBeLessThan(1_000);
  console.log(`search new sessions synthetic ${total} indexed + ${newSessions} new: reindex({maxSessions:25}) ${elapsed.toFixed(1)}ms`);
  observed.close();
});

test("defers an oversized global refresh and prints the stale-results notice", () => {
  const store = new CarafeStore();
  for (let i = 0; i < 101; i++) writeDistillate(store, { ...distillate(`pending-${i}`), endTs: `2026-02-01T00:${String(i % 60).padStart(2, "0")}:00Z` });
  const stderr: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    runSearch("anything");
  } finally { process.stderr.write = originalWrite; }
  expect(stderr.join("")).toContain("search index is 101 sessions behind; run: carafe reindex");
  const db = new Database(join(root, "state", "search.db"), { readonly: true });
  expect(db.query(`SELECT count(*) AS n FROM meta`).get()).toEqual({ n: 0 });
  db.close();
});

test("uses the watcher-specific backlog message only with a fresh heartbeat", () => {
  const store = new CarafeStore();
  for (let i = 0; i < 101; i++) writeDistillate(store, { ...distillate(`watch-pending-${i}`), endTs: `2026-03-01T00:${String(i % 60).padStart(2, "0")}:00Z` });
  const hb = newHeartbeat(new Date().toISOString(), process.pid);
  writeHeartbeat(root, hb);
  const stderr: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try { runSearch("anything"); } finally { process.stderr.write = originalWrite; }
  expect(stderr.join("")).toContain("search index is 101 sessions behind; the watcher is catching up");
});
