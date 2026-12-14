/**
 * carafe handoff — write a portable Markdown brief from a captured session.
 * The optional recipient label affects console output only.
 */
import { writtenAtOf } from "./since";
import type { PeerTrace } from "./session-collisions";
import { mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { CarafeStore } from "../format/store";
import { readSession } from "../format/sessions";
import { activityTs, listSessions, currentSession, findSession, helperSessionsOf, latestSession, siblingSessions, workspaceKey, type SiblingSession } from "../query/sessions";
import { buildSessionIndex } from "../search/session-index";
import { armReflex } from "../reflex/state";
import { extractPieces, filesOf } from "./pieces";
import { checkLive, type HealthFetcher } from "./live";
import { resolveHealthConsent, type PromptWriter, type TtyReader } from "./consent";
import { findAnswerFiles, questionsText, readAnswerFile, type AnswerFile } from "./answers";
import { healthUrlsFromTrace, stateFromTrace } from "./state";
import { preparedPieces } from "./render";
import { renderHandoff, reposWorkedIn, tokenEstimate, type HelperTrace } from "./render";
import { appendHandoffEvent } from "../board/observe";
import { renderChain } from "./chain";

export interface HandoffOpts {
  store?: CarafeStore;
  /** Optional console label; never passed to the renderer. */
  to?: string;
  thinking?: boolean;
  noArm?: boolean;
  noChain?: boolean;
  live?: boolean;
  noLive?: boolean;
  answers?: string;
  questions?: boolean;
  json?: boolean;
  /** Test seams, and an explicit non-interactive boundary for the web app. */
  interactive?: boolean;
  ttyReader?: TtyReader;
  promptWriter?: PromptWriter;
  fetcher?: HealthFetcher;
  now?: string;
}

/** One non-recursive pointer for the reader of a continued session. The
 * predecessor's content stays in its own handoff; this line only tells the
 * reader where to go next. */
export function handoffPredecessorLine(store: CarafeStore, d: { handoffSourceId?: string; handoffSourceResolved?: boolean }): string | null {
  if (!d.handoffSourceId) return null;
  let source: ReturnType<typeof findSession> = null;
  if (d.handoffSourceResolved !== false) {
    try { source = findSession(store, d.handoffSourceId); } catch { /* never guess a predecessor */ }
  }
  const id = source?.sessionId ?? d.handoffSourceId;
  const title = (source?.title ?? "unresolved predecessor").replace(/[\r\n]+/g, " ").replace(/"/g, '\\"');
  const short = id.slice(0, 10);
  return `This session continues ${short} "${title}"; for the earlier work run: carafe handoff ${short}`;
}

/** A fork's earlier history is a pointer, not a redirect. */
export function forkPredecessorLine(store: CarafeStore, d: { forkOf?: string; forkAtTs?: string }): string | null {
  if (!d.forkOf) return null;
  let source: ReturnType<typeof findSession> = null;
  try { source = findSession(store, d.forkOf); } catch { /* preserve the id */ }
  const id = source?.sessionId ?? d.forkOf;
  const title = (source?.title ?? "unresolved source").replace(/[\r\n]+/g, " ").replace(/"/g, '\\"');
  const at = d.forkAtTs ?? "the first uncopied record";
  return `This fork starts from ${id.slice(0, 10)} "${title}"; its own work begins at ${at}; for the earlier history run: carafe handoff ${id.slice(0, 10)}`;
}

interface HandoffOutput { file: string; predecessorLine: string | null; chars: number }

export async function runHandoff(sessionArg: string, opts: HandoffOpts = {}): Promise<HandoffOutput | undefined> {
  const store = opts.store ?? new CarafeStore();

  const d = sessionArg === "latest"
    ? latestSession(store)
    : sessionArg === "current"
      ? currentSession(store)
      : findSession(store, sessionArg);
  if (!d) {
    const message = `no session found for "${sessionArg}". try: carafe list`;
    if (opts.json) throw new Error(message);
    console.error(message); process.exit(1);
  }
  if (opts.questions && opts.json) throw new Error("--json cannot be combined with --questions");
  if (opts.questions) { console.log(`Resolved session: ${d.sessionId} — ${d.title ?? "(untitled)"}`); console.log(questionsText(store.root, d.sessionId)); return; }

  const events = readSession(store, d.tool, d.sessionId);
  const carriedFiles = new Set(events.flatMap((event) => filesOf(event, d.cwd ?? undefined))).size;
  buildSessionIndex(store, d, events);
  const workedIn = reposWorkedIn(events, extractPieces(events, {}, {}), d.cwd).slice(0, 4).map((repo) => repo.path);
  const siblings = withTopFiles(store, siblingSessions(store, d, undefined, workedIn));
  // The helpers that ran inside this session hold the tool calls for the work it
  // delegated — and therefore, often, the newest state of the repositories.
  const helperTraces: HelperTrace[] = [];
  for (const helper of helperSessionsOf(store, d, undefined, workedIn)) {
    // one unreadable helper must never cost the handoff its other observations
    try { helperTraces.push({ sessionId: helper.sessionId, events: readSession(store, helper.tool, helper.sessionId), cwd: helper.cwd }); } catch { /* skip */ }
  }
  // Redaction is always on inside the renderer (silent same-machine; the review
  // gate is the cross-person path). Tier decided by size: full trace when it
  // fits, orientation-layer + retrieval keys when it doesn't.

  // W1 — the state, CHECKED now. The renderer never runs a command itself: the
  // readings are taken here, once, and handed in. Without `--live` nothing in
  // this call can reach the network.
  const pieces = preparedPieces(events, d.sessionId);
  const healthUrls = healthUrlsFromTrace(events, pieces);
  const explicitLive = opts.live === true && opts.noLive !== true;
  const interactive = opts.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const healthConsent = await resolveHealthConsent({
    root: store.root,
    workspace: workspaceKey(d.cwd),
    urls: healthUrls,
    interactive: interactive && opts.noLive !== true,
    noLive: opts.noLive,
    liveOverride: explicitLive,
    reader: opts.ttyReader,
    write: opts.promptWriter,
    now: opts.now,
  });
  const repoPaths = [...new Set([d.cwd, ...reposWorkedIn(events, pieces, d.cwd).map((r) => r.path), ...helperTraces.flatMap((h) => reposWorkedIn(h.events, preparedPieces(h.events, h.sessionId), h.cwd).map((r) => r.path))].filter((p): p is string => !!p))];
  // the branches the trace itself named: they sort above the ones it never did
  // in Right now's `unpushed:` line, and W2 checks answer sentences against them
  const traceBranches = new Set<string>();
  for (const state of stateFromTrace(events, pieces, { cwd: d.cwd })) {
    for (const name of [state.branch?.value, state.pushed?.value, state.rejected?.value]) if (name && name !== "?") traceBranches.add(name);
  }
  const live = await checkLive(repoPaths, {
    live: explicitLive,
    healthUrls,
    healthConsent,
    knownBranches: traceBranches,
    fetcher: opts.fetcher,
    now: opts.now,
  });

  // W2 — the outgoing agent's own answers, if it wrote any
  const answerPaths = opts.answers ? [opts.answers] : findAnswerFiles(store.root, d.sessionId);
  const answers = answerPaths.map((path) => readAnswerFile(path)).filter((file): file is AnswerFile => file != null);
  const lastMessage = preparedPieces(events, d.sessionId).filter((p) => p.lines.some((l) => /^\*\*(?:user|assistant):\*\*/.test(l))).at(-1)?.ts ?? d.endTs;
  if (!opts.json && sessionArg === "current" && !answers.some((a) => Date.parse(a.writtenAt ?? "") > Date.parse(lastMessage ?? ""))) console.log(questionsText(store.root, d.sessionId));
  const peerTraces: PeerTrace[] = [];
  const answeredAt = writtenAtOf(answers);
  const withChain = !opts.noChain && d.handoffSourceId;
  if (answeredAt != null) for (const peer of listSessions(store)) {
    if (peer.sessionId === d.sessionId || !(Date.parse(activityTs(peer) ?? "") > answeredAt)) continue;
    if (!withChain) {
      try { peerTraces.push({ sessionId: peer.sessionId, title: peer.title, tool: peer.tool, cwd: peer.cwd, events: readSession(store, peer.tool, peer.sessionId) }); } catch { /* unreadable peer */ }
      continue;
    }
    // A large predecessor can also be a peer. Read peers on demand so the
    // head's collision map does not retain every predecessor's events.
    peerTraces.push({ sessionId: peer.sessionId, title: peer.title, tool: peer.tool, cwd: peer.cwd, events: () => {
      try { return readSession(store, peer.tool, peer.sessionId); } catch { return []; }
    } });
  }
  const rendered = renderHandoff(d, events, {
    includeThinking: opts.thinking, now: opts.now, siblings, helperTraces, peerTraces,
    live, answers, answerFacts: { traceBranches, traceUrls: new Set(healthUrls) },
  });
  const fork = forkPredecessorLine(store, d);
  const relationLines = [handoffPredecessorLine(store, d), fork].filter((line): line is string => !!line);
  const plain = [...relationLines, rendered.text].join("\n\n");
  const { tier, lines, redactionHits, tailStartSeq } = rendered;
  if (!opts.noArm) armReflex(store, d, { armedAtSeq: events.at(-1)?.seq ?? 0, tailStartSeq });
  // v6/V8 — the handoff is still written: a session whose agent is gone must
  // still hand off. The person running the command is told what is missing, in
  // the file's own words (the note names the agent's own handover when there is one).
  const noAnswersNote = plain.split("\n").find((line) => line.startsWith("**No outgoing-agent answers.**"));
  if (noAnswersNote) console.error(noAnswersNote.replace(/\*\*/g, ""));

  const dir = join(store.root, "handoffs");
  mkdirSync(dir, { recursive: true });
  const sessionFile = resolve(dir, `${d.sessionId}.md`);
  writeFileSync(sessionFile, plain);
  const chain = withChain
    ? renderChain({ store, head: d, headEvents: events, headPieces: pieces,
        opts: { includeThinking: opts.thinking }, hits: redactionHits })
    : null;
  const text = chain ? chain.prefix + [chain.summary, fork, rendered.text].filter(Boolean).join("\n\n") : plain;
  const outPath = chain ? resolve(dir, `${d.sessionId}.chain.md`) : sessionFile;
  if (chain) writeFileSync(outPath, text);
  const predecessorLine = chain?.summary ?? relationLines.join("\n");
  const output = { file: outPath, predecessorLine: predecessorLine || null, chars: text.length };
  appendHandoffEvent(store.root, d, { path: outPath, tier });

  const totalRedactions = Object.values(redactionHits).reduce((a, b) => a + b, 0);
  const label = opts.to ?? "any agent";

  if (opts.json) {
    const bytes = Buffer.byteLength(text);
    console.log(JSON.stringify({
      file: outPath,
      continue: `Read ${outPath} and continue the work`,
      session: { id: d.sessionId, tool: d.tool, title: d.title ?? null },
      bytes,
      tokensEstimate: Math.round(bytes / 2.7),
      tier,
      redactions: redactionHits,
      answers: answers.length ? "present" : "missing",
      ...(chain ? { sessionFile, chain: chain.ids, stoppedBecause: chain.stoppedBecause } : {}),
    }));
    return output;
  }

  console.log(`
handoff ready → ${label}
  from: ${d.tool} session "${d.title ?? d.sessionId}"
  tier: ${tier === "full" ? "full pure trace" : "LAYERED (orientation + directory + tail; optional full trace retrieval if carafe is installed)"}
  ${lines} trace lines · carries ${carriedFiles} files${totalRedactions ? ` · ${totalRedactions} secret(s) redacted (${Object.keys(redactionHits).join(", ")})` : ""}
  file: ${outPath} (${(Buffer.byteLength(text) / 1024).toFixed(0)}KB ${tokenEstimate(text.length)})${chain ? `\n  this session alone: ${sessionFile}` : ""}
`);

  if (predecessorLine) console.log(`${predecessorLine}\n`);

  console.log(`Read ${outPath} and continue the work\n`);
  return output;
}

/** The files each sibling session touched most. Read from the trace, capped at
 *  three per session — enough to recognise what that session was about. */
function withTopFiles(store: CarafeStore, siblings: SiblingSession[]): SiblingSession[] {
  return siblings.map((sibling) => {
    try {
      const counts = new Map<string, number>();
      for (const event of readSession(store, sibling.tool, sibling.sessionId)) {
        for (const file of filesOf(event, sibling.cwd ?? undefined)) counts.set(file, (counts.get(file) ?? 0) + 1);
      }
      const topFiles = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([file]) => file);
      return { ...sibling, topFiles };
    } catch {
      return sibling; // an unreadable sibling still deserves its line
    }
  });
}
