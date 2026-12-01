import { createHash } from "crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";

function real(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Find the repository root without spawning a process. Worktrees point at the
 * main repository through their .git file, so those sessions share a board. */
export function workspaceRoot(cwd = process.cwd()): string {
  // Imported traces can name a checkout from another machine (or a project
  // that has since been deleted). There is no safe repository lookup to do in
  // that case: preserve the normalised path as the workspace identity instead
  // of walking its nonexistent parents all the way to `/`.
  if (!existsSync(cwd)) return resolve(cwd);
  const fallback = real(cwd);
  let dir = fallback;
  for (;;) {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      try {
        const stat = statSync(git);
        // A directory is the normal repository case. A file is a worktree
        // pointer; parse it below using the synchronous filesystem API.
        if (stat.isFile()) {
          try {
            const text = readFileSync(git, "utf8");
            const target = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
            if (target) {
              const marker = target.indexOf("/.git/worktrees/");
              if (marker > 0) return real(target.slice(0, marker));
              if (target.endsWith("/.git")) return real(target.slice(0, -4));
            }
          } catch { /* directory or unreadable pointer */ }
        }
      } catch { /* permissions or a disappearing directory */ }
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return fallback;
    dir = parent;
  }
}

export function workspaceKey(path: string): string {
  return createHash("sha1").update(workspaceRoot(path)).digest("hex").slice(0, 12);
}
