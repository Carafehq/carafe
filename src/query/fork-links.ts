/**
 * Claude Code transcript lineage. The source files are allowed to disappear;
 * this index is therefore built from Carafe's sealed envelopes only.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { basename, join } from "path";
import { readSessionEnvelopes } from "../format/sessions";
import { atomicWriteFileSync, type CarafeStore } from "../format/store";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";

export const FORK_INDEX_SCHEMA_VERSION = 3;
export const FORK_BACKFILL_VERSION = 2;

type Link = { copyOf?: string; copyReason?: "moved"; forkOf?: string; forkAtTs?: string };
type Row = { uuid: string; ordinal: number; ts: string | null };
type Candidate = { source: SessionDistillate; link: Link; shared: number };

const PARTNER_QUERY_SQL = `
  SELECT rs.session AS sessionId, COUNT(*) AS shared
  FROM record_index AS a INDEXED BY record_index_by_session
  CROSS JOIN record_index AS b INDEXED BY sqlite_autoindex_record_index_1
  JOIN record_sessions AS rs ON rs.session_key = b.session
  WHERE a.session = ? AND b.uuid_hash = a.uuid_hash AND b.session <> a.session
  GROUP BY b.session
  ORDER BY shared DESC, rs.session ASC
`;
const DELETE_SESSION_ROWS_SQL = `DELETE FROM record_index INDEXED BY record_index_by_session WHERE session = ?`;

let forkLinkReadObserver: ((sessionId: string) => void) | null = null;
let forkLinkCycleObserver: (() => void) | null = null;
let forkBackfillEventsObserver: ((eventsHeld: number) => void) | null = null;
let forkBackfillChunkObserver: ((lastSessionId: string) => void) | null = null;

/** Test seam for proving that fast-path reconciliation does not read partners. */
export function setForkLinkReadObserver(observer: ((sessionId: string) => void) | null): void {
  forkLinkReadObserver = observer;
}

/** Test seam for asserting that valid lineage never needs the cycle defence. */
export function setForkLinkCycleObserver(observer: (() => void) | null): void {
  forkLinkCycleObserver = observer;
}

/** Test seam for proving that backfill keeps only one bounded event window. */
export function setForkBackfillEventsObserver(observer: ((eventsHeld: number) => void) | null): void {
  forkBackfillEventsObserver = observer;
}

/** Test seam for interrupting after an index chunk has committed. */
export function setForkBackfillChunkObserver(observer: ((lastSessionId: string) => void) | null): void {
  forkBackfillChunkObserver = observer;
}

function dbPath(store: CarafeStore): string { return join(store.root, "state", "record-index.sqlite"); }
function statePath(store: CarafeStore): string { return join(store.root, "state", "fork-links-backfill.json"); }

/** A stable 64-bit candidate key. Exact UUIDs are checked before a link is written. */
export function uuidHash(uuid: string): Buffer {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < uuid.length; i++) {
    const c = uuid.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ (c + i), 0x01000193);
  }
  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(a >>> 0, 0); out.writeUInt32BE(b >>> 0, 4);
  return out;
}

function isMainClaude(d: SessionDistillate): boolean {
  return d.tool === "claude-code" && !d.sidechain && !d.sessionId.startsWith("agent-");
}

/** One total order for every session. Birth time is persisted when available;
 * startTs is the earliest stored event fallback, and id is the final tie-break. */
function sessionTime(d: SessionDistillate): number {
  const birth = Number.isFinite(d.bornAtMs) ? d.bornAtMs! : Date.parse(d.startTs ?? "");
  return Number.isFinite(birth) ? birth : Number.POSITIVE_INFINITY;
}

function codeUnitCompare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function order(a: SessionDistillate, b: SessionDistillate, groupTimes?: Map<string, number>): number {
  const at = groupTimes?.get(a.sessionId) ?? sessionTime(a);
  const bt = groupTimes?.get(b.sessionId) ?? sessionTime(b);
  return at - bt || codeUnitCompare(a.sessionId, b.sessionId);
}

function sourceStem(d: SessionDistillate): string | null {
  const name = basename(d.sourcePath);
  if (name.endsWith(".jsonl.zst")) return name.slice(0, -".jsonl.zst".length);
  return name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : null;
}

function transcriptExists(d: SessionDistillate): boolean { return !!sourceStem(d) && existsSync(d.sourcePath); }

function birthMs(d: SessionDistillate): number | null {
  if (Number.isFinite(d.bornAtMs)) return d.bornAtMs!;
  if (!sourceStem(d)) return null;
  try {
    const value = statSync(d.sourcePath).birthtimeMs;
    return Number.isFinite(value) ? value : null;
  } catch { return null; }
}

function dataStamp(d: SessionDistillate): string { return [d.eventCount, d.endTs ?? "", d.rawBytes, d.sourcePath].join("\0"); }

function open(store: CarafeStore): Database {
  const db = new Database(dbPath(store));
  db.run(`PRAGMA journal_mode = WAL`);
  db.run(`PRAGMA synchronous = NORMAL`);
  db.run(`CREATE TABLE IF NOT EXISTS record_index (
    uuid_hash BLOB NOT NULL, session INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    PRIMARY KEY (uuid_hash, session, ordinal)
  ) WITHOUT ROWID`);
  db.run(`CREATE INDEX IF NOT EXISTS record_index_by_session ON record_index(session, ordinal)`);
  db.run(`CREATE TABLE IF NOT EXISTS record_sessions (
    session_key INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT UNIQUE NOT NULL,
    event_count INTEGER NOT NULL, end_ts TEXT, birth_ms REAL, source_path TEXT NOT NULL,
    indexed_version INTEGER NOT NULL, data_stamp TEXT NOT NULL DEFAULT '', unreadable INTEGER NOT NULL DEFAULT 0
  )`);
  for (const statement of [
    `ALTER TABLE record_sessions ADD COLUMN data_stamp TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE record_sessions ADD COLUMN unreadable INTEGER NOT NULL DEFAULT 0`,
  ]) { try { db.run(statement); } catch { /* already present */ } }
  db.run(`CREATE TABLE IF NOT EXISTS record_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return db;
}

function meta(db: Database, key: string): string | null {
  return (db.query(`SELECT value FROM record_meta WHERE key = ?`).get(key) as { value: string } | null)?.value ?? null;
}

function setMeta(db: Database, key: string, value: string): void { db.query(`INSERT OR REPLACE INTO record_meta (key, value) VALUES (?, ?)`).run(key, value); }

export function forkBackfillDone(store: CarafeStore): boolean {
  try {
    const value = JSON.parse(readFileSync(statePath(store), "utf8")) as { version?: number; done?: boolean };
    return value.version === FORK_BACKFILL_VERSION && value.done === true;
  } catch { return false; }
}

function markDone(store: CarafeStore): void { atomicWriteFileSync(statePath(store), JSON.stringify({ version: FORK_BACKFILL_VERSION, done: true })); }

function rowsFor(events: readonly CarafeEvent[]): Row[] {
  const rows: Row[] = [];
  for (const event of events) {
    const raw = event.raw as any;
    const uuid = typeof raw?.uuid === "string" && raw.uuid ? raw.uuid : null;
    if (!uuid) continue;
    rows.push({ uuid, ordinal: event.seq, ts: event.ts ?? (typeof raw.timestamp === "string" ? raw.timestamp : null) });
  }
  return rows;
}

function storedEvents(store: CarafeStore, d: SessionDistillate): CarafeEvent[] | null {
  forkLinkReadObserver?.(d.sessionId);
  try { return readSessionEnvelopes(store, d.tool, d.sessionId); } catch { return null; }
}

class BackfillEventWindow {
  private held = 0;

  constructor(private readonly store: CarafeStore) {}

  read(d: SessionDistillate): CarafeEvent[] | null {
    const events = storedEvents(this.store, d);
    this.held += events?.length ?? 0;
    forkBackfillEventsObserver?.(this.held);
    return events;
  }

  release(events: readonly CarafeEvent[] | null): void {
    this.held -= events?.length ?? 0;
    forkBackfillEventsObserver?.(this.held);
  }

  rows(d: SessionDistillate): Row[] | null {
    const events = this.read(d);
    if (!events) return null;
    try { return rowsFor(events); } finally { this.release(events); }
  }
}

interface RowCache {
  has(sessionId: string): boolean;
  get(sessionId: string): Row[] | null | undefined;
  set(sessionId: string, rows: Row[] | null): void;
}

class BoundedRowCache implements RowCache {
  private readonly values = new Map<string, Row[] | null>();
  private rows = 0;

  constructor(private readonly maxEntries: number, private readonly maxRows: number) {}

  has(sessionId: string): boolean { return this.values.has(sessionId); }

  get(sessionId: string): Row[] | null | undefined {
    const value = this.values.get(sessionId);
    if (value !== undefined || this.values.has(sessionId)) {
      this.values.delete(sessionId);
      this.values.set(sessionId, value ?? null);
    }
    return value;
  }

  set(sessionId: string, rows: Row[] | null): void {
    const prior = this.values.get(sessionId);
    if (prior) this.rows -= prior.length;
    this.values.delete(sessionId);
    if (rows && rows.length > this.maxRows) return;
    if (rows) this.rows += rows.length;
    this.values.set(sessionId, rows);
    while (this.values.size > this.maxEntries || this.rows > this.maxRows) {
      const oldest = this.values.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const removed = this.values.get(oldest);
      if (removed) this.rows -= removed.length;
      this.values.delete(oldest);
    }
  }
}

function rowsForSession(store: CarafeStore, d: SessionDistillate, cache?: RowCache, window?: BackfillEventWindow): Row[] | null {
  if (cache?.has(d.sessionId)) return cache.get(d.sessionId) ?? null;
  const rows = window ? window.rows(d) : (() => {
    const events = storedEvents(store, d);
    return events ? rowsFor(events) : null;
  })();
  cache?.set(d.sessionId, rows);
  return rows;
}

function persistKnownBirth(store: CarafeStore, d: SessionDistillate): SessionDistillate {
  if (Number.isFinite(d.bornAtMs)) return d;
  const born = birthMs(d);
  if (born === null) return d;
  const next = { ...d, bornAtMs: born };
  writeDistillate(store, next);
  return next;
}

function indexSessionRows(db: Database, d: SessionDistillate, events: readonly CarafeEvent[], unreadable = false): void {
  if (!isMainClaude(d)) return;
  const rows = rowsFor(events);
  db.query(`INSERT OR IGNORE INTO record_sessions (session, event_count, end_ts, birth_ms, source_path, indexed_version, data_stamp, unreadable)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(d.sessionId, d.eventCount, d.endTs ?? null, birthMs(d), d.sourcePath, FORK_INDEX_SCHEMA_VERSION, dataStamp(d), unreadable ? 1 : 0);
  const key = Number((db.query(`SELECT session_key AS key FROM record_sessions WHERE session = ?`).get(d.sessionId) as { key: number }).key);
  db.query(DELETE_SESSION_ROWS_SQL).run(key);
  if (!unreadable) for (let start = 0; start < rows.length; start += 300) {
    const batch = rows.slice(start, start + 300);
    const values = batch.map(() => "(?, ?, ?)").join(",");
    db.query(`INSERT INTO record_index (uuid_hash, session, ordinal) VALUES ${values}`).run(...batch.flatMap((row) => [uuidHash(row.uuid), key, row.ordinal]));
  }
  db.query(`UPDATE record_sessions SET event_count = ?, end_ts = ?, birth_ms = ?, source_path = ?, indexed_version = ?, data_stamp = ?, unreadable = ? WHERE session_key = ?`).run(d.eventCount, d.endTs ?? null, birthMs(d), d.sourcePath, FORK_INDEX_SCHEMA_VERSION, dataStamp(d), unreadable ? 1 : 0, key);
}

function readDistillate(store: CarafeStore, id: string): SessionDistillate | null {
  try { return JSON.parse(readFileSync(store.distillatePath("claude-code", id), "utf8")) as SessionDistillate; } catch { return null; }
}

function partnerCandidates(db: Database, sessionId: string): Array<{ sessionId: string; shared: number }> {
  const target = db.query(`SELECT session_key AS key FROM record_sessions WHERE session = ?`).get(sessionId) as { key: number } | null;
  if (!target) return [];
  // Keep both sides pinned. Without the session index SQLite scans the whole
  // record index for every partner query.
  return db.query(PARTNER_QUERY_SQL).all(target.key) as Array<{ sessionId: string; shared: number }>;
}

function exactLink(target: SessionDistillate, source: SessionDistillate, targetRows: Row[], sourceRows: Row[], groupTimes: Map<string, number>): Link | null {
  const targetSet = new Set(targetRows.map((row) => row.uuid));
  const sourceSet = new Set(sourceRows.map((row) => row.uuid));
  if (!targetSet.size || !sourceSet.size) return null;
  const targetSubset = [...targetSet].every((uuid) => sourceSet.has(uuid));
  if (order(source, target, groupTimes) >= 0) return null;
  if (targetSubset) return { copyOf: source.sessionId };
  const firstOwn = targetRows.findIndex((row) => !sourceSet.has(row.uuid));
  if (firstOwn <= 0 || targetRows.slice(0, firstOwn).some((row) => !sourceSet.has(row.uuid))) return null;
  const at = targetRows[firstOwn]?.ts;
  return { forkOf: source.sessionId, ...(at ? { forkAtTs: at } : {}) };
}

function movedVisible(members: SessionDistillate[]): SessionDistillate {
  const existing = members.filter(transcriptExists);
  return (existing.length ? existing : members).slice().sort(order).at(existing.length ? -1 : 0)!;
}

interface MovedResolution {
  canonicalById: Map<string, string>;
  groupTimes: Map<string, number>;
  movedLinks: Map<string, Link>;
}

/** Resolve moved transcript groups before ordinary copy/fork matching. A
 * non-canonical location is never eligible to become a parent. */
function resolveMovedGroups(store: CarafeStore, sessions: Map<string, SessionDistillate>, cache: RowCache, window?: BackfillEventWindow): MovedResolution {
  const canonicalById = new Map<string, string>();
  const groupTimes = new Map<string, number>();
  const movedLinks = new Map<string, Link>();
  const getRows = (candidate: SessionDistillate): Row[] | null => {
    if (cache.has(candidate.sessionId)) return cache.get(candidate.sessionId)!;
    return rowsForSession(store, candidate, cache, window);
  };
  const byStem = new Map<string, SessionDistillate[]>();
  for (const d of sessions.values()) {
    const stem = sourceStem(d);
    if (stem) byStem.set(stem, [...(byStem.get(stem) ?? []), d]);
  }
  for (const members of byStem.values()) {
    if (members.length < 2) continue;
    const parent = members.map((_, index) => index);
    const find = (index: number): number => {
      while (parent[index] !== index) { parent[index] = parent[parent[index]!]!; index = parent[index]!; }
      return index;
    };
    const union = (a: number, b: number): void => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
    // Compare one pair at a time. The cache is deliberately bounded, so a
    // moved group cannot retain every member's rows for the later link pass.
    for (let a = 0; a < members.length; a++) {
      const leftRows = getRows(members[a]!);
      const left = leftRows ? new Set(leftRows.map((row) => row.uuid)) : null;
      for (let b = a + 1; b < members.length; b++) {
        const rightRows = getRows(members[b]!);
        const right = rightRows ? new Set(rightRows.map((row) => row.uuid)) : null;
        if (!left || !right || !left.size || !right.size) continue;
        const leftInRight = [...left].every((uuid) => right.has(uuid));
        const rightInLeft = [...right].every((uuid) => left.has(uuid));
        if (leftInRight || rightInLeft) union(a, b);
      }
    }
    const components = new Map<number, SessionDistillate[]>();
    for (let index = 0; index < members.length; index++) {
      const root = find(index);
      components.set(root, [...(components.get(root) ?? []), members[index]!]);
    }
    for (const component of components.values()) {
      if (component.length < 2) continue;
      const canonical = movedVisible(component);
      const groupTime = Math.min(...component.map(sessionTime));
      for (const member of component) {
        canonicalById.set(member.sessionId, canonical.sessionId);
        groupTimes.set(member.sessionId, groupTime);
        if (member.sessionId !== canonical.sessionId) movedLinks.set(member.sessionId, { copyOf: canonical.sessionId, copyReason: "moved" });
      }
    }
  }
  return { canonicalById, groupTimes, movedLinks };
}

function bestLink(store: CarafeStore, db: Database, sessions: Map<string, SessionDistillate>, d: SessionDistillate, cache: RowCache, moved: MovedResolution, window?: BackfillEventWindow): Link {
  const getRows = (candidate: SessionDistillate): Row[] | null => {
    if (cache.has(candidate.sessionId)) return cache.get(candidate.sessionId)!;
    return rowsForSession(store, candidate, cache, window);
  };
  const movedLink = moved.movedLinks.get(d.sessionId);
  if (movedLink) return movedLink;
  const partners = partnerCandidates(db, d.sessionId);
  if (!partners.length) return {};
  const targetRows = getRows(d);
  if (!targetRows) return {};
  const candidates: Candidate[] = [];
  for (const row of partners) {
    const source = sessions.get(row.sessionId);
    if (!source || !isMainClaude(source)) continue;
    if (moved.canonicalById.get(source.sessionId) && moved.canonicalById.get(source.sessionId) !== source.sessionId) continue;
    const sourceRows = getRows(source);
    if (!sourceRows) continue;
    const relation = exactLink(d, source, targetRows, sourceRows, moved.groupTimes);
    if (!relation) continue;
    const sourceSet = new Set(sourceRows.map((candidate) => candidate.uuid));
    const shared = targetRows.filter((candidate) => sourceSet.has(candidate.uuid)).length;
    candidates.push({ source, link: relation, shared });
  }
  if (!candidates.length) return {};
  candidates.sort((a, b) => b.shared - a.shared || order(a.source, b.source, moved.groupTimes) || codeUnitCompare(a.source.sessionId, b.source.sessionId));
  return candidates[0]?.link ?? {};
}

function relationFields(d: SessionDistillate): Link {
  return { ...(d.copyOf ? { copyOf: d.copyOf, ...(d.copyReason ? { copyReason: d.copyReason } : {}) } : {}), ...(d.forkOf ? { forkOf: d.forkOf, ...(d.forkAtTs ? { forkAtTs: d.forkAtTs } : {}) } : {}) };
}

function clearLink(d: SessionDistillate, link: Link): SessionDistillate {
  const next = { ...d };
  delete next.copyOf; delete next.copyReason; delete next.forkOf; delete next.forkAtTs;
  return { ...next, ...link };
}

function relationTarget(link: Link): string | null { return link.copyOf ?? link.forkOf ?? null; }

/** A corrupt pre-existing graph must not be made worse by a new write. */
function wouldCloseCycle(store: CarafeStore, from: string, link: Link): boolean {
  let current = relationTarget(link);
  const seen = new Set<string>();
  while (current) {
    if (current === from) { forkLinkCycleObserver?.(); return true; }
    if (seen.has(current)) return false;
    seen.add(current);
    const next = readDistillate(store, current);
    current = next ? (next.copyOf ?? next.forkOf ?? null) : null;
  }
  return false;
}

function writeLinkIfChanged(store: CarafeStore, d: SessionDistillate, link: Link): boolean {
  if (JSON.stringify(relationFields(d)) === JSON.stringify(link)) return false;
  if (relationTarget(link) && wouldCloseCycle(store, d.sessionId, link)) return false;
  writeDistillate(store, clearLink(d, link));
  return true;
}

function affectedIds(db: Database, initial: string[]): Set<string> {
  const out = new Set(initial);
  let frontier = [...initial];
  for (let hop = 0; hop < 2; hop++) {
    const next: string[] = [];
    for (const id of frontier) for (const partner of partnerCandidates(db, id)) if (!out.has(partner.sessionId)) { out.add(partner.sessionId); next.push(partner.sessionId); }
    frontier = next;
  }
  return out;
}

interface AppendPlan { key: number; rows: Row[]; }

/** Verify the existing indexed hashes and ordinals are an exact prefix of the
 * new envelope. Hashes are used only to prove that no old record moved; all
 * actual links still verify exact UUIDs from the stored envelopes. */
function appendPlan(db: Database, d: SessionDistillate, events: readonly CarafeEvent[]): AppendPlan | null {
  if (d.copyOf) return null;
  const prior = db.query(`SELECT session_key AS key, event_count AS eventCount, unreadable FROM record_sessions WHERE session = ?`).get(d.sessionId) as { key: number; eventCount: number; unreadable: number } | null;
  if (!prior || prior.unreadable || d.eventCount <= prior.eventCount) return null;
  const nextRows = rowsFor(events);
  const oldRows = db.query(`SELECT uuid_hash AS hash, ordinal FROM record_index WHERE session = ? ORDER BY ordinal`).all(prior.key) as Array<{ hash: Buffer; ordinal: number }>;
  if (oldRows.length > nextRows.length) return null;
  for (let index = 0; index < oldRows.length; index++) {
    const next = nextRows[index]!;
    if (oldRows[index]!.ordinal !== next.ordinal || !Buffer.from(oldRows[index]!.hash).equals(uuidHash(next.uuid))) return null;
  }
  const added = nextRows.slice(oldRows.length);
  for (const row of added) {
    const partner = db.query(`SELECT 1 AS found FROM record_index WHERE uuid_hash = ? AND session <> ? LIMIT 1`).get(uuidHash(row.uuid), prior.key) as { found: number } | null;
    if (partner) return null;
  }
  return { key: prior.key, rows: added };
}

function appendIndexRows(db: Database, d: SessionDistillate, plan: AppendPlan): void {
  for (let start = 0; start < plan.rows.length; start += 300) {
    const batch = plan.rows.slice(start, start + 300);
    const values = batch.map(() => "(?, ?, ?)").join(",");
    db.query(`INSERT INTO record_index (uuid_hash, session, ordinal) VALUES ${values}`).run(...batch.flatMap((row) => [uuidHash(row.uuid), plan.key, row.ordinal]));
  }
  db.query(`UPDATE record_sessions SET event_count = ?, end_ts = ?, birth_ms = ?, source_path = ?, indexed_version = ?, data_stamp = ?, unreadable = 0 WHERE session_key = ?`).run(d.eventCount, d.endTs ?? null, birthMs(d), d.sourcePath, FORK_INDEX_SCHEMA_VERSION, dataStamp(d), plan.key);
}

/** Reconcile only a changed session and its indexed partners; idle imports do no scan. */
export function reconcileForkLinks(store: CarafeStore, changed: Array<{ tool: string; id: string }>): string[] {
  const initial = [...new Set(changed.filter((item) => item.tool === "claude-code").map((item) => item.id))];
  if (!initial.length) return [];
  const db = open(store);
  try {
    const sessions = new Map<string, SessionDistillate>();
    const cache = new Map<string, Row[] | null>();
    const full: Array<{ d: SessionDistillate; events: CarafeEvent[] }> = [];
    const appends: Array<{ d: SessionDistillate; events: CarafeEvent[]; plan: AppendPlan }> = [];
    const fast = new Set<string>();
    for (const id of initial) {
      const d = readDistillate(store, id);
      if (!d || !isMainClaude(d)) continue;
      const next = persistKnownBirth(store, d);
      sessions.set(id, next);
      const events = storedEvents(store, next);
      if (events) {
        cache.set(id, rowsFor(events));
        const plan = appendPlan(db, next, events);
        if (plan) { appends.push({ d: next, events, plan }); fast.add(id); }
        else full.push({ d: next, events });
      }
      else cache.set(id, null);
    }
    // Plans were checked against the pre-write index. If two changed sessions
    // append the same hash in this batch, neither can take the fast path.
    const fullHashes = new Set(full.flatMap((job) => rowsFor(job.events).map((row) => uuidHash(row.uuid).toString("hex"))));
    const appendOwners = new Map<string, string>();
    const conflicting = new Set<string>();
    for (const job of appends) for (const row of job.plan.rows) {
      const hash = uuidHash(row.uuid).toString("hex");
      const prior = appendOwners.get(hash);
      if (fullHashes.has(hash) || (prior && prior !== job.d.sessionId)) { conflicting.add(job.d.sessionId); if (prior) conflicting.add(prior); }
      else appendOwners.set(hash, job.d.sessionId);
    }
    if (conflicting.size) {
      for (const job of appends.filter((candidate) => conflicting.has(candidate.d.sessionId))) full.push({ d: job.d, events: job.events });
      for (const id of conflicting) fast.delete(id);
    }
    const plannedAppends = appends.filter((job) => !conflicting.has(job.d.sessionId));
    if (full.length || appends.length) db.transaction(() => {
      for (const job of full) indexSessionRows(db, job.d, job.events);
      for (const job of plannedAppends) appendIndexRows(db, job.d, job.plan);
    })();
    // Appending records that are not present in another session cannot alter
    // any relation. The copy exception is excluded by appendPlan's d.copyOf
    // check, so an entirely fast-path tick need not read partners at all.
    if (!full.length) return [];
    const touched = affectedIds(db, initial);
    for (const id of touched) if (!sessions.has(id)) {
      const d = readDistillate(store, id);
      if (d && isMainClaude(d)) sessions.set(id, d);
    }
    const moved = resolveMovedGroups(store, sessions, cache);
    const changedIds: string[] = [];
    for (const id of touched) {
      const d = sessions.get(id); if (!d) continue;
      if (fast.has(id)) continue;
      const link = bestLink(store, db, sessions, d, cache, moved);
      if (writeLinkIfChanged(store, d, link)) changedIds.push(id);
    }
    return changedIds;
  } finally { db.close(); }
}

export interface ForkBackfillOptions { apply?: boolean; limit?: number; maxMs?: number; now?: () => number; skip?: ReadonlySet<string>; refresh?: ReadonlySet<string> }
export interface ForkBackfillResult { scanned: number; applied: number; unreadable: string[]; done: boolean; elapsedMs: number; indexBytes: number }

const BACKFILL_INDEX_MAX_SESSIONS = 32;
const BACKFILL_INDEX_MAX_EVENTS = 20_000;
const BACKFILL_LINK_CACHE_MAX_SESSIONS = 64;
const BACKFILL_LINK_CACHE_MAX_ROWS = 100_000;

function rowState(db: Database): Map<string, { version: number; stamp: string }> {
  return new Map((db.query(`SELECT session, indexed_version AS version, data_stamp AS stamp FROM record_sessions`).all() as Array<{ session: string; version: number; stamp: string }>).map((row) => [row.session, { version: row.version, stamp: row.stamp }]));
}

/** Store-only, resumable migration. Indexing and linking are separate phases,
 * so a slice can never permanently miss a partner seen in a later slice. */
export function backfillForkLinks(store: CarafeStore, opts: ForkBackfillOptions = {}): ForkBackfillResult {
  const now = opts.now ?? Date.now;
  const started = now();
  if (forkBackfillDone(store) && !opts.refresh?.size) return { scanned: 0, applied: 0, unreadable: [], done: true, elapsedMs: 0, indexBytes: indexBytes(store) };
  const limit = opts.limit ?? Number.MAX_SAFE_INTEGER;
  let scanned = 0, applied = 0;
  const unreadable: string[] = [];
  const db = open(store);
  try {
    if (forkBackfillDone(store) && opts.refresh?.size) {
      const states = rowState(db);
      const jobs: Array<{ d: SessionDistillate; events: CarafeEvent[]; unreadable: boolean }> = [];
      for (const id of opts.refresh) {
        const d = readDistillate(store, id);
        if (!d || !isMainClaude(d)) continue;
        const state = states.get(id);
        if (state?.version === FORK_INDEX_SCHEMA_VERSION && state.stamp === dataStamp(d)) continue;
        const events = storedEvents(store, d);
        if (!events) { jobs.push({ d, events: [], unreadable: true }); unreadable.push(id); }
        else jobs.push({ d, events, unreadable: false });
      }
      if (jobs.length) db.transaction(() => { for (const job of jobs) indexSessionRows(db, job.d, job.events, job.unreadable); })();
      return { scanned: 0, applied: 0, unreadable, done: true, elapsedMs: now() - started, indexBytes: indexBytes(store) };
    }
    const sessions = readAllSessions(store).filter(isMainClaude).sort((a, b) => codeUnitCompare(a.sessionId, b.sessionId));
    const states = rowState(db);
    const window = new BackfillEventWindow(store);
    let phase = meta(db, "backfillPhase") ?? "index";
    let cursor = meta(db, "backfillCursor") ?? "";
    if (phase === "index") {
      // The row state is the index cursor: each chunk commits its sessions
      // atomically, so a crash resumes by skipping sessions already indexed at
      // their current stamp. No positional cursor: a session that changes after
      // its chunk, or a new id that sorts first, must still be indexed. The event arrays are released before the next chunk reads.
      let position = 0;
      while (position < sessions.length) {
        const jobs: Array<{ d: SessionDistillate; events: CarafeEvent[]; unreadable: boolean }> = [];
        let chunkEvents = 0;
        let lastSession: string | null = null;
        let stopAfterChunk = false;
        while (position < sessions.length) {
          const original = sessions[position]!;
          const d = persistKnownBirth(store, original);
          sessions[position] = d;
          const state = states.get(d.sessionId);
          if (state?.version === FORK_INDEX_SCHEMA_VERSION && state.stamp === dataStamp(d)) { position++; continue; }
          if (scanned >= limit || (scanned > 0 && opts.maxMs !== undefined && now() - started >= opts.maxMs)) { stopAfterChunk = true; break; }
          const expectedEvents = Math.max(0, d.eventCount);
          if (jobs.length && (jobs.length >= BACKFILL_INDEX_MAX_SESSIONS || chunkEvents + expectedEvents > BACKFILL_INDEX_MAX_EVENTS)) break;
          position++;
          scanned++;
          const events = window.read(d);
          if (!events) { jobs.push({ d, events: [], unreadable: true }); unreadable.push(d.sessionId); }
          else { jobs.push({ d, events, unreadable: false }); chunkEvents += events.length; }
          lastSession = d.sessionId;
        }
        if (jobs.length) {
          db.transaction(() => {
            for (const job of jobs) indexSessionRows(db, job.d, job.events, job.unreadable);
          })();
          for (const job of jobs) window.release(job.events);
          if (lastSession) forkBackfillChunkObserver?.(lastSession);
        }
        if (stopAfterChunk) break;
      }
      const refreshed = rowState(db);
      const complete = sessions.every((d) => refreshed.get(d.sessionId)?.version === FORK_INDEX_SCHEMA_VERSION && refreshed.get(d.sessionId)?.stamp === dataStamp(d));
      if (!complete) return { scanned, applied, unreadable, done: false, elapsedMs: now() - started, indexBytes: indexBytes(store) };
      phase = "link"; cursor = "";
      db.transaction(() => { setMeta(db, "backfillPhase", phase); setMeta(db, "backfillCursor", cursor); })();
    }
    const sessionMap = new Map(sessions.map((d) => [d.sessionId, d]));
    // Link candidates are re-read when evicted. This trades some decompression
    // time for a fixed memory bound instead of retaining every session's rows.
    const movedCache = new BoundedRowCache(16, BACKFILL_LINK_CACHE_MAX_ROWS);
    const linkCache = new BoundedRowCache(BACKFILL_LINK_CACHE_MAX_SESSIONS, BACKFILL_LINK_CACHE_MAX_ROWS);
    const moved = resolveMovedGroups(store, sessionMap, movedCache, window);
    let nextCursor = cursor;
    for (const d of sessions) {
      if (codeUnitCompare(d.sessionId, cursor) <= 0) continue;
      if (scanned >= limit || (scanned > 0 && opts.maxMs !== undefined && now() - started >= opts.maxMs)) break;
      scanned++;
      const link = bestLink(store, db, sessionMap, d, linkCache, moved, window);
      if (opts.apply !== false && writeLinkIfChanged(store, d, link)) { applied++; sessionMap.set(d.sessionId, clearLink(d, link)); }
      nextCursor = d.sessionId;
    }
    if (nextCursor !== cursor) { cursor = nextCursor; db.transaction(() => setMeta(db, "backfillCursor", cursor))(); }
    const finished = sessions.every((d) => codeUnitCompare(d.sessionId, cursor) <= 0);
    if (finished) { db.transaction(() => setMeta(db, "backfillPhase", "done"))(); markDone(store); }
    return { scanned, applied, unreadable, done: finished, elapsedMs: now() - started, indexBytes: indexBytes(store) };
  } finally { db.close(); }
}

function readAllSessions(store: CarafeStore): SessionDistillate[] {
  const out: SessionDistillate[] = [];
  const dir = join(store.root, "distillate", "claude-code");
  let files: string[] = [];
  try { files = readdirSync(dir); } catch { return out; }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, file), "utf8")) as SessionDistillate;
      if (!d.supersededBy) out.push(d);
    } catch { /* corrupt distillates are skipped by the normal listing too */ }
  }
  return out;
}

function indexBytes(store: CarafeStore): number { try { return statSync(dbPath(store)).size; } catch { return 0; } }

export function forkIndexQueryPlan(store: CarafeStore, sessionId: string): unknown[] {
  const db = open(store);
  try {
    const target = db.query(`SELECT session_key AS key FROM record_sessions WHERE session = ?`).get(sessionId) as { key: number } | null;
    if (!target) return [];
    return db.query(`EXPLAIN QUERY PLAN ${PARTNER_QUERY_SQL}`).all(target.key) as unknown[];
  } finally { db.close(); }
}

export function forkIndexDeleteQueryPlan(store: CarafeStore, sessionId: string): unknown[] {
  const db = open(store);
  try {
    const target = db.query(`SELECT session_key AS key FROM record_sessions WHERE session = ?`).get(sessionId) as { key: number } | null;
    if (!target) return [];
    return db.query(`EXPLAIN QUERY PLAN ${DELETE_SESSION_ROWS_SQL}`).all(target.key) as unknown[];
  } finally { db.close(); }
}
