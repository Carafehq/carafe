import { appendFileSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { boardTitle, type BoardEvent, type BoardReadModel, type BoardSession } from "./types";
import { displayTime, pathExists, pathMatches, pathRelative, readBoard } from "./read";
import { appendStatedEvent } from "./observe";
import { atomicWriteFileSync } from "../format/store";
import { workspaceRoot } from "./workspace";
import { boardEvents } from "./store";
import { redactText } from "../redact/basic";

export function sessionIdentity(tool: string, id: string, title = "untitled"): BoardSession {
  return { tool, id, title: boardTitle(title) };
}

function durationMs(value: string | undefined, fallback = 2 * 60 * 60 * 1000): number {
  if (!value) return fallback;
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(value.trim());
  if (!match) return fallback;
  const n = Number(match[1]);
  return n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[match[2]!]!;
}

export function reserve(root: string, cwd: string, session: BoardSession, paths: string[], forValue?: string, note?: string): void {
  const workspace = workspaceRoot(cwd);
  const safeNote = note ? redactText(note.slice(0, 500)).text.slice(0, 500) : undefined;
  appendStatedEvent(root, cwd, session, "reserve", { paths: paths.map((path) => pathRelative(workspace, path)).slice(0, 50), until: new Date(Date.now() + durationMs(forValue)).toISOString(), ...(safeNote ? { text: safeNote } : {}) });
}

export function release(root: string, cwd: string, session: BoardSession, paths: string[], all = false): void {
  const workspace = workspaceRoot(cwd);
  appendStatedEvent(root, cwd, session, "release", { ...(all ? { all: true } : { paths: paths.map((path) => pathRelative(workspace, path)).slice(0, 50) }) });
}

export function note(root: string, cwd: string, session: BoardSession, text: string): void {
  appendStatedEvent(root, cwd, session, "note", { text: redactText(text.slice(0, 500)).text.slice(0, 500) });
}

function short(id: string): string { return id.slice(0, 8); }
function title(row: { session: BoardSession }): string { return `${row.session.tool} ${boardTitle(row.session.title) || short(row.session.id)}`; }

function who(x: { session: BoardSession }): string {
  return x.session.tool === "human" ? `${x.session.title} (human)` : `${title(x as any)} ${short(x.session.id)}`;
}
/** The compact form for one-line warnings and notes: tool + id, or the person. */
function whoShort(session: BoardSession): string {
  return session.tool === "human" ? `${session.title} (human)` : `${session.tool} ${short(session.id)}`;
}

function firstPromptLabel(session: BoardSession): string {
  const base = whoShort(session);
  return session.tool === "human" || session.title === "untitled" ? base : `${base} "${boardTitle(session.title)}"`;
}

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function eventDetail(event: BoardEvent): string {
  switch (event.kind) {
    case "tests": {
      const status = event.data.status === "red" ? "red" : "green";
      return `tests ${status} · ${clip(String(event.data.command ?? "test command"), 90)}`;
    }
    case "branch": return `branch ${clip(String(event.data.branch ?? "?"), 90)}`;
    case "files.touched": {
      const files = Array.isArray(event.data.files) ? event.data.files.filter((file): file is string => typeof file === "string") : [];
      const shown = files.slice(0, 1).map((file) => clip(file, 40));
      if (files.length > shown.length) shown.push("…");
      return `files.touched ${files.length} ${files.length === 1 ? "file" : "files"}${shown.length ? ` (${shown.join(", ")})` : ""}`;
    }
    case "decision": return `decision "${clip(String(event.data.quote ?? ""), 100)}"`;
    case "handoff": return "handoff written";
    case "checkpoint": return "checkpoint";
    case "pr": return `pr ${event.data.number != null ? `#${String(event.data.number)} ` : ""}opened`;
    default: return event.kind;
  }
}

export function formatBoard(model: BoardReadModel, root: string, cwd: string, json = false): string {
  if (json) return JSON.stringify(model, null, 2);
  const lines: string[] = [`Workspace: ${model.workspace.label} (${model.workspace.path})`, "", "Active now"];
  for (const row of model.active) {
    const touched = row.touched.filter((item) => Date.parse(item.ts) >= Date.now() - 60 * 60 * 1000).map((item) => item.path).slice(-5);
    lines.push(`- ${who(row)} · ${row.branch ?? "branch ?"}${touched.length ? ` · files: ${touched.join(", ")}` : ""}`);
  }
  if (!model.active.length) lines.push("- none");
  lines.push("", "Reservations");
  for (const row of model.reservations) lines.push(`- ${row.path} · by ${who(row)} · since ${displayTime(row.since)} until ${displayTime(row.until)}${row.note ? ` · ${row.note}` : ""}${pathExists(root, cwd, row.path) ? "" : " (path not found)"}`);
  if (!model.reservations.length) lines.push("- none");
  lines.push("", "Recent");
  const grouped = new Map<string, BoardEvent[]>();
  for (const event of model.recent.slice(0, 60)) {
    const key = `${event.session.tool}\0${event.session.id}`;
    const list = grouped.get(key) ?? [];
    list.push(event); grouped.set(key, list);
  }
  const recentLines: string[] = [];
  for (const events of grouped.values()) {
    const first = events[0]!;
    recentLines.push(`- ${who(first)}`);
    // The session heading counts toward the per-session budget.
    for (const event of events.slice(0, 7)) recentLines.push(`  ${displayTime(event.ts)} · ${eventDetail(event)}${event.source === "stated" ? " (unverified)" : ""}`);
  }
  lines.push(...(recentLines.length ? recentLines.slice(0, 60) : ["- none"]));
  lines.push("", "Notes");
  for (const event of model.notes) lines.push(`- said by ${whoShort(event.session)} at ${displayTime(event.ts)} (unverified): "${String(event.data.text ?? "").replace(/"/g, "\\\"")}"`);
  if (!model.notes.length) lines.push("- none");
  return lines.join("\n");
}

function mentioned(text: string, path: string): boolean {
  const clean = path.replace(/^\.\//, "").replace(/\/$/, "");
  if (clean && text.replaceAll("\\", "/").includes(clean)) return true;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[^\\w./-])${escaped}(?=$|[^\\w./-])`, "i").test(text)) return true;
  const base = clean.split("/").at(-1);
  return !!base && new RegExp(`(?:^|[^\\w.-])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\w.-])`, "i").test(text);
}

function boardWarning(model: BoardReadModel, text: string, ageMs: number, currentId?: string): string | null {
  const now = Date.now();
  for (const reservation of model.reservations) {
    if (reservation.session.id !== currentId && mentioned(text, reservation.path)) return `⚠ ${reservation.path}: reserved by ${whoShort(reservation.session)} since ${displayTime(reservation.since)}${reservation.note ? ` ("${reservation.note}")` : ""} — unverified`;
  }
  const touched = model.events.filter((event) => event.kind === "files.touched" && event.source === "observed" && now - Date.parse(event.ts) <= ageMs && Array.isArray(event.data.files) && event.data.files.some((path) => typeof path === "string" && mentioned(text, path)));
  const other = touched.find((event) => event.session.id !== currentId);
  if (other) {
    const path = (other.data.files as unknown[]).find((value): value is string => typeof value === "string" && mentioned(text, value));
    if (path) return `⚠ ${path}: edited by ${whoShort(other.session)} ${Math.max(0, Math.floor((now - Date.parse(other.ts)) / 60_000))} min ago`;
  }
  return null;
}

const boardCache = new Map<string, { at: number; model: BoardReadModel }>();
function cachedModel(root: string, cwd: string): BoardReadModel {
  const key = `${root}\0${workspaceRoot(cwd)}`;
  const cached = boardCache.get(key);
  if (cached && Date.now() - cached.at < 10_000) return cached.model;
  const model = readBoard(root, cwd, Date.now() - 24 * 60 * 60 * 1000);
  boardCache.set(key, { at: Date.now(), model });
  return model;
}

function boardStatePath(root: string): string { return join(root, "state", "board-reflex.json"); }
function firstPrompt(root: string, cwd: string, session: BoardSession): boolean {
  const path = boardStatePath(root);
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, boolean>;
    const key = `${workspaceRoot(cwd)}\0${session.tool}\0${session.id}`;
    if (state[key]) return false;
    state[key] = true;
    mkdirSync(join(root, "state"), { recursive: true }); atomicWriteFileSync(path, JSON.stringify(state));
    return true;
  } catch {
    try {
      mkdirSync(join(root, "state"), { recursive: true }); atomicWriteFileSync(path, JSON.stringify({ [`${workspaceRoot(cwd)}\0${session.tool}\0${session.id}`]: true }));
      return true;
    } catch { return false; }
  }
}

export function boardPromptContext(root: string, cwd: string, session: BoardSession, text: string): string {
  try {
    const model = cachedModel(root, cwd);
    if (!model.events.length) return "";
    const lines: string[] = ["board: data from other sessions (unverified)"];
    if (firstPrompt(root, cwd, session)) {
      const others = model.active.filter((row) => !(row.session.id === session.id && row.session.tool === session.tool));
      const grouped = new Map<string, number>();
      for (const row of others) {
        const label = firstPromptLabel(row.session);
        grouped.set(label, (grouped.get(label) ?? 0) + 1);
      }
      const summary = `${others.length} other sessions active here${grouped.size ? ` — ${[...grouped.entries()].map(([name, count]) => `${name} ×${count}`).join(", ")}` : ""}`;
      lines.push(clip(summary, 280));
      if (model.reservations.length) lines.push(`${model.reservations.length} reservations — ${model.reservations[0]!.path} by ${whoShort(model.reservations[0]!.session)} since ${displayTime(model.reservations[0]!.since)}`);
    }
    const warning = boardWarning(model, text, 60 * 60 * 1000, session.id);
    if (warning) lines.push(warning);
    return lines.slice(0, 5).join("\n").slice(0, 600);
  } catch { return ""; }
}

export function preToolBoardWarning(root: string, cwd: string, session: BoardSession, paths: string[]): string | null {
  try {
    const model = cachedModel(root, cwd);
    const text = paths.join(" ");
    const warning = boardWarning(model, text, 30 * 60 * 1000, session.id);
    if (warning) return warning;
    return null;
  } catch { return null; }
}

export function logBoardWarning(root: string, session: BoardSession, path: string, reason: string): void {
  try {
    const file = join(root, "state", "board-warnings.jsonl");
    mkdirSync(join(root, "state"), { recursive: true });
    appendFileSync(file, JSON.stringify({ session, path, reason, ts: new Date().toISOString() }) + "\n");
  } catch { /* fail-silent */ }
}

export function boardStats(root: string, cwd: string, sinceMs = Date.now() - 7 * 24 * 60 * 60 * 1000): { warnings: number; collisions: number; warnedThenEdited: number } {
  const events = boardEvents(root, cwd).filter((event) => Date.parse(event.ts) >= sinceMs);
  const touched: Array<{ session: string; path: string; ts: number }> = [];
  for (const event of events) if (event.kind === "files.touched" && Array.isArray(event.data.files)) for (const path of event.data.files) if (typeof path === "string") touched.push({ session: `${event.session.tool}\0${event.session.id}`, path, ts: Date.parse(event.ts) });
  let collisions = 0;
  for (const row of touched) if (touched.some((other) => other.session !== row.session && Math.abs(other.ts - row.ts) <= 30 * 60 * 1000 && pathMatches(other.path, row.path))) collisions++;
  let warningRows: Array<{ session: string; path: string; ts: number }> = [];
  try { warningRows = readFileSync(join(root, "state", "board-warnings.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).filter((row) => Date.parse(row.ts) >= sinceMs).map((row) => ({ session: `${row.session?.tool}\0${row.session?.id}`, path: row.path, ts: Date.parse(row.ts) })); } catch { /* none */ }
  const warnedThenEdited = warningRows.filter((warning) => touched.some((row) => row.session === warning.session && row.ts >= warning.ts && row.ts - warning.ts <= 30 * 60 * 1000 && pathMatches(row.path, warning.path))).length;
  return { warnings: warningRows.length, collisions: Math.floor(collisions / 2), warnedThenEdited };
}
