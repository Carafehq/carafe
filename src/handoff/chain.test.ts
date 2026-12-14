import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { handoffOpener } from "../adapters/types";
import { boardEvents } from "../board/store";
import { runImport } from "../cli/import";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";
import { readSession, sealSession } from "../format/sessions";
import { CarafeStore } from "../format/store";
import { findSession } from "../query/sessions";
import { loadReflexState } from "../reflex/state";
import { sessionIndexPath } from "../search/session-index";
import { handoffResponse, handoffTokens } from "../ui/server";
import { CHAIN_MAX_CHARS, CHAIN_MAX_LINES } from "./chain";
import { runHandoff, type HandoffOpts } from "./handoff";
import { checkLive } from "./live";
import { renderHandoff, tokenEstimate } from "./render";
import { sessionCollisionLines } from "./session-collisions";

const A = "aaaaaaaa-root", B = "bbbbbbbb-middle", C = "cccccccc-head";
const date = (n: number) => `2026-10-${String(n).padStart(2, "0")}T10:00:00.000Z`;
const now = date(22);
let dir: string, store: CarafeStore;
const saved = new Map<string, string | undefined>();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "carafe-chain-"));
  for (const key of ["CARAFE_HOME", "CARAFE_CC_ROOT", "CARAFE_CODEX_ROOT"]) {
    saved.set(key, process.env[key]);
    process.env[key] = join(dir, key);
    mkdirSync(process.env[key]!);
  }
  store = new CarafeStore();
  mkdirSync(join(store.root, "handoffs"), { recursive: true });
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const file = (name: string) => join(store.root, "handoffs", name + ".md");
const read = (name: string) => readFileSync(file(name), "utf8");
type RecordItem = [day: number | null, content: string | object[], role?: string];
const call = (command: string) => [{ type: "tool_use", name: "Bash", input: { command } }];
const result = (content: string) => [{ type: "tool_result", content }];
function seed(id: string, source: string | undefined, records: RecordItem[], over: Partial<SessionDistillate> = {}) {
  const tool = over.tool ?? "claude-code";
  const events = records.map(([n, content, kind = "user"], seq): CarafeEvent => ({
    tool, seq, sessionId: id, kind, ts: n === null ? null : date(n),
    raw: tool === "claude-code" ? { type: kind, message: { content } }
      : { type: "event_msg", payload: { type: "user_message", message: content } },
  }));
  const d: SessionDistillate = {
    tool, sessionId: id, sourcePath: join(dir, id), title: "Task " + id, cwd: null, gitBranch: null,
    startTs: events[0]!.ts, endTs: events.at(-1)!.ts, eventCount: events.length,
    toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1, hasUserText: true,
    handoffSourceId: source, ...over,
  };
  sealSession(store, tool, id, events);
  writeDistillate(store, d);
  return d;
}

async function run(id: string, opts: HandoffOpts = {}) {
  const output: string[] = [];
  const { log, error } = console;
  console.log = (...args) => { output.push(args.join(" ")); };
  console.error = () => {};
  try {
    const written = await runHandoff(id, { store, now, noLive: true, noArm: true, interactive: false, ...opts });
    return { written, stdout: output.join("\n") };
  } finally { console.log = log; console.error = error; }
}
async function json(id: string, opts: HandoffOpts = {}) {
  return JSON.parse((await run(id, { ...opts, json: true })).stdout);
}

test("Claude → Codex → Claude writes both files, keeping fork and head bytes, with head-only side effects", async () => {
  seed(A, undefined, [
    [1, "Build a local parser."], [1, "Never delete the corpus."], [1, "Do not send telemetry."],
    [1, call("git revert abc1234"), "assistant"],
  ]);
  seed(B, A.slice(0, 6), [[2, "Implement Unicode handling."]], { tool: "codex" });
  seed(C, B, [[3, "Finish the parser."], [3, "DO NOT send   telemetry."]], { cwd: dir, forkOf: A });
  const run1 = await run(C, { noArm: false, to: "Editor", thinking: true });
  const chain = read(C + ".chain"), plain = read(C);
  const summary = `This handoff covers 3 sessions of one line of work, oldest first: aaaaaaaa "Task ${A}" → bbbbbbbb "Task ${B}" → this session.`;
  expect(chain.split("\n")[1]).toBe("Line of work: Build a local parser.");
  expect(chain.indexOf("## claude-code aaaaaaaa")).toBeGreaterThan(0);
  expect(chain.indexOf("## codex bbbbbbbb")).toBeGreaterThan(chain.indexOf("## claude-code aaaaaaaa"));
  expect(chain.indexOf(summary)).toBeGreaterThan(chain.indexOf("## codex bbbbbbbb"));
  expect(chain).toContain(`4 events · handed off to bbbbbbbb at ${date(2)}`);
  expect(chain).toContain("Goal: Implement Unicode handling.");
  expect(chain).toContain("### Before the handoff\n- 2026-10-01 UTC · Build a local parser. · 3 turns — carafe show aaaaaaaa --seq 0-3");
  expect(chain).not.toContain("revert abc1234");
  expect(chain).toContain('Do not (aaaaaaaa, 2026-10-01 UTC) · "Never delete the corpus."');
  expect(chain.match(/telemetry/gi)).toHaveLength(1);
  expect(plain).toStartWith("This session continues bbbbbbbb-m");
  expect(plain).toContain("This fork starts from aaaaaaaa-r");
  expect(chain.slice(chain.indexOf(summary))).toBe(plain.replace(/^[^\n]+/, summary));
  expect(run1.written).toEqual({ file: file(C + ".chain"), predecessorLine: summary, chars: chain.length });
  const logs = run1.stdout.split("\n");
  const line = logs.find(line => line.startsWith("  file: "))!;
  expect(line.slice("  file: ".length, line.indexOf(".md (") + 3)).toBe(file(C + ".chain"));
  expect(logs.filter(line => line.startsWith("  file: "))).toHaveLength(1);
  expect(logs[logs.indexOf(line) + 1]).toBe(`  this session alone: ${file(C)}`);
  expect(run1.stdout).toContain(`Read ${file(C + ".chain")} and continue the work`);
  expect(run1.stdout).toContain("handoff ready → Editor");
  expect(loadReflexState(store).armed.map(a => a.sessionId)).toEqual([C]);
  expect(boardEvents(store.root, dir).map(e => [e.kind, e.session.id, e.data.path])).toEqual([["handoff", C, file(C + ".chain")]]);
  const data = await json(C);
  expect(data.chain).toEqual([A, B, C]);
  expect(data.file).toBe(file(C + ".chain"));
  expect(data.sessionFile).toBe(file(C));
  expect(data.continue).toBe(`Read ${data.file} and continue the work`);
  expect(data.stoppedBecause).toBeNull();
  expect(data.bytes).toBe(Buffer.byteLength(chain));
  await run(C, { noChain: true });
  expect(read(C)).toBe(plain);
  expect(read(C + ".chain")).toBe(chain);
});

test("the current trace distinguishes work after the cut and lists sibling successors once", async () => {
  seed(A, undefined, [
    [1, "Plan the migration."], [2, "At the exact cut."], [3, "One more change."],
    [3, call("git commit -m ready"), "assistant"], [3, result("[main 123abcd] ready")],
    [4, call("git push origin main"), "assistant"], [4, result("abcdef0..123abcd main -> main")],
    [4, "Check the report."], [4, call("git revert 3333333"), "assistant"],
  ], { cwd: dir });
  writeFileSync(file(A), "Obsolete file");
  seed(B, A, [[2, "Begin here."]]);
  seed(C, A, [[3, "Hidden sibling goal."]], { tool: "codex" });
  seed("aaaaaaaa-similar", A, [[3, "Unresolved."]], { handoffSourceResolved: false });
  await run(B);
  const history = read(B + ".chain").split("This handoff covers")[0]!;
  expect(history).toContain("aaaaaaaa-r kept working after it handed off; the next session never saw this");
  expect(history).toContain("7 events · 2 turns · 2026-10-03 – 2026-10-04 UTC · carafe show aaaaaaaa-r --seq 2-8");
  expect(history).not.toMatch(/Owner: (Check the report|One more change)/);
  expect(history).toContain("commit · 123abcd · ready");
  expect(history).toContain("main · 123abcd");
  expect(history.match(/Also continued by codex cccccccc .*2026-10-03 UTC/g)).toHaveLength(1);
  expect(history).not.toMatch(/Hidden sibling|Unresolved|3333333|exact cut|Obsolete file/);
});

for (const [reason, source, resolved] of [
  ["cycle", B, true], ["self-link", A, true], ["unresolved", C, false], ["missing", "missing-source", true],
] as const) test(`a ${reason} link above a resolved predecessor explains the stop`, async () => {
  seed(A, source, [[1, "Earlier work."]], { handoffSourceResolved: resolved });
  seed(B, A, [[2, "Continue."]]);
  if (!resolved) seed(C, undefined, [[1, "Do not guess."]]);
  const data = await json(B);
  expect(data.chain).toEqual([A, B]);
  expect(data.stoppedBecause).toContain(reason);
  expect(read(B + ".chain").split("\n")[2]).toBe(`Chain stopped: ${data.stoppedBecause}.`);
});

test("ten sessions stop at eight, preserving protected lines and capping the combined history", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `session-${i}`);
  for (const [i, id] of ids.entries()) {
    const records: RecordItem[] = [[i + 1, "Goal " + "g".repeat(900)]];
    for (let n = 0; n < 10; n++) records.push([i + 1, call("git revert " + n + "f".repeat(180)), "assistant"]);
    for (let n = 0; n < 7; n++) records.push([i + 3, "Follow-up " + n + "m".repeat(230)]);
    seed(id, ids[i - 1], records);
    writeFileSync(file(id + ".answers"), "## Q1\n" + "a".repeat(1300));
  }
  seed("other-successor", ids[2], [[4, "Not on the line."]]);
  await json(ids[9]!, { noChain: true });
  const start = performance.now();
  await json(ids[9]!, { noChain: true });
  const cut = performance.now();
  const data = await json(ids[9]!);
  const end = performance.now();
  console.info(`10 sessions: --no-chain ${(cut - start).toFixed(1)} ms, automatic ${(end - cut).toFixed(1)} ms`);
  expect(data.chain).toEqual(ids.slice(2));
  expect(data.stoppedBecause).toContain("depth cap of 8");
  const history = read(ids[9]! + ".chain").split("# Handoff:")[0]!;
  expect(history.length).toBeLessThanOrEqual(CHAIN_MAX_CHARS);
  expect(history.split("\n").length).toBeLessThanOrEqual(CHAIN_MAX_LINES);
  expect(history.match(/kept working/g)).toHaveLength(7);
  expect(history.match(/7 events · 7 turns/g)).toHaveLength(7);
  expect(history).toContain("Also continued by claude-code other-su");
  expect(history).toMatch(/… \d+ more owner messages after the handoff — carafe show session-2 --seq 11-1[3-7]/);
  expect(history).toContain("8 turns — carafe show session-8 --seq 0-17");
  expect(history).not.toContain("Follow-up 0");
  expect(history.match(/Owner: Follow-up/g)?.length).toBeGreaterThanOrEqual(6);
  expect(history.split("## claude-code session-8")[1]).toContain("written by that agent");
  expect(history.split("## claude-code session-3")[0]).not.toContain("written by that agent");
});

test("an invalid first link cannot create a chain or follow the fork instead", async () => {
  seed(A, undefined, [[1, "Fork source."]]);
  for (const source of [undefined, B, "missing-id", A]) {
    seed(B, source, [[2, "Current."]], { forkOf: A, handoffSourceResolved: source !== A });
    const data = await json(B);
    expect(data.file).toBe(file(B));
    expect(data).not.toHaveProperty("chain");
    expect(read(B)).toContain("This fork starts from aaaaaaaa-r");
    expect(existsSync(file(B + ".chain"))).toBe(false);
  }
});

test("redaction includes metadata, trace and newest unverified answers without any live claims", async () => {
  const secret = "ghp_12345678901234567890";
  seed(A, undefined, [[1, "Review " + secret]], { title: "Source " + secret });
  seed(B, A, [[2, "Next."]]);
  const old = file(A + ".answers.z");
  writeFileSync(old, "## Q1\nStale.");
  utimesSync(old, 1, 1);
  writeFileSync(file(A + ".answers"), "## Q1\nCommit 1234567 exists. " + secret + "\n" + "x".repeat(1200) + "TOO FAR");
  const data = await json(B);
  expect(data.redactions).toEqual({ "github-token": 3 });
  expect(data.answers).toBe("missing");
  const history = read(B + ".chain").split("# Handoff:")[0]!;
  expect(history).toMatch(/written by that agent at .*Z; not re-checked/);
  expect(history).toContain("Commit 1234567 exists. ⟦REDACTED:github-token⟧");
  expect(history).not.toContain(secret);
  expect(history).not.toMatch(/Stale|TOO FAR|✓|✗|Right now|## Since/);
  expect((await run(B)).stdout).toContain("3 secret(s) redacted (github-token)");
});

for (const linked of [false, true]) test(`legacy file, console and JSON bytes for ${linked ? "--no-chain" : "a standalone session"}`, async () => {
  if (linked) seed(A, undefined, [[1, "Earlier work."]]);
  const d = seed(B, linked ? A : undefined, [[2, "The current work."]]);
  const events = readSession(store, d.tool, B);
  const live = await checkLive([], { now, live: false });
  const rendered = renderHandoff(d, events, { now, live });
  const pointer = linked ? `This session continues aaaaaaaa-r "Task ${A}"; for the earlier work run: carafe handoff aaaaaaaa-r\n\n` : "";
  const plain = pointer + rendered.text;
  const bytes = Buffer.byteLength(plain);
  const path = file(B);
  const { stdout } = await run(B, { noChain: linked });
  expect(read(B)).toBe(plain);
  expect(stdout).toBe(`
handoff ready → any agent
  from: claude-code session "Task ${B}"
  tier: full pure trace
  1 trace lines · carries 0 files
  file: ${path} (${(bytes / 1024).toFixed(0)}KB ${tokenEstimate(plain.length)})

${pointer}Read ${path} and continue the work\n`);
  expect((await run(B, { json: true, noChain: linked })).stdout).toBe(JSON.stringify({
    file: path, continue: `Read ${path} and continue the work`, session: { id: B, tool: d.tool, title: d.title },
    bytes, tokensEstimate: Math.round(bytes / 2.7), tier: "full", redactions: {}, answers: "missing",
  }));
  expect(existsSync(file(B + ".chain"))).toBe(false);
});

test("dotted ids keep their stem, and importing the emitted opener continues the canonical head", async () => {
  const id = "parser.v2";
  for (const ext of ["md", "chain.md", "carafe"]) {
    expect(handoffOpener(`Read /tmp/handoffs/${id}.${ext} and continue the work`)).toEqual({ sourceId: id });
  }
  expect(handoffOpener("Read /tmp/handoffs/parser.chain.carafe")).toEqual({ sourceId: "parser.chain" });
  seed(A, undefined, [[1, "Initial work."]]);
  seed(id, A, [[2, "Continue."]]);
  const data = await json(id);
  const project = join(process.env.CARAFE_CC_ROOT!, "projects", "-test");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, C + ".jsonl"), JSON.stringify({
    timestamp: date(3), type: "user", sessionId: C, cwd: dir, message: { content: data.continue },
  }) + "\n");
  await runImport({ quiet: true });
  expect(findSession(store, C)).toMatchObject({ handoffSourceId: id, handoffSourceResolved: true });
  expect((await json(C)).chain).toEqual([A, id, C]);
});

test("the UI uses this run's path, summary and token count even with a stale chain on disk", async () => {
  seed(A, undefined, [[1, "Plan a release."]]);
  const head = seed(B, A, [[2, "Check the release."]], { cwd: dir });
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    const response = await handoffResponse(store, { id: B });
    const chain = read(B + ".chain");
    expect(await response.json()).toEqual({
      ok: true, file: file(B + ".chain"), ...handoffTokens(chain.length),
      predecessorLine: chain.split("\n").find(line => line.startsWith("This handoff covers")),
    });
    writeDistillate(store, { ...head, handoffSourceId: undefined });
    const standalone = await handoffResponse(store, { id: B });
    expect(await standalone.json()).toEqual({ ok: true, file: file(B), ...handoffTokens(read(B).length), predecessorLine: null });
    expect(read(B + ".chain")).toBe(chain);
  } finally { console.log = log; console.error = error; }
});

test("CLI --no-chain before latest, --answers, --questions and automatic output", () => {
  seed(A, undefined, [[1, "Plan a release."]]);
  seed(B, A, [[2, "Check the release."]]);
  const cli = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "run", "src/cli/index.ts", "handoff", ...args, "--no-arm", "--no-live"], {
      env: { ...process.env, CARAFE_NO_UPDATE_CHECK: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  const questions = cli("--questions", "latest");
  expect(questions).toContain(file(B + ".answers"));
  expect(questions).not.toContain(A);
  expect(existsSync(file(B))).toBe(false);
  const single = JSON.parse(cli("--no-chain", "latest", "--json"));
  expect(single.file).toBe(file(B));
  expect(single).not.toHaveProperty("chain");
  expect(existsSync(file(B + ".chain"))).toBe(false);
  const path = join(dir, "custom.md");
  writeFileSync(path, "tool: claude-code\n## Q1\nA local parser.");
  const both = JSON.parse(cli("latest", "--json", "--thinking", "--answers", path, "--to", "editor"));
  expect(both.chain).toEqual([A, B]);
  expect(both.answers).toBe("present");
  expect(read(B + ".chain")).toContain("A local parser.");
  expect(loadReflexState(store).armed).toEqual([]);
});

test("no live probes from predecessors, even with an explicit live head", async () => {
  seed(A, undefined, [[1, "Prepare."], [1, call("curl https://api.example.invalid/health"), "assistant"], [1, result("ok")]]);
  seed(B, A, [[2, "Continue."]]);
  const fetched: string[] = [];
  await run(B, { live: true, noLive: false, fetcher: async url => { fetched.push(url); return { body: "ok" }; } });
  expect(fetched).toEqual([]);
  expect(read(B + ".chain")).not.toContain("api.example.invalid");
});

test("30k-event predecessor is never indexed, with a bounded, retrievable excerpt", async () => {
  const records: RecordItem[] = [[1, "Migrate the index."]];
  for (let n = 1; n < 30_000; n++) {
    if (n % 1000 === 0) records.push([1, call("git revert " + n), "assistant"]);
    else if (n % 20 === 0) records.push([1, "Process item " + n]);
    else records.push([1, "Processing record " + n + ".", "assistant"]);
  }
  const source = seed(A, undefined, records);
  const head = seed(B, A, [[2, "Run the checks."]]);
  // Give both timed runs the same already-indexed head.
  await run(B, { noChain: true });
  const start = performance.now();
  await run(B, { noChain: true });
  const cut = performance.now();
  await run(B);
  const end = performance.now();
  console.info(`30k predecessor: --no-chain ${(cut - start).toFixed(1)} ms, automatic ${(end - cut).toFixed(1)} ms`);
  expect(existsSync(sessionIndexPath(store, source))).toBe(false);
  expect(existsSync(sessionIndexPath(store, head))).toBe(true);
  const history = read(B + ".chain").split("# Handoff:")[0]!;
  expect(history.length).toBeLessThanOrEqual(CHAIN_MAX_CHARS);
  expect(history.split("\n").length).toBeLessThanOrEqual(CHAIN_MAX_LINES);
  expect(history.match(/turns — carafe show aaaaaaaa --seq \d+-\d+/g)).toHaveLength(6);
  expect(history).not.toMatch(/dead end:|git revert|more — carafe show/);
});

async function historyOf(head = B) {
  const data = await json(head);
  expect(data.file).toBe(file(head + ".chain"));
  const history = read(head + ".chain").split("# Handoff:")[0]!;
  expect(history.length).toBeLessThanOrEqual(CHAIN_MAX_CHARS);
  expect(history.split("\n").length).toBeLessThanOrEqual(CHAIN_MAX_LINES);
  return history;
}

test("one whole-trace outline keeps recap and commit titles and places a straddling chapter after the cut", async () => {
  const recap = "The parser now preserves leading zeros in every imported identifier.";
  const records: RecordItem[] = [[1, "Where are we?"], [1, recap, "assistant"]];
  for (let i = 1; i < 12; i++) records.push([1, "Next"]);
  records.push([2, "Investigate duplicate identifiers."], [2, call('git commit -m "Normalize identifier keys"'), "assistant"]);
  for (let i = 1; i < 6; i++) records.push([2, "Next"]);
  // Too few turns remain here for a boundary at the cut itself.
  for (let i = 0; i < 6; i++) records.push([4, "Try again"]);
  for (let i = 0; i < 12; i++) records.push([5, "Verify the exported identifiers."]);
  seed(A, undefined, records);
  seed(B, A, [[3, "Continue."]]);
  const [before, after] = (await historyOf()).split("### aaaaaaaa kept working");
  expect(before).toContain(`### Before the handoff\n- 2026-10-01 UTC · ${recap} · 12 turns — carafe show aaaaaaaa --seq 0-12`);
  expect(before).not.toContain("Normalize identifier keys");
  expect(after).toContain("18 events · 18 turns · 2026-10-04 – 2026-10-05 UTC · carafe show aaaaaaaa --seq 20-37");
  expect(after).toContain("2026-10-02 – 2026-10-04 UTC · Normalize identifier keys · 12 turns, 1 commits — carafe show aaaaaaaa --seq 13-25\n- 2026-10-05 UTC · Verify the exported identifiers. · 12 turns — carafe show aaaaaaaa --seq 26-37");
});

for (const marker of ["'EOF'", '"EOF"', "EOF", "'COMMIT_MSG'"]) test(`chapter before the cut spans both days and takes the subject from <<${marker}`, async () => {
  const delimiter = marker.replace(/['"]/g, "");
  const command = `git commit -m "$(cat <<${marker}\n  \nFix "quoted" identifiers\n\nDetails\n${delimiter}\n)"`;
  seed(A, undefined, [[1, "Begin"], [2, call(command), "assistant"]]);
  seed(B, A, [[3, "Continue."]]);
  expect(await historyOf()).toContain('### Before the handoff\n- 2026-10-01 – 2026-10-02 UTC · Fix "quoted" identifiers · 1 turns');
});

test("an empty commit heredoc falls back to the owner line without reading past the delimiter", async () => {
  seed(A, undefined, [[1, "Review the exported identifiers."], [1, call(`git commit -m "$(cat <<'MSG'\n  \nMSG\n)" && git status`), "assistant"]]);
  seed(B, A, [[2, "Continue."]]);
  expect(await historyOf()).toContain("- 2026-10-01 UTC · Review the exported identifiers. · 1 turns");
});

test("the plain chapter list keeps its date format and masks the heredoc subject", async () => {
  const records: RecordItem[] = [[1, "Begin"], [2, call(`git commit -m "$(cat <<'EOF'\nRotate ghp_12345678901234567890\nEOF\n)"`), "assistant"]];
  for (let i = 0; i < 220; i++) records.push([2, "x".repeat(1000), "assistant"]);
  seed(A, undefined, records);
  await run(A);
  expect(read(A)).toContain(`Ch 1 · 2026-10-01 → 2026-10-02 · Rotate ⟦REDACTED:github-token⟧ · carafe chapters ${A} --chapter 1`);
});

test("commit subjects are masked before the chapter title cuts through a token", async () => {
  const subject = "a".repeat(80) + " ghp_12345678901234567890";
  seed(A, undefined, [[1, "Begin"], [1, call(`git commit -m "${subject}"`), "assistant"]]);
  seed(B, A, [[2, "Continue."]]);
  expect((await json(B)).redactions).toEqual({ "github-token": 1 });
  expect(read(B + ".chain")).not.toContain("ghp_");
});

test("only explained lessons survive, with four distinct sentences and no lookahead into later work", async () => {
  const records: RecordItem[] = [];
  for (let n = 0; n < 5; n++) records.push([1, "Next"], [1, call("git revert abc1234"), "assistant"],
    [1, `We reverted attempt ${n} because the runtime reused an expired token.`, "assistant"]);
  records.push([1, "Choose how to store the index."], [1, [{ type: "tool_use", name: "AskUserQuestion", input: {} }], "assistant"],
    [1, result("Use SQLite")], [1, "We chose SQLite because the index needs transactional updates.", "assistant"],
    [1, "Next"], [1, call("git revert deadbee"), "assistant"],
    [3, "We reverted this because the later agent found an unrelated failure.", "assistant"]);
  seed(A, undefined, records);
  seed(B, A, [[2, "Continue."]]);
  const history = await historyOf();
  expect(history.match(/- (?:decision|dead end|breakthrough):/g)).toHaveLength(4);
  expect(history).toContain("decision: We chose SQLite because the index needs transactional updates. — carafe show aaaaaaaa --seq 18");
  expect(history).toContain("dead end: We reverted attempt 4 because the runtime reused an expired token. — carafe show aaaaaaaa --seq 14");
  expect(history).toContain("… 2 more lessons before the handoff — carafe show aaaaaaaa --seq 2-5");
  expect(history).not.toMatch(/git revert|later agent|Use SQLite/);
});

test("four newest substantive owner messages have UTC dates and only dropped content contributes to the range", async () => {
  const records: RecordItem[] = [[1, "Develop a replacement importer."]];
  for (let i = 0; i < 6; i++) records.push([3 + i, `Check the full import log for batch ${i}.`]);
  records.push([9, "yes do both"], [9, "12345678901234567890123456789"], [9, "yes"], [9, "no"], [9, "Try again!"], [9, "2"]);
  seed(A, undefined, records);
  seed(B, A, [[2, "Continue."]]);
  const history = await historyOf();
  expect(history.split("\n").filter(line => line.includes("Owner:"))).toEqual([5, 4, 3, 2].map(i =>
    `- 2026-10-0${i + 3} UTC · Owner: Check the full import log for batch ${i}.`));
  expect(history).toContain("… 2 more owner messages after the handoff — carafe show aaaaaaaa --seq 1-2");
});

test("continuation goals skip openers and short replies, including at the root of a partial chain", async () => {
  const opener = (id: string) => `Read /tmp/handoffs/${id}.chain.md and continue the work`;
  const ask = "Check every exported row for duplicate identifiers.";
  seed(A, "external-source", [[1, opener("external-source")], [1, "2"], [1, "Yes"], [1, "yes do both"], [1, ask]], { handoffSourceResolved: false });
  seed(B, A, [[2, opener(A)], [2, "No"], [2, "Continue"]], { tool: "codex" });
  seed(C, B, [[3, "Next"]]);
  const history = await historyOf(C);
  expect(history).toContain(`Line of work: ${ask}\n`);
  expect(history).toContain(`Goal: ${ask}\n`);
  expect(history).toContain("Goal: continues aaaaaaaa\n");
  expect(history).not.toContain("Read /tmp/handoffs/");
  seed(A, "external-source", [[1, opener("external-source")]], { handoffSourceResolved: false });
  expect(await historyOf(C)).toContain("Line of work: continues external\n");
});

test("short ids obey exact-match precedence, duplicate ids and peers hidden from list", async () => {
  const id = "83b4d3d2-3689-474e-88cf-90a031dd49e8";
  seed(id, undefined, [[1, "Earlier."]]);
  seed(id, undefined, [[1, "Earlier."]], { tool: "codex" });
  seed(B, id, [[2, "Continue."]]);
  expect(await historyOf()).toContain("carafe show 83b4d3d2 --seq 0-0");
  seed("83b4d3d2-4", undefined, [[1, "Hidden."]], { title: "reply with exactly: probe" });
  expect(await historyOf()).toContain("carafe show 83b4d3d2-3 --seq 0-0");
  seed(id + "-extra", undefined, [[1, "Another session."]]);
  expect(() => findSession(store, id.slice(0, -1))).toThrow(/ambiguous/);
  expect(findSession(store, id)?.sessionId).toBe(id);
  expect(await historyOf()).toContain(`carafe show ${id} --seq 0-0`);
  seed(id.slice(0, 8), undefined, [[1, "Legacy page."]], { supersededBy: id });
  expect(findSession(store, id.slice(0, 8))?.sessionId).toBe(id);
  expect(await historyOf()).toContain("carafe show 83b4d3d2 --seq 0-0");
});

test("an oversized answer leaves a file pointer and room for the outline", async () => {
  seed(A, undefined, [[1, "Track import progress in the journal."]]);
  seed(B, A, [[2, "Continue."]]);
  writeFileSync(file(A + ".answers"), "## Q1\n" + "details\n".repeat(130));
  const history = await historyOf();
  expect(history).toContain("Track import progress in the journal. · 1 turns — carafe show aaaaaaaa --seq 0-0");
  expect(history).toContain(`… answers excerpt omitted — ${A}.answers.md`);
  expect(history).not.toContain("more chapter");
});

test("forty siblings collapse to one line naming the two newest starts", async () => {
  seed(A, undefined, [[1, "Start."]]);
  seed(B, A, [[2, "Continue."]]);
  for (let n = 0; n < 40; n++) seed(`sibling-${n}`, A, [[n < 38 ? 3 : n - 20, "Sibling."]], {
    title: `Branch ${n} ` + "x".repeat(500), lastActivityTs: n < 38 ? date(25) : date(20),
  });
  const history = await historyOf();
  expect(history.match(/Also continued by/g)).toHaveLength(1);
  expect(history).toMatch(/- Also continued by 40 other sessions — carafe list .*Branch 39 .*Branch 38 /);
  expect(history).not.toContain("Branch 37 ");
});

test("eight long titles retain every protected header, after span and newest sibling names", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `session-${i}`);
  for (const [i, id] of ids.entries()) {
    seed(id, ids[i - 1], [[i + 1, "g".repeat(900)], [i + 3, "Report remaining failures in the importer."]], { title: "T".repeat(3000) });
    if (i < 7) for (let n = 0; n < 4; n++) seed(`fork-${i}-${n}`, id, [[n + 1, "Sibling."]], { title: "S".repeat(500) });
  }
  const history = await historyOf(ids[7]);
  expect(history.match(/^## claude-code session-\d /gm)).toHaveLength(7);
  expect(history.match(/kept working/g)).toHaveLength(7);
  expect(history.match(/1 events · 1 turns .*carafe show session-\d --seq 1-1/g)).toHaveLength(7);
  expect(history).not.toContain("T".repeat(61));
  expect(history).toContain("This handoff covers 8 sessions");
});

test("chapter and owner omissions separately point to the exact omitted ranges", async () => {
  const records: RecordItem[] = [];
  for (let n = 0; n < 20; n++) {
    for (let i = 0; i < 10; i++) records.push([n + 1, `Investigate source group ${n} with the offline importer.`]);
  }
  for (let n = 0; n < 16; n++) records.push([23, `Verify export group ${n} using the local database.`]);
  seed(A, undefined, records);
  seed(B, A, [[22, "Continue."]]);
  seed(C, B, [[24, "Finish."]]);
  // Additional predecessors constrain the oldest section's line share.
  let head = C;
  for (let i = 0; i < 3; i++) {
    seed("extra-" + i, head, [[25 + i, "Next."]]);
    head = "extra-" + i;
  }
  const history = await historyOf(head);
  const omitted = /… (\d+) more chapters before the handoff — carafe show aaaaaaaa --seq 0-(\d+)/.exec(history);
  expect(omitted).not.toBeNull();
  expect(Number(omitted![2])).toBe(Number(omitted![1]) * 10 - 1);
  expect(history).toContain("… 12 more owner messages after the handoff — carafe show aaaaaaaa --seq 200-211");
  expect(history).not.toContain("more — carafe show");
});

for (const startTs of [null, "not-a-time"]) test(`unknown successor start (${startTs}) keeps all chapters before the handoff`, async () => {
  seed(A, undefined, Array.from({ length: 40 }, (_, i) => [i < 20 ? 1 : 3, `Investigate the parser for record ${i}.`]));
  seed(B, A, [[2, "Continue."]], { startTs });
  const history = await historyOf();
  expect(history).toContain("### Before the handoff\n(the next session's start time is unknown, so work after the handoff can't be separated)");
  expect(history).toContain("20 turns — carafe show aaaaaaaa --seq 0-19");
  expect(history).toContain("20 turns — carafe show aaaaaaaa --seq 20-39");
  expect(history).not.toMatch(/kept working|not-a-time/);
});

test("undated records inherit their chapter by seq without changing a known date span", async () => {
  const records: RecordItem[] = Array.from({ length: 40 }, (_, i) => [i < 20 ? 1 : 3, "Next"]);
  records[2] = [null, "Review the old format specification."];
  records[39] = [null, "Preserve both output formats in the new reader."];
  seed(A, undefined, records);
  seed(B, A, [[2, "Continue."]]);
  const history = await historyOf();
  expect(history).toContain("20 events · 20 turns · 2026-10-03 – 2026-10-03 UTC · carafe show aaaaaaaa --seq 20-39");
  expect(history).toContain("Owner: Preserve both output formats in the new reader.");
  expect(history).not.toContain("Owner: Review the old format specification.");
});

test("dated answers do not load collision peers in chain mode when no repository was checked", async () => {
  seed(A, undefined, [[1, "Earlier work."], [6, "Still active."]]);
  seed(B, A, [[2, "Continue."]]);
  seed(C, undefined, [[5, "Unrelated peer active since the answers."]]);
  const answers = file(B + ".answers");
  writeFileSync(answers, "## Q1\nCheck the parser.");
  utimesSync(answers, new Date(date(3)), new Date(date(3)));
  const paths: string[] = [];
  const sessionPath = store.sessionPath.bind(store);
  store.sessionPath = (tool, id) => { paths.push(id); return sessionPath(tool, id); };
  await json(B, { noChain: true });
  expect(paths).toContain(C);
  const plain = read(B);
  paths.length = 0;
  await historyOf();
  expect(paths).not.toContain(C);
  expect(read(B)).toBe(plain);
});

test("collision analysis consumes each active predecessor before loading the next", () => {
  const order: string[] = [];
  const peers = [A, B].map(id => {
    const d = seed(id, id === B ? A : undefined, [[4, "Work after the answers."]]);
    return {
      sessionId: id, title: d.title, tool: d.tool,
      get cwd() { order.push("checked " + id); return dir; },
      events: () => { order.push("read " + id); return readSession(store, d.tool, id); },
    };
  });
  const rows = sessionCollisionLines(peers, [dir], Date.parse(date(3)), []);
  expect(rows.filter(line => line.includes("active since answers"))).toHaveLength(2);
  expect(order.indexOf("checked " + A)).toBeGreaterThan(order.indexOf("read " + A));
  expect(order.indexOf("checked " + A)).toBeLessThan(order.indexOf("read " + B));
});
