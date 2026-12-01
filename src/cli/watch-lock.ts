import { randomUUID } from "crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";

export interface WatchLock {
  lockPath: string;
  pidPath: string;
  pid: number;
  token: string;
}

export class WatchLockHeldError extends Error {
  code = "ELOCKED" as const;
  constructor(public readonly holderPid: number, lockPath: string) {
    super(holderPid > 0
      ? `Carafe session capture is already running (pid ${holderPid}); lock path: ${lockPath}`
      : `Carafe session capture is already running (pid unknown); lock path: ${lockPath}`);
    this.name = "WatchLockHeldError";
  }
}

const LOCK_STALE_MS = 60_000;
const MAX_ATTEMPTS = 8;
// Reaping holds this mutex for only a few filesystem operations. A one-second
// marker is therefore abandoned even if its pid is now a live, unrelated
// process; a stalled reaper verifies ownership again before unlinking.
const REAP_MUTEX_STALE_MS = 1_000;
const REAP_MUTEX_RETRIES = 4;
const REAP_MUTEX_RETRY_DELAY_MS = 2;
const REAP_MUTEX_SUFFIX = ".reap-mutex";
const REAP_MUTEX_OWNER = "owner";
const pidFileOwners = new WeakSet<WatchLock>();

type WatchLockTestPhase = "stale-lock-read" | "reap-mutex-owner-read" | "reap-mutex-acquired";
let watchLockTestHook: ((phase?: WatchLockTestPhase) => void) | undefined;
let recoverReapMutexTestHook: (() => void) | undefined;

/** @internal Test-only seam for pausing at reaper race boundaries. */
export function __setWatchLockStaleReadTestHook(hook: ((phase?: WatchLockTestPhase) => void) | undefined): void {
  watchLockTestHook = hook;
}

/** @internal Test-only seam for making opportunistic recovery fail. */
export function __setWatchLockRecoverReapMutexTestHook(hook: (() => void) | undefined): void {
  recoverReapMutexTestHook = hook;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // The lock directory is user-owned, so a same-user watcher is always
    // signalable. EPERM therefore means this is not our live watcher.
    if (code === "EPERM") return false;
    return code !== "ESRCH";
  }
}

type LockIdentity = { dev: number; ino: number; size: number; mtimeMs: number };
type LockState =
  | { kind: "live"; pid: number }
  | { kind: "reclaimable"; content?: string; identity?: LockIdentity }
  | { kind: "missing" };

function lockIdentity(lockPath: string): LockIdentity | undefined {
  try {
    const stats = statSync(lockPath);
    return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    return undefined;
  }
}

function lockState(lockPath: string): LockState {
  let content: string;
  try {
    content = readFileSync(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        return { kind: "reclaimable", identity: lockIdentity(lockPath) };
      }
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    }
    return { kind: "live", pid: 0 };
  }

  const lines = content.split("\n");
  const pidLine = lines[0]?.trim() ?? "";
  const tokenLine = lines[1]?.trim() ?? "";
  const pid = /^\d+$/.test(pidLine) ? Number(pidLine) : 0;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !tokenLine) {
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        return { kind: "reclaimable", content, identity: lockIdentity(lockPath) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    }
    return { kind: "live", pid: 0 };
  }
  return processIsAlive(pid)
    ? { kind: "live", pid }
    : { kind: "reclaimable", content, identity: lockIdentity(lockPath) };
}

function reapMutexPath(lockPath: string): string {
  return `${lockPath}${REAP_MUTEX_SUFFIX}`;
}

function reapMutexOwnerPath(mutexPath: string): string {
  return join(mutexPath, REAP_MUTEX_OWNER);
}

function parseMutexOwner(content: string): { pid: number; token: string } | undefined {
  const [pidLine, tokenLine] = content.split("\n");
  const pid = /^\d+$/.test(pidLine?.trim() ?? "") ? Number(pidLine!.trim()) : 0;
  const token = tokenLine?.trim() ?? "";
  return Number.isSafeInteger(pid) && pid > 0 && token ? { pid, token } : undefined;
}

function pathIsOlderThan(path: string, ageMs: number): boolean {
  try { return Date.now() - statSync(path).mtimeMs > ageMs; }
  catch { return false; }
}

/**
 * Claim a dead or abandoned mutex marker before removing its directory. The
 * claim makes recovery safe if another contender is already doing the same
 * work: once the directory is removed, the old claimant has no path it can
 * accidentally modify after a new owner creates it.
 */
function recoverReapMutex(mutexPath: string): boolean {
  const ownerPath = reapMutexOwnerPath(mutexPath);
  let owner: { pid: number; token: string } | undefined;
  let ownerFileExists = true;
  let ownerContent: string | undefined;
  try {
    ownerContent = readFileSync(ownerPath, "utf8");
    owner = parseMutexOwner(ownerContent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") ownerFileExists = false;
    else owner = undefined;
  }

  watchLockTestHook?.("reap-mutex-owner-read");
  recoverReapMutexTestHook?.();

  const markerIsOld = ownerFileExists
    ? pathIsOlderThan(ownerPath, REAP_MUTEX_STALE_MS)
    : pathIsOlderThan(mutexPath, REAP_MUTEX_STALE_MS);
  // A dead owner can be recovered immediately. A live owner is protected by
  // the short marker-age bound, not by pid identity: pids are reusable.
  if (owner && processIsAlive(owner.pid) && !markerIsOld) return false;
  if (!owner && !markerIsOld) return false;

  const claimPath = join(mutexPath, `reclaim.${process.pid}.${randomUUID()}`);
  if (ownerFileExists) {
    try { renameSync(ownerPath, claimPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }

    let claimedContent: string;
    try { claimedContent = readFileSync(claimPath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (claimedContent !== ownerContent) {
      // Do not let renameSync overwrite a new owner marker while restoring the
      // marker we claimed. linkSync is create-without-replace on this volume.
      try {
        linkSync(claimPath, ownerPath);
        unlinkSync(claimPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return false;
    }
  } else {
    try {
      if (readdirSync(mutexPath).length !== 0) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  try {
    if (ownerFileExists) unlinkSync(claimPath);
    rmdirSync(mutexPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTEMPTY") return false;
    throw error;
  }
}

type ReapMutex = { path: string; ownerPath: string; token: string };
type ReapMutexResult = { mutex?: ReapMutex; holderPid?: number };

function reapMutexHolderPid(mutexPath: string): number | undefined {
  try {
    const owner = parseMutexOwner(readFileSync(reapMutexOwnerPath(mutexPath), "utf8"));
    return owner && processIsAlive(owner.pid) ? owner.pid : undefined;
  } catch {
    return undefined;
  }
}

function acquireReapMutex(lockPath: string): ReapMutexResult {
  const mutexPath = reapMutexPath(lockPath);
  const token = randomUUID();
  let holderPid: number | undefined;
  for (let attempt = 0; attempt < REAP_MUTEX_RETRIES; attempt++) {
    try {
      mkdirSync(mutexPath);
      const ownerPath = reapMutexOwnerPath(mutexPath);
      try {
        writeFileSync(ownerPath, `${process.pid}\n${token}\n`, { mode: 0o600, flag: "wx" });
      } catch (error) {
        try { rmdirSync(mutexPath); } catch { /* preserve a marker for later recovery */ }
        throw error;
      }
      watchLockTestHook?.("reap-mutex-acquired");
      return { mutex: { path: mutexPath, ownerPath, token } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (recoverReapMutex(mutexPath)) continue;
      holderPid = reapMutexHolderPid(mutexPath) ?? holderPid;
      if (attempt + 1 < REAP_MUTEX_RETRIES) {
        const wait = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(wait, 0, 0, REAP_MUTEX_RETRY_DELAY_MS);
      }
    }
  }
  return { holderPid };
}

function releaseReapMutex(mutex: ReapMutex): void {
  try {
    if (readFileSync(mutex.ownerPath, "utf8") !== `${process.pid}\n${mutex.token}\n`) return;
    unlinkSync(mutex.ownerPath);
    rmdirSync(mutex.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
  }
}

function reapMutexIsOwned(mutex: ReapMutex): boolean {
  try { return readFileSync(mutex.ownerPath, "utf8") === `${process.pid}\n${mutex.token}\n`; }
  catch { return false; }
}

function sameStaleLock(expected: Extract<LockState, { kind: "reclaimable" }>, current: Extract<LockState, { kind: "reclaimable" }>): boolean {
  if (expected.content !== undefined || current.content !== undefined) {
    return expected.content !== undefined && current.content !== undefined && expected.content === current.content;
  }
  return expected.identity !== undefined && current.identity !== undefined
    && expected.identity.dev === current.identity.dev
    && expected.identity.ino === current.identity.ino
    && expected.identity.size === current.identity.size
    && expected.identity.mtimeMs === current.identity.mtimeMs;
}

function createLock(lockPath: string, stateDir: string, pid: number, token: string): boolean {
  const tempPath = join(stateDir, `watch.lock.${pid}.${randomUUID()}`);
  try {
    // Write the complete identity before linking: linkSync is the atomic
    // create-with-content operation, so no contender sees a torn lock.
    writeFileSync(tempPath, `${pid}\n${token}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(tempPath, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  } finally {
    try { unlinkSync(tempPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function acquire(root: string, writePidFile: boolean): WatchLock | null {
  const stateDir = join(root, "state");
  const lockPath = join(stateDir, "watch.lock");
  const pidPath = join(root, "watch.pid");
  mkdirSync(stateDir, { recursive: true });
  const pid = process.pid;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const token = randomUUID();
    try {
      if (!createLock(lockPath, stateDir, pid, token)) {
        const state = lockState(lockPath);
        if (state.kind === "missing") continue;
        if (state.kind === "live") {
          // A reaper may have crashed after freeing the stale pathname but
          // before releasing its mutex. A live lock does not need the mutex,
          // so clean up a dead marker opportunistically.
          try { recoverReapMutex(reapMutexPath(lockPath)); } catch { /* best effort only */ }
          throw new WatchLockHeldError(state.pid, lockPath);
        }
        watchLockTestHook?.("stale-lock-read");
        const mutexResult = acquireReapMutex(lockPath);
        if (!mutexResult.mutex) {
          const current = lockState(lockPath);
          if (current.kind === "live") throw new WatchLockHeldError(current.pid, lockPath);
          if (current.kind === "missing") continue;
          throw new WatchLockHeldError(mutexResult.holderPid ?? 0, lockPath);
        }
        const mutex = mutexResult.mutex;
        try {
          const current = lockState(lockPath);
          // A reaper can be declared abandoned while it is stalled. This is
          // the last ownership check immediately before unlinking the lock.
          if (current.kind === "reclaimable" && sameStaleLock(state, current) && reapMutexIsOwned(mutex)) {
            try { unlinkSync(lockPath); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
        } finally {
          releaseReapMutex(mutex);
        }
        continue;
      }

      // Confirm the pathname still carries OUR identity before publishing the
      // result: a concurrent reaper may have freed and reused the pathname
      // between our link and this read. Losing here must be a retry, never a
      // false claim of ownership.
      let owned = false;
      try { owned = readFileSync(lockPath, "utf8") === `${pid}\n${token}\n`; } catch { owned = false; }
      if (!owned) continue;

      const lock: WatchLock = { lockPath, pidPath, pid, token };
      if (writePidFile) {
        writeFileSync(pidPath, `${pid}\n`, { mode: 0o600 });
        pidFileOwners.add(lock);
      }
      return lock;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error(`could not acquire the carafe watcher lock after ${MAX_ATTEMPTS} attempts: ${lockPath}`);
}

export function acquireWatchLock(root: string, opts: { writePidFile?: boolean } = {}): WatchLock {
  const lock = acquire(root, opts.writePidFile !== false);
  if (lock) return lock;
  // acquire() only returns null for a retryable race; a final read makes the
  // public throwing API report the current holder when possible.
  const lockPath = join(root, "state", "watch.lock");
  const state = lockState(lockPath);
  throw new WatchLockHeldError(state.kind === "live" ? state.pid : 0, lockPath);
}

export function tryAcquireWatchLock(root: string, opts: { writePidFile?: boolean } = {}): WatchLock | null {
  try {
    return acquire(root, opts.writePidFile !== false);
  } catch (error) {
    if (error instanceof WatchLockHeldError) return null;
    throw error;
  }
}

/** Return the live capture-lock holder, if one exists. */
export function watchLockHolderPid(root: string): number | null {
  const state = lockState(join(root, "state", "watch.lock"));
  return state.kind === "live" && state.pid > 0 ? state.pid : null;
}

export function releaseWatchLock(lock: WatchLock): void {
  let lockGone = false;
  try {
    const content = readFileSync(lock.lockPath, "utf8");
    const [pidLine, tokenLine] = content.split("\n");
    if (Number(pidLine?.trim()) === lock.pid && tokenLine?.trim() === lock.token) {
      try { unlinkSync(lock.lockPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      lockGone = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") lockGone = true;
  }
  if (!lockGone || !pidFileOwners.has(lock)) return;
  try {
    if (Number(readFileSync(lock.pidPath, "utf8").trim()) === lock.pid) unlinkSync(lock.pidPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") { /* already gone or replaced */ }
  }
}
