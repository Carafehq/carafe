import { readStoredDistillate } from "../search/session-index";
import { readSession } from "../format/sessions";
import type { CarafeStore } from "../format/store";
import type { CarafeEvent } from "../format/events";
import type { SessionDistillate } from "../format/distillate";
import { filesOf } from "../handoff/pieces";
import { commandOf, isFailResult, isSuccessResult, isTestCommand } from "../keymoments/signals";
import { redactText } from "../redact/basic";
import type { BoardSession } from "./types";
import { boardTitle } from "./types";
import { appendBoardEvent, boardRoot, readCursor, writeCursor } from "./store";
import { pathRelative } from "./read";
import { workspaceRoot } from "./workspace";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { codexMessageText, codexRenderedRole, codexTwins, type CodexTwins } from "../adapters/codex";

function sessionOf(d: SessionDistillate): BoardSession {
  return { tool: d.tool, id: d.sessionId, title: boardTitle(d.title) };
}

function storedSessions(store: CarafeStore): SessionDistillate[] {
  const out: SessionDistillate[] = [];
  try {
    for (const tool of readdirSync(join(store.root, "distillate"))) {
      let names: string[] = [];
      try { names = readdirSync(join(store.root, "distillate", tool)).filter((name) => name.endsWith(".json")); } catch { continue; }
      for (const name of names) {
        try { out.push(JSON.parse(readFileSync(join(store.root, "distillate", tool, name), "utf8")) as SessionDistillate); } catch { /* skip one */ }
      }
    }
  } catch { /* empty store */ }
  return out;
}

function activityTs(d: Pick<SessionDistillate, "lastActivityTs" | "endTs" | "startTs">): string | null {
  return d.lastActivityTs ?? d.endTs ?? d.startTs ?? null;
}

function userGoal(events: CarafeEvent[], d: SessionDistillate): string {
  if (d.title) return boardTitle(d.title);
  const twins = d.tool === "codex" ? codexTwins(events.map((event) => event.raw)) : null;
  const event = events.find((candidate) => isOwnerEvent(candidate, twins));
  const raw = event?.raw as any;
  const text = event && d.tool === "codex" ? codexMessageText(raw) : raw?.payload?.message ?? raw?.message?.content;
  return boardTitle(typeof text === "string" ? text : "untitled");
}

function userText(event: CarafeEvent): string {
  const raw: any = event.raw;
  if (event.tool === "claude-code") {
    const content = raw?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((item: any) => item?.type === "text").map((item: any) => item.text ?? "").join("\n");
  }
  if (event.tool === "codex") return codexMessageText(raw);
  return typeof raw?.payload?.message === "string" ? raw.payload.message : "";
}

function isOwnerEvent(event: CarafeEvent, twins: CodexTwins | null): boolean {
  if (event.tool === "codex") {
    const role = twins ? codexRenderedRole(event.raw, twins) : null;
    // Preserve support for small synthetic/store fixtures without a native
    // envelope while applying shape+role to every recognized Codex record.
    return role === "user" || (role === null && event.kind === "user" && !(event.raw as any)?.type);
  }
  return event.kind === "user";
}

function decisionText(text: string): boolean {
  return /\b(?:decision\s*:|decided|let['’]?s go with|we['’]?ll use|switch to|rather than|instead of|prefer)\b/i.test(text);
}

function editFiles(event: CarafeEvent, cwd?: string): string[] {
  const raw: any = event.raw;
  const toolRows = event.tool === "claude-code"
    ? (Array.isArray(raw?.message?.content) ? raw.message.content.filter((item: any) => item?.type === "tool_use") : [])
    : event.kind === "tool_use" ? [{ name: raw?.payload?.name, input: raw?.payload?.arguments ?? raw?.payload?.input }] : [];
  const out = new Set<string>();
  for (const row of toolRows) {
    const name = String(row?.name ?? "");
    const customExec = /^exec$/i.test(name) && typeof row?.input === "string" && (/tools\.apply_patch|\*\*\* Begin Patch/.test(row.input));
    if (/^(?:Edit|Write|MultiEdit|apply_patch)$/i.test(name) || customExec) {
      const shaped = event.tool === "claude-code" ? { ...event, raw: { ...raw, message: { ...raw.message, content: [row] } } } : event;
      for (const file of filesOf(shaped, cwd)) out.add(file);
    }
  }
  return [...out];
}

function commandForEvent(event: CarafeEvent): string | null {
  const raw: any = event.raw;
  if (event.tool === "claude-code") {
    const rows = Array.isArray(raw?.message?.content) ? raw.message.content : [];
    const row = rows.find((item: any) => item?.type === "tool_use");
    if (!row) return null;
    const input = row.input;
    const command = input?.cmd ?? input?.command;
    return typeof command === "string" ? command : Array.isArray(command) ? command.join(" ") : null;
  }
  if (event.kind !== "tool_use") return null;
  const input = raw?.payload?.arguments ?? raw?.payload?.input;
  if (raw?.payload?.name === "exec" && typeof input === "string") return commandOf(`→ **exec** ${JSON.stringify(input)}`);
  let parsed = input;
  if (typeof input === "string") { try { parsed = JSON.parse(input); } catch { return input; } }
  const command = parsed?.cmd ?? parsed?.command;
  return typeof command === "string" ? command : Array.isArray(command) ? command.join(" ") : null;
}

function resultText(event: CarafeEvent): string {
  const raw: any = event.raw;
  const content = raw?.message?.content;
  if (event.tool === "claude-code") {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter((item: any) => item?.type === "tool_result").map((item: any) => typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? "")).join("\n");
  }
  const output = raw?.payload?.output ?? raw?.payload?.result ?? raw?.payload?.content ?? "";
  return Array.isArray(output) ? output.map((part: any) => typeof part === "string" ? part : part?.text ?? JSON.stringify(part)).join("\n") : String(output);
}

function isResultEvent(event: CarafeEvent): boolean {
  if (event.kind === "tool_result") return true;
  const content = (event.raw as any)?.message?.content;
  return event.tool === "claude-code" && Array.isArray(content) && content.some((item: any) => item?.type === "tool_result");
}

function traceTs(event: CarafeEvent | undefined): string | undefined {
  return typeof event?.ts === "string" ? event.ts : undefined;
}

function branchOf(event: CarafeEvent): string | null {
  const raw: any = event.raw;
  if (typeof raw?.gitBranch === "string" && raw.gitBranch) return raw.gitBranch;
  if (typeof raw?.payload?.git?.branch === "string" && raw.payload.git.branch) return raw.payload.git.branch;
  if (typeof raw?.payload?.branch === "string" && raw.payload.branch) return raw.payload.branch;
  return null;
}

function appendObservedEvent(root: string, cwd: string, session: BoardSession, kind: string, data: Record<string, unknown>, event: CarafeEvent | undefined, dedupe = false): void {
  appendBoardEvent(root, cwd, session, kind, "observed", data, event?.seq, { dedupe, ts: traceTs(event) });
}

function appendObserved(root: string, cwd: string, d: SessionDistillate, events: CarafeEvent[], cursor: ReturnType<typeof readCursor>): void {
  const session = sessionOf(d);
  const key = `${d.tool}\0${d.sessionId}`;
  const previous = cursor.sessions[key] ?? { seq: -1, branch: null, active: false };
  const freshAll = events.filter((event) => event.seq > previous.seq);
  // A first import may present a months-long 16k-event trace. The board is a
  // live collision surface, not a second historical index: keep the newest
  // bounded tail for detailed observations while still advancing the cursor
  // over the complete imported session.
  const fresh = freshAll.length > 64 ? freshAll.slice(-64) : freshAll;
  const codexMessageTwins = d.tool === "codex" ? codexTwins(events.map((event) => event.raw)) : null;
  if (!previous.active) {
    const first = events.find((event) => isOwnerEvent(event, codexMessageTwins) && (event.raw as any)?.isMeta !== true);
    if (first) {
      appendObservedEvent(root, cwd, session, "session.active", { goal: userGoal(events, d), ...(d.lastActivityTs ? { lastActivityTs: d.lastActivityTs } : {}) }, first, false);
      previous.active = true;
    }
  }
  let branch = previous.branch;
  for (const event of freshAll) {
    const next = branchOf(event);
    if (!next || next === branch) continue;
    appendObservedEvent(root, cwd, session, "branch", { branch: next }, event);
    branch = next;
  }
  // Some older adapters only expose the final branch in the distillate. It is
  // still trace-derived, so anchor the compatibility observation to the last
  // trace event rather than to import time.
  if (!branch && d.gitBranch) {
    const last = events.at(-1);
    appendObservedEvent(root, cwd, session, "branch", { branch: d.gitBranch }, last);
    branch = d.gitBranch;
  }
  previous.branch = branch;
  // An edit may name a scratch file outside the repository. It is not a file
  // in this workspace and must not become a collision or touched-file entry.
  const files = [...new Set(fresh.flatMap((event) => editFiles(event, cwd)).map((file) => pathRelative(cwd, file)).filter((file) => file !== ".." && !file.startsWith("../")))].slice(0, 50);
  const lastEdit = fresh.filter((event) => editFiles(event, cwd).length > 0).at(-1);
  if (files.length) appendObservedEvent(root, cwd, session, "files.touched", { files, ...(d.lastActivityTs ? { lastActivityTs: d.lastActivityTs } : {}) }, lastEdit, false);

  for (const event of fresh) {
    const command = commandForEvent(event);
    if (command && isTestCommand(command)) {
      // Pair with the next result event where possible; command-only events are
      // left unknown rather than inventing a pass/fail claim.
      const result = events.find((candidate) => candidate.seq > event.seq && isResultEvent(candidate));
      if (!result) continue;
      const text = resultText(result);
      const failed = isFailResult(text);
      const passed = isSuccessResult(text) || (!failed && event.tool === "claude-code" && !!text);
      if (failed || passed) appendObservedEvent(root, cwd, session, "tests", { command: command.slice(0, 300), status: failed ? "red" : "green" }, result, false);
    }
    if (/\bgh\s+pr\s+(?:create|merge)\b/i.test(command ?? "")) {
      const output = resultText(events.find((candidate) => candidate.seq > event.seq && isResultEvent(candidate)) ?? event);
      const url = output.match(/https?:\/\/[^\s)]+(?:\/pull\/\d+)/)?.[0];
      const number = output.match(/(?:#|\/pull\/)(\d+)/)?.[1];
      if (url || number) appendObservedEvent(root, cwd, session, "pr", { ...(number ? { number: Number(number) } : {}), ...(url ? { url } : {}) }, event, false);
    }
  }

  if (fresh.length) {
    // The full key-moment extractor is intentionally not run in the watcher:
    // it is quadratic-friendly but far more work than a board warning needs on
    // a 16k-event generated session. Keep the same high-confidence steering
    // cues, clipped and redacted, while indexing remains responsible for the
    // detailed moments.
    for (const event of fresh) if (isOwnerEvent(event, codexMessageTwins)) {
      const text = userText(event).replace(/\s+/g, " ").trim();
      if (!text || !decisionText(text)) continue;
      const quote = redactText(text.slice(0, 160)).text;
      appendObservedEvent(root, cwd, session, "decision", { quote, seq: event.seq }, event, false);
    }
  }
  previous.seq = Math.max(previous.seq, events.at(-1)?.seq ?? previous.seq);
  cursor.sessions[key] = previous;
}

export function observeImported(root: string, cwd: string, distillates: SessionDistillate[], read: (tool: string, id: string) => CarafeEvent[]): void {
  try {
    const cursor = readCursor(root, cwd);
    for (const d of distillates) {
      try { appendObserved(root, cwd, d, read(d.tool, d.sessionId), cursor); } catch { /* fail-silent */ }
    }
    writeCursor(root, cwd, cursor);
  } catch { /* fail-silent */ }
}

export function observeImportedBatches(root: string, cwd: string, batches: Array<{ distillate: SessionDistillate; events: CarafeEvent[] }>): void {
  try {
    const cursor = readCursor(root, cwd);
    for (const batch of batches) {
      try { appendObserved(root, cwd, batch.distillate, batch.events, cursor); } catch { /* fail-silent */ }
    }
    writeCursor(root, cwd, cursor);
  } catch { /* fail-silent */ }
}

/** Seed a newly installed workspace board from recent captured sessions. The
 * writer cursor is also the install marker, so an empty workspace is cheap and
 * still idempotent. */
export function backfillBoardOnInstall(store: CarafeStore, cwd: string, now = Date.now()): { seeded: number; skipped: boolean } {
  try {
    const dir = boardRoot(store.root, cwd);
    const hasBoard = existsSync(dir) && readdirSync(dir).some((file) => file.endsWith(".jsonl") || file === ".cursor.json");
    const cursor = readCursor(store.root, cwd);
    if (hasBoard || cursor.backfillComplete) return { seeded: 0, skipped: true };
    const cutoff = now - 24 * 60 * 60 * 1000;
    const workspace = workspaceRoot(cwd);
    const sessions = storedSessions(store)
      .filter((d) => !d.sidechain && !!d.cwd && workspaceRoot(d.cwd) === workspace && Date.parse(activityTs(d) ?? "") >= cutoff)
      .slice(0, 20);
    for (const d of sessions) {
      try { appendObserved(store.root, cwd, d, readSession(store, d.tool, d.sessionId), cursor); } catch { /* one unreadable session must not block the board */ }
    }
    cursor.backfillComplete = true;
    writeCursor(store.root, cwd, cursor);
    return { seeded: sessions.length, skipped: false };
  } catch { return { seeded: 0, skipped: true }; }
}

export function appendCheckpointEvent(root: string, d: SessionDistillate, data: { seq: number | string; path: string }): void {
  try { appendBoardEvent(root, d.cwd ?? process.cwd(), sessionOf(d), "checkpoint", "observed", data, typeof data.seq === "number" ? data.seq : undefined, { ts: d.lastActivityTs ?? d.endTs ?? d.startTs ?? undefined }); } catch { /* fail-silent */ }
}

export function appendHandoffEvent(root: string, d: SessionDistillate, data: { path: string; tier: string }): void {
  try { appendBoardEvent(root, d.cwd ?? process.cwd(), sessionOf(d), "handoff", "observed", data, undefined, { ts: d.lastActivityTs ?? d.endTs ?? d.startTs ?? undefined }); } catch { /* fail-silent */ }
}

export function appendStatedEvent(root: string, cwd: string, session: BoardSession, kind: "note" | "reserve" | "release", data: Record<string, unknown>): void {
  try { appendBoardEvent(root, cwd, session, kind, "stated", data); } catch { /* fail-silent */ }
}

/** Every import feeds the board — the CLI's `carafe import`, the catch-up import before a
 *  handoff, and the watcher's ticks all end here. Idempotent through the per-writer cursor,
 *  so a session seen twice yields its events once. Never throws: the board is advisory. */
export function observeImportResult(store: CarafeStore, result: { changedSessions: Array<{ tool: string; id: string }>; boardBatches?: Array<{ distillate: SessionDistillate; events: CarafeEvent[] }> }): void {
  try {
    if (result.boardBatches?.length) {
      const groups = new Map<string, Array<{ distillate: SessionDistillate; events: CarafeEvent[] }>>();
      for (const batch of result.boardBatches) if (batch.distillate.cwd) {
        const rows = groups.get(batch.distillate.cwd) ?? [];
        rows.push(batch); groups.set(batch.distillate.cwd, rows);
      }
      for (const [cwd, rows] of groups) observeImportedBatches(store.root, cwd, rows);
      return;
    }
    const groups = new Map<string, SessionDistillate[]>();
    for (const item of result.changedSessions) {
      const d = readStoredDistillate(store, item.tool, item.id);
      if (!d?.cwd) continue;
      const rows = groups.get(d.cwd) ?? [];
      rows.push(d); groups.set(d.cwd, rows);
    }
    for (const [cwd, rows] of groups) observeImported(store.root, cwd, rows, (tool, id) => {
      try { return readSession(store, tool, id); } catch { return []; }
    });
  } catch { /* fail-silent */ }
}
