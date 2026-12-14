# Changelog

## 0.1.2

- **A handoff covers the whole line of work.** When a session was started from a carafe
  handoff, `carafe handoff` (and Hand Off in the menu bar and browser UI) also writes
  `<id>.chain.md`: every earlier session in the chain, oldest first, each with a dated outline
  of its chapters, its rules and decisions, and the work it did after handing off, which the
  next session never saw. Then the current session's usual handoff. The usual `<id>.md` is
  still written, unchanged; `--no-chain` gives only the current session.
- **Chapter titles** no longer read `$(cat <<'EOF'` when a commit message was written with a
  heredoc; the commit's real subject is used.

## 0.1.1

- **Codex: your own messages are back.** Codex 0.147 and later store prompts in a new shape;
  carafe showed none of them, so `carafe show`, handoffs, key moments and chapters treated a
  whole session as one turn. Older logs that store each prompt twice print it once.
- **Codex: long threads are one session.** Codex now splits a long thread across several
  files; carafe imports them as one session, and the old per-file ids still open it. Carafe also
  reads the compressed `.jsonl.zst` files Codex keeps older sessions in, without re-reading
  the ones it already captured.
- **Claude Code: rewinds, forks and side questions.** Each of these starts a new file that
  begins with a copy of the conversation, so one line of work showed up as several sessions.
  Carafe now links them: a pure copy, or a session you deleted in the app, is hidden from lists
  and search (still opens by id, `--all` shows it); a fork stays visible and says where it came
  from and when its own work starts. A conversation whose project folder moved is one session.
- **Handoffs link back:** a session started from a carafe handoff shows the session it
  continues, in `carafe list`, the browser UI and its own handoff.
- **Handoff:** the outgoing agent's last message is never clipped, and when it is a handover
  for the next agent it leads the file. "Waiting on the owner" lists only real questions; the
  "Do not" heading says whose rules it holds; the no-answers note is carafe speaking, not a
  Markdown quote. `carafe show <id> --seq N` accepts a single sequence number.
- **`carafe handoff --json`** for scripted workflows: the file path and the line to pass to the
  next agent, as one JSON object.
- **Workspace board:** `carafe board`, `carafe note`, `carafe reserve` / `carafe release`.
  Agents and people working in the same workspace see each other's recent activity, notes and
  soft reservations, and the prompt reflex hook surfaces them before an edit. Local only.
- **Search:** Claude Code sessions with parallel tool calls could silently drop out of the
  per-session index (search, ask and reflex missed them); fixed, with a migration. Search no
  longer hangs on large stores and the pending count is instant. Codex `exec` calls are
  visible in `show` and handoffs; session titles are better.
- **Recorder:** after a crash or reboot the menu bar says "Starting capture…" until the
  recorder has a heartbeat, instead of "degraded"; startup is logged with timestamps. Two
  recorders starting at the same moment can no longer both take over a stale lock, and a lock
  left by a crashed recorder whose process id was reused no longer blocks startup.
- **Install and update:** `carafe update` refreshes an installed skill; `install.sh` reports a
  failed download as a failed download; the release build checks that the Mac zip carries
  its stapled notarization ticket.

## 0.1.0

First open-source release.

- Local capture, search, and replay for Claude Code and Codex sessions.
- Deterministic, redacted agent handoffs with source references.
- Live terminal switching and encrypted handoff archives.
- Local browser UI, checkpoints, undo, and optional prompt reflex hooks.
- macOS menu bar app and standalone macOS/Linux binaries with verified updates.
