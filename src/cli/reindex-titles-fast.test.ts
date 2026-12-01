import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import { extractBlobs, type CarafeEvent } from "../format/events";
import { sealSession } from "../format/sessions";
import { CarafeStore } from "../format/store";
import { backfillTitles, HANDOFF_BACKFILL_VERSION, TITLE_BACKFILL_VERSION } from "./reindex-titles";

let workspace = "";
let oldCodexRoot: string | undefined;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "carafe-title-fast-"));
  oldCodexRoot = process.env.CARAFE_CODEX_ROOT;
  process.env.CARAFE_CODEX_ROOT = join(workspace, "codex");
  mkdirSync(process.env.CARAFE_CODEX_ROOT, { recursive: true });
});

afterEach(() => {
  if (oldCodexRoot === undefined) delete process.env.CARAFE_CODEX_ROOT;
  else process.env.CARAFE_CODEX_ROOT = oldCodexRoot;
  rmSync(workspace, { recursive: true, force: true });
});

function seed(opts: { completeMetadata: boolean }): { store: CarafeStore; id: string } {
  const store = new CarafeStore(join(workspace, "store"));
  const id = opts.completeMetadata ? "protected-fast" : "protected-fallback";
  mkdirSync(join(store.root, "distillate", "claude-code"), { recursive: true });
  const activityRaw = extractBlobs({
    type: "assistant", timestamp: "2026-09-20T10:00:01Z",
    message: { content: "useful prose ".repeat(500) },
  }, store);
  const events: CarafeEvent[] = [
    { ts: "2026-09-20T10:00:01Z", tool: "claude-code", sessionId: id, seq: 0, kind: "assistant", raw: activityRaw },
    { ts: "2026-09-20T10:00:02Z", tool: "claude-code", sessionId: id, seq: 1, kind: "user", raw: {
      type: "user", timestamp: "2026-09-20T10:00:02Z",
      message: { content: [{ type: "tool_result", content: { $carafeBlob: "missing-on-purpose", $len: 9000 } }] },
    } },
  ];
  sealSession(store, "claude-code", id, events);
  const d: SessionDistillate = {
    tool: "claude-code", sessionId: id, sourcePath: id, title: "Protected title",
    cwd: null, gitBranch: null, startTs: events[0]!.ts, endTs: events[1]!.ts,
    ...(opts.completeMetadata ? { internal: false, hasUserText: true } : {}),
    eventCount: events.length, toolUseCount: 0, sidechain: false, rawBytes: 0, version: 1,
  };
  writeFileSync(store.distillatePath(d.tool, d.sessionId), JSON.stringify(d));
  return { store, id };
}

test("protected complete records derive recency without hydrating unrelated blobs", () => {
  const { store, id } = seed({ completeMetadata: true });
  const result = backfillTitles(store, { apply: true });
  expect(result.applied).toBe(1);
  expect(result.failed).toBe(0);
  const after = JSON.parse(readFileSync(store.distillatePath("claude-code", id), "utf8")) as SessionDistillate;
  expect(after.title).toBe("Protected title");
  expect(after.titleSource).toBe("cc-title");
  expect(after.lastActivityTs).toBe("2026-09-20T10:00:01Z");
});

test("incomplete protected records retain the correctness-first full read", () => {
  const { store, id } = seed({ completeMetadata: false });
  const result = backfillTitles(store, { apply: true });
  expect(result.applied).toBe(0);
  expect(result.failed).toBe(1);
  expect(result.unreadable).toEqual([`claude-code/${id}`]);
});

test("repairs an already-migrated distillate whose stored title is still a rules preamble", () => {
  const store = new CarafeStore(join(workspace, "store"));
  const id = "preamble-title";
  mkdirSync(join(store.root, "distillate", "codex"), { recursive: true });
  const ts = "2026-09-20T10:00:00Z";
  const event: CarafeEvent = {
    ts, tool: "codex", sessionId: id, seq: 0, kind: "user",
    raw: { timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "IMPORTANT: Do NOT read any state.\n\n# Brief: Rebuild the search watcher" }] } },
  };
  sealSession(store, "codex", id, [event]);
  const d: SessionDistillate = {
    tool: "codex", sessionId: id, sourcePath: id, title: "IMPORTANT: Do NOT read any state.", titleSource: "derived",
    titleBackfillV: TITLE_BACKFILL_VERSION, handoffBackfillV: HANDOFF_BACKFILL_VERSION,
    cwd: null, gitBranch: null, startTs: ts, endTs: ts, lastActivityTs: ts, internal: false, hasUserText: true,
    eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1,
  };
  writeFileSync(store.distillatePath("codex", id), JSON.stringify(d));
  expect(backfillTitles(store, { apply: true }).renamed[0]?.newTitle).toBe("Brief: Rebuild the search watcher");
  const after = JSON.parse(readFileSync(store.distillatePath("codex", id), "utf8")) as SessionDistillate;
  expect(after.title).toBe("Brief: Rebuild the search watcher");
  expect(after.titleBackfillV).toBe(TITLE_BACKFILL_VERSION);
  expect(after.titleRepairV).toBe(TITLE_BACKFILL_VERSION);
});

function seedCodexTitle(store: CarafeStore, id: string, title: string | null, ts: string, markers = true): void {
  sealSession(store, "codex", id, [{
    ts, tool: "codex", sessionId: id, seq: 0, kind: "user",
    raw: { timestamp: ts, type: "response_item", payload: {
      type: "message", role: "user", content: [{ type: "input_text", text: "Read CODEX-BRIEF-x.md in this directory and carry it out" }],
    } },
  }]);
  writeDistillate(store, {
    tool: "codex", sessionId: id, sourcePath: id, title, titleSource: "derived",
    ...(markers ? { titleBackfillV: TITLE_BACKFILL_VERSION, handoffBackfillV: HANDOFF_BACKFILL_VERSION } : {}),
    cwd: null, gitBranch: null, startTs: ts, endTs: ts, lastActivityTs: markers ? ts : undefined,
    internal: false, hasUserText: true, eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1,
  });
}

test("bad Codex opener titles are attempted once, then the watcher pass is done", () => {
  const store = new CarafeStore(join(workspace, "store"));
  const ids = ["read", "important", "do-not"];
  const titles = [
    "Read CODEX-BRIEF-x.md in this directory and carry it out",
    "IMPORTANT: Read CODEX-BRIEF-x.md in this directory and carry it out",
    "Do NOT read CODEX-BRIEF-x.md in this directory and carry it out",
  ];
  for (let i = 0; i < ids.length; i++) seedCodexTitle(store, ids[i]!, titles[i]!, `2026-09-20T10:00:0${i}Z`);

  const first = backfillTitles(store, { apply: true, limit: 10 });
  expect(first.scanned).toBe(3);
  expect(first.applied).toBe(3);
  const snapshots = ids.map((id) => ({
    content: readFileSync(store.distillatePath("codex", id), "utf8"),
    mtimeMs: statSync(store.distillatePath("codex", id)).mtimeMs,
  }));
  const second = backfillTitles(store, { apply: true, limit: 10 });
  expect(second.scanned).toBe(0);
  expect(ids.map((id) => readFileSync(store.distillatePath("codex", id), "utf8"))).toEqual(snapshots.map((s) => s.content));
  expect(ids.map((id) => statSync(store.distillatePath("codex", id)).mtimeMs)).toEqual(snapshots.map((s) => s.mtimeMs));
});

test("25 current bad-title sessions and 5 legacy sessions drain in bounded passes", () => {
  const store = new CarafeStore(join(workspace, "store"));
  for (let i = 0; i < 25; i++) {
    seedCodexTitle(store, `bad-${String(i).padStart(2, "0")}`, `IMPORTANT: session ${i}`, `2026-09-20T10:${String(i).padStart(2, "0")}:00Z`);
  }
  for (let i = 0; i < 5; i++) {
    seedCodexTitle(store, `legacy-${String(i).padStart(2, "0")}`, null, `2026-09-19T10:${String(i).padStart(2, "0")}:00Z`, false);
  }

  const passes = [];
  for (let i = 0; i < 5; i++) {
    const pass = backfillTitles(store, { apply: true, limit: 10 });
    passes.push(pass);
    if (pass.scanned === 0) break;
  }
  expect(passes.length).toBe(4);
  expect(passes.slice(0, 3).map((pass) => pass.scanned)).toEqual([10, 10, 10]);
  expect(passes[3]!.scanned).toBe(0);
});
