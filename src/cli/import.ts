import { observeImportResult } from "../board/observe";
/**
 * carafe import — backfill all existing CC + Codex history into the store.
 * Incremental (skips unchanged sources via manifest). Read-only on sources.
 */
import { CarafeStore, sha256 } from "../format/store";
import { extractBlobs, type CarafeEvent } from "../format/events";
import { sealSession, readSession, readSessionEnvelopes } from "../format/sessions";
import { applyTitleCandidate, writeDistillate, type SessionDistillate } from "../format/distillate";
import { resolveHandoffSourceId, resolveTitleCandidate } from "../format/recompute";
import { HANDOFF_BACKFILL_VERSION, TITLE_BACKFILL_VERSION } from "./reindex-titles";
import { maybeAutoCheckpoint, snapshotCandidate } from "../state/checkpoint";
import { ADAPTERS, type Adapter } from "../adapters/registry";
import { readCodexThreadNames } from "../adapters/codex-names";
import type { SourceFile, ParsedSession } from "../adapters/types";
import { codexFilenameThreadId, codexFilenameTimestamp, codexLogicalSourcePath } from "../adapters/codex";
import { CODEX_MAX_DECOMPRESSED_BYTES, decompressCodexZstd, readCodexZstdHeader } from "../adapters/codex-compression";
import { readFileSync } from "fs";
import { codexUsageByModel, USAGE_VERSION } from "../query/usage";
import { basename, join } from "path";
import type { CodexPageState } from "../format/store";
import { backfillForkLinks, forkBackfillDone, reconcileForkLinks } from "../query/fork-links";
import { readReleaseMarker } from "../adapters/claude-code";


const MB = (n: number) => (n / 1024 / 1024).toFixed(1) + "MB";

interface ImportUnit { adapter: Adapter; files: SourceFile[]; codexHint?: string }
interface ImportedSource { f: SourceFile; text: string; bytes: Buffer; parsed: ParsedSession }

interface ManifestEntry { size: number; mtimeMs: number; compressed?: boolean; contentSize?: number; contentHash?: string; unreadable?: boolean }
type ImportManifest = Record<string, ManifestEntry>;

function storageIdForCodexPath(sources: Record<string, string>, logicalPath: string): string | null {
  const prefix = "codex/";
  for (const [key, value] of Object.entries(sources)) {
    if (!key.startsWith(prefix) || key.startsWith("codex/thread/")) continue;
    if (codexLogicalSourcePath(value) === logicalPath) return key.slice(prefix.length);
  }
  return null;
}

function unchanged(manifest: ImportManifest, f: SourceFile): boolean {
  const m = manifest[f.path];
  return !!m && m.size === f.size && m.mtimeMs === f.mtimeMs;
}

function recordCountBytes(bytes: Uint8Array): number {
  let count = 0;
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i !== bytes.length && bytes[i] !== 10) continue;
    let nonWhitespace = false;
    for (let j = start; j < i; j++) {
      const c = bytes[j]!;
      if (c !== 9 && c !== 10 && c !== 13 && c !== 32) { nonWhitespace = true; break; }
    }
    if (nonWhitespace) count++;
    start = i + 1;
  }
  return count;
}

function cutCompleteLines(bytes: Buffer, endByteOffset: number | undefined): { bytes: Buffer; droppedTailRecords: number } {
  if (endByteOffset == null || !Number.isSafeInteger(endByteOffset) || endByteOffset < 0 || endByteOffset >= bytes.length)
    return { bytes, droppedTailRecords: 0 };
  let cut = Math.min(bytes.length, endByteOffset);
  while (cut > 0 && bytes[cut - 1] !== 10) cut--;
  const kept = bytes.subarray(0, cut);
  return { bytes: Buffer.from(kept), droppedTailRecords: recordCountBytes(bytes.subarray(cut)) };
}

function pageOrder(files: ImportedSource[]): ImportedSource[] {
  const hasCompleteChain = files.filter((item) => !item.parsed.codexHistoryBase).length === 1
    && files.every((item) => !item.parsed.codexHistoryBase || Number.isSafeInteger(item.parsed.codexHistoryBase.endOrdinalExclusive));
  return files.slice().sort((a, b) => {
    if (hasCompleteChain) {
      const ao = a.parsed.codexHistoryBase?.endOrdinalExclusive;
      const bo = b.parsed.codexHistoryBase?.endOrdinalExclusive;
      if (ao == null) return -1;
      if (bo == null) return 1;
      if (ao !== bo) return ao - bo;
    }
    return codexFilenameTimestamp(a.f.path).localeCompare(codexFilenameTimestamp(b.f.path)) || a.f.path.localeCompare(b.f.path);
  });
}

function isValidatedPage(item: ImportedSource, threadId: string): boolean {
  if (item.parsed.codexThreadId !== threadId) return false;
  const base = item.parsed.codexHistoryBase;
  // Codex 0.163 wrote the first page before history_mode existed. Its identity
  // is still unambiguous: a bare UUID filename and session_meta id = thread.
  if (!base) return item.f.sessionId === threadId;
  return item.parsed.codexHistoryMode === "paginated" && base.threadId === threadId;
}

function legacyPageDistillates(store: CarafeStore, pageFiles: SourceFile[], threadId: string): SessionDistillate[] {
  const out: SessionDistillate[] = [];
  for (const page of pageFiles) {
    if (page.sessionId === threadId) continue;
    try {
      const d = JSON.parse(readFileSync(store.distillatePath("codex", page.sessionId), "utf8")) as SessionDistillate;
      if (d.sessionId !== threadId && d.sourcePath === page.path && !d.supersededBy) out.push(d);
    } catch { /* a corrupt legacy row must not block import */ }
  }
  return out;
}

function isBareThreadPath(path: string, threadId: string): boolean {
  const name = basename(path);
  const stem = name.match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl(?:\.zst)?$/)?.[1];
  return stem === threadId;
}

interface CompressionUpgrade {
  reusable: Map<string, CodexPageState>;
  preloaded: Map<string, Buffer>;
  deferred: Set<string>;
  changed: boolean;
  skipped: number;
}

function unreadableAtCurrentStat(manifest: ImportManifest, f: SourceFile): boolean {
  const entry = manifest[f.path];
  return !!entry?.compressed && !!entry.unreadable && entry.size === f.size && entry.mtimeMs === f.mtimeMs;
}

/** Move already-captured Codex metadata across the plain→zstd rename. This
 * pass reads a frame header only when the old stat says the source is known;
 * it never opens the frame body for a matching declared content size. */
async function upgradeCompressedCodex(
  store: CarafeStore,
  files: SourceFile[],
  manifest: ImportManifest,
  codexPages: Record<string, CodexPageState>,
  sources: Record<string, string>,
  mode: "all" | "bounded",
): Promise<CompressionUpgrade> {
  const out: CompressionUpgrade = { reusable: new Map(), preloaded: new Map(), deferred: new Set(), changed: false, skipped: 0 };
  const started = performance.now();
  let decompresses = 0;
  const maxCount = mode === "bounded" ? 25 : Number.POSITIVE_INFINITY;
  const maxMs = mode === "bounded" ? 1_500 : Number.POSITIVE_INFINITY;

  const updateDistillatePath = (id: string, oldPath: string, nextPath: string): void => {
    try {
      const d = JSON.parse(readFileSync(store.distillatePath("codex", id), "utf8")) as SessionDistillate;
      let touched = false;
      if (d.sourcePath === oldPath) { d.sourcePath = nextPath; touched = true; }
      if (d.pages) for (const page of d.pages) if (page.path === oldPath) { page.path = nextPath; touched = true; }
      if (touched) { writeDistillate(store, d); out.changed = true; }
    } catch { /* metadata may not exist yet; the normal import will create it */ }
  };

  const relocateKnown = (f: SourceFile, oldPath: string, oldState: CodexPageState | undefined, oldManifest: ManifestEntry | undefined, unreadable: boolean): void => {
    const state = oldState ?? {
      threadId: codexFilenameThreadId(f.sessionId), paginated: false, stem: f.sessionId,
      storageId: storageIdForCodexPath(sources, oldPath) ?? f.sessionId, size: f.size, mtimeMs: f.mtimeMs,
      ...(oldManifest?.contentSize == null ? {} : { contentSize: oldManifest.contentSize }),
    } satisfies CodexPageState;
    codexPages[f.path] = { ...state, size: f.size, mtimeMs: f.mtimeMs };
    if (oldPath !== f.path) delete codexPages[oldPath];
    const ids = new Set([state.storageId, f.sessionId, state.threadId ?? ""]);
    for (const id of ids) if (id) updateDistillatePath(id, oldPath, f.path);
    manifest[f.path] = {
      size: f.size, mtimeMs: f.mtimeMs, compressed: true, unreadable,
      ...(oldManifest?.contentSize != null ? { contentSize: oldManifest.contentSize } : {}),
      ...(oldManifest?.contentHash ? { contentHash: oldManifest.contentHash } : {}),
    };
    if (oldPath !== f.path) delete manifest[oldPath];
    out.changed = true;
  };

  for (const f of files.filter((item) => item.compressed)) {
    const oldPath = codexLogicalSourcePath(f.path);
    const current = manifest[f.path];
    if (current && current.size === f.size && current.mtimeMs === f.mtimeMs && current.compressed) {
      if (current.unreadable) { out.skipped++; continue; }
      const state = codexPages[f.path];
      if (state) out.reusable.set(f.path, state);
      continue;
    }
    const oldManifest = manifest[oldPath];
    const oldState = codexPages[oldPath] ?? codexPages[f.path];
    // Released stores recorded the plain source's byte length as `size`; it
    // is the captured content size even though the replacement is compressed.
    const capturedSize = oldManifest?.contentSize ?? oldManifest?.size ?? current?.contentSize ?? oldState?.contentSize ?? oldState?.size;
    const header = await readCodexZstdHeader(f.path);
    if (header?.declaredSize != null && header.declaredSize > CODEX_MAX_DECOMPRESSED_BYTES) {
      relocateKnown(f, oldPath, oldState, oldManifest, true);
      out.skipped++;
      continue;
    }
    if (capturedSize == null) continue; // first-seen compressed source: normal import reads it

    let same = false;
    let decompressed: Buffer | undefined;
    if (header?.declaredSize != null) {
      // A previous failed materialization must be retried after a stat change,
      // even when the replacement keeps the original declared content size.
      same = header.declaredSize === capturedSize && !current?.unreadable;
      if (!same) {
        if (decompresses >= maxCount || performance.now() - started >= maxMs) {
          out.deferred.add(f.path);
          continue;
        }
        decompresses++;
        try {
          decompressed = decompressCodexZstd(Buffer.from(await Bun.file(f.path).arrayBuffer()), f.path);
        } catch {
          relocateKnown(f, oldPath, oldState, oldManifest, true);
          out.skipped++;
          continue;
        }
      }
    } else if (header) {
      if (decompresses >= maxCount || performance.now() - started >= maxMs) {
        out.deferred.add(f.path);
        continue;
      }
      decompresses++;
      try {
        decompressed = decompressCodexZstd(Buffer.from(await Bun.file(f.path).arrayBuffer()), f.path);
        const hash = oldManifest?.contentHash;
        same = decompressed.length === capturedSize && (!hash || sha256(decompressed) === hash);
      } catch {
        relocateKnown(f, oldPath, oldState, oldManifest, true);
        out.skipped++;
        continue;
      }
    } else {
      relocateKnown(f, oldPath, oldState, oldManifest, true);
      out.skipped++;
      continue;
    }
    if (!same) {
      if (decompressed) out.preloaded.set(f.path, decompressed);
      continue;
    }

    const prior = oldState ?? {
      threadId: codexFilenameThreadId(f.sessionId), paginated: false, stem: f.sessionId,
      storageId: f.sessionId, size: capturedSize, mtimeMs: f.mtimeMs,
    } satisfies CodexPageState;
    const nextState: CodexPageState = { ...prior, size: f.size, mtimeMs: f.mtimeMs, contentSize: capturedSize };
    if (oldPath !== f.path && codexPages[oldPath]) delete codexPages[oldPath];
    codexPages[f.path] = nextState;
    manifest[f.path] = { size: f.size, mtimeMs: f.mtimeMs, compressed: true, contentSize: capturedSize, ...(oldManifest?.contentHash ? { contentHash: oldManifest.contentHash } : {}) };
    if (oldPath !== f.path) delete manifest[oldPath];
    const ids = new Set([nextState.storageId, f.sessionId, nextState.threadId ?? ""]);
    for (const id of ids) if (id) updateDistillatePath(id, oldPath, f.path);
    out.reusable.set(f.path, nextState);
    out.changed = true;
  }
  return out;
}

function emptyParsed(events: CarafeEvent[]): ParsedSession {
  return {
    events: events.map((event) => ({ ts: event.ts, kind: event.kind, sidechain: event.sidechain, raw: event.raw })),
    cwd: null, gitBranch: null, firstUserText: null, lastActivityTs: null, internal: false,
    handoffSourceId: null, firstPostHandoffText: null, weakTitleText: null, codexToolTitle: null,
    toolUseCount: 0, sidechain: false, titleUpdates: [], codexCalls: [], originator: null,
    sourceKind: null, usageByModel: {}, parseErrors: 0,
  };
}

function combineParsed(parts: ParsedSession[], events: CarafeEvent[], adapter: Adapter): ParsedSession {
  const first = parts.find((part) => part.internalSessionId || part.cwd || part.firstUserText || part.codexThreadId);
  const last = [...parts].reverse().find((part) => part.lastActivityTs);
  const combined: ParsedSession = {
    ...emptyParsed(events),
    internalSessionId: first?.internalSessionId,
    cwd: parts.find((part) => part.cwd)?.cwd ?? null,
    gitBranch: parts.find((part) => part.gitBranch)?.gitBranch ?? null,
    firstUserText: parts.find((part) => part.firstUserText)?.firstUserText ?? null,
    lastActivityTs: last?.lastActivityTs ?? null,
    internal: parts.some((part) => part.internal),
    handoffSourceId: parts.find((part) => part.handoffSourceId)?.handoffSourceId ?? null,
    firstPostHandoffText: parts.find((part) => part.firstPostHandoffText)?.firstPostHandoffText ?? null,
    weakTitleText: parts.find((part) => part.weakTitleText)?.weakTitleText ?? null,
    codexToolTitle: [...parts].reverse().find((part) => part.codexToolTitle)?.codexToolTitle ?? null,
    toolUseCount: parts.reduce((n, part) => n + part.toolUseCount, 0),
    sidechain: parts.some((part) => part.sidechain),
    titleUpdates: parts.flatMap((part) => part.titleUpdates),
    codexCalls: parts.flatMap((part) => part.codexCalls),
    originator: first?.originator ?? null,
    sourceKind: first?.sourceKind ?? null,
    usageByModel: {},
    parseErrors: parts.reduce((n, part) => n + part.parseErrors, 0),
    codexThreadId: parts.find((part) => part.codexThreadId)?.codexThreadId,
    codexHistoryMode: parts.find((part) => part.codexHistoryMode)?.codexHistoryMode,
    codexHistoryBase: parts.find((part) => part.codexHistoryBase)?.codexHistoryBase,
  };
  // Re-meter the retained raw records as one sequence. This is important when
  // page 2's first cumulative token_count continues page 1's last reading.
  if (adapter.tool === "codex") {
    // The adapter owns this parser; importing its usage helper here avoids
    // treating each page's cumulative counter as a fresh session.
    combined.usageByModel = codexUsageByModel(events.map((event) => event.raw));
  }
  return combined;
}

export interface ImportResult {
  filesImported: number;
  filesSkipped: number;
  newSessions: Array<{ tool: string; id: string; title: string | null }>;
  /** Every stored session whose source file was imported on this tick. */
  changedSessions: Array<{ tool: string; id: string }>;
  storedBytes: number;
  rawBytes: number;
  checkpointsTaken: number;
  /** Source files opened on this run (a stat-only run opens none). */
  sourcesRead: number;
  /** Paginated imports whose complete prior range could not be recovered and
   * were therefore kept out of the canonical thread. */
  dataLossAvoided?: number;
  /** With `snapshot: "defer"`: the snapshots this run would have taken, newest
   *  first, for the caller to take later within its own budget. */
  deferredSnapshots: DeferredSnapshot[];
  /** Parsed events and their finalized distillate, for the local board observer.
   *  Kept in-memory so the watcher does not decompress every session again. */
  boardBatches?: Array<{ distillate: SessionDistillate; events: CarafeEvent[] }>;
  /** Compressed Codex sources skipped because their frame was incomplete/corrupt/oversized. */
  compressedSkipped?: number;
}

/** An automatic snapshot owed to a session, keyed to its newest user turn. */
export interface DeferredSnapshot { tool: string; id: string; seq: number; ts: string }

export type ImportStage = "discover" | "read sources" | "write sessions" | "distillates" | "snapshots" | "index catalog";

export interface ImportOptions {
  limit?: number; tool?: string; quiet?: boolean; force?: boolean;
  /** CLI imports drain compressed upgrades; watcher ticks use the bounded mode. */
  compressed?: "all" | "bounded";
  /** Relation migration mode. CLI imports finish the store backfill; the
   * watcher gives it the same bounded cadence as title repair. */
  relations?: "all" | "bounded" | "none";
  /** true: snapshot each changed session inline. "defer": capture only, and
   *  return the owed snapshots (the watcher's first import after a restart,
   *  where git probes on a loaded machine must never hold capture back). */
  snapshot?: boolean | "defer";
  onStage?: (name: ImportStage) => void;
}

export async function runImport(opts: ImportOptions = {}): Promise<ImportResult> {
  const t0 = performance.now();
  opts.onStage?.("discover");
  const store = new CarafeStore();
  const manifest = store.loadManifest() as ImportManifest;
  const sources = store.loadSessionSources();
  const codexPages = store.loadCodexPages();
  const log = (m: string) => { if (!opts.quiet) console.log(m); };
  log(`carafe import → ${store.root}`);

  let rawBytesRead = 0, filesImported = 0, filesSkipped = 0, parseErrors = 0, totalEvents = 0, checkpointsTaken = 0, sourcesRead = 0, dataLossAvoided = 0, compressedSkipped = 0;
  const deferredSnapshots: DeferredSnapshot[] = [];
  const titleMap = new Map<string, { title: string; priority: number }>(); // sessionId -> best title
  const drafts: SessionDistillate[] = [];
  const eventsBySession = new Map<string, CarafeEvent[]>();
  const parsedBySession = new Map<string, ParsedSession>();
  // sessions that opened with a carafe handoff → the session they continue.
  const handoffSources = new Map<string, string>();
  // last-resort titles: a short steering line beats an unnamed row.
  const weakTitles = new Map<string, string>();
  const firstPostHandoff = new Map<string, string>();
  const verifyPick: Array<{ tool: string; sessionId: string; eventCount: number }> = [];
  const newSessions: ImportResult["newSessions"] = [];
  const changedSessions: ImportResult["changedSessions"] = [];

  // Codex's name index is a source file too: read only when a Codex session
  // is actually imported, so a tick (or restart) with nothing new reads nothing.
  let codexNamesCache: ReturnType<typeof readCodexThreadNames> | null = null;
  const codexNames = () => {
    if (!codexNamesCache) { sourcesRead++; codexNamesCache = readCodexThreadNames(); }
    return codexNamesCache;
  };
  // Newest first across every tool: after a restart the sessions someone was
  // just working in are captured before the long tail.
  const queue: Array<{ adapter: Adapter; f: SourceFile }> = [];
  const deferredCompressed = new Set<string>();
  const reusableCompressed = new Map<string, CodexPageState>();
  const preloadedCompressed = new Map<string, Buffer>();
  const sourceContentMeta = new Map<string, { size: number; hash?: string }>();
  let sourceStateChanged = false;
  const markCompressedUnreadable = (f: SourceFile): void => {
    const already = unreadableAtCurrentStat(manifest, f);
    const prior = manifest[f.path];
    manifest[f.path] = {
      size: f.size, mtimeMs: f.mtimeMs, compressed: true, unreadable: true,
      ...(prior?.contentSize != null ? { contentSize: prior.contentSize } : {}),
      ...(prior?.contentHash ? { contentHash: prior.contentHash } : {}),
    };
    if (!already) {
      sourceStateChanged = true;
      compressedSkipped++;
    }
  };
  for (const adapter of ADAPTERS) {
    if (opts.tool && adapter.tool !== opts.tool) continue;
    let files = adapter.discover().sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (adapter.tool === "codex") {
      const upgrade = await upgradeCompressedCodex(store, files, manifest, codexPages, sources, opts.compressed ?? "all");
      sourceStateChanged ||= upgrade.changed;
      compressedSkipped += upgrade.skipped;
      for (const [path, state] of upgrade.reusable) reusableCompressed.set(path, state);
      for (const [path, bytes] of upgrade.preloaded) preloadedCompressed.set(path, bytes);
      for (const path of upgrade.deferred) deferredCompressed.add(path);
      files = files.filter((f) => !deferredCompressed.has(f.path));
      if (upgrade.skipped && !opts.quiet) log(`[codex] skipped ${upgrade.skipped} incomplete/corrupt compressed source(s); retrying after a stat change`);
    }
    if (opts.limit) files = files.slice(0, opts.limit);
    log(`[${adapter.tool}] ${files.length} source files`);
    for (const f of files) queue.push({ adapter, f });
  }
  queue.sort((a, b) => b.f.mtimeMs - a.f.mtimeMs);

  const units: ImportUnit[] = [];
  const codexGroups = new Map<string, SourceFile[]>();
  for (const item of queue) {
    if (item.adapter.tool !== "codex") {
      units.push({ adapter: item.adapter, files: [item.f] });
      continue;
    }
    const hint = codexFilenameThreadId(item.f.sessionId);
    if (!hint) units.push({ adapter: item.adapter, files: [item.f] });
    else codexGroups.set(hint, [...(codexGroups.get(hint) ?? []), item.f]);
  }
  for (const [codexHint, files] of codexGroups) units.push({ adapter: ADAPTERS.find((a) => a.tool === "codex")!, files, codexHint });
  units.sort((a, b) => (b.files[0]?.mtimeMs ?? 0) - (a.files[0]?.mtimeMs ?? 0));

  opts.onStage?.("read sources");
  for (const unit of units) {
    const { adapter, files, codexHint } = unit;
    if (files.length === 1 && files[0]!.markerOnly) {
      const marker = files[0]!;
      if (!opts.force && unchanged(manifest, marker)) { filesSkipped++; continue; }
      const release = readReleaseMarker(marker.path);
      let existing: SessionDistillate | null = null;
      try { existing = JSON.parse(readFileSync(store.distillatePath(adapter.tool, marker.sessionId), "utf8")) as SessionDistillate; } catch { /* marker without captured data */ }
      if (existing) {
        const next = { ...existing };
        if (release) { next.releasedAt = release.releasedAt; next.releasedReason = release.releasedReason; }
        else { delete next.releasedAt; delete next.releasedReason; }
        writeDistillate(store, next);
        changedSessions.push({ tool: adapter.tool, id: marker.sessionId });
        filesImported++;
      }
      manifest[marker.path] = { size: marker.size, mtimeMs: marker.mtimeMs };
      continue;
    }
    const knownPaginated = !!codexHint && files.length > 0 && files.every((f) => {
      const state = codexPages[f.path];
      return state?.paginated === true && state.threadId === codexHint && !opts.force && unchanged(manifest, f)
        && state.size === f.size && state.mtimeMs === f.mtimeMs;
    });
    const knownIndependent = files.length > 0 && files.every((f) => {
      const state = codexPages[f.path];
      return adapter.tool === "codex" && state?.paginated === false && !opts.force && unchanged(manifest, f)
        && state.size === f.size && state.mtimeMs === f.mtimeMs;
    });
    // A lone Codex file is stat-only regardless of whether its stem is bare or
    // looks like a later page. Metadata is only needed once a sibling exists
    // or the file changes.
    const knownSingleCodex = !!codexHint && files.length === 1 && unchanged(manifest, files[0]!);
    const knownUnreadable = files.length > 0 && files.every((f) => unchanged(manifest, f))
      && files.some((f) => unreadableAtCurrentStat(manifest, f));
    const knownStatOnly = files.every((f) => unchanged(manifest, f)) && (
      !codexHint || knownSingleCodex || knownIndependent || knownPaginated || knownUnreadable
    );
    if (!opts.force && (knownPaginated || knownIndependent || knownStatOnly)) { filesSkipped += files.length; continue; }

    const loaded: ImportedSource[] = [];
    for (const f of files) {
      if (f.compressed && reusableCompressed.has(f.path)) continue;
      if (f.compressed && unreadableAtCurrentStat(manifest, f)) continue;
      opts.onStage?.("read sources");
      sourcesRead++;
      let bytes: Buffer;
      try {
        const compressed = f.compressed === true;
        bytes = preloadedCompressed.get(f.path) ?? (compressed
          ? decompressCodexZstd(Buffer.from(await Bun.file(f.path).arrayBuffer()), f.path)
          : Buffer.from(await Bun.file(f.path).arrayBuffer()));
      } catch {
        // A zstd writer can expose a truncated frame for a tick. Leave the
        // prior sealed session and manifest untouched; the stat-change retry
        // happens through upgradeCompressedCodex on a later tick.
        if (f.compressed) {
          manifest[f.path] = { size: f.size, mtimeMs: f.mtimeMs, compressed: true, unreadable: true };
          sourceStateChanged = true;
          compressedSkipped++;
        }
        continue;
      }
      const text = bytes.toString();
      rawBytesRead += bytes.length;
      // Hashing a large active plain rollout on every tick is pure overhead:
      // its stat size already drives incremental capture. Keep hashes for
      // compressed content, where the upgrade pass may need one for a
      // no-size frame, and rely on size for plain sources.
      sourceContentMeta.set(f.path, { size: bytes.length, ...(f.compressed ? { hash: sha256(bytes) } : {}) });
      loaded.push({ f, text, bytes, parsed: adapter.parseFile(text) });
    }
    if (!loaded.length) continue;

    const validatedPages = !!codexHint && files.every((f) => {
      const item = loaded.find((candidate) => candidate.f.path === f.path);
      const state = reusableCompressed.get(f.path) ?? codexPages[f.path];
      return item ? isValidatedPage(item, codexHint)
        : !!state && state.threadId === codexHint;
    });
    let existingThread: SessionDistillate | null = null;
    if (validatedPages && codexHint) {
      try { existingThread = JSON.parse(readFileSync(store.distillatePath(adapter.tool, codexHint), "utf8")) as SessionDistillate; } catch { /* first merged import */ }
    }
    const hasKnownBase = !!codexHint && (
      loaded.some((item) => item.f.sessionId === codexHint && !item.parsed.codexHistoryBase)
      || files.some((f) => reusableCompressed.get(f.path)?.stem === codexHint)
      || !!existingThread?.pages?.some((page) => isBareThreadPath(page.path, codexHint!))
    );
    const mergePages = validatedPages && (files.length > 1 || !!existingThread?.pages) && hasKnownBase;
    const ordered = mergePages ? pageOrder(files.map((f) => loaded.find((item) => item.f.path === f.path) ?? (() => {
      const state = reusableCompressed.get(f.path) ?? codexPages[f.path];
      const parsed = emptyParsed([]);
      parsed.codexThreadId = state?.threadId ?? undefined;
      parsed.codexHistoryMode = state?.historyMode;
      parsed.codexHistoryBase = state?.historyBase ? {
        threadId: state.historyBase.threadId,
        ...(state.historyBase.endOrdinalExclusive == null ? {} : { endOrdinalExclusive: state.historyBase.endOrdinalExclusive }),
        ...(state.historyBase.endByteOffset == null ? {} : { endByteOffset: state.historyBase.endByteOffset }),
      } : undefined;
      return { f, text: "", bytes: Buffer.alloc(0), parsed };
    })())) : loaded;
    let jobs: Array<{ f: SourceFile; text: string; parsed: ParsedSession; sid: string; pages?: SessionDistillate["pages"]; sourceFiles: SourceFile[]; events?: CarafeEvent[] }>;
    if (mergePages) {
      const loadedByPath = new Map(loaded.map((item) => [item.f.path, item]));
      const loadForMerge = async (f: SourceFile): Promise<ImportedSource> => {
        const already = loadedByPath.get(f.path);
        if (already) return already;
        const fromUpgrade = preloadedCompressed.get(f.path);
        const bytes = fromUpgrade ?? (f.compressed
          ? decompressCodexZstd(Buffer.from(await Bun.file(f.path).arrayBuffer()), f.path)
          : Buffer.from(await Bun.file(f.path).arrayBuffer()));
        rawBytesRead += bytes.length;
        sourceContentMeta.set(f.path, { size: bytes.length, ...(f.compressed ? { hash: sha256(bytes) } : {}) });
        const item: ImportedSource = { f, bytes, text: bytes.toString(), parsed: adapter.parseFile(bytes.toString()) };
        loaded.push(item);
        loadedByPath.set(f.path, item);
        return item;
      };
      const existingPages = existingThread?.pages ?? [];
      const existingByPath = new Map(existingPages.map((page) => [page.path, page]));
      const paths = [...existingPages.map((page) => page.path), ...ordered.map((item) => item.f.path).filter((path) => !existingByPath.has(path))];
      const storedEvents = existingThread ? (() => {
        try { return readSessionEnvelopes(store, adapter.tool, existingThread!.sessionId); } catch { return []; }
      })() : [];
      const pageStarts = new Map<string, number>();
      let nextNewStart = existingThread?.pages ? existingThread.eventCount : 0;
      const pages: NonNullable<SessionDistillate["pages"]> = [];
      const allEvents: CarafeEvent[] = [];
      const parsedParts: ParsedSession[] = [];
      let unrecoverable = false;
      for (let i = 0; i < paths.length; i++) {
        const path = paths[i]!;
        const sourceFile = ordered.find((candidate) => candidate.f.path === path)?.f ?? files.find((candidate) => candidate.path === path);
        let item = loadedByPath.get(path);
        const startSeq = existingByPath.get(path)?.startSeq ?? (existingThread?.sourcePath === path ? 0 : nextNewStart);
        pageStarts.set(path, startSeq);
        const nextPath = paths[i + 1];
        const nextItem = nextPath ? loadedByPath.get(nextPath) : undefined;
        const oldPage = existingByPath.get(path);
        const endByteOffset = nextItem?.parsed.codexHistoryBase?.endByteOffset ?? oldPage?.endByteOffset;
        let droppedTailRecords = oldPage?.droppedTailRecords ?? 0;
        // A page captured before pagination was merged has no stored page
        // boundary. If the new page gives us an uncompressed byte cut, the
        // sealed session still contains the old tail, so the compressed page
        // must be materialized to cut it exactly as plain+plain does.
        if (!item && sourceFile?.compressed && nextItem?.parsed.codexHistoryBase?.endByteOffset != null && oldPage?.endByteOffset == null) {
          if (unreadableAtCurrentStat(manifest, sourceFile)) {
            unrecoverable = true;
            break;
          }
          try { item = await loadForMerge(sourceFile); }
          catch {
            markCompressedUnreadable(sourceFile);
            unrecoverable = true;
            break;
          }
        }
        if (item) {
          const cut = cutCompleteLines(item.bytes, endByteOffset);
          droppedTailRecords = cut.droppedTailRecords;
          // Validation already parsed the complete page. Reuse it when no cut
          // is needed; only a genuinely truncated prefix needs a second parse.
          const parsed = cut.bytes.length === item.bytes.length ? item.parsed : adapter.parseFile(cut.bytes.toString());
          parsedParts.push(parsed);
          const events = parsed.events.map((event, index) => ({
            ts: event.ts, tool: adapter.tool, sessionId: codexHint!, seq: startSeq + index,
            kind: event.kind, sidechain: event.sidechain, raw: extractBlobs(event.raw, store),
          } satisfies CarafeEvent));
          allEvents.push(...events);
          if (!existingByPath.has(path)) nextNewStart = startSeq + events.length;
        } else {
          const nextOrdinal = nextItem?.parsed.codexHistoryBase?.endOrdinalExclusive;
          const endSeq = nextPath
            ? (existingByPath.get(nextPath)?.startSeq ?? pageStarts.get(nextPath) ?? nextOrdinal ?? startSeq)
            : existingThread?.eventCount ?? startSeq;
          const recovered = storedEvents.filter((event) => event.seq >= startSeq && event.seq < endSeq);
          if (recovered.length !== Math.max(0, endSeq - startSeq)) { unrecoverable = true; break; }
          allEvents.push(...recovered);
          parsedParts.push(emptyParsed(recovered));
          if (!existingByPath.has(path)) nextNewStart = startSeq + recovered.length;
        }
        pages.push({ startSeq, path, ...(endByteOffset == null ? {} : { endByteOffset }), droppedTailRecords });
      }
      if (unrecoverable) {
        // Do not replace the canonical thread with a surviving suffix. The
        // current page is still imported under its own file id below.
        dataLossAvoided++;
        jobs = loaded.filter((item) => item.f.sessionId !== codexHint).map((item) => ({
          f: item.f, text: item.text, parsed: item.parsed,
          sid: store.resolveStorageId(sources, adapter.tool, item.f.sessionId, item.f.path), sourceFiles: [item.f],
        }));
      } else {
        const mergedParsed = combineParsed(parsedParts, allEvents, adapter);
        const sid = store.resolveThreadStorageId(sources, adapter.tool, codexHint!, ordered[0]?.f.path ?? loaded[0]!.f.path);
        jobs = [{ f: ordered[0]?.f ?? loaded[0]!.f, text: allEvents.map((event) => JSON.stringify(event.raw)).join("\n"), parsed: mergedParsed, sid, pages, sourceFiles: loaded.map((item) => item.f), events: allEvents }];
      }
    } else {
      jobs = loaded.map((item) => ({
        f: item.f, text: item.text, parsed: item.parsed,
        sid: store.resolveStorageId(sources, adapter.tool, item.f.sessionId, item.f.path),
        sourceFiles: [item.f],
      }));
    }

    for (const job of jobs) {
      const { f, text, parsed, sid, pages, sourceFiles } = job;
      parseErrors += parsed.parseErrors;
      for (const tu of parsed.titleUpdates) {
        const cur = titleMap.get(tu.sessionId);
        if (!cur || tu.priority > cur.priority) titleMap.set(tu.sessionId, { title: tu.title, priority: tu.priority });
      }
    const events: CarafeEvent[] = job.events ?? parsed.events.map((e, i) => ({
      ts: e.ts, tool: adapter.tool, sessionId: sid, seq: i,
      kind: e.kind, sidechain: e.sidechain, raw: extractBlobs(e.raw, store),
    }));
    if (pages) {
      try {
        const held = readSessionEnvelopes(store, adapter.tool, sid);
        if (held.length > events.length) {
          // A paginated rebuild may never make a canonical thread shorter.
          // The caller's recovery path keeps the changed suffix in its own
          // file-id session when a retained range was unavailable.
          dataLossAvoided++;
          continue;
        }
      } catch { /* first import */ }
    }
    opts.onStage?.("write sessions");
    sealSession(store, adapter.tool, sid, events);
    totalEvents += events.length;
    let existing: SessionDistillate | null = null;
    try { existing = JSON.parse(readFileSync(store.distillatePath(adapter.tool, sid), "utf8")) as SessionDistillate; }
    catch { /* first import */ }
    const d: SessionDistillate = {
      // Only lineage state is intentionally carried across an import. In
      // particular, supersededBy must be recomputed from the current source
      // and must never survive merely because an old distillate had it.
      ...(existing?.copyOf ? { copyOf: existing.copyOf } : {}),
      ...(existing?.copyReason ? { copyReason: existing.copyReason } : {}),
      ...(existing?.forkOf ? { forkOf: existing.forkOf } : {}),
      ...(existing?.forkAtTs ? { forkAtTs: existing.forkAtTs } : {}),
      ...(Number.isFinite(existing?.bornAtMs) ? { bornAtMs: existing!.bornAtMs } : {}),
      tool: adapter.tool, sessionId: sid,
      internalSessionId: parsed.internalSessionId !== sid ? parsed.internalSessionId : undefined,
      sourcePath: f.path,
      title: existing?.title ?? null,
      firstUserLine: existing?.firstUserLine ?? parsed.firstUserText ?? parsed.weakTitleText ?? undefined,
      titleSource: existing?.titleSource,
      titleBackfillV: TITLE_BACKFILL_VERSION,
      handoffBackfillV: HANDOFF_BACKFILL_VERSION,
      cwd: parsed.cwd, gitBranch: parsed.gitBranch,
      startTs: events.find((e) => e.ts)?.ts ?? null,
      endTs: [...events].reverse().find((e) => e.ts)?.ts ?? null,
      lastActivityTs: parsed.lastActivityTs, internal: parsed.internal,
      hasUserText: !!parsed.firstUserText || !!parsed.weakTitleText || !!parsed.handoffSourceId,
      eventCount: events.length, toolUseCount: parsed.toolUseCount,
      sidechain: parsed.sidechain,
      codexCalls: parsed.codexCalls.length ? parsed.codexCalls : undefined,
      originator: parsed.originator ?? undefined,
      sourceKind: parsed.sourceKind ?? undefined,
      usage: Object.keys(parsed.usageByModel).length ? parsed.usageByModel : undefined,
      usageV: USAGE_VERSION,
      rawBytes: Buffer.byteLength(text), version: 1,
    };
    // A transcript that exists wins over a stale deleted-in-app marker.
    delete d.releasedAt; delete d.releasedReason;
    if (Number.isFinite(f.birthtimeMs)) d.bornAtMs = f.birthtimeMs;
    // Handoff-opened sessions are resolved in the store-aware second pass,
    // where a new session may compose "<source> — <own short text>". Do not
    // first install the uncomposed text at equal derived provenance.
    if (parsed.firstUserText && !parsed.handoffSourceId) applyTitleCandidate(d, parsed.firstUserText, "derived");
    if (adapter.tool === "codex" && parsed.codexToolTitle) applyTitleCandidate(d, parsed.codexToolTitle, "codex-tool");
    if (adapter.tool === "codex") {
      const indexed = codexNames().get(validatedPages ? codexHint! : f.sessionId);
      if (indexed) applyTitleCandidate(d, indexed.name, "codex-index");
    }
    d.pages = pages;
    drafts.push(d);
    eventsBySession.set(sid, events);
    parsedBySession.set(sid, parsed);
    if (parsed.handoffSourceId) handoffSources.set(sid, parsed.handoffSourceId);
    if (parsed.weakTitleText) weakTitles.set(sid, parsed.weakTitleText);
    if (parsed.firstPostHandoffText) firstPostHandoff.set(sid, parsed.firstPostHandoffText);
    if (opts.snapshot === "defer") {
      const owed = snapshotCandidate(events);
      if (owed && d.cwd) deferredSnapshots.push({ tool: adapter.tool, id: sid, seq: owed.seq, ts: owed.ts });
    } else if (opts.snapshot) {
      opts.onStage?.("snapshots");
      if (maybeAutoCheckpoint(store, d, events)) checkpointsTaken++;
    }
    for (const sourceFile of sourceFiles) {
      const content = sourceContentMeta.get(sourceFile.path);
      manifest[sourceFile.path] = {
        size: sourceFile.size, mtimeMs: sourceFile.mtimeMs,
        ...(sourceFile.compressed
          ? { compressed: true, contentSize: content?.size ?? Buffer.byteLength(text), ...(content?.hash ? { contentHash: content.hash } : {}) }
          : { contentSize: content?.size ?? Buffer.byteLength(text) }),
      };
      if (adapter.tool === "codex" && pages) {
        const original = loaded.find((item) => item.f.path === sourceFile.path);
        const pageState: CodexPageState = {
          threadId: original?.parsed.codexThreadId ?? null,
          paginated: validatedPages,
          ...(original?.parsed.codexHistoryMode ? { historyMode: original.parsed.codexHistoryMode } : {}),
          ...(original?.parsed.codexHistoryBase ? { historyBase: original.parsed.codexHistoryBase } : {}),
          stem: sourceFile.sessionId,
          storageId: sid,
          size: sourceFile.size,
          mtimeMs: sourceFile.mtimeMs,
          contentSize: content?.size ?? Buffer.byteLength(text),
        };
        codexPages[sourceFile.path] = pageState;
      }
    }
    if (mergePages) {
      const oldPages = legacyPageDistillates(store, sourceFiles, codexHint!);
      for (const old of oldPages) writeDistillate(store, { ...old, supersededBy: codexHint });
    }
    changedSessions.push({ tool: adapter.tool, id: sid });
    filesImported += sourceFiles.length;
    if (verifyPick.length < 2 || verifyPick[verifyPick.length - 1]!.tool !== adapter.tool)
      verifyPick.push({ tool: adapter.tool, sessionId: sid, eventCount: events.length });
    if (filesImported % 200 === 0) log(`  ...${filesImported} files, ${MB(rawBytesRead)} read`);
    }
  }

  if (filesImported === 0) opts.onStage?.("write sessions");
  opts.onStage?.("distillates");
  // Apply best titles (CC title > Codex tool > first-prompt fallback).
  // Sub-agents carry the PARENT's sessionId internally — inheriting via that key
  // would title every sub-agent with the parent's title ("Acme 1.0 & 2.0"), so
  // for sidechains only an explicitly-own title counts; else keep the task prompt.
  for (const d of drafts) {
    const t = d.sidechain
      ? titleMap.get(d.sessionId)
      : (titleMap.get(d.internalSessionId ?? d.sessionId) ?? titleMap.get(d.sessionId));
    if (t) applyTitleCandidate(d, t.title, "cc-title");
    writeDistillate(store, d);
  }
  // SECOND pass: a session started FROM a handoff, whose own words never
  // appear, is named for the work it continues. It runs only once every draft
  // is on disk, so a source imported in this same run is already findable —
  // and so the result never depends on the order files happened to be read.
  for (const d of drafts) {
    const rawSourceId = handoffSources.get(d.sessionId);
    const resolved = resolveHandoffSourceId(store, rawSourceId);
    const sourceId = resolved?.id ?? null;
    if (resolved) {
      d.handoffSourceId = resolved.id;
      d.handoffSourceResolved = resolved.resolved;
    }
    const parsed = parsedBySession.get(d.sessionId)!;
    const fallback = resolveTitleCandidate(
      store,
      parsed.firstUserText,
      sourceId ?? null,
      weakTitles.get(d.sessionId) ?? null,
      firstPostHandoff.get(d.sessionId) ?? null,
    );
    applyTitleCandidate(d, fallback.title, fallback.source);
    writeDistillate(store, d);
    newSessions.push({ tool: d.tool, id: d.sessionId, title: d.title });
  }

  if (opts.snapshot !== "defer") opts.onStage?.("snapshots");
  opts.onStage?.("index catalog");
  // Nothing imported: nothing to record (a quiet tick writes nothing).
  if (filesImported > 0 || sourceStateChanged) {
    store.saveManifest(manifest);
    store.saveSessionSources(sources);
    store.saveCodexPages(codexPages);
  }
  if (opts.relations !== "none") {
    // A stat-only import with a completed migration has no relation work at
    // all. In particular, do not list/parse every distillate on idle ticks.
    const needsBackfill = !forkBackfillDone(store);
    if (changedSessions.length || needsBackfill) {
      const linked = reconcileForkLinks(store, changedSessions);
      for (const id of linked) if (!changedSessions.some((item) => item.tool === "claude-code" && item.id === id)) changedSessions.push({ tool: "claude-code", id });
      const backfill = backfillForkLinks(store, {
        apply: true,
        limit: opts.relations === "bounded" ? 10 : undefined,
        maxMs: opts.relations === "bounded" ? 1_500 : undefined,
        refresh: new Set(changedSessions.filter((item) => item.tool === "claude-code").map((item) => item.id)),
      });
      if (backfill.scanned && !opts.quiet) log(`fork links: ${backfill.applied} session(s) scanned in ${backfill.elapsedMs.toFixed(0)}ms (${(backfill.indexBytes / 1024 / 1024).toFixed(1)}MB index)`);
    }
  }
  deferredSnapshots.sort((a, b) => b.ts.localeCompare(a.ts) || a.tool.localeCompare(b.tool) || a.id.localeCompare(b.id));

  // ---- round-trip verification (one session per tool) ----
  let verified = 0;
  for (const v of verifyPick.slice(0, 2)) {
    const back = readSession(store, v.tool, v.sessionId);
    if (back.length !== v.eventCount) throw new Error(`round-trip FAILED for ${v.tool}/${v.sessionId}: ${back.length} != ${v.eventCount}`);
    verified++;
  }

  const s = store.stats;
  const storedTotal = s.sessionBytesStored + s.blobBytesStored;
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  log(`
==== carafe import report ====
files imported:     ${filesImported} (skipped unchanged: ${filesSkipped})
events:             ${totalEvents.toLocaleString()} | parse errors: ${parseErrors}
raw read:           ${MB(rawBytesRead)}
CAS blobs:          ${s.blobsPut.toLocaleString()} stored, ${s.blobDedupHits.toLocaleString()} dedup hits
  dedup savings:    ${MB(s.blobBytesDeduped)} raw bytes NOT stored again (${((s.blobBytesDeduped / Math.max(1, s.blobBytesSeen)) * 100).toFixed(1)}% of blob bytes)
stored on disk:     ${MB(storedTotal)}  (sessions ${MB(s.sessionBytesStored)} + blobs ${MB(s.blobBytesStored)})
effective ratio:    ${(rawBytesRead / Math.max(1, storedTotal)).toFixed(2)}:1  raw → stored
${checkpointsTaken > 0 ? `checkpoints:        ${checkpointsTaken} taken\n` : ""}round-trip:         ${verified}/2 sessions verified (event-count exact after rehydration)
time:               ${secs}s
`);
  const boardBatches = drafts.map((distillate) => ({ distillate, events: eventsBySession.get(distillate.sessionId) ?? [] }));
  if (compressedSkipped && !opts.quiet) log(`compressed sources skipped: ${compressedSkipped} (retrying after a stat change)`);
  const result: ImportResult = { filesImported, filesSkipped, newSessions, changedSessions, storedBytes: storedTotal, rawBytes: rawBytesRead, checkpointsTaken, sourcesRead, dataLossAvoided, deferredSnapshots, boardBatches, compressedSkipped };
  observeImportResult(store, result);
  return result;
}
