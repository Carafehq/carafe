import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { CarafeEvent } from "../format/events";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import { sealSession } from "../format/sessions";
import { CarafeStore } from "../format/store";
import { handoffPredecessorLine } from "../handoff/handoff";
import { listWithHierarchy } from "../query/sessions";
import { listRows, runList } from "./list";
import { runImport } from "./import";
import { backfillTitles } from "./reindex-titles";
import { resolveHandoffSourceId } from "../format/recompute";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const cwd = "/synthetic/handoff-links";

let root = "";
const saved: Record<string, string | undefined> = {};

function ccRecord(id: string, ts: string, type: "user" | "assistant", text: string): string {
  return JSON.stringify({ type, timestamp: ts, sessionId: id, cwd, gitBranch: "feat/synthetic", message: { content: text } });
}

function codexRecord(ts: string, role: "user" | "assistant", text: string): string {
  return JSON.stringify({
    timestamp: ts,
    type: "response_item",
    payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] },
  });
}

function writeClaude(id: string, lines: string[]): void {
  const dir = join(root, "claude", "projects", "-synthetic-handoff-links");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + "\n");
}

function writeCodex(id: string, day: string, lines: string[]): void {
  const dir = join(root, "codex", "sessions", day.slice(0, 4), day.slice(5, 7), day.slice(8, 10));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${day}T10-00-00-${id}.jsonl`), lines.join("\n") + "\n");
}

function event(tool: string, id: string, seq: number, ts: string, raw: unknown, kind = "user"): CarafeEvent {
  return { tool, sessionId: id, seq, ts, kind, raw };
}

function seedDistillate(store: CarafeStore, id: string, title: string | null, tool = "codex", over: Partial<SessionDistillate> = {}): void {
  writeDistillate(store, {
    tool, sessionId: id, sourcePath: `/synthetic/${id}.jsonl`, title,
    cwd, gitBranch: null, startTs: "2026-10-01T00:00:00Z", endTs: "2026-10-01T00:00:01Z",
    eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1,
    titleBackfillV: 2, handoffBackfillV: 1, internal: false, hasUserText: true,
    ...over,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "carafe-handoff-links-"));
  for (const key of ["CARAFE_HOME", "CARAFE_CC_ROOT", "CARAFE_CODEX_ROOT"]) saved[key] = process.env[key];
  process.env.CARAFE_HOME = join(root, "store");
  process.env.CARAFE_CC_ROOT = join(root, "claude");
  process.env.CARAFE_CODEX_ROOT = join(root, "codex");
  mkdirSync(process.env.CARAFE_CC_ROOT, { recursive: true });
  mkdirSync(process.env.CARAFE_CODEX_ROOT, { recursive: true });
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("persisted handoff links", () => {
  test("imports a Claude Code → Claude Code → Codex chain and exposes reverse links", async () => {
    writeClaude(A, [
      ccRecord(A, "2026-10-01T10:00:00Z", "user", "Build the synthetic continuity chain."),
      ccRecord(A, "2026-10-01T10:00:01Z", "assistant", "Started."),
    ]);
    writeClaude(B, [
      ccRecord(B, "2026-10-02T10:00:00Z", "user", `Read /synthetic/handoffs/${A}.md and continue the work`),
      ccRecord(B, "2026-10-02T10:00:01Z", "user", "Continue the chain with the Claude adapter."),
      ccRecord(B, "2026-10-02T10:00:02Z", "assistant", "Continuing."),
    ]);
    writeCodex(C, "2026-10-03", [
      JSON.stringify({ timestamp: "2026-10-03T10:00:00Z", type: "session_meta", payload: { id: C, cwd } }),
      codexRecord("2026-10-03T10:00:01Z", "user", `Read /synthetic/handoffs/${B}.md and continue the work`),
      codexRecord("2026-10-03T10:00:02Z", "user", "Finish the Codex side of the continuity chain."),
      codexRecord("2026-10-03T10:00:03Z", "assistant", "Done."),
    ]);

    await runImport({ quiet: true });
    const store = new CarafeStore(join(root, "store"));
    const rows = listRows({ all: true, limit: 20 });
    const by = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(by[A]!.handoffSourceId).toBeNull();
    expect(by[B]!.handoffSourceId).toBe(A);
    expect(by[C]!.handoffSourceId).toBe(B);
    expect(by[A]!.continuedBy).toEqual([B]);
    expect(by[B]!.continuedBy).toEqual([C]);
    expect(by[C]!.continuedBy).toEqual([]);

    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
    try { runList({ all: true, limit: 20 }); } finally { console.log = log; }
    expect(lines.some((line) => line.includes(`↳ continues ${A.slice(0, 10)} Build the synthetic continuity chain.`))).toBe(true);
    expect(lines.some((line) => line.includes(`↳ continues ${B.slice(0, 10)}`))).toBe(true);

    const c = JSON.parse(readFileSync(store.distillatePath("codex", C), "utf8")) as SessionDistillate;
    expect(c.handoffSourceId).toBe(B);
    expect(c.handoffSourceResolved).toBe(true);
    expect(handoffPredecessorLine(store, c)).toBe(`This session continues ${B.slice(0, 10)} "${by[B]!.title}"; for the earlier work run: carafe handoff ${B.slice(0, 10)}`);
  });

  test("resolves a short prefix and refuses ambiguous or missing sources", () => {
    const store = new CarafeStore(join(root, "store"));
    seedDistillate(store, "abcdef00-0000-4000-8000-000000000000", "first");
    seedDistillate(store, "fedcba00-0000-4000-8000-000000000000", "second");
    seedDistillate(store, "12345678-0000-4000-8000-000000000000", "ambiguous one");
    seedDistillate(store, "12345679-0000-4000-8000-000000000000", "ambiguous two");
    expect(resolveHandoffSourceId(store, "abcdef")).toEqual({ id: "abcdef00-0000-4000-8000-000000000000", resolved: true });
    expect(resolveHandoffSourceId(store, "123456")).toEqual({ id: "123456", resolved: false });
    expect(resolveHandoffSourceId(store, "missing-source")).toEqual({ id: "missing-source", resolved: false });
  });
});

test("backfills a handoff link from sealed events without reading a source root", () => {
  const store = new CarafeStore(join(root, "store"));
  const source = "store-only-source";
  const child = "store-only-child";
  seedDistillate(store, source, "Store-only predecessor");
  sealSession(store, "claude-code", child, [
    event("claude-code", child, 0, "2026-10-04T10:00:00Z", { type: "user", timestamp: "2026-10-04T10:00:00Z", message: { content: `Read /synthetic/handoffs/${source}.md and continue the work` } }),
    event("claude-code", child, 1, "2026-10-04T10:00:01Z", { type: "assistant", timestamp: "2026-10-04T10:00:01Z", message: { content: "Continue." } }, "assistant"),
  ]);
  seedDistillate(store, child, null, "claude-code", {
    titleBackfillV: 2, handoffBackfillV: undefined, internal: undefined, hasUserText: undefined,
    eventCount: 2, endTs: "2026-10-04T10:00:01Z",
  });
  const missingSourceRoot = join(root, "does-not-exist", "claude");
  process.env.CARAFE_CC_ROOT = missingSourceRoot;
  process.env.CARAFE_CODEX_ROOT = join(root, "does-not-exist", "codex");

  const result = backfillTitles(store, { apply: true });
  expect(result.applied).toBe(1);
  const after = JSON.parse(readFileSync(store.distillatePath("claude-code", child), "utf8")) as SessionDistillate;
  expect(after.handoffSourceId).toBe(source);
  expect(after.handoffSourceResolved).toBe(true);
  expect(after.handoffBackfillV).toBe(1);
});

test("self-links and cycles stay finite and do not recurse through reverse links", () => {
  const store = new CarafeStore(join(root, "store"));
  seedDistillate(store, "self-link", "Self", "codex", { handoffSourceId: "self-link", handoffSourceResolved: true });
  seedDistillate(store, "cycle-a", "Cycle A", "codex", { handoffSourceId: "cycle-b", handoffSourceResolved: true });
  seedDistillate(store, "cycle-b", "Cycle B", "codex", { handoffSourceId: "cycle-a", handoffSourceResolved: true });
  const h = listWithHierarchy(store);
  expect(h.continuedBy["self-link"]!.map((d) => d.sessionId)).toEqual(["self-link"]);
  expect(h.continuedBy["cycle-a"]!.map((d) => d.sessionId)).toEqual(["cycle-b"]);
  expect(h.continuedBy["cycle-b"]!.map((d) => d.sessionId)).toEqual(["cycle-a"]);
  expect(listRows({ all: true, limit: 20 })).toHaveLength(3);
  expect(handoffPredecessorLine(store, { handoffSourceId: "cycle-a", handoffSourceResolved: true })).toContain("carafe handoff cycle-a");
});
