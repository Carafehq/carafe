import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { CarafeEvent } from "../format/events";
import type { SessionDistillate } from "../format/distillate";
import { extractPieces } from "./pieces";
import { doNotLines, renderHandoff, waitingLines } from "./render";
import { detectOpenAsks } from "../keymoments/asks";
import { tsIndex } from "./dates";
import { CarafeStore } from "../format/store";
import { sealSession } from "../format/sessions";

const ROOT = "/synthetic/codex-owner-turns";
const id = "codex-owner-turns-fixture";
let seq = 0;

function event(ts: string, kind: string, raw: any): CarafeEvent {
  return { ts, tool: "codex", sessionId: id, seq: seq++, kind, raw };
}

function response(ts: string, role: string, text: string, type = "input_text"): CarafeEvent {
  return event(ts, role === "user" ? "user" : "assistant", {
    timestamp: ts,
    type: "response_item",
    payload: { type: "message", role, content: [{ type, text }] },
  });
}

function injected(ts: string, text: string): CarafeEvent[] {
  return [
    response(ts, "user", `<external_codex_apps_open_page>${text}</external_codex_apps_open_page>`),
    response(ts, "developer", `<developer-context>${text}</developer-context>`),
  ];
}

function owner(ts: string, text: string, shape: "new" | "old"): CarafeEvent[] {
  const prefix = injected(ts, `context for ${text.slice(0, 12)}`);
  const prompt = shape === "new"
    ? response(ts, "user", text)
    : event(ts, "user", { timestamp: ts, type: "event_msg", payload: { type: "user_message", message: text } });
  const copy = shape === "old" ? response(ts, "user", text) : null;
  return [...prefix, prompt, ...(copy ? [copy] : [])];
}

function assistant(ts: string, text: string): CarafeEvent {
  return event(ts, "assistant", { timestamp: ts, type: "event_msg", payload: { type: "agent_message", message: text } });
}

function tool(ts: string, n: number): CarafeEvent[] {
  const callId = `call-${seq}`;
  return [
    event(ts, "tool_use", { timestamp: ts, type: "response_item", payload: {
      type: "function_call", name: "exec_command", call_id: callId,
      arguments: JSON.stringify({ cmd: `git switch -c chapter-${n} && git add src/feature-${n}.ts && git commit -m "finish feature ${n}"` }),
    } }),
    event(ts, "tool_result", { timestamp: ts, type: "response_item", payload: {
      type: "function_call_output", call_id: callId, output: `commit ${n} created\n${"OUTPUT ".repeat(3600)}`,
    } }),
  ];
}

function fixture(shape: "new" | "old"): { events: CarafeEvent[]; d: SessionDistillate } {
  seq = 0;
  const events: CarafeEvent[] = [];
  const prompts = [
    "Start the release parser and keep the existing CLI contract.",
    "Do not force-push to main; preserve the review history.",
    "Please check the importer boundary and add focused coverage.",
    "Use the current release note and continue with the parser tests.",
    "Please review the branch state before the next edit.",
    "Keep the generated fixture unchanged and finish the compatibility path.",
    "Run the final local checks and make the handoff easy to resume.",
    "Inspect the remaining parser edge case and document the result.",
    "Gather the release state and leave the next agent a precise starting point.",
    ...Array.from({ length: 24 }, (_, index) => `Continue synthetic chapter ${index + 9}.`),
  ];
  for (let index = 0; index < prompts.length; index++) {
    const day = index < 3 ? "2026-10-20" : index < 6 ? "2026-10-21" : "2026-10-22";
    const ts = `${day}T${String(10 + (index % 3)).padStart(2, "0")}:00:00Z`;
    events.push(event(ts, "meta", { timestamp: ts, type: "turn_context", payload: { cwd: `${ROOT}/chapter-${Math.floor(index / 3)}` } }));
    events.push(...owner(ts, prompts[index]!, shape));
    if (index === 0) events.push(assistant(ts, "I found https://support.google.com/x/answer/123?hl=en. Published and verified: [New Balance 9060—worth paying more than the 530?"));
    else if (index === 1) events.push(assistant(ts, "The report has a table row: | target | should this ship? | and a numbered step list: 1. confirm the branch?"));
    else if (index === 7) events.push(assistant(ts, "The implementation is ready. Should I publish the migration ledger?"));
    else events.push(assistant(ts, `Completed parser pass ${index}.`));
    events.push(...tool(ts, index));
  }
  const finalTs = "2026-10-22T18:00:00Z";
  const handover = [
    "Paste this into the other agent:",
    ':::writing{variant="standard" id="1"}',
    ...Array.from({ length: 174 }, (_, index) => `handover line ${index + 1}: the parser is ready for the next session.`),
    "DISTINCTIVE FINAL HANDOVER LINE",
    ":::",
  ].join("\n");
  events.push(assistant(finalTs, handover));
  const d: SessionDistillate = {
    tool: "codex", sessionId: id, sourcePath: "synthetic.jsonl", title: "Codex owner turns",
    cwd: ROOT, gitBranch: "main", startTs: events[0]!.ts, endTs: finalTs, lastActivityTs: finalTs,
    eventCount: events.length, toolUseCount: prompts.length, sidechain: false, rawBytes: 0, version: 1,
  };
  return { events, d };
}

describe("Codex owner response-item turns", () => {
  test("new shape renders owner prompts once and injected blocks as system", () => {
    const { events } = fixture("new");
    const pieces = extractPieces(events, {}, {});
    const text = pieces.flatMap((piece) => piece.lines).join("\n");
    expect(text.match(/\*\*user:\*\*/g)?.length).toBe(33);
    expect(text.match(/\*\*system:\*\*/g)?.length).toBeGreaterThanOrEqual(66);
    expect(text).toContain("Do not force-push to main");
  });

  test("old shape keeps the event_msg owner text and skips response-item copies", () => {
    const { events } = fixture("old");
    const text = extractPieces(events, {}, {}).flatMap((piece) => piece.lines).join("\n");
    expect(text.match(/\*\*user:\*\*/g)?.length).toBe(33);
    expect(text).not.toContain("**user:** **user:");
    expect(text.match(/Do not force-push to main/g)?.length).toBe(1);
  });

  test("handoff sees turns, chapters, owner prohibition, real unanswered question, and full final handover", () => {
    const { events, d } = fixture("new");
    const text = renderHandoff(d, events, { now: "2026-10-22T20:00:00Z", resultCap: Infinity }).text;
    expect(text).toMatch(/- turns: 3[0-9]/);
    expect(text).toMatch(/- chapters: (?:[2-9]|[1-9][0-9])/);
    expect(text).toContain("## Do not (the owner's prohibitions, verbatim)");
    expect(text).toContain('"Do not force-push to main; preserve the review history."');
    const handoverAt = text.indexOf("## The outgoing agent's own handover");
    expect(handoverAt).toBeGreaterThan(0);
    expect(handoverAt).toBeLessThan(text.indexOf("DISTINCTIVE FINAL HANDOVER LINE"));
    expect(text).toContain("DISTINCTIVE FINAL HANDOVER LINE");
    expect(text).toContain("shown in full at the top");
    const waiting = text.slice(text.indexOf("## Waiting on the owner"), text.indexOf("## Notes"));
    expect(waiting).toContain("Should I publish the migration ledger?");
    for (const line of waiting.split("\n").filter((line) => line.startsWith("- "))) {
      expect(line).not.toContain("://");
      expect(line.replace(/\s+\[seq .*$/, "").endsWith("?")).toBe(true);
    }
  });

  test("Do not heading describes owner-only, assistant-only, and mixed content", () => {
    const ts = new Map<number, string | null>();
    expect(doNotLines([{ text: "do not force-push", seq: 1 }], ts, null)[0]).toContain("owner's prohibitions");
    expect(doNotLines([{ text: "do not invent a status", seq: 1, assistant: true }], ts, null)[0]).toContain("rules the outgoing agent set itself");
    expect(doNotLines([{ text: "do not force-push", seq: 1 }, { text: "do not invent a status", seq: 2, assistant: true }], ts, null)[0]).toContain("owner and assistant rules");
  });

  test("waitingLines rejects URL, title, list, and table fragments", () => {
    const asks = detectOpenAsks([], [], undefined);
    expect(asks).toEqual([]);
    const lines = waitingLines([
      { kind: "openask", seq: 1, text: "https://support.google.com/x/answer/123?hl=en" } as any,
      { kind: "openask", seq: 2, text: "Published: [New Balance 9060—worth paying more than the 530?" } as any,
      { kind: "openask", seq: 3, text: "1. confirm the branch?" } as any,
      { kind: "openask", seq: 4, text: "| target | should this ship? |" } as any,
      { kind: "openask", seq: 5, text: "Should I publish the migration ledger?" } as any,
    ], tsIndex([]), null, id).join("\n");
    expect(lines).toContain("Should I publish the migration ledger?");
    expect(lines).not.toContain("://");
    expect(lines).not.toContain("530?");
  });

  test("show accepts a single seq and a range, and rejects malformed values", () => {
    const work = mkdtempSync(join(tmpdir(), "carafe-codex-owner-show-"));
    try {
      const store = new CarafeStore(join(work, "store"));
      const { events, d } = fixture("new");
      sealSession(store, "codex", id, events);
      mkdirSync(join(store.root, "distillate", "codex"), { recursive: true });
      writeFileSync(store.distillatePath("codex", id), JSON.stringify(d));
      const env = { ...process.env, CARAFE_HOME: store.root, CARAFE_CODEX_ROOT: join(work, "codex"), CARAFE_CC_ROOT: join(work, "cc") } as Record<string, string>;
      const cli = join(process.cwd(), "src/cli/index.ts");
      const one = Bun.spawnSync([process.execPath, "run", cli, "show", id, "--seq", "3"], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
      const range = Bun.spawnSync([process.execPath, "run", cli, "show", id, "--seq", "3-4"], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
      const bad = Bun.spawnSync([process.execPath, "run", cli, "show", id, "--seq", "3-x"], { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
      expect(one.exitCode).toBe(0);
      expect(one.stdout.toString()).toContain("seq 3-3");
      expect(range.exitCode).toBe(0);
      expect(range.stdout.toString()).toContain("seq 3-4");
      expect(bad.exitCode).not.toBe(0);
      expect(bad.stderr.toString()).toContain("--seq wants N or A-B");
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
});
