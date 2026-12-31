# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow [SemVer](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-31

First version.

- Read-only scan of git worktrees, project folders (`node_modules`, `.next`), tool caches and conversations, with sizes and the reason each worktree is kept.
- Cleanup on macOS 15+: a plan with ids, a confirmation window, checks repeated before removing, and a history.
- `restore` brings back what went to the Trash. `settle` frees a worktree's branch after the Trash is emptied.
- `node_modules`, `.next` and caches that can be recreated are deleted for good, not sent to the Trash.

Security, for anyone who cloned the repository before this version: update. The scan could run a program named in the git settings of a hostile project folder. Such projects are now left alone, with a warning.

Known limits: cleaning does not run on Windows or Linux, and the scan is untested there. The scripts print in Portuguese.
