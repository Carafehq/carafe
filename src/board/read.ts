import { existsSync, statSync } from "fs";
import { isAbsolute, join, relative } from "path";
import { boardEvents, ensureWorkspace } from "./store";
import type { BoardEvent, BoardReadModel, BoardReservation, BoardSession, BoardSessionView } from "./types";
import { boardTitle } from "./types";
import { activityTs, listSessions } from "../query/sessions";
import { workspaceRoot } from "./workspace";

export function pathRelative(workspace: string, value: string): string {
  const raw = value.replaceAll("\\", "/");
  const rel = isAbsolute(raw) ? relative(workspace, raw).replaceAll("\\", "/") : raw.replace(/^\.\//, "");
  return rel || ".";
}

export function pathMatches(left: string, right: string): boolean {
  const a = left.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  const b = right.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function sessionKey(session: BoardSession): string { return `${session.tool}\0${session.id}`; }
function recentTs(event: BoardEvent, since: number): boolean { return Date.parse(event.ts) >= since; }

export function readBoard(root: string, cwd: string, sinceMs = Date.now() - 24 * 60 * 60 * 1000): BoardReadModel {
  const { record } = ensureWorkspace(root, cwd);
  const events = boardEvents(root, cwd).filter((event) => recentTs(event, sinceMs));
  const helperKeys = new Set<string>();
  try {
    for (const d of listSessions({ root } as any)) if (d.sidechain || d.sessionId.startsWith("agent-")) helperKeys.add(`${d.tool}\0${d.sessionId}`);
  } catch { /* board remains readable without distillates */ }
  const isHelper = (session: { tool: string; id: string }): boolean => session.id.startsWith("agent-") || helperKeys.has(`${session.tool}\0${session.id}`);
  const visibleEvents = events.filter((event) => !isHelper(event.session));
  const distillateActivity = new Map<string, { ts: string; title: string; branch: string | null }>();
  try {
    for (const d of listSessions({ root } as any)) {
      if (d.sidechain || d.sessionId.startsWith("agent-")) continue;
      if (!d.cwd || workspaceRoot(d.cwd) !== record.path) continue;
      const ts = activityTs(d);
      if (ts) distillateActivity.set(`${d.tool}\0${d.sessionId}`, { ts, title: boardTitle(d.title), branch: d.gitBranch });
    }
  } catch { /* synthetic/manual board stores may have no distillates */ }
  const bySession = new Map<string, BoardSessionView>();
  for (const event of visibleEvents) {
    const key = sessionKey(event.session);
    const row = bySession.get(key) ?? { session: event.session, writer: event.writer, latestTs: event.ts, branch: null, touched: [], active: false };
    if (event.ts > row.latestTs) row.latestTs = event.ts;
    row.writer = event.writer;
    if (event.kind === "branch") row.branch = typeof event.data.branch === "string" ? event.data.branch : row.branch;
    if (event.kind === "files.touched" && Array.isArray(event.data.files)) {
      for (const file of event.data.files) if (typeof file === "string") row.touched.push({ path: file, ts: event.ts });
    }
    bySession.set(key, row);
  }
  // A session can be genuinely active even when its first board observation is
  // outside the requested Recent window (for example, a quiet session whose
  // latest user turn was imported later). The distillate is the source of
  // truth for this status, so retain that session in the model as well.
  for (const [key, d] of distillateActivity) if (!bySession.has(key)) {
    const [tool, id] = key.split("\0");
    bySession.set(key, { session: { tool: tool!, id: id!, title: d.title }, writer: "", latestTs: d.ts, branch: d.branch, touched: [], active: false });
  }
  // A branch event may predate the Recent window, or older adapters may never
  // have emitted one. The distillate remains the authoritative known branch.
  for (const [key, d] of distillateActivity) {
    const row = bySession.get(key);
    if (row && !row.branch) row.branch = d.branch;
  }
  const activeCutoff = Date.now() - 30 * 60 * 1000;
  for (const row of bySession.values()) {
    if (row.session.tool === "human") { row.active = false; continue; }
    const key = sessionKey(row.session);
    const activity = distillateActivity.get(key)?.ts ?? row.latestTs;
    row.active = Date.parse(activity) >= activeCutoff;
  }

  const reservations = new Map<string, BoardReservation>();
  const notes: BoardEvent[] = [];
  for (const event of events) {
    if (event.kind === "note") notes.push(event);
    if (event.kind === "reserve") {
      const paths = Array.isArray(event.data.paths) ? event.data.paths.filter((p): p is string => typeof p === "string") : [];
      const until = typeof event.data.until === "string" ? event.data.until : event.ts;
      const note = typeof event.data.text === "string" ? event.data.text : undefined;
      for (const path of paths) reservations.set(`${sessionKey(event.session)}\0${path}`, { path, until, since: event.ts, ...(note ? { note } : {}), session: event.session, writer: event.writer });
    }
    if (event.kind === "release") {
      const all = event.data.all === true;
      const paths = Array.isArray(event.data.paths) ? event.data.paths.filter((p): p is string => typeof p === "string") : [];
      for (const key of [...reservations.keys()]) if (key.startsWith(`${sessionKey(event.session)}\0`) && (all || paths.includes(key.split("\0").at(-1)!))) reservations.delete(key);
    }
  }
  const liveReservations = [...reservations.values()].filter((row) => Date.parse(row.until) > Date.now());
  return { workspace: record, events, active: [...bySession.values()].filter((row) => row.active), reservations: liveReservations, notes: notes.reverse(), recent: visibleEvents.slice().reverse() };
}

export function pathExists(root: string, cwd: string, path: string): boolean {
  try { return existsSync(join(ensureWorkspace(root, cwd).record.path, path)); } catch { return false; }
}

export function displayTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "?";
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  // Only today's events are a bare time: anything older names its day, so a
  // "Recent" list spanning days cannot read as one afternoon.
  return sameDay ? hm : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hm}`;
}
