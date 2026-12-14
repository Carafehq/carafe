/** Historical context only. The live handoff renderer runs once, for the head. */
import { existsSync, readFileSync, statSync } from "fs";
import { basename } from "path";
import { BARE_COMMAND_RE, handoffOpener } from "../adapters/types";
import type { SessionDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";
import { readSession } from "../format/sessions";
import type { CarafeStore } from "../format/store";
import { CHAPTER_TITLE_CHARS, chapterOf, chapterTitles, sessionChapters } from "../keymoments/chapters";
import { extractMoments, type KeyMoment } from "../keymoments/extract";
import { detectProhibitions } from "../keymoments/instructions";
import { clip, normalizeSentence } from "../keymoments/signals";
import { activityTs, AmbiguousSessionIdError, findSession, listWithHierarchy, storedIds } from "../query/sessions";
import { mergeHits, redactText } from "../redact/basic";
import { findAnswerFiles } from "./answers";
import { boundCalls } from "./calls";
import { tsIndex } from "./dates";
import { hasCausalCue, isDeadEndSentence, withoutDoubleLabelled } from "./orient";
import { ownerFacingText, type EventPieces, type PieceOpts } from "./pieces";
import { buildBlocks, goalText, isUserPiece, lessonExplainer, preparedPieces, uniquePrefix } from "./render";
import { pushesFromTrace } from "./state";

export const CHAIN_MAX_SESSIONS = 8;
export const CHAIN_MAX_CHARS = 20_000;
export const CHAIN_MAX_LINES = 150;

type Hits = Record<string, number>;
const singleLine = (s: string) => s.replace(/\s+/g, " ").trim();
const day = (ts?: string | null) => ts && Number.isFinite(Date.parse(ts)) ? new Date(ts).toISOString().slice(0, 10) : "unknown";
const show = (id: string, seq: number | string) => `carafe show ${id} --seq ${seq}`;

// Metadata and answer files do not pass through preparedPieces. Scrub before
// clipping so a secret straddling an excerpt boundary is still recognized.
function scrub(text: string, hits: Hits): string {
  const result = redactText(text);
  mergeHits(hits, result.hits);
  return result.text;
}

function walk(store: CarafeStore, head: SessionDistillate) {
  const sessions = [head];
  const seen = new Set([head.sessionId]);
  let stoppedBecause: string | null = null;
  let current = head;
  while (current.handoffSourceId) {
    const id = current.handoffSourceId;
    if (sessions.length === CHAIN_MAX_SESSIONS) {
      stoppedBecause = `depth cap of ${CHAIN_MAX_SESSIONS} sessions reached`;
      break;
    }
    if (current.handoffSourceResolved === false) {
      stoppedBecause = `unresolved predecessor ${id}`;
      break;
    }
    let source;
    try {
      source = findSession(store, id);
    } catch (error) {
      if (!(error instanceof AmbiguousSessionIdError)) throw error;
      stoppedBecause = `unresolved predecessor ${id} (ambiguous id)`;
      break;
    }
    if (!source || !existsSync(store.sessionPath(source.tool, source.sessionId))) {
      stoppedBecause = `predecessor ${id} missing from the store`;
      break;
    }
    if (seen.has(source.sessionId)) {
      stoppedBecause = `${source.sessionId === current.sessionId ? "self-link" : "cycle"} at ${source.sessionId}`;
      break;
    }
    sessions.push(source);
    seen.add(source.sessionId);
    current = source;
  }
  return { sessions: sessions.reverse(), stoppedBecause };
}

function newestAnswers(root: string, id: string, hits: Hits) {
  const files = findAnswerFiles(root, id).flatMap(path => {
    try { return [{ path, time: statSync(path).mtimeMs }]; } catch { return []; }
  });
  const newest = files.sort((a, b) => b.time - a.time)[0];
  if (!newest) return null;
  let body: string;
  try { body = readFileSync(newest.path, "utf8"); } catch { return null; }
  const excerpt = scrub(body, hits).slice(0, 1200).trimEnd().replace(/\r\n?/g, "\n");
  return { file: singleLine(scrub(basename(newest.path), hits)), text: `### Answers (written by that agent at ${new Date(newest.time).toISOString()}; not re-checked)\n> ${excerpt.replaceAll("\n", "\n> ")}` };
}

function ownerText(piece: EventPieces): string {
  return singleLine(piece.lines.filter(line => line.startsWith("**user:**")).map(ownerFacingText).join(" "));
}

function hasContent(text: string): boolean {
  return text.length >= 24 && !BARE_COMMAND_RE.test(text) && !/^(?:[0-9]+|yes|no)[.!?]*$/i.test(text) && !handoffOpener(text);
}

function predecessorGoal(pieces: EventPieces[], sourceId: string | undefined, short: (id: string) => string) {
  const goal = goalText(pieces);
  if (!goal) return "(no goal recorded)";
  const opener = handoffOpener(goal.text);
  if (!opener) return singleLine(goal.text);
  for (const piece of pieces) {
    if (piece.seq <= goal.seq || !isUserPiece(piece)) continue;
    const text = ownerText(piece);
    if (hasContent(text)) return text;
  }
  return `continues ${short(sourceId ?? opener.sourceId)}`;
}

interface Row { start: number; end: number; text: string }
const row = (seq: number, text: string, end = seq): Row => ({ start: seq, end, text });

function lessons(d: SessionDistillate, events: CarafeEvent[], pieces: EventPieces[], pool: KeyMoment[], id: string) {
  const explain = lessonExplainer(d, events, pieces, []);
  const rows = new Map<string, Row>();
  for (const moment of withoutDoubleLabelled(pool).reverse()) {
    if (!["decision", "deadend", "breakthrough"].includes(moment.kind)) continue;
    const lesson = explain(moment);
    if (!lesson) continue;
    const text = clip(singleLine(lesson.text), 400);
    if (moment.kind === "deadend" && !isDeadEndSentence(text)) continue;
    if (rows.has(text) && moment.kind !== "deadend") continue;
    const label = moment.kind === "deadend" ? "dead end" : moment.kind;
    rows.set(text, row(lesson.seq, `- ${label}: ${text} — ${show(id, lesson.seq)}`));
  }
  return [...rows.values()];
}

/** Only captured commands and results, with no git verification or age window. */
function observations(d: SessionDistillate, events: CarafeEvent[], pieces: EventPieces[], id: string, hits: Hits) {
  const rows = pushesFromTrace(events, pieces, { cwd: d.cwd }).map(push => ({
    seq: push.seq,
    text: `push · ${scrub(push.repo, hits)} · ${push.ref}${push.hash ? " · " + push.hash : ""}${push.noOutput ? " (no output captured)" : ""}`,
  }));
  for (const call of boundCalls(events, pieces)) {
    if (!call.command || !/\bgit\b[^;]*\bcommit\b/.test(call.command)) continue;
    const commit = /^\s*\[[^\]\n]+ ([a-f\d]{7,40})\]\s+(.+)$/im.exec(call.result ?? "");
    if (commit) rows.push({ seq: call.seq, text: `commit · ${commit[1]} · ${commit[2]}` });
  }
  return rows.sort((a, b) => b.seq - a.seq).map(item => row(item.seq, `- ${clip(singleLine(item.text), 240)} — ${show(id, item.seq)}`));
}

// Keep the retrieval range even for rows discarded by a selection limit.
// Rows are stored newest first, but the outline reads chronologically.
class Group {
  private ranges: string[] = [];
  private total: number;
  visible: number;

  constructor(private kind: string, private rows: Row[], private outline = false, limit = CHAIN_MAX_LINES) {
    this.total = rows.length;
    this.visible = Math.min(limit, this.total);
    // For each possible number of visible rows, remember the span of the
    // omitted suffix. Rules and lessons aren't necessarily ordered by seq.
    let start = Infinity, end = -Infinity;
    for (let i = rows.length - 1; i >= 0; i--) {
      start = Math.min(start, rows[i]!.start);
      end = Math.max(end, rows[i]!.end);
      if (i <= this.visible) this.ranges[i] = `${start}-${end}`;
    }
    rows.length = this.visible;
  }

  lines(id: string): string[] {
    const lines = this.rows.slice(0, this.visible).map(item => item.text);
    const count = this.total - this.visible;
    if (count) {
      const kind = count === 1 ? this.kind.replace(/s(?= |$)/, "") : this.kind;
      lines.push(`… ${count} more ${kind} — ${show(id, this.ranges[this.visible]!)}`);
    }
    return this.outline ? lines.reverse() : lines;
  }
}

interface PredecessorInput {
  store: CarafeStore;
  d: SessionDistillate;
  sourceId?: string;
  next: SessionDistillate;
  short: (id: string) => string;
  title: string;
  siblings: Array<{ session: string; title: string; date: string }>;
  headRules: Set<string>;
  opts: PieceOpts;
  hits: Hits;
}

/** Keep only bounded text between iterations, never an event or piece array. */
function predecessor(input: PredecessorInput) {
  const { store, d, next, short, title, siblings, headRules, opts, hits } = input;
  const id = short(d.sessionId);
  const events = readSession(store, d.tool, d.sessionId);
  const pieces = preparedPieces(events, d.sessionId, opts, hits);
  const goal = clip(predecessorGoal(pieces, input.sourceId, short), 600);
  const cut = Date.parse(next.startTs ?? "");
  const unknown = !Number.isFinite(cut);
  const times = tsIndex(events);
  const set = extractMoments({ events, pieces });
  const chapters = sessionChapters(events, pieces, {}, set);
  const titles = chapterTitles(events, pieces, chapters, buildBlocks(events, pieces), set.moments,
    subject => redactText(subject).text); // preparedPieces already counted command hits
  const before: Row[] = [], later: Row[] = [];
  // A straddling chapter belongs to the successor's unseen work. Use every
  // recorded time, even if the last record has no time or arrived out of order.
  const afterChapters = new Set<number>();
  for (const event of events) {
    if (Date.parse(event.ts ?? "") > cut) afterChapters.add(chapterOf(chapters, event.seq).index);
  }
  for (const chapter of chapters) {
    const { index, startSeq, endSeq, turns, commits } = chapter;
    const name = singleLine(titles.get(index) ?? `Chapter ${index}`);
    const label = handoffOpener(name) ? clip(goal, CHAPTER_TITLE_CHARS) : name;
    const target = afterChapters.has(index) ? later : before;
    const start = day(chapter.startTs), end = day(chapter.endTs);
    const span = start === end ? start : `${start} – ${end}`;
    target.push(row(startSeq, `- ${span} UTC · ${label} · ${turns} turns${commits ? `, ${commits} commits` : ""} — ${show(id, `${startSeq}-${endSeq}`)}`, endSeq));
  }
  // Only undated events inherit the chapter's side. Timed events retain the
  // strict cut for the counts, observed commands and lesson lookahead.
  function side(seq: number): number {
    if (unknown) return -1;
    const at = Date.parse(times.get(seq) ?? "");
    return Number.isFinite(at) ? at - cut : afterChapters.has(chapterOf(chapters, seq).index) ? 1 : -1;
  }
  const prior = events.filter(e => side(e.seq) < 0);
  const earlier = pieces.filter(p => side(p.seq) < 0);
  const pool = set.moments.filter(m => side(m.seq) < 0 && side(m.endSeq ?? m.seq) < 0);
  const rules = detectProhibitions(events, pieces, set.context, hasCausalCue)
    .filter(rule => !rule.assistant && !headRules.has(normalizeSentence(rule.text)))
    .map(rule => row(rule.seq, `- Do not (${id}, ${day(times.get(rule.seq))} UTC) · "${rule.text}" — ${show(id, rule.seq)}`));
  const after = events.filter(e => side(e.seq) > 0);
  const recent = pieces.filter(p => side(p.seq) > 0);
  const turns = recent.filter(isUserPiece);
  const messages = turns.flatMap(piece => {
    const text = ownerText(piece);
    if (!hasContent(text) || headRules.has(normalizeSentence(text))) return [];
    return [row(piece.seq, `- ${day(piece.ts)} UTC · Owner: ${clip(text, 200)}`)];
  }).reverse();
  const dates = after.filter(e => Number.isFinite(Date.parse(e.ts ?? "")));
  return {
    id, tool: d.tool, title, goal, siblings, collapseSiblings: false,
    activity: `${day(d.startTs)} – ${day(activityTs(d))} UTC · ${events.length} events · handed off to ${short(next.sessionId)} at ${unknown ? "unknown time" : next.startTs}`,
    unknown,
    before: new Group("chapters before the handoff", before.reverse(), true),
    lessons: new Group("lessons before the handoff", lessons(d, prior, earlier, pool, id), false, 4),
    answers: newestAnswers(store.root, d.sessionId, hits),
    rules: new Group("owner rules", rules),
    after: after.length ? [
      `### ${id} kept working after it handed off; the next session never saw this`,
      `${after.length} events · ${turns.length} turns · ${day(dates[0]?.ts)} – ${day(dates.at(-1)?.ts)} UTC · ${show(id, `${after[0]!.seq}-${after.at(-1)!.seq}`)}`,
    ] : [],
    later: new Group("chapters after the handoff", later.reverse(), true),
    messages: new Group("owner messages after the handoff", messages, false, 4),
    shipped: new Group("git observations after the handoff", observations(d, after, recent, id, hits)),
  };
}

type Section = ReturnType<typeof predecessor>;

function siblingLines(s: Section): string[] {
  const label = (sibling: Section["siblings"][number]) => `${sibling.session} "${sibling.title}" · ${sibling.date} UTC`;
  if (!s.collapseSiblings) return s.siblings.map(other => `- Also continued by ${label(other)}`);
  const newest = s.siblings.slice(0, 2).map(label).join(", ");
  return [`- Also continued by ${s.siblings.length} other sessions — carafe list · newest: ${newest}`];
}

function sectionText(s: Section): string {
  const before = [...s.before.lines(s.id), ...s.lessons.lines(s.id)];
  return [
    `## ${s.tool} ${s.id} "${s.title}"`, s.activity, `Goal: ${s.goal}`,
    ...(before.length || s.unknown ? ["### Before the handoff"] : []),
    ...(s.unknown ? ["(the next session's start time is unknown, so work after the handoff can't be separated)"] : []),
    ...before, ...(s.answers ? [s.answers.text] : []), ...s.rules.lines(s.id),
    ...s.after, ...s.later.lines(s.id), ...s.messages.lines(s.id), ...s.shipped.lines(s.id),
    ...siblingLines(s), "", "",
  ].join("\n");
}

const lines = (text: string) => text.split("\n").length - 1;

function fit(s: Section, chars: number, maxLines: number): string {
  let text = sectionText(s);
  const over = (value: string) => value.length > chars || lines(value) > maxLines;
  const removed: Group[] = [];
  for (const group of [s.lessons, s.before, s.answers, s.messages, s.shipped, s.rules, s.later]) {
    if (!over(text)) break;
    if (group instanceof Group) {
      while (over(text) && group.visible) {
        group.visible--;
        removed.push(group);
        text = sectionText(s);
      }
    } else if (group) {
      // Answers are a separate file, with no trace seq to point at.
      group.text = `… answers excerpt omitted — ${group.file}`;
      text = sectionText(s);
    }
  }
  // Dropping a multiline answer can free enough room to restore chapters.
  // Prefer actual content whenever it fits in place of an omission pointer.
  for (const group of removed.reverse()) {
    group.visible++;
    const restored = sectionText(s);
    if (over(restored)) group.visible--;
    else text = restored;
  }
  return text;
}

interface ChainInput {
  store: CarafeStore;
  head: SessionDistillate;
  headEvents: CarafeEvent[];
  headPieces: EventPieces[];
  opts: PieceOpts;
  hits: Hits;
}

export function renderChain({ store, head, headEvents, headPieces, opts, hits }: ChainInput) {
  const { sessions, stoppedBecause: stop } = walk(store, head);
  if (sessions.length < 2) return null;
  const { continuedBy } = listWithHierarchy(store);
  const stoppedBecause = stop && singleLine(scrub(stop, hits));
  const ids = sessions.map(d => d.sessionId);
  // findSession searches *all* stored ids, including those hidden by list.
  // A strict extension forces the exact id, which wins over prefix matches.
  const stored = new Set(storedIds(store).map(entry => entry.id));
  const peers = [...stored];
  const short = (id: string) => {
    const prefix = uniquePrefix(id, peers);
    // An exact legacy id may itself redirect to this canonical session.
    for (let n = 8; n < prefix.length; n++) {
      const candidate = id.slice(0, n);
      if (stored.has(candidate) && findSession(store, candidate)?.sessionId === id) return candidate;
    }
    return prefix;
  };
  const title = (d: SessionDistillate) => clip(singleLine(scrub(d.title ?? "(untitled)", hits)).replaceAll('"', '\\"'), 160);
  const headRules = new Set(detectProhibitions(headEvents, headPieces, undefined, hasCausalCue)
    .filter(rule => !rule.assistant).map(rule => normalizeSentence(rule.text)));
  const sections = sessions.slice(0, -1).map((d, i) => {
    const siblings = (continuedBy[d.sessionId] ?? [])
      .filter(other => !ids.includes(other.sessionId))
      .sort((a, b) => (Date.parse(b.startTs ?? "") || 0) - (Date.parse(a.startTs ?? "") || 0))
      .map(other => ({ session: `${other.tool} ${short(other.sessionId)}`, title: title(other), date: day(other.startTs) }));
    return predecessor({ store, d, sourceId: ids[i - 1], next: sessions[i + 1]!, short, title: title(d), siblings, headRules, opts, hits });
  });
  const header = [
    `# Handoff chain · ${ids.length} sessions`, `Line of work: ${clip(sections[0]!.goal, 300)}`,
    ...(stoppedBecause ? [`Chain stopped: ${stoppedBecause}.`] : []), "", "",
  ].join("\n");
  const summaryLine = () => {
    const labels = sections.map(s => `${s.id} "${s.title}"`);
    return `This handoff covers ${ids.length} sessions of one line of work, oldest first: ${labels.join(" → ")} → this session.`;
  };
  let summary = summaryLine();
  let chars = CHAIN_MAX_CHARS - header.length - summary.length - 2;
  const maxLines = CHAIN_MAX_LINES - lines(header) - 3;
  const divisor = (i: number) => i === sections.length - 1 ? 2 : 2 * (sections.length - 1);
  for (const [i, s] of sections.entries()) {
    // Keep at least half of each share available for the work itself.
    const rows = siblingLines(s);
    s.collapseSiblings = rows.length > 2 &&
      (rows.length > maxLines / divisor(i) / 2 || rows.join("\n").length > chars / divisor(i) / 2);
  }
  const bodies = sections.map((s, i) => fit(s, Math.floor(chars / divisor(i)), Math.floor(maxLines / divisor(i))));
  for (const [i, s] of sections.entries()) {
    if (s.siblings.length > 2 && (bodies[i]!.length > chars / divisor(i) || lines(bodies[i]!) > maxLines / divisor(i))) {
      s.collapseSiblings = true;
      bodies[i] = sectionText(s);
    }
  }
  // Protected lines may exceed a section's share. Compact titles in both
  // places before borrowing from the newest predecessor's larger allowance.
  if (bodies.some((body, i) => body.length > chars / divisor(i))) {
    for (const s of sections) {
      s.title = clip(s.title, 60);
      for (const other of s.siblings) other.title = clip(other.title, 60);
    }
    summary = summaryLine();
    chars = CHAIN_MAX_CHARS - header.length - summary.length - 2;
    sections.forEach((s, i) => { bodies[i] = sectionText(s); });
  }
  for (let i = sections.length - 1; i >= 0; i--) {
    const body = bodies.join("");
    if (body.length <= chars && lines(body) <= maxLines) break;
    bodies[i] = fit(sections[i]!, bodies[i]!.length + chars - body.length, lines(bodies[i]!) + maxLines - lines(body));
  }
  const body = bodies.join("");
  // Even pathological storage ids must not break an already-written handoff
  // or produce a truncated, misleading retrieval command.
  if (body.length > chars || lines(body) > maxLines) return null;
  return { prefix: header + body, summary, ids, stoppedBecause };
}
