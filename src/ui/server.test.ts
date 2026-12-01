import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeDistillate, type SessionDistillate } from "../format/distillate";
import { CarafeStore } from "../format/store";
import { SearchIndex } from "../search/index";
import { refreshSearchIndexForSync } from "./server";

let root = "";
let oldHome: string | undefined;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "carafe-ui-search-sync-")); oldHome = process.env.CARAFE_HOME; process.env.CARAFE_HOME = root; });
afterEach(() => { if (oldHome === undefined) delete process.env.CARAFE_HOME; else process.env.CARAFE_HOME = oldHome; rmSync(root, { recursive: true, force: true }); });

test("UI sync refreshes the global index in a bounded slice", () => {
  const store = new CarafeStore();
  for (let i = 0; i < 30; i++) {
    const ts = `2026-10-26T00:${String(i).padStart(2, "0")}:00Z`;
    const d: SessionDistillate = { tool: "codex", sessionId: `ui-${i}`, sourcePath: "fixture", title: `UI ${i}`, cwd: "/tmp/ui", gitBranch: null, startTs: ts, endTs: ts, eventCount: 1, toolUseCount: 0, sidechain: false, rawBytes: 1, version: 1 };
    writeDistillate(store, d);
  }
  const index = new SearchIndex(store);
  const result = refreshSearchIndexForSync(index);
  expect(result?.indexed).toBe(25);
  expect(result?.remaining).toBe(5);
  index.close();
});
