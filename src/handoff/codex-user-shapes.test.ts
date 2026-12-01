import { describe, expect, test } from "bun:test";
import type { CarafeEvent } from "../format/events";
import { buildBlocks } from "./blocks";
import { extractPieces } from "./pieces";

const PROMPT = "Fix the failing test in src/stats.js, then commit. Do not push.";
const REPLY = "Fixed: sum started its loop at index 1. Committed as 53c7af8.";
const at = (seq: number, kind: string, raw: unknown): CarafeEvent =>
  ({ ts: "2026-09-21T10:00:00.000Z", tool: "codex", sessionId: "shapes", seq, kind, raw } as CarafeEvent);
const item = (seq: number, kind: string, role: string, text: string): CarafeEvent =>
  at(seq, kind, { type: "response_item", payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });
const lines = (events: CarafeEvent[]): string[][] => extractPieces(events, {}, {}).map((piece) => piece.lines);

const userEvent = at(4, "user", { type: "event_msg", payload: { type: "user_message", message: PROMPT } });
const agentEvent = at(8, "assistant", { type: "event_msg", payload: { type: "agent_message", message: REPLY } });
const userItem = item(5, "assistant", "user", PROMPT); // pre-2026-09-20 imports used the stale kind
const assistantItem = item(9, "assistant", "assistant", REPLY);
const tagged = item(3, "user", "user", "<environment_context>\n<cwd>/x</cwd>\n</environment_context>");
const agentsMd = item(2, "user", "user", "# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>\nRun make before every commit.\n</INSTRUCTIONS>");

describe("Codex owner and reply shapes", () => {
  test("a role-user response_item renders as the owner even with stale kind", () => {
    expect(lines([userItem])).toEqual([[`**user:** ${PROMPT}`]]);
  });

  test("injected role-user context is system content", () => {
    expect(lines([tagged])[0]![0]).toStartWith("**system:** <environment_context>");
    expect(lines([agentsMd])[0]![0]).toStartWith("**system:** # AGENTS.md instructions");
  });

  test("a new-shape assistant response_item renders as assistant", () => {
    expect(lines([assistantItem])).toEqual([[`**assistant:** ${REPLY}`]]);
  });

  test("old-shape prompt and reply twins render exactly once", () => {
    expect(lines([tagged, userEvent, userItem, agentEvent, assistantItem])).toEqual([
      [expect.stringMatching(/^\*\*system:/)],
      [`**user:** ${PROMPT}`],
      [],
      [`**assistant:** ${REPLY}`],
      [],
    ]);
  });

  test("twins match across whitespace but different text remains visible", () => {
    const spaced = item(5, "assistant", "user", `  ${PROMPT.replace(", then", ",\nthen")}  `);
    expect(lines([userEvent, spaced])[1]).toEqual([]);
    expect(lines([userEvent, item(5, "assistant", "user", "Now push it.")])[1]).toEqual(["**user:** Now push it."]);
  });

  test("Codex tool output input_text parts render as text", () => {
    const result = at(7, "tool_result", { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "Script completed\nOutput:" }, { type: "input_text", text: "0dd3e9f notes: ledger row" }] } });
    expect(lines([result])).toEqual([["  ⤷ Script completed\nOutput:\n0dd3e9f notes: ledger row"]]);
  });
});

describe("Codex owner turn partition", () => {
  test("new-shape owner prompt opens a turn", () => {
    const events = [tagged, item(5, "assistant", "user", PROMPT), assistantItem];
    const blocks = buildBlocks(events, extractPieces(events, {}, {}));
    expect(blocks.map((block) => block.firstLine)).toEqual(["(session start)", expect.stringContaining("Fix the failing test")]);
    expect(blocks[1]!.startSeq).toBe(5);
  });
});
