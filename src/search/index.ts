/**
 * Corpus search index — SQLite FTS5 over the distillate layer (fast, ranked,
 * "where was X discussed"), with optional deep-grep escalation into full session
 * traces. Same retrieval engine as the layered handoff, widened from one session
 * to all of them. Index lives at ~/.carafe/state/search.db and rebuilds cheaply.
 */
import { Database } from "bun:sqlite";
import { join } from "path";
import { statSync, readdirSync, readFileSync } from "fs";
import { CarafeStore } from "../format/store";
import { isNoise, listSessions } from "../query/sessions";
import { readSession } from "../format/sessions";
import { extractPieces } from "../handoff/pieces";
import type { SessionDistillate } from "../format/distillate";
import { ftsQuery } from "./fts-query";

const PAGINATED_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[^/]+$/i;

/** A corpus refresh above this size is deferred to the watcher/reindex command.
 * The threshold is deliberately a count, not a time guess: body extraction is
 * proportional to trace size and must never make an interactive search wait. */
export const SEARCH_REFRESH_THRESHOLD = 100;
export const SEARCH_MAX_SESSIONS_PER_TICK = 25;
export const SEARCH_MAX_MS_PER_TICK = 1_500;

export interface SearchReindexResult {
  indexed: number;
  total: number;
  remaining: number;
  fallbackDeletes: number;
}

export interface SearchHit {
  sessionId: string; tool: string; title: string | null;
  cwd: string | null; gitBranch: string | null; endTs: string | null;
  eventCount: number; sidechain: boolean; snippet: string; rank: number;
}

/** @internal Narrow seams for proving search refreshes use the intended queries. */
export interface SearchIndexTestHooks {
  onPendingQuery?: (sql: string) => void;
  onSessionKeyDelete?: (sessionId: string) => void;
  onSupersededDistillateRead?: (path: string) => void;
  onBodyRead?: (sessionId: string) => void;
}

export class SearchIndex {
  private db: Database;
  private visibilityAvailable = false;
  readonly path: string;
  constructor(private store: CarafeStore, private readonly testHooks: SearchIndexTestHooks = {}) {
    this.path = join(store.root, "state", "search.db");
    this.db = new Database(this.path, { create: true });
    try { this.db.run(`PRAGMA journal_mode = WAL`); } catch { /* a writer may hold the lock; reads remain usable */ }
    try { this.ensureLegacyMetaShape(); } catch { /* deferred to the next writer */ }
    try { this.db.run(`CREATE TABLE IF NOT EXISTS meta (sessionId TEXT PRIMARY KEY, tool TEXT, title TEXT, cwd TEXT, branch TEXT, endTs TEXT, events INTEGER, sidechain INTEGER, indexedEndTs TEXT)`); } catch { /* read-only fallback */ }
    this.visibilityAvailable = this.ensureVisibilityColumn();
    try { this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(sessionId UNINDEXED, title, body, tokenize = 'porter unicode61')`); } catch { /* an existing index is still searchable */ }
    try { this.migrateDocRowids(); } catch { /* deferred to the next writer */ }
    this.syncSuperseded();
  }

  private ensureVisibilityColumn(): boolean {
    try {
      this.db.run(`CREATE TABLE IF NOT EXISTS visibility (sessionId TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0)`);
      return true;
    } catch {
      try { return !!this.db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'visibility'`).get(); }
      catch { return false; }
    }
  }

  /** Superseded distillates remain on disk for old pointers, but their derived
   * search rows must be excluded in SQL before LIMIT. This one small table is
   * refreshed when the index is opened/reindexed; interactive searches never
   * parse the session list. */
  private syncSuperseded(): void {
    try {
      this.db.run(`CREATE TABLE IF NOT EXISTS superseded (tool TEXT NOT NULL, sessionId TEXT NOT NULL, supersededBy TEXT NOT NULL, PRIMARY KEY (tool, sessionId))`);
      const desired = new Map<string, { tool: string; sessionId: string; supersededBy: string }>();
      const root = join(this.store.root, "distillate");
      let tools: string[] = [];
      try { tools = readdirSync(root); } catch { return; }
      for (const tool of tools) {
        let files: string[] = [];
        try { files = readdirSync(join(root, tool)); } catch { continue; }
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          const stem = file.slice(0, -".json".length);
          if (!PAGINATED_SESSION_ID.test(stem)) continue;
          try {
            const path = join(root, tool, file);
            this.testHooks.onSupersededDistillateRead?.(path);
            const d = JSON.parse(readFileSync(path, "utf8")) as SessionDistillate;
            if (typeof d.supersededBy === "string" && d.supersededBy.length > 0) {
              desired.set(`${tool}\0${d.sessionId}`, { tool, sessionId: d.sessionId, supersededBy: d.supersededBy });
            }
          } catch { /* a corrupt page distillate is already absent from the visible list */ }
        }
      }

      const current = this.db.query(`SELECT tool, sessionId, supersededBy FROM superseded`).all() as Array<{ tool: string; sessionId: string; supersededBy: string }>;
      const currentByKey = new Map(current.map((row) => [`${row.tool}\0${row.sessionId}`, row]));
      const unchanged = current.length === desired.size
        && current.every((row) => desired.get(`${row.tool}\0${row.sessionId}`)?.supersededBy === row.supersededBy);
      if (unchanged) return;

      const tx = this.db.transaction(() => {
        const remove = this.db.query(`DELETE FROM superseded WHERE tool = ? AND sessionId = ?`);
        const upsert = this.db.query(`INSERT OR REPLACE INTO superseded (tool, sessionId, supersededBy) VALUES (?, ?, ?)`);
        for (const row of current) {
          if (!desired.has(`${row.tool}\0${row.sessionId}`)) remove.run(row.tool, row.sessionId);
        }
        for (const [key, row] of desired) {
          if (currentByKey.get(key)?.supersededBy !== row.supersededBy) upsert.run(row.tool, row.sessionId, row.supersededBy);
        }
      });
      tx();
    } catch { /* a busy search database must not make a read-only search fail */ }
  }

  /** Round 1 briefly added docRowid to meta. Restore the main nine-column
   * shape before any older build can see this database. SQLite has no DROP
   * COLUMN on the versions we support, so rebuild this small metadata table. */
  private ensureLegacyMetaShape(): void {
    const columns = this.db.query(`PRAGMA table_info(meta)`).all() as Array<{ name: string }>;
    if (!columns.length || !columns.some((column) => column.name === "docRowid")) return;
    this.db.run(`CREATE TABLE IF NOT EXISTS doc_rowids (sessionId TEXT PRIMARY KEY, docRowid INTEGER NOT NULL)`);
    this.db.run(`ALTER TABLE meta RENAME TO meta_round1`);
    this.db.run(`CREATE TABLE meta (sessionId TEXT PRIMARY KEY, tool TEXT, title TEXT, cwd TEXT, branch TEXT, endTs TEXT, events INTEGER, sidechain INTEGER, indexedEndTs TEXT)`);
    this.db.run(`INSERT OR REPLACE INTO meta (sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs)
      SELECT sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs FROM meta_round1`);
    this.db.run(`INSERT OR REPLACE INTO doc_rowids (sessionId, docRowid)
      SELECT sessionId, docRowid FROM meta_round1 WHERE docRowid IS NOT NULL`);
    this.db.run(`DROP TABLE meta_round1`);
  }

  /** Add the rowid side table to old indexes without touching the body. This
   * is one linear FTS pass, after which every refresh deletes by primary rowid
   * instead of scanning the UNINDEXED sessionId column. */
  private migrateDocRowids(): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS doc_rowids (sessionId TEXT PRIMARY KEY, docRowid INTEGER NOT NULL)`);
    const mapped = new Set((this.db.query(`SELECT sessionId FROM doc_rowids`).all() as Array<{ sessionId: string }>).map((row) => row.sessionId));
    const missing = (this.db.query(`SELECT count(*) AS n FROM meta WHERE sessionId NOT IN (SELECT sessionId FROM doc_rowids)`).get() as { n: number }).n;
    if (!missing && mapped.size > 0) return;

    const rows = this.db.query(`SELECT rowid, sessionId FROM docs`).all() as Array<{ rowid: number; sessionId: string }>;
    const metaIds = new Set((this.db.query(`SELECT sessionId FROM meta`).all() as Array<{ sessionId: string }>).map((row) => row.sessionId));
    const keep = new Map<string, number>();
    const deleteDoc = this.db.query(`DELETE FROM docs WHERE rowid = ?`);
    for (const row of rows) {
      if (!metaIds.has(row.sessionId)) { deleteDoc.run(row.rowid); continue; }
      if (keep.has(row.sessionId)) { deleteDoc.run(row.rowid); continue; }
      keep.set(row.sessionId, Number(row.rowid));
    }
    const setRowid = this.db.query(`INSERT OR REPLACE INTO doc_rowids (sessionId, docRowid) VALUES (?, ?)`);
    for (const [sessionId, rowid] of keep) setRowid.run(sessionId, rowid);
  }

  /** Number of sessions an interactive refresh would have to read. */
  pendingCount(opts: { force?: boolean } = {}): number {
    const sessions = listSessions(this.store);
    if (opts.force) return sessions.length;
    const known = new Map<string, { stamp: string; hidden: number; docRowid: number | null }>();
    const sql = `SELECT m.sessionId, m.indexedEndTs, ${this.visibilityAvailable ? "v.hidden" : "0 AS hidden"}, r.docRowid FROM meta m ${this.visibilityAvailable ? "LEFT JOIN visibility v ON v.sessionId = m.sessionId" : ""} LEFT JOIN doc_rowids r ON r.sessionId = m.sessionId`;
    this.testHooks.onPendingQuery?.(sql);
    for (const row of this.db.query(sql).all() as Array<{ sessionId: string; indexedEndTs?: string | null; hidden?: number | null; docRowid?: number | null }>) {
      known.set(row.sessionId, { stamp: row.indexedEndTs ?? "", hidden: Number(row.hidden ?? 0), docRowid: row.docRowid == null ? null : Number(row.docRowid) });
    }
    return sessions.filter((d) => {
      const stamp = d.endTs ?? d.startTs ?? "";
      const prior = known.get(d.sessionId);
      return !prior || prior.stamp !== stamp || prior.hidden !== (isNoise(d, this.store) ? 1 : 0) || prior.docRowid == null;
    }).length;
  }

  /** Incremental rebuild: (re)index any session whose distillate is newer than what's indexed. */
  reindex(opts: { force?: boolean; maxSessions?: number; maxMs?: number; now?: () => number } = {}): SearchReindexResult {
    this.visibilityAvailable = this.ensureVisibilityColumn();
    this.syncSuperseded();
    const sessions = listSessions(this.store);
    const known = new Map<string, { stamp: string; hidden: number }>();
    const docRowids = new Map<string, number>();
    const knownSql = `SELECT m.sessionId, m.indexedEndTs, ${this.visibilityAvailable ? "v.hidden" : "0 AS hidden"}, x.docRowid FROM meta m ${this.visibilityAvailable ? "LEFT JOIN visibility v ON v.sessionId = m.sessionId" : ""} LEFT JOIN doc_rowids x ON x.sessionId = m.sessionId`;
    for (const r of this.db.query(knownSql).all() as Array<{ sessionId: string; indexedEndTs?: string | null; hidden?: number | null; docRowid?: number | null }>) {
      known.set(r.sessionId, { stamp: r.indexedEndTs ?? "", hidden: Number(r.hidden ?? 0) });
      if (r.docRowid != null) docRowids.set(r.sessionId, Number(r.docRowid));
    }
    const upMeta = this.db.query(`INSERT OR REPLACE INTO meta (sessionId, tool, title, cwd, branch, endTs, events, sidechain, indexedEndTs) VALUES (?,?,?,?,?,?,?,?,?)`);
    const upVisibility = this.visibilityAvailable ? this.db.query(`INSERT OR REPLACE INTO visibility (sessionId, hidden) VALUES (?, ?)`) : null;
    const upRowid = this.db.query(`INSERT OR REPLACE INTO doc_rowids (sessionId, docRowid) VALUES (?, ?)`);
    const deleteByRowid = this.db.query(`DELETE FROM docs WHERE rowid = ?`);
    const verifyRowid = this.db.query(`SELECT sessionId FROM docs WHERE rowid = ?`);
    const deleteBySession = this.db.query(`DELETE FROM docs WHERE sessionId = ?`);
    const insDoc = this.db.query(`INSERT INTO docs (sessionId, title, body) VALUES (?,?,?)`);
    let indexed = 0;
    let fallbackDeletes = 0;
    const now = opts.now ?? performance.now;
    const started = now();
    const limit = opts.maxSessions == null ? Number.MAX_SAFE_INTEGER : Math.max(0, opts.maxSessions);
    const pending = sessions.filter((d) => {
      if (opts.force) return true;
      const stamp = d.endTs ?? d.startTs ?? "";
      const prior = known.get(d.sessionId);
      const rowid = docRowids.get(d.sessionId);
      const hidden = isNoise(d, this.store) ? 1 : 0;
      return !prior || prior.stamp !== stamp || (this.visibilityAvailable && prior.hidden !== hidden) || rowid == null;
    })
      .sort((a, b) => (b.endTs ?? b.startTs ?? "").localeCompare(a.endTs ?? a.startTs ?? ""));
    const selected: SessionDistillate[] = [];
    for (const d of pending) {
      if (selected.length >= limit) break;
      // Always allow one session through; maxSessions is the hard bound for
      // watcher work and maxMs is an additional wall-clock guard.
      if (selected.length > 0 && opts.maxMs != null && now() - started >= opts.maxMs) break;
      selected.push(d);
    }
    const tx = this.db.transaction((batch: SessionDistillate[]) => {
      for (const d of batch) {
        const stamp = d.endTs ?? d.startTs ?? "";
        const hidden = isNoise(d, this.store) ? 1 : 0;
        const oldRowid = docRowids.get(d.sessionId);
        const prior = known.get(d.sessionId);
        const visibilityOnly = !!this.visibilityAvailable && !!prior && prior.stamp === stamp && prior.hidden !== hidden && oldRowid != null;
        if (visibilityOnly) {
          upVisibility!.run(d.sessionId, hidden);
          indexed++;
          continue;
        }
        const body = this.bodyFor(d);
        if (oldRowid != null) {
          // An older build may have replaced this session's FTS row without
          // updating doc_rowids. Never delete a row belonging to another
          // session; fall back to the old session-key delete for this session.
          const owner = verifyRowid.get(oldRowid) as { sessionId: string } | null;
          if (owner?.sessionId === d.sessionId) deleteByRowid.run(oldRowid);
          else {
            this.testHooks.onSessionKeyDelete?.(d.sessionId);
            deleteBySession.run(d.sessionId);
            fallbackDeletes++;
          }
        } else if (known.has(d.sessionId)) {
          // Metadata without a usable rowid is a legacy/older-build case. A
          // new session has no FTS row yet, so its first insert needs no delete.
          this.testHooks.onSessionKeyDelete?.(d.sessionId);
          deleteBySession.run(d.sessionId);
          fallbackDeletes++;
        }
        const inserted = insDoc.run(d.sessionId, d.title ?? "", body);
        const rowid = Number(inserted.lastInsertRowid);
        docRowids.set(d.sessionId, rowid);
        upMeta.run(d.sessionId, d.tool, d.title ?? d.firstUserLine ?? null, d.cwd ?? null, d.gitBranch ?? null, d.endTs ?? null, d.eventCount, d.sidechain ? 1 : 0, stamp);
        upVisibility?.run(d.sessionId, hidden);
        upRowid.run(d.sessionId, rowid);
        indexed++;
      }
    });
    // chunk so a huge corpus doesn't build one giant transaction
    for (let i = 0; i < selected.length; i += 500) tx(selected.slice(i, i + 500));
    // `pending` is the complete in-memory candidate set for this pass. The
    // selected slice is now represented by the metadata and rowid maps, so
    // recounting would needlessly rescan every distillate and FTS row.
    return { indexed, total: sessions.length, remaining: Math.max(0, pending.length - indexed), fallbackDeletes };
  }

  /** Full text a session contributes to the index: title + all user/assistant text + tool names + files. */
  private bodyFor(d: SessionDistillate): string {
    this.testHooks.onBodyRead?.(d.sessionId);
    try {
      const events = readSession(this.store, d.tool, d.sessionId);
      const hits: Record<string, number> = {};
      const pieces = extractPieces(events, {}, hits);
      // cap per-session body so one 147MB monster can't bloat the index; the deep grep covers the rest
      const parts: string[] = [];
      let budget = 400_000;
      for (const p of pieces) for (const l of p.lines) {
        if (budget <= 0) break;
        parts.push(l); budget -= l.length;
      }
      return [d.cwd ?? "", d.gitBranch ?? "", ...parts].join("\n");
    } catch { return [d.title ?? "", d.cwd ?? ""].join("\n"); }
  }

  search(query: string, opts: { limit?: number; tool?: string; includeSidechain?: boolean; includeHidden?: boolean } = {}): SearchHit[] {
    const limit = opts.limit ?? 20;
    const q = ftsQuery(query);
    if (!q.terms.length) return [];
    // On the first open after an upgrade a busy database may not have this table yet.
    const hasSuperseded = !!this.db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'superseded'`).get();
    const notSuperseded = hasSuperseded
      ? "AND NOT EXISTS (SELECT 1 FROM superseded s WHERE s.tool = m.tool AND s.sessionId = m.sessionId)"
      : "";
    const visible = opts.includeHidden || !this.visibilityAvailable ? "" : "AND COALESCE(v.hidden, 0) = 0";
    const run = (match: string): any[] => this.db.query(
      `SELECT d.sessionId AS sessionId, m.tool AS tool, m.title AS title, m.cwd AS cwd, m.branch AS branch,
              m.endTs AS endTs, m.events AS events, m.sidechain AS sidechain,
              snippet(docs, 2, '»', '«', '…', 12) AS snippet, bm25(docs) AS rank
       FROM docs d JOIN meta m ON m.sessionId = d.sessionId ${this.visibilityAvailable ? "LEFT JOIN visibility v ON v.sessionId = m.sessionId" : ""}
       WHERE docs MATCH $q ${opts.tool ? "AND m.tool = $tool" : ""} ${opts.includeSidechain ? "" : "AND m.sidechain = 0"}
         ${notSuperseded} ${visible}
       ORDER BY rank LIMIT $limit`
    ).all(this.bind(match, opts, limit)) as any[];
    let rows = run(q.and);
    if (!rows.length && q.terms.length > 1) rows = run(q.or);
    // If the visibility table could not be created because a watcher held the
    // write lock, filter matching rows from distillates without writing. This
    // is deliberately a hit-only fallback, not a whole-corpus parse.
    if (!opts.includeHidden && !this.visibilityAvailable) {
      rows = rows.filter((r) => {
        try {
          const d = JSON.parse(readFileSync(this.store.distillatePath(r.tool, r.sessionId), "utf8")) as SessionDistillate;
          return !isNoise(d, this.store);
        } catch { return true; }
      });
    }
    return rows.map((r) => ({
      sessionId: r.sessionId, tool: r.tool, title: r.title, cwd: r.cwd, gitBranch: r.branch,
      endTs: r.endTs, eventCount: r.events, sidechain: !!r.sidechain, snippet: r.snippet, rank: r.rank,
    }));
  }

  private bind(query: string, opts: any, limit: number): any {
    const b: any = { $q: query, $limit: limit };
    if (opts.tool) b.$tool = opts.tool;
    return b;
  }

  isStale(): boolean {
    try {
      // An index with nothing in it is stale by definition: on a fresh store the database
      // is created after the import wrote every distillate, so a date comparison alone
      // would call it current and search would find nothing.
      const rows = (this.db.query(`SELECT COUNT(*) AS n FROM meta`).get() as { n: number }).n;
      if (rows === 0) return true;
      const dbTime = statSync(this.path).mtimeMs;
      // A distillate directory (or one of its per-tool folders) newer than the db means
      // sessions were written since the last reindex (cheap heuristic).
      const root = join(this.store.root, "distillate");
      const dirs = [root, ...readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name))];
      return dirs.some((dir) => statSync(dir).mtimeMs > dbTime);
    } catch { return true; }
  }

  close(): void { this.db.close(); }
}
