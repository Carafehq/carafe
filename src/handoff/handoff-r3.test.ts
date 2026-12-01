import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import type { CarafeEvent } from "../format/events";
import type { SessionDistillate } from "../format/distillate";
import { buildBlocks, renderTurnLine } from "./blocks";
import { extractPieces, ownerFacingText } from "./pieces";
import { renderHandoff, turnBelonging } from "./render";
import { extractMoments } from "../keymoments/detect";
import { renderMomentLine as renderKeyMomentLine } from "../keymoments/select";

const sessionId = "handoff-r3-fixture";

function event(seq: number, kind: string, payload: Record<string, unknown>, ts = `2026-10-01T10:${String(seq % 60).padStart(2, "0")}:00Z`): CarafeEvent {
  return { ts, tool: "codex", sessionId, seq, kind, raw: { payload } };
}

function d(events: CarafeEvent[], cwd = "/tmp/r3-project"): SessionDistillate {
  return {
    tool: "codex", sessionId, sourcePath: "/tmp/r3.jsonl", title: "R3 fixture", cwd,
    gitBranch: null, startTs: events[0]?.ts ?? null, endTs: events.at(-1)?.ts ?? null,
    eventCount: events.length, toolUseCount: events.filter((one) => one.kind === "tool_use").length,
    sidechain: false, rawBytes: 1, version: 1,
  };
}

function filler(start: number, count = 230): CarafeEvent[] {
  return Array.from({ length: count }, (_, index) => event(start + index, "assistant", { message: `filler ${index} ${"x".repeat(1000)}` }));
}

function longHandover(start: number): string {
  return ["Here is the handover for the next session.", ...Array.from({ length: 22 }, (_, index) => `Status line ${index}: the durable state is recorded.`)].join("\n");
}

describe("R3 real-store handoff regressions", () => {
  test("a handover changes both no-answers notices", () => {
    const events = [
      event(1, "user", { message: "continue the work" }),
      ...filler(2),
      event(232, "assistant", { message: longHandover(232) }),
    ];
    const text = renderHandoff(d(events), events, { now: "2026-10-02T00:00:00Z" }).text;
    expect(text.split("\n")[1]).toContain("left its own handover (shown first, unchecked)");
    expect(text).toContain("The outgoing agent's own handover is shown at the top, unchecked.");
    expect(text).not.toContain("nobody who did the work said what is live");
    expect(text.indexOf("## The outgoing agent's own handover")).toBeLessThan(text.indexOf("## What the outgoing agent said"));
  });

  test("skill reads do not create a tangent or hide the final repo turn", () => {
    const repo = mkdtempSync(join("/tmp", "carafe-r3-repo-"));
    mkdirSync(join(repo, ".git"), { recursive: true });
    const skill = `${process.env.HOME ?? "/Users/test"}/.agents/skills/improve/SKILL.md`;
    try {
      const events: CarafeEvent[] = [event(1, "user", { message: "start the repo work" })];
      for (let index = 0; index < 12; index++) {
        const seq = 2 + index * 4;
        events.push(
          event(seq, "user", { message: `repo turn ${index}` }),
          event(seq + 1, "tool_use", { name: "apply_patch", input: `*** Begin Patch\n*** Update File: ${repo}/src/page-${index}.ts\n*** End Patch` }),
          event(seq + 2, "tool_use", { name: "Read", input: { file_path: skill } }),
          event(seq + 3, "assistant", { message: `Finished repo turn ${index}.` }),
        );
      }
      const pieces = extractPieces(events, {}, {});
      const blocks = buildBlocks(events, pieces);
      const belonging = turnBelonging(events, pieces, blocks, repo);
      expect(belonging.principal).toEqual([repo]);
      expect(belonging.belongs.at(-1)).toBe(true);
      const text = renderHandoff(d(events, repo), events, { now: "2026-10-02T00:00:00Z" }).text;
      expect(text).not.toContain("Tangent after seq");
      expect(text).toContain("repo turn 11");
      expect(text).toContain(`- repos: ${repo}`);
      expect(text).not.toContain("(no workspace attributed)");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a recap uses the post-tool answer, including its key-moment line", () => {
    const events = [
      event(1, "user", { message: "start" }),
      event(2, "user", { message: "where are we" }),
      event(3, "assistant", { message: "I'll check the latest releases first." }),
      event(4, "tool_use", { name: "Bash", arguments: { command: "git status" } }),
      event(5, "tool_result", { output: "clean" }),
      event(6, "assistant", { message: "Published six pages; indexing is blocked by the canonical mismatch." }),
      ...filler(7),
    ];
    const pieces = extractPieces(events, {}, {});
    const moments = extractMoments({ events, pieces }).moments.filter((moment) => moment.kind === "recap");
    expect(moments[0]?.text).toContain("Published six pages");
    expect(moments[0]?.text).not.toContain("I'll check");
    const text = renderHandoff(d(events), events, { now: "2026-10-02T00:00:00Z" }).text;
    expect(text).toContain("Published six pages; indexing is blocked");
    expect(text).not.toContain('recap (asked "where are we"): I\'ll check');
  });

  test("owner-facing steering and directory text omit attachment paths", () => {
    const wrapped = "# Files pasted by the user:\n\n## \"brief.md\": /Users/test/.codex/attachments/abc/brief.md\n\nPasted text contains the user's request.\n\n## My request: change the landing page markup.";
    expect(ownerFacingText(wrapped)).toBe("change the landing page markup.");
    const screenshot = "# Files mentioned by the user:\n\n## Screenshot.png: /var/folders/secret.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user's request.";
    expect(ownerFacingText(screenshot)).toBe("(attached a screenshot)");

    const events = [
      event(1, "user", { message: "start" }),
      event(2, "assistant", { message: "Ready." }),
      event(3, "user", { message: wrapped }),
      event(4, "assistant", { message: "On it." }),
    ];
    const pieces = extractPieces(events, {}, {});
    const blocks = buildBlocks(events, pieces);
    expect(renderTurnLine(blocks[1]!)).toContain("change the landing page markup.");
    expect(renderTurnLine(blocks[1]!)).not.toContain("attachments/abc");
    const ask = extractMoments({ events, pieces }).moments.find((moment) => moment.kind === "ask");
    expect(ask?.text).not.toContain("attachments/abc");
  });

  test("owner-facing Codex image prompts keep words and hide attachment paths", () => {
    const imageOnly = '<image name=[Image #1] path="/var/folders/secret/Screenshot 2026-10-22 at 4.03.35 PM.png">\n</image>';
    const imagePlusText = `${imageOnly}\nPlease match the spacing shown in the screenshot.`;
    expect(ownerFacingText(imageOnly)).toBe("(attached a screenshot)");
    expect(ownerFacingText(imagePlusText)).toBe("Please match the spacing shown in the screenshot.");
    expect(ownerFacingText(imagePlusText)).not.toContain("path=");
    expect(ownerFacingText(imagePlusText)).not.toContain("/var/folders/");

    const events = [
      event(1, "user", { message: "start" }),
      event(2, "assistant", { message: "Ready." }),
      event(3, "user", { message: imageOnly }),
      event(4, "assistant", { message: "I can inspect that." }),
      event(5, "user", { message: imagePlusText }),
      event(6, "assistant", { message: "I will update the spacing." }),
    ];
    const pieces = extractPieces(events, {}, {});
    const blocks = buildBlocks(events, pieces);
    expect(renderTurnLine(blocks[1]!)).toContain("(attached a screenshot)");
    expect(renderTurnLine(blocks[2]!)).toContain("Please match the spacing shown in the screenshot.");
    const asks = extractMoments({ events, pieces }).moments.filter((moment) => moment.kind === "ask");
    expect(asks.map((moment) => moment.text)).toContain("(attached a screenshot)");
    expect(asks.map((moment) => moment.text)).toContain("Please match the spacing shown in the screenshot.");
    const steering = asks.map((moment) => renderKeyMomentLine(moment)).join("\n");
    expect(steering).toContain("- steering: (attached a screenshot)");
    expect(steering).toContain("- steering: Please match the spacing shown in the screenshot.");
    expect(steering).not.toContain("path=");
    expect(steering).not.toContain("/var/folders/");
  });
});
