import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { hostname, userInfo } from "os";
import { basename, join } from "path";
import { randomUUID } from "crypto";
import { atomicWriteFileSync } from "../format/store";
import { workspaceKey, workspaceRoot } from "./workspace";
import type { BoardEvent, BoardSession, WriterRecord, WorkspaceRecord } from "./types";

export function boardRoot(root: string, cwd: string): string {
  return join(root, "board", workspaceKey(cwd));
}

export function ensureWorkspace(root: string, cwd: string): { dir: string; record: WorkspaceRecord } {
  const path = workspaceRoot(cwd);
  const dir = join(root, "board", workspaceKey(path));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "workspace.json");
  let record: WorkspaceRecord | null = null;
  try { record = JSON.parse(readFileSync(file, "utf8")) as WorkspaceRecord; } catch { /* first writer */ }
  if (!record || record.path !== path) {
    record = { path, label: basename(path) || path, createdAt: new Date().toISOString() };
    try { const fd = openSync(file, "wx"); try { writeFileSync(fd, JSON.stringify(record, null, 2) + "\n"); } finally { closeSync(fd); } }
    catch { try { record = JSON.parse(readFileSync(file, "utf8")) as WorkspaceRecord; } catch { /* best effort */ } }
  }
  return { dir, record: record ?? { path, label: basename(path) || path, createdAt: new Date().toISOString() } };
}

export function writerRecord(root: string): WriterRecord {
  const dir = join(root, "state");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "writer.json");
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as WriterRecord;
    if (parsed?.id && parsed.host && parsed.user && parsed.createdAt) return parsed;
  } catch { /* first writer */ }
  const record: WriterRecord = { id: randomUUID(), host: hostname(), user: userInfo().username, createdAt: new Date().toISOString() };
  try {
    const fd = openSync(path, "wx");
    try { writeFileSync(fd, JSON.stringify(record, null, 2) + "\n"); } finally { closeSync(fd); }
    return record;
  } catch {
    try { return JSON.parse(readFileSync(path, "utf8")) as WriterRecord; } catch { return record; }
  }
}

function eventKey(event: Pick<BoardEvent, "session" | "kind" | "seq">): string | null {
  return event.seq === undefined ? null : `${event.session.tool}\0${event.session.id}\0${event.kind}\0${event.seq}`;
}

function allEventLines(dir: string): BoardEvent[] {
  let files: string[] = [];
  try { files = readdirSync(dir).filter((file) => file.endsWith(".jsonl")); } catch { return []; }
  const out: BoardEvent[] = [];
  for (const file of files) {
    try {
      for (const line of readFileSync(join(dir, file), "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line) as BoardEvent); } catch { /* skip one corrupt line */ }
      }
    } catch { /* fail-silent board reads */ }
  }
  return out;
}

export function appendBoardEvent(root: string, cwd: string, session: BoardSession, kind: string, source: "observed" | "stated", data: Record<string, unknown>, seq?: number, opts: { dedupe?: boolean; ts?: string } = {}): BoardEvent | null {
  try {
    const { dir } = ensureWorkspace(root, cwd);
    const writer = writerRecord(root);
    const event: BoardEvent = { v: 1, id: randomUUID(), ts: opts.ts ?? new Date().toISOString(), writer: writer.id, session, ...(seq === undefined ? {} : { seq }), kind, source, data };
    const key = eventKey(event);
    if (opts.dedupe !== false && key && allEventLines(dir).some((old) => eventKey(old) === key)) return null;
    // appendFileSync opens the file with append semantics; each event is one
    // write, so writers cannot rewrite one another's lines.
    appendFileSync(join(dir, `${writer.id}.jsonl`), JSON.stringify(event) + "\n");
    return event;
  } catch { return null; }
}

export function cursorPath(root: string, cwd: string, writerId = writerRecord(root).id): string {
  return join(boardRoot(root, cwd), ".cursor.json");
}

export interface BoardCursorSession { seq: number; branch: string | null; active: boolean }
export interface BoardCursor { sessions: Record<string, BoardCursorSession>; backfillComplete?: boolean }

export function readCursor(root: string, cwd: string, writerId?: string): BoardCursor {
  try {
    const id = writerId ?? writerRecord(root).id;
    const parsed = JSON.parse(readFileSync(cursorPath(root, cwd, id), "utf8")) as BoardCursor & { writers?: Record<string, BoardCursor> };
    if (parsed.writers?.[id]) return { sessions: parsed.writers[id]!.sessions ?? {}, backfillComplete: parsed.writers[id]!.backfillComplete };
    return { sessions: parsed.sessions ?? {}, backfillComplete: parsed.backfillComplete };
  } catch { return { sessions: {} }; }
}

export function writeCursor(root: string, cwd: string, cursor: BoardCursor, writerId?: string): void {
  try {
    const id = writerId ?? writerRecord(root).id;
    const path = cursorPath(root, cwd, id);
    mkdirSync(join(path, ".."), { recursive: true });
    let writers: Record<string, BoardCursor> = {};
    try { writers = (JSON.parse(readFileSync(path, "utf8")) as { writers?: Record<string, BoardCursor> }).writers ?? {}; } catch { /* first cursor */ }
    writers[id] = cursor;
    atomicWriteFileSync(path, JSON.stringify({ sessions: cursor.sessions, backfillComplete: cursor.backfillComplete, writers }));
  } catch { /* observer must never affect capture */ }
}

export function boardEvents(root: string, cwd: string): BoardEvent[] {
  try {
    const { dir } = ensureWorkspace(root, cwd);
    return allEventLines(dir).sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
  } catch { return []; }
}
