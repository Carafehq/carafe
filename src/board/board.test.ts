import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CarafeStore } from "../format/store";
import { sealSession } from "../format/sessions";
import { writeDistillate } from "../format/distillate";
import type { CarafeEvent } from "../format/events";
import { backfillBoardOnInstall, observeImported } from "./observe";
import { boardStats, boardPromptContext, formatBoard, logBoardWarning, note, reserve, sessionIdentity } from "./surface";
import { displayTime, readBoard } from "./read";
import { appendBoardEvent, boardEvents, writerRecord } from "./store";
import { workspaceKey, workspaceRoot } from "./workspace";

function temp(): string { return mkdtempSync(join(tmpdir(), "carafe-board-")); }

describe("workspace board", () => {
  let root = "";
  let cwd = "";
  beforeEach(() => {
    root = temp(); cwd = temp(); mkdirSync(join(cwd, ".git"));
  });

  test("uses the real repository root and a 12-hex SHA-1 key", () => {
    const nested = join(cwd, "nested");
    mkdirSync(nested);
    expect(workspaceRoot(nested)).toBe(realpathSync(cwd));
    expect(workspaceKey(cwd)).toMatch(/^[0-9a-f]{12}$/);
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("keeps two missing project paths as two workspaces", () => {
    const parent = temp();
    const first = join(parent, "harbor-api");
    const second = join(parent, "billing-api");
    const session = sessionIdentity("codex", "missing-123456", "missing project");
    appendBoardEvent(root, first, session, "session.active", "observed", {}, 1, { ts: "2026-01-01T10:00:00Z" });
    appendBoardEvent(root, second, session, "session.active", "observed", {}, 1, { ts: "2026-01-01T10:00:00Z" });
    expect(workspaceRoot(first)).toBe(first);
    expect(workspaceRoot(second)).toBe(second);
    expect(workspaceKey(first)).not.toBe(workspaceKey(second));
    expect(boardEvents(root, first)).toHaveLength(1);
    expect(boardEvents(root, second)).toHaveLength(1);
    rmSync(parent, { recursive: true, force: true });
  });

  test("creates one writer id and appends one line per observed event on re-import", () => {
    const store = new CarafeStore(root);
    const d = { tool: "codex", sessionId: "session-a", sourcePath: "a.jsonl", title: "payments", cwd, gitBranch: "feat/payments", startTs: new Date().toISOString(), endTs: new Date().toISOString(), eventCount: 3, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
    const events = [
      { ts: new Date().toISOString(), tool: "codex", sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: "work on payments" } } },
      { ts: new Date().toISOString(), tool: "codex", sessionId: d.sessionId, seq: 1, kind: "tool_use", raw: { payload: { name: "Edit", arguments: { file_path: "src/payments/retry.ts" } } } },
    ];
    observeImported(root, cwd, [d], () => events);
    observeImported(root, cwd, [d], () => events);
    expect(writerRecord(root).id).toBe(writerRecord(root).id);
    const rows = boardEvents(root, cwd);
    expect(rows.filter((row) => row.kind === "session.active")).toHaveLength(1);
    expect(rows.filter((row) => row.kind === "files.touched")).toHaveLength(1);
    expect(rows.find((row) => row.kind === "files.touched")?.data.files).toEqual(["src/payments/retry.ts"]);
    const files = readFileSync(join(root, "board", workspaceKey(cwd), `${writerRecord(root).id}.jsonl`), "utf8").trim().split("\n");
    expect(files.length).toBe(rows.length);
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("drops edits outside the workspace from touched files", () => {
    const store = new CarafeStore(root);
    const d = { tool: "claude-code", sessionId: "outside-session", sourcePath: "outside.jsonl", title: "outside", cwd, gitBranch: null, startTs: new Date().toISOString(), endTs: new Date().toISOString(), eventCount: 2, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
    const outsideRoot = temp();
    const outside = join(outsideRoot, "scratchpad", "x.test.ts");
    const events: CarafeEvent[] = [{
      ts: new Date().toISOString(), tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "assistant",
      raw: { message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: join(cwd, "src", "inside.test.ts") } }, { type: "tool_use", name: "Edit", input: { file_path: outside } }] } },
    }];
    observeImported(root, cwd, [d], () => events);
    const touched = boardEvents(root, cwd).find((event) => event.kind === "files.touched");
    expect(touched?.data.files).toEqual(["src/inside.test.ts"]);
    expect(JSON.stringify(boardEvents(root, cwd))).not.toContain("scratchpad");
    rmSync(outsideRoot, { recursive: true, force: true });
  });

  test("redacts notes, derives reservations, and surfaces a bounded warning", () => {
    const store = new CarafeStore(root);
    const owner = sessionIdentity("claude-code", "owner-123456", "payments owner");
    const receiver = sessionIdentity("codex", "receiver-123456", "retry worker");
    note(root, cwd, owner, "token sk-test-12345678901234567890");
    reserve(root, cwd, owner, ["src/payments/"], "2h", "retry area");
    const context = boardPromptContext(root, cwd, receiver, "I will edit src/payments/retry.ts");
    expect(context).toContain("reserved by claude-code owner-12");
    expect(context.length).toBeLessThanOrEqual(600);
    const model = JSON.parse(JSON.stringify(context));
    expect(model).toBeTruthy();
    expect(boardEvents(root, cwd).find((event) => event.kind === "note")?.data.text).toContain("⟦REDACTED:openai-key⟧");
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("counts collisions and warned sessions that continue editing", () => {
    const sessionA = sessionIdentity("claude-code", "a-123456", "A");
    const sessionB = sessionIdentity("codex", "b-123456", "B");
    const now = new Date().toISOString();
    appendBoardEvent(root, cwd, sessionA, "files.touched", "observed", { files: ["src/payments/retry.ts"] }, 1);
    appendBoardEvent(root, cwd, sessionB, "files.touched", "observed", { files: ["src/payments/retry.ts"] }, 1);
    logBoardWarning(root, sessionB, "src/payments/retry.ts", "reserved");
    expect(boardStats(root, cwd).collisions).toBe(1);
    expect(boardStats(root, cwd).warnings).toBe(1);
    expect(now).toBeTruthy();
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("uses trace timestamps and does not mark a 200-day-old session active", () => {
    const old = "2026-04-07T09:00:00Z";
    const d = { tool: "codex", sessionId: "old-session", sourcePath: "old.jsonl", title: "old tests", cwd, gitBranch: "feat/old", startTs: old, endTs: old, lastActivityTs: old, eventCount: 4, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
    const events = [
      { ts: old, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: "run tests" } } },
      { ts: "2026-04-07T09:01:00Z", tool: d.tool, sessionId: d.sessionId, seq: 1, kind: "tool_use", raw: { payload: { name: "Bash", arguments: { command: "bun test" } } } },
      { ts: "2026-04-07T09:02:00Z", tool: d.tool, sessionId: d.sessionId, seq: 2, kind: "tool_result", raw: { payload: { output: "exit code 0" } } },
    ];
    observeImported(root, cwd, [d], () => events);
    const rows = boardEvents(root, cwd);
    expect(rows.find((row) => row.kind === "session.active")?.ts).toBe(old);
    expect(rows.find((row) => row.kind === "tests")?.ts).toBe("2026-04-07T09:02:00Z");
    const model = readBoard(root, cwd, 0);
    expect(model.active).toEqual([]);
    expect(formatBoard(model, root, cwd)).toContain(displayTime("2026-04-07T09:02:00Z"));
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("does not call a Claude Bash printf into a synthetic path a passing test run", () => {
    const id = "false-green-path";
    const d = { tool: "claude-code", sessionId: id, sourcePath: "false-green.jsonl", title: "fixture", cwd, gitBranch: null, startTs: "2026-10-26T10:00:00Z", endTs: "2026-10-26T10:00:02Z", eventCount: 2, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
    const command = "M=/Users/x/.claude/projects/p/memory/always-prioritize-astra.md; printf 'tests green' >> \"$M\"";
    const events: CarafeEvent[] = [
      { ts: d.startTs, tool: d.tool, sessionId: id, seq: 0, kind: "assistant", raw: { message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } } },
      { ts: d.endTs, tool: d.tool, sessionId: id, seq: 1, kind: "assistant", raw: { message: { content: [{ type: "tool_result", content: "tests green" }] } } },
    ];
    observeImported(root, cwd, [d], () => events);
    expect(boardEvents(root, cwd).some((event) => event.kind === "tests")).toBe(false);
  });

  test("renders compact recent details and excludes a human from activity", () => {
    const now = new Date().toISOString();
    const agent = sessionIdentity("codex", "worker-123456", "worker");
    const other = sessionIdentity("claude-code", "other-123456", "worker");
    const human = sessionIdentity("human", "person@host", "operator");
    appendBoardEvent(root, cwd, agent, "tests", "observed", { status: "red", command: "bun test" }, 1, { ts: now });
    appendBoardEvent(root, cwd, agent, "files.touched", "observed", { files: ["src/a.ts", "src/b.ts", "src/c.ts"] }, 2, { ts: now });
    appendBoardEvent(root, cwd, agent, "decision", "observed", { quote: "use the safer path" }, 3, { ts: now });
    appendBoardEvent(root, cwd, agent, "pr", "observed", { number: 12 }, 4, { ts: now });
    appendBoardEvent(root, cwd, other, "session.active", "observed", {}, 1, { ts: now });
    note(root, cwd, human, "human note");
    const model = readBoard(root, cwd, 0);
    expect(model.active.map((row) => row.session.tool)).not.toContain("human");
    const output = formatBoard(model, root, cwd);
    expect(output).toContain("tests red · bun test");
    expect(output).toContain("files.touched 3 files (src/a.ts, …)");
    expect(output).toContain('decision "use the safer path"');
    expect(output).toContain("pr #12 opened");
    const context = boardPromptContext(root, cwd, sessionIdentity("codex", "receiver-123456", "receiver"), "check status");
    expect(context).toContain("codex worker-1");
    expect(context).not.toContain("operator");
    rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true });
  });

  test("records files touched by a Codex custom exec apply_patch", () => {
    const store = new CarafeStore(root);
    const id = "codex-exec-files";
    const d = { tool: "codex", sessionId: id, sourcePath: "exec.jsonl", title: "exec files", cwd, gitBranch: null, startTs: new Date().toISOString(), endTs: new Date().toISOString(), eventCount: 2, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
    const patch = `const patch = "*** Begin Patch\\n*** Update File: ${cwd}/src/exec.ts\\n*** End Patch"; await tools.apply_patch(patch);`;
    const events: CarafeEvent[] = [
      { ts: d.startTs, tool: d.tool, sessionId: id, seq: 0, kind: "tool_use", raw: { type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: patch, call_id: "call-exec" } } },
      { ts: d.endTs, tool: d.tool, sessionId: id, seq: 1, kind: "tool_result", raw: { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call-exec", output: [{ type: "input_text", text: "Process exited with code 0" }] } } },
    ];
    observeImported(root, cwd, [d], () => events);
    expect(boardEvents(root, cwd).find((event) => event.kind === "files.touched")?.data.files).toEqual(["src/exec.ts"]);
  });

  test("excludes sidechain and agent-id sessions from Recent and Active", () => {
    const store = new CarafeStore(root);
    const now = new Date().toISOString();
    const d = { tool: "codex", sessionId: "agent-helper-123", sourcePath: "helper.jsonl", title: "Workflow harness — user request", cwd, gitBranch: null, startTs: now, endTs: now, lastActivityTs: now, eventCount: 8, toolUseCount: 1, sidechain: true, rawBytes: 1, version: 1 as const };
    writeDistillate(store, d);
    const helper = sessionIdentity(d.tool, d.sessionId, d.title);
    appendBoardEvent(root, cwd, helper, "session.active", "observed", {}, 1, { ts: now });
    const model = readBoard(root, cwd, 0);
    expect(model.active.map((row) => row.session.id)).not.toContain(d.sessionId);
    expect(model.recent.map((event) => event.session.id)).not.toContain(d.sessionId);
  });

  test("falls back to the distillate branch and caps board titles at 60 characters", () => {
    const title = "A very long session title that should be clipped in board rows without losing its identity";
    const d = { tool: "codex", sessionId: "full-session-id-123456789", sourcePath: "long.jsonl", title, cwd, gitBranch: "feat/known", startTs: new Date().toISOString(), endTs: new Date().toISOString(), lastActivityTs: new Date().toISOString(), eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1 as const };
    const events = [{ ts: new Date().toISOString(), tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "user", raw: { payload: { message: title } } }];
    observeImported(root, cwd, [d], () => events);
    const model = readBoard(root, cwd, 0);
    expect(model.active[0]?.branch).toBe("feat/known");
    expect(model.active[0]?.session.title).toHaveLength(60);
    expect(model.active[0]?.session.title.endsWith("…")).toBe(true);
    expect(formatBoard(model, root, cwd)).toContain("feat/known");
  });

  test("uses a role-user response_item as the board goal despite stale stored kind", () => {
    const now = new Date().toISOString();
    const d = { tool: "codex" as const, sessionId: "board-stale-role", sourcePath: "stale.jsonl", title: null, cwd, gitBranch: null, startTs: now, endTs: now, lastActivityTs: now, eventCount: 2, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1 as const };
    const events: CarafeEvent[] = [
      { ts: now, tool: d.tool, sessionId: d.sessionId, seq: 0, kind: "assistant", raw: { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Repair the importer boundary." }] } } },
      { ts: now, tool: d.tool, sessionId: d.sessionId, seq: 1, kind: "assistant", raw: { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will inspect it." }] } } },
    ];
    observeImported(root, cwd, [d], () => events);
    expect(boardEvents(root, cwd).find((event) => event.kind === "session.active")?.data.goal).toContain("Repair the importer boundary.");
  });

  test("clips long titles in the first-prompt hook summary", () => {
    const title = "A very long title for the first prompt summary that must end in an ellipsis";
    const session = sessionIdentity("claude-code", "summary-session", title);
    appendBoardEvent(root, cwd, session, "session.active", "observed", {}, 1, { ts: new Date().toISOString() });
    const context = boardPromptContext(root, cwd, sessionIdentity("codex", "receiver-session", "receiver"), "check status");
    expect(context).toContain("…");
    expect(context).not.toContain(title);
  });

  test("backfills at most 20 recent sessions once through the cursor", () => {
    const store = new CarafeStore(root);
    const now = Date.now();
    const sessions = Array.from({ length: 21 }, (_, index) => {
      const id = `backfill-${String(index).padStart(2, "0")}`;
      const ts = new Date(now - index * 60_000).toISOString();
      const d = { tool: "codex", sessionId: id, sourcePath: `${id}.jsonl`, title: `session ${index}`, cwd, gitBranch: `feat/${index}`, startTs: ts, endTs: ts, lastActivityTs: ts, eventCount: 3, toolUseCount: 1, sidechain: false, rawBytes: 1, version: 1 as const };
      const events: CarafeEvent[] = [
        { ts, tool: d.tool, sessionId: id, seq: 0, kind: "user", raw: { payload: { message: `work ${index}` } } },
        { ts, tool: d.tool, sessionId: id, seq: 1, kind: "tool_use", raw: { payload: { name: "Edit", arguments: { file_path: "src/file.ts" } } } },
      ];
      sealSession(store, d.tool, id, events);
      writeDistillate(store, d);
      return d;
    });
    const started = performance.now();
    const first = backfillBoardOnInstall(store, cwd, now);
    const elapsed = performance.now() - started;
    expect(first.skipped).toBe(false);
    expect(first.seeded).toBe(20);
    expect(boardEvents(root, cwd).filter((event) => event.kind === "session.active")).toHaveLength(20);
    const second = backfillBoardOnInstall(store, cwd, now);
    expect(second.skipped).toBe(true);
    expect(boardEvents(root, cwd).filter((event) => event.kind === "session.active")).toHaveLength(20);
    console.log(`board install backfill 20 sessions: ${elapsed.toFixed(1)}ms`);
    expect(sessions).toHaveLength(21);
  });
});
