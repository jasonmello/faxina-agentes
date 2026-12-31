# faxina-agentes: map for agents

Claude Code skill that finds and cleans what coding agents leave on disk. Plain Node.js, no dependencies.

- `SKILL.md`: what Claude follows when the skill runs.
- `scripts/scan.mjs`: read-only scan and every "keep" rule for worktrees.
- `scripts/clean.mjs`: plan, confirmation, cleanup, journal, restore, settle.
- `tests/`: `node --test tests/*.test.mjs`. `FAXINA_REAL_TRASH=1` also uses the real Trash, mounts a small test disk and opens a 2-second dialog.

| Before | Read |
|---|---|
| changing any rule about what can be removed | `DESIGN.md` |
| changing what the skill says or does | `SKILL.md` and the README table |

Rules that do not break:
- Unknown means keep. A new check needs a test that fails without it.
- No flag may skip the confirmation dialog. Never fall back to `rm`.
- Call git only through `git()` in `scripts/scan.mjs`: it refuses projects whose settings run programs.
- Tests use throwaway folders only, never real projects or `~/.claude`.
- Docs and code are in English; text the scripts print is in Portuguese.

Not verified: Windows, Linux, Git LFS, a real pnpm or uv cache, a full disk.
