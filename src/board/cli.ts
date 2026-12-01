import { hostname, userInfo } from "os";
import { CarafeStore } from "../format/store";
import { currentSession } from "../query/sessions";
import { redactText } from "../redact/basic";
import { boardStats, formatBoard, note, release, reserve, sessionIdentity } from "./surface";
import { backfillBoardOnInstall } from "./observe";
import { readBoard } from "./read";

function caller(store: CarafeStore): ReturnType<typeof sessionIdentity> {
  let found: ReturnType<typeof currentSession> = null;
  try { found = currentSession(store); } catch { /* no unambiguous hook caller: this is a human */ }
  return found ? sessionIdentity(found.tool, found.sessionId, found.title ?? "untitled") : sessionIdentity("human", `${userInfo().username}@${hostname()}`, userInfo().username);
}

function duration(value: string | undefined): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(value ?? "24h");
  if (!m) return 24 * 60 * 60 * 1000;
  return Number(m[1]) * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2]!]!;
}

export function runBoardCommand(args: { cwd?: string; since?: string; json?: boolean; stats?: boolean }): number {
  const store = new CarafeStore();
  const cwd = args.cwd ?? process.cwd();
  if (args.stats) {
    const stats = boardStats(store.root, cwd, Date.now() - duration(args.since));
    console.log(args.json ? JSON.stringify(stats, null, 2) : `warnings emitted: ${stats.warnings}\ncollisions observed: ${stats.collisions}\nwarned sessions that edited again: ${stats.warnedThenEdited}`);
    return 0;
  }
  backfillBoardOnInstall(store, cwd);
  console.log(formatBoard(readBoard(store.root, cwd, Date.now() - duration(args.since)), store.root, cwd, !!args.json));
  return 0;
}

export function runBoardMutation(command: "note" | "reserve" | "release", values: string[], opts: { cwd?: string; forValue?: string; note?: string; all?: boolean }): number {
  const store = new CarafeStore();
  const cwd = opts.cwd ?? process.cwd();
  const session = caller(store);
  if (command === "note") {
    const text = values.join(" ").trim();
    if (!text) { console.error('usage: carafe note "text"'); return 1; }
    note(store.root, cwd, session, redactText(text).text);
    return 0;
  }
  if (command === "reserve") {
    if (!values.length) { console.error("usage: carafe reserve <path...> [--for 2h] [--note TEXT]"); return 1; }
    reserve(store.root, cwd, session, values, opts.forValue, opts.note ? redactText(opts.note).text : undefined);
    return 0;
  }
  if (!opts.all && !values.length) { console.error("usage: carafe release <path...> | --all"); return 1; }
  release(store.root, cwd, session, values, !!opts.all);
  return 0;
}
