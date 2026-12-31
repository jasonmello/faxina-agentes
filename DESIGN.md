# faxina-agentes: design

Status: scan (`scripts/scan.mjs`) and cleanup (`scripts/clean.mjs`) built and tested on macOS. Not built: registry, end-of-task step, weekly reminder, Windows cleanup.
Reviewed on 2026-12-31 by AI agents: four on the design, two on the code. No human security review.

## Core rule

Only remove what has a copy elsewhere or can be recreated. When in doubt, keep and say why.
Unknown, unreadable, timed out or offline all mean keep.
The most protective rule wins: in use, unknown, unsaved, secret or database, ask, automatic.

## Projects we do not trust

The scan runs git in every project it finds, and a project's own git settings can name programs for git to run. An unpacked archive can carry such settings; `git clone` does not copy them. So:

- before each git command, the setting names are read. If the project's own settings can run a program (SSH command, credential helper, filter, external diff and the like), no further git command runs there, nothing in it is offered, and the report says so;
- hooks and the `ext` transport are switched off, and submodules are not entered;
- names read from disk never break a line in the output, because an agent reads it.

Settings for the whole computer belong to the user and are trusted.

## Worktrees

A worktree can be offered only if all of these hold:

- git answers for that exact folder, with inherited `GIT_*` variables removed;
- no changed, untracked, hidden (`assume-unchanged`, `skip-worktree`) or half-finished work;
- every ignored file is on the known-regenerable list; `.env`, `dist`, `tmp` and the like block it;
- it is the worktree git registered there, not a clone in its place;
- no submodule, nested repository, content filter (Git LFS, nbstripout), private refs or unreadable file;
- the server, asked now, holds the default branch and it contains this work (ancestor, or identical files after a squash). A remote on the same computer is not a backup;
- not locked, not in use, untouched for 24 h.

Worktrees made by the Claude, Codex or Cursor apps are reported with their owner.

Never run: `--force`, `git worktree prune`, `fetch --prune`, `gc`, branch, tag or stash deletion, or `unlock` on a lock we did not create. Never delete a main clone.

## Other items

| Item | Rule |
|---|---|
| Project folders (`node_modules`, `.next`) | ignored by git, nothing tracked inside, no repository, `.env` or other disk inside |
| Tool caches | through the tool's own command; always ask |
| Conversations | terminal ones only, listed one by one with size and age, always ask; never one that is open; `memory` is never touched. Desktop app sessions are left to the app, because moving the transcript would leave the session without its history |
| Other apps' data (VM, simulators, no-project sessions) | size only; point to the app's own cleanup |
| Databases and processes | report only |

## Cleanup decisions

- **Registry:** hooks write it, with device, inode and creation time. It can turn "ask" into "automatic" only after every check passes. It never overrides "keep".
- **End of task:** explicit step after the user validates, called from the `fluxo-github` skill. No hook knows when the user has validated.
- **Weekly sweep:** scan only, never delete.
- **Worktree to Trash:** `git worktree lock`, then move the folder, so it can be restored. Tested with the real macOS Trash. After the Trash is emptied, `settle` pins the commits and removes git's record, which frees the branch.
- **Before removing:** move into a sibling staging folder, check again there, then trash or delete.
- **Plans:** expire after 15 minutes. A person confirms in a macOS dialog; the script has no flag to skip it. A program with full access to the account could still get around it.
- **macOS:** `/usr/bin/trash -v`, one item at a time, with a journal and `restore`. Never fall back to `rm`.
- **Windows:** the common Recycle Bin call can delete large items for good. Use `IFileOperation`, confirm each item, and stay read-only until tested on a real PC.
- **Packaging:** plugin, because session hooks do not run from a personal skill.

## Permanent or Trash (decided by the author, 2026-12-31)

`node_modules` whose tracked lockfile, in the same folder, lists every top-level package, and `.next` with a `package.json` beside it, are deleted for good if they hold no secret, database or repository, because in the Trash they would free no space. Tool caches go through the tool's own command, which is also permanent. Everything else goes to the Trash.

Known limit: hand edits inside an installed package are not detected and are lost.

## Dropped

- Compressing conversations: Codex already does it, and it may break resume in Claude Code.
- `WorktreeRemove` hook: it does not fire for ordinary git worktrees.
