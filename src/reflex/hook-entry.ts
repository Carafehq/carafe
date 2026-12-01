/** Fast, fail-silent hook entrypoint. Keep this module small: `cli/index.ts`
 * dispatches here before importing the general command router, and the domain
 * modules are loaded only after the payload is valid. */
import { readFileSync } from "fs";
import { join } from "path";

const HOOK_BUDGET_MS = 800;

function target(input: Record<string, unknown>): "claude" | "codex" {
  const transcript = typeof input.transcript_path === "string" ? input.transcript_path : "";
  if (/(^|[\\/])\.codex([\\/]|$)|[\\/]rollout-[^\\/]*\.jsonl$/i.test(transcript)) return "codex";
  if (/(^|[\\/])\.claude([\\/]|$)/i.test(transcript)) return "claude";
  if (typeof input.turn_id === "string") return "codex";
  return /\.jsonl$/i.test(transcript) || Object.prototype.hasOwnProperty.call(input, "hook_event_name") ? "claude" : "codex";
}

function toolPaths(input: Record<string, unknown>): string[] {
  const raw = input.tool_input;
  if (!raw || typeof raw !== "object") return [];
  const record = raw as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["file_path", "path"]) if (typeof record[key] === "string") out.push(record[key] as string);
  for (const key of ["edits", "files"]) if (Array.isArray(record[key])) for (const row of record[key] as unknown[]) if (row && typeof row === "object") for (const field of ["file_path", "path"]) if (typeof (row as Record<string, unknown>)[field] === "string") out.push((row as Record<string, unknown>)[field] as string);
  return [...new Set(out)];
}

async function logError(root: string, error: unknown): Promise<void> {
  try {
    const { atomicWriteFileSync } = await import("../format/store");
    const path = join(root, "state", "reflex.log");
    let lines: string[] = [];
    try { lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean); } catch { /* first error */ }
    const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 500);
    atomicWriteFileSync(path, [...lines, message].slice(-200).join("\n") + "\n");
  } catch { /* hooks never report their own errors */ }
}

async function hook(): Promise<number> {
  const started = performance.now();
  let root: string | null = null;
  try {
    const raw = await Bun.stdin.text();
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (performance.now() - started >= HOOK_BUDGET_MS) return 0;
    const [{ CarafeStore }, { rememberCaller }, board, reflexModule, state] = await Promise.all([
      import("../format/store"),
      import("../query/caller"),
      import("../board/surface"),
      import("./reflex"),
      import("./state"),
    ]);
    const store = new CarafeStore(); root = store.root;
    try { rememberCaller(store, input); } catch { /* identity is advisory */ }
    const kind = target(input);
    const turnText = typeof input.user_prompt === "string" ? input.user_prompt : typeof input.prompt === "string" ? input.prompt : null;
    const cwd = typeof input.cwd === "string" ? input.cwd : null;
    const sessionId = typeof input.session_id === "string" ? input.session_id : null;
    if (turnText == null || cwd == null || sessionId == null || performance.now() - started >= HOOK_BUDGET_MS) return 0;
    const boardSession = board.sessionIdentity(kind === "claude" ? "claude-code" : "codex", sessionId, typeof input.title === "string" ? input.title : "untitled");
    const boardText = board.boardPromptContext(store.root, cwd, boardSession, turnText);
    if (boardText.includes("⚠ ")) {
      const path = /^⚠\s+([^:]+):/m.exec(boardText)?.[1] ?? "unknown";
      board.logBoardWarning(store.root, boardSession, path, boardText.replace(/\s+/g, " ").slice(0, 300));
    }
    const sessions = state.sessionsForCwd(store, cwd, { currentSessionId: sessionId, currentSessionTool: kind === "claude" ? "claude-code" : "codex" });
    if ((!sessions.length && !boardText) || performance.now() - started >= HOOK_BUDGET_MS) return 0;
    const result = sessions.length ? reflexModule.reflex({ store, sessions, cwd, turnText, receiverId: `${kind}:${sessionId}` }) : { text: "" };
    const additionalContext = [result.text, boardText].filter(Boolean).join("\n");
    if (!additionalContext || performance.now() - started >= HOOK_BUDGET_MS) return 0;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }));
    return 0;
  } catch (error) {
    if (root) await logError(root, error);
    return 0;
  }
}

async function pretool(): Promise<number> {
  let root: string | null = null;
  try {
    const input = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>;
    const [{ CarafeStore }, board] = await Promise.all([import("../format/store"), import("../board/surface")]);
    const store = new CarafeStore(); root = store.root;
    const name = typeof input.tool_name === "string" ? input.tool_name : typeof input.name === "string" ? input.name : "";
    if (!/^(?:Edit|Write|MultiEdit)$/i.test(name)) return 0;
    const cwd = typeof input.cwd === "string" ? input.cwd : null;
    const id = typeof input.session_id === "string" ? input.session_id : null;
    if (!cwd || !id || target(input) !== "claude") return 0;
    const session = board.sessionIdentity("claude-code", id, "untitled");
    for (const path of toolPaths(input)) {
      const warning = board.preToolBoardWarning(store.root, cwd, session, [path]);
      if (!warning) continue;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: warning } }));
      return 0;
    }
    return 0;
  } catch (error) {
    if (root) await logError(root, error);
    return 0;
  }
}

export async function runHookEntry(args: string[]): Promise<number> {
  return args.includes("--pretool") ? pretool() : hook();
}
