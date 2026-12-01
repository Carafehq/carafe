import { describe, expect, test } from "bun:test";
import { detectPullRequests } from "./detect";
import type { SignalContext, ToolRun } from "./signals";
import { renderMomentsSection } from "./render";
import type { KeyMomentSet } from "./extract";

function context(toolName: string): SignalContext {
  const run: ToolRun = {
    toolSeq: 7, resultSeq: 8, toolLine: `→ **${toolName}** gh pr create`,
    resultLine: "Creating pull request\nhttps://github.com/acme/widgets/pull/42\nChecks pending",
    toolName, command: "gh pr create --title ship", family: "gh pr", files: [], blockIndex: 0,
    readish: false, failed: false, succeeded: true,
  };
  return { blocks: [], runs: [run], edits: [], streaks: [] };
}

describe("pull request artifacts", () => {
  for (const tool of ["Bash", "exec_command"]) {
    test(`composes a PR artifact from a ${tool} result URL`, () => {
      expect(detectPullRequests(context(tool))).toEqual([{
        kind: "artifact", seq: 7, text: "pr-link #42 https://github.com/acme/widgets/pull/42",
      }]);
    });
  }

  test("requires both gh pr create and a GitHub pull URL", () => {
    const wrongCommand = context("exec_command"); wrongCommand.runs[0]!.command = "curl https://example.com";
    const wrongResult = context("exec_command"); wrongResult.runs[0]!.resultLine = "created without a URL";
    expect(detectPullRequests(wrongCommand)).toEqual([]);
    expect(detectPullRequests(wrongResult)).toEqual([]);
  });

  test("deduplicates the same PR artifact within a chapter and keeps the latest seq", () => {
    const set: KeyMomentSet = {
      totalEvents: 12,
      moments: [
        { kind: "artifact", seq: 7, text: "pr-link #42 https://github.com/acme/widgets/pull/42" },
        { kind: "artifact", seq: 8, text: "pr-link #42 https://github.com/acme/widgets/pull/42" },
        { kind: "artifact", seq: 9, text: "pr-link #42 https://github.com/acme/widgets/pull/42" },
      ],
    };
    const section = renderMomentsSection(set, { budgetChars: 4_000, chapters: [{ index: 1, startSeq: 0, endSeq: 11, startTs: null, endTs: null, turns: 1, toolCalls: 3, chars: 100, branch: null, cwd: null, files: [], commits: 0, failures: 0, decisions: 0, boundary: "start", strength: 0 }] });
    expect(section.moments.filter((moment) => moment.kind === "artifact")).toEqual([{ kind: "artifact", seq: 9, text: "pr-link #42 https://github.com/acme/widgets/pull/42", chapter: 1 }]);
  });
});
