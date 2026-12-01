import { describe, expect, test } from "bun:test";
import type { CarafeEvent } from "../format/events";
import type { SessionDistillate } from "../format/distillate";
import { summarize } from "./summary";

const d: SessionDistillate = {
  tool: "codex", sessionId: "brief-summary", sourcePath: "brief.jsonl", title: "Brief: search refresh",
  cwd: "/work/repo", gitBranch: null, startTs: "2026-10-25T10:00:00Z", endTs: "2026-10-25T10:01:00Z",
  eventCount: 2, toolUseCount: 0, sidechain: false, rawBytes: 120, version: 1,
};

describe("session UI summary", () => {
  test("does not mislabel a Codex brief as a progress goal", () => {
    const events: CarafeEvent[] = [
      { ts: d.startTs, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { type: "event_msg", payload: { type: "user_message", message: "# Brief: search refresh\n\nRules: keep it local." } } },
      { ts: d.endTs, tool: d.tool, sessionId: d.sessionId, seq: 1, kind: "assistant", raw: { type: "event_msg", payload: { type: "agent_message", message: "Working on it." } } },
    ];
    expect(summarize(d, events).notes.goal).toBeNull();
  });

  test("derives a Codex goal from a role-user response_item despite stale stored kind", () => {
    const distillate = { ...d, title: null, sessionId: "stale-role" };
    const events: CarafeEvent[] = [
      { ts: d.startTs, tool: "codex", sessionId: distillate.sessionId, seq: 0, kind: "assistant", raw: { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Please repair the importer boundary." }] } } },
      { ts: d.endTs, tool: "codex", sessionId: distillate.sessionId, seq: 1, kind: "assistant", raw: { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will inspect the importer." }] } } },
    ];
    expect(summarize(distillate, events).notes.goal).toBe("Please repair the importer boundary.");
  });
});
