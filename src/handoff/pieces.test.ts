import { describe, expect, test } from "bun:test";
import type { CarafeEvent } from "../format/events";
import { extractPieces, filesOf } from "./pieces";
import { toolRuns } from "../keymoments/signals";

function event(tool: string, kind: string, raw: unknown): CarafeEvent {
  return { ts: null, tool, sessionId: "pieces-test", seq: 1, kind, raw };
}

describe("handoff pieces", () => {
  test("renders a Claude Code compaction summary as system content", () => {
    const ev = event("claude-code", "user", {
      type: "user",
      message: { content: "This session is being continued from a previous conversation that ran out of context.\nSummary..." },
    });
    expect(extractPieces([ev], {}, {})[0]?.lines).toEqual([
      "**system:** This session is being continued from a previous conversation that ran out of context.\nSummary...",
    ]);
  });

  test("renders a Claude Code PR-link meta event as one artifact line", () => {
    const ev = event("claude-code", "meta", {
      type: "pr-link",
      prNumber: 23,
      prUrl: "https://github.com/acme/billing/pull/23",
    });
    expect(extractPieces([ev], {}, {})[0]?.lines).toEqual([
      "pr-link #23 https://github.com/acme/billing/pull/23",
    ]);
  });

  test("extracts every file header from a Codex apply_patch call", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/queue/worker.ts",
      "*** Add File: src/queue/retry.ts",
      "*** Delete File: src/queue/old.ts",
      "*** Move to: src/queue/archive.ts",
      "*** End Patch",
    ].join("\n");
    const ev = event("codex", "tool_use", {
      payload: { name: "apply_patch", arguments: JSON.stringify({ input: patch }) },
    });
    expect(filesOf(ev)).toEqual([
      "src/queue/worker.ts",
      "src/queue/retry.ts",
      "src/queue/old.ts",
      "src/queue/archive.ts",
    ]);
  });

  test("extracts a file argument from a conservative sed command", () => {
    const ev = event("codex", "tool_use", {
      payload: { name: "exec_command", arguments: JSON.stringify({ cmd: "sed -n '1,120p' src/queue/worker.ts" }) },
    });
    expect(filesOf(ev)).toEqual(["src/queue/worker.ts"]);
  });

  test("does not treat a URL in a shell command as a file", () => {
    const ev = event("codex", "tool_use", {
      payload: { name: "exec_command", arguments: JSON.stringify({ cmd: "cat https://example.com/src/worker.ts" }) },
    });
    expect(filesOf(ev)).toEqual([]);
  });

  test("extracts files and shell commands from a Codex custom exec program", () => {
    const program = [
      'const patch = "*** Begin Patch\\n*** Update File: /work/repo/src/a.ts\\n*** Add File: /work/repo/src/b.ts\\n*** End Patch";',
      'await tools.apply_patch(patch);',
      'await tools.exec_command({cmd: "bun test src/a.test.ts", workdir: "/work/repo"});',
    ].join("\n");
    const ev = event("codex", "tool_use", { payload: { type: "custom_tool_call", name: "exec", input: program, call_id: "call-1" } });
    expect(filesOf(ev, "/work/repo")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("pairs custom exec output by call_id and treats Exit code 1 as failure", () => {
    const program = 'await tools.exec_command({cmd: "bun test src/a.test.ts"});';
    const call: CarafeEvent = event("codex", "tool_use", { payload: { type: "custom_tool_call", name: "exec", input: program, call_id: "call-1" } });
    const result: CarafeEvent = { ...event("codex", "tool_result", { payload: { type: "custom_tool_call_output", call_id: "call-1", output: [{ type: "input_text", text: "Exit code: 1\\nFAIL src/a.test.ts" }] } }), seq: 2 };
    const pieces = extractPieces([call, result], {}, {});
    const runs = toolRuns([call, result], pieces);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ command: "bun test src/a.test.ts", failed: true, resultSeq: 2 });
  });
});
