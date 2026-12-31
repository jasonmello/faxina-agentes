#!/usr/bin/env node
// Read-only scan of what AI coding agents leave on disk.
// This file must never contain code that deletes, moves or edits user files.
// The only write is the report, and only when --out is given.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// Ignored names that a tool recreates by itself. Ambiguous names such as
// build, dist, out, target, tmp and cache are left out on purpose.
const REGENERABLE = new Set([
  'node_modules', '.next', '.turbo', '.parcel-cache', '.vite', '.svelte-kit',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.DS_Store',
  '.dart_tool', '.gradle', 'next-env.d.ts',
]);
export const SECRET = /^\.env|\.(db|sqlite3?|pem|key)$/i;
const PROJECT_HEAVY = new Set([...REGENERABLE].filter((n) => !n.includes('.d.ts') && n !== '.DS_Store'));

export function run(cmd, args, { input, ...opts } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { maxBuffer: 256 * 1024 * 1024, timeout: 60000, windowsHide: true, ...opts },
      (err, stdout, stderr) => resolve({ err: String(stderr ?? ''), ok: !err, killed: Boolean(err?.killed || err?.signal), code: err ? err.code ?? 1 : 0, out: stdout ?? '' }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

// core.fsmonitor can name a program to run, so it is switched off.
// Inherited GIT_* variables can point git at another repository, so they go.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
// A project's own settings can name programs for git to run. Such a project is
// not touched at all. Global settings belong to the user and are trusted.
const RUNS_PROGRAMS = /^(core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|credential\..*|filter\..*|protocol\..*|diff\.(external|.*\.(command|textconv))|remote\..*\.(uploadpack|receivepack|vcs)|gpg\..*program)$/i;
async function gitRun(input, dir, args) {
  const env = { ...CLEAN_ENV, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const conf = await run('git', ['-C', dir, 'config', '--list', '--includes', '--show-scope', '--name-only', '-z'], { env });
  const f = conf.out.split('\0');
  const unsafe = f.some((k, i) => i % 2 === 1 && ['local', 'worktree'].includes(f[i - 1]) && RUNS_PROGRAMS.test(k));
  if (!conf.ok || unsafe) return { ok: false, out: '', err: '', code: 1, killed: false, unsafe };
  return run('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'log.showSignature=false', '-c', 'core.fsmonitor=false', '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'credential.interactive=false', '-C', dir, ...args], {
    input,
    timeout: args[0] === 'ls-remote' ? 20000 : 60000,
    env,
  });
}
export const git = (dir, ...args) => gitRun('', dir, args);
git.withInput = (input, dir, ...args) => gitRun(input, dir, args);

export const splitZ = (s) => s.split('\0').filter(Boolean);
export const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
export const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
export const fold = (p) => (IS_WIN || IS_MAC ? p.normalize('NFC').toLowerCase() : p);
export const inside = (child, parent) => {
  const c = fold(child), p = fold(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

// Allocated bytes, each inode once. Never follows links or leaves the volume.
// APFS clones cannot be seen from Node, so the result is an upper bound.
export function measure(root, { skip } = {}) {
  const r = { bytes: 0, sharedBytes: 0, files: 0, newest: 0, unreadable: 0, otherDisk: 0 };
  let top;
  try { top = fs.lstatSync(root); } catch { r.unreadable++; return r; }
  const linked = new Map();
  const add = (st) => {
    const b = (st.blocks ?? 0) * 512;
    if (!st.isDirectory() && st.nlink > 1) {
      const k = `${st.dev}:${st.ino}`;
      const e = linked.get(k);
      if (e) { e.seen++; return; }
      linked.set(k, { seen: 1, nlink: st.nlink, b });
    }
    r.bytes += b;
    if (!st.isDirectory()) { r.files++; if (st.mtimeMs > r.newest) r.newest = st.mtimeMs; }
  };
  add(top);
  if (top.isDirectory()) {
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let names;
      try { names = fs.readdirSync(dir); } catch { r.unreadable++; continue; }
      for (const n of names) {
        const p = path.join(dir, n);
        if (skip?.(p, n)) continue;
        let st;
        try { st = fs.lstatSync(p); } catch { r.unreadable++; continue; }
        if (st.dev !== top.dev) { r.otherDisk++; r.unreadable++; continue; }
        add(st);
        if (st.isDirectory()) stack.push(p);
      }
    }
  }
  for (const e of linked.values()) if (e.nlink > e.seen) { r.bytes -= e.b; r.sharedBytes += e.b; }
  return r;
}

// Every path open in a process, or null when it cannot be known.
export async function openPaths() {
  if (IS_WIN) return null;
  // Without a UTF-8 locale lsof prints accents as \\xNN and nothing matches.
  const r = await run('lsof', ['-n', '-P', '-Fn'], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
  if (r.killed) return null;
  const decode = (l) => (l.includes('\\x') ? Buffer.from(l.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString() : l);
  const list = [...new Set(r.out.split('\n').filter((l) => l.startsWith('n/')).map((l) => decode(l.slice(1))))];
  // It must at least see this very process, or the answer cannot be trusted.
  const me = fold(real(process.cwd()));
  return list.some((p) => fold(p) === me) ? list : null;
}
export const usage = (dir, open) => {
  if (!open) return 'unknown';
  const r = real(dir);
  return open.some((p) => inside(p, r)) ? 'in-use' : 'not-seen';
};

export function parseWorktrees(out) {
  const list = [];
  let cur;
  for (const f of out.split('\0')) {
    if (f.startsWith('worktree ')) { cur = { path: f.slice(9) }; list.push(cur); continue; }
    if (!cur || !f) continue;
    const i = f.indexOf(' ');
    cur[i < 0 ? f : f.slice(0, i)] = i < 0 ? true : f.slice(i + 1);
  }
  return list;
}

function ownerOf(p) {
  const s = p.split(path.sep).join('/');
  if (s.includes('/.claude/worktrees/')) return 'Claude';
  if (s.includes('/.codex/worktrees/')) return 'Codex';
  if (s.includes('/.cursor/worktrees/')) return 'Cursor';
  return 'git';
}

// Asks the server what it holds now. Local memory of the server can be stale.
export async function serverState(dir, { trustLocalRemote = false } = {}) {
  const url = await git(dir, 'remote', 'get-url', 'origin');
  if (!url.ok) return { error: 'sem servidor (como o GitHub) configurado' };
  const u = url.out.trim();
  const local = /^file:/i.test(u) || path.isAbsolute(u) || u.startsWith('.') || !/^[a-z+]+:\/\/|^[^/\\]+:/i.test(u) || /^[a-z]:[\\/]/i.test(u);
  if (local && !trustLocalRemote) return { error: 'o servidor configurado é uma pasta deste computador, não um backup' };
  const ls = await git(dir, 'ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*');
  if (!ls.ok) return { error: 'não deu para confirmar com o servidor' };
  const rows = ls.out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  const base = rows.find(([x, n]) => n === 'HEAD' && /^[0-9a-f]{40,64}$/.test(x))?.[0];
  if (!base) return { error: 'o servidor não informou a branch principal' };
  const shas = [...new Set(rows.map(([x]) => x).filter((x) => /^[0-9a-f]{40,64}$/.test(x)))];
  const has = await Promise.all(shas.map((x) => git(dir, 'cat-file', '-e', `${x}^{commit}`)));
  const known = shas.filter((_, i) => has[i].ok);
  return { base, known, baseKnown: known.includes(base) };
}

// Anything unknown or unreadable becomes a reason to keep.
export async function judgeWorktree(wt, { open, server, idleHours = 24, now = Date.now() }) {
  const keep = [], notes = [];
  const res = { kind: 'worktree', path: wt.path, repo: wt.repo, branch: (wt.branch ?? '').replace('refs/heads/', '') || '(sem branch)', head: wt.HEAD, owner: ownerOf(wt.path), keep, notes };
  if (!exists(wt.path)) {
    keep.push('a pasta não existe mais ou está num disco desconectado');
    res.verdict = 'keep';
    return res;
  }
  if (wt.locked !== undefined) keep.push('travada pelo git');
  const dir = wt.path;
  // Without its .git file, git would silently answer for the parent repository.
  const top = await git(dir, 'rev-parse', '--show-toplevel');
  if (!top.ok || fold(real(top.out.trim())) !== fold(real(dir))) {
    keep.push('perdeu a ligação com o git, então nada nela pode ser confirmado');
    Object.assign(res, pick(measure(dir)), { verdict: 'keep' });
    return res;
  }
  // A clone put where a worktree used to be has its own commits and stashes.
  const [common, own, repoCommon, head] = await Promise.all([
    git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'), git(dir, 'rev-parse', '--absolute-git-dir'),
    git(wt.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), git(dir, 'rev-parse', 'HEAD')]);
  const at = (x) => fold(real(x.out.trim()));
  if (![common, own, repoCommon, head].every((x) => x.ok) || at(common) !== at(repoCommon) || at(own) === at(common) || head.out.trim() !== wt.HEAD) {
    keep.push('não é a worktree que o git registrou aqui');
    Object.assign(res, pick(measure(dir)), { verdict: 'keep' });
    return res;
  }
  const [status, ignored, flags, gitDir, reflog, privateRefs, tracked, staged] = await Promise.all([
    git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'),
    git(dir, 'ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'),
    git(dir, 'ls-files', '-v', '-z'),
    git(dir, 'rev-parse', '--absolute-git-dir'),
    git(dir, 'log', '-g', '--format=%H', 'HEAD'),
    git(dir, 'for-each-ref', '--format=%(refname)', 'refs/worktree'),
    git(dir, 'ls-files', '-z'),
    git(dir, 'ls-files', '-s', '-z'),
  ]);

  if (!status.ok) keep.push('o git não conseguiu ler o estado');
  else if (status.out) keep.push(`${splitZ(status.out).length} alteração(ões) sem commit`);

  if (!ignored.ok) keep.push('o git não conseguiu listar os arquivos ignorados');
  else {
    const odd = splitZ(ignored.out).filter((p) => !REGENERABLE.has(path.posix.basename(p.replace(/\/$/, ''))) && !p.endsWith('.tsbuildinfo'));
    if (odd.length) keep.push(`arquivos fora do git que podem ser únicos: ${odd.slice(0, 5).join(', ')}${odd.length > 5 ? ` e mais ${odd.length - 5}` : ''}`);
  }
  if (!flags.ok || splitZ(flags.out).some((l) => /^[a-zS] /.test(l))) keep.push('há arquivos cujas alterações o git esconde');
  // git status is told to skip submodules: each has settings of its own.
  if (!staged.ok || splitZ(staged.out).some((l) => l.startsWith('160000 ')) || exists(path.join(dir, '.gitmodules'))) keep.push('tem submódulos');

  // A filter (Git LFS, nbstripout) can hide content from git status.
  const attrs = tracked.ok ? await git.withInput(tracked.out, dir, 'check-attr', '-z', '--stdin', 'filter') : tracked;
  if (!attrs.ok || attrs.out.split('\0').some((v, i) => i % 3 === 2 && !['unspecified', 'unset'].includes(v))) keep.push('usa filtros do git (como o Git LFS), que podem esconder alterações');
  if (!privateRefs.ok || privateRefs.out.trim()) keep.push('tem referências do git que só existem nela');
  if (!gitDir.ok) keep.push('pasta do git ilegível');
  else {
    const g = gitDir.out.trim();
    if (['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'].some((f) => exists(path.join(g, f)))) keep.push('operação do git pela metade');
    let last = 0;
    for (const f of ['index', 'HEAD', 'logs/HEAD']) { try { last = Math.max(last, fs.statSync(path.join(g, f)).mtimeMs); } catch {} }
    res.gitActivity = last;
  }

  // Saved elsewhere? Only the server's answer counts.
  let merged = false;
  const base = server?.base;
  if (!server || server.error) keep.push(server?.error ?? 'não deu para confirmar com o servidor');
  else if (!server.baseKnown) keep.push('a branch principal mudou no servidor: atualize com git fetch e varra de novo');
  else {
    const unsaved = await git(dir, 'rev-list', '--count', 'HEAD', '--not', ...server.known);
    const pushed = unsaved.ok && Number(unsaved.out) === 0;
    merged = (await git(dir, 'merge-base', '--is-ancestor', 'HEAD', base)).ok;
    if (!merged) {
      {
        const mb = await git(dir, 'merge-base', base, 'HEAD');
        const files = mb.ok ? await git(dir, 'diff', '--name-only', '--no-renames', '-z', mb.out.trim(), 'HEAD') : { ok: false, out: '' };
        const names = splitZ(files.out);
        if (files.ok && names.length && names.length <= 500) {
          const same = await git(dir, '--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', base, 'HEAD', '--', ...names);
          if (same.ok) merged = 'equivalente';
        }
      }
    }
    if (!merged) keep.push(pushed ? 'enviada, mas ainda fora da branch principal' : 'tem commits que não estão no servidor');
    else if (merged === 'equivalente') notes.push('o conteúdo está na branch principal, mas com outros commits (squash ou rebase)');
  }
  const shas = [...new Set(reflog.out.split('\n').filter(Boolean))].slice(0, 500);
  if (!reflog.ok) keep.push('não deu para ler o histórico');
  if (reflog.ok && shas.length) {
    const lost = await git(dir, 'rev-list', '--count', ...shas, '--not', '--branches', '--remotes', '--tags');
    if (lost.ok && Number(lost.out) > 0) notes.push(`${lost.out.trim()} commit(s) antigos só existem no histórico desta worktree`);
  }

  res.usage = usage(dir, open);
  if (res.usage === 'in-use') keep.push('em uso por um programa aberto');
  if (res.usage === 'unknown') notes.push('não deu para saber se está em uso');
  let nested = 0, secret = false;
  Object.assign(res, pick(measure(dir, { skip: (p, n) => { if (n === '.git' && path.dirname(p) !== dir) nested++; if (SECRET.test(n) && path.relative(dir, p).split(path.sep).some((x) => x !== 'node_modules' && REGENERABLE.has(x))) secret = true; return false; } })));
  if (secret) keep.push('tem chave ou banco de dados dentro de uma pasta de cache');
  if (res.unreadable) keep.push('tem arquivos que não deu para ler');
  if (nested) keep.push('tem outro repositório dentro');
  const last = Math.max(res.newest || 0, res.gitActivity || 0);
  if (now - last < idleHours * 36e5) keep.push(`mexida há menos de ${idleHours} h`);
  if (res.owner !== 'git') notes.push(`criada pelo ${res.owner}, que tem limpeza própria`);
  res.verdict = keep.length ? 'keep' : 'ask';
  return res;
}
const pick = ({ bytes, sharedBytes, newest, unreadable }) => ({ bytes, sharedBytes, newest, unreadable });

export function discover(roots, maxDepth = 6) {
  const repos = [], heavy = [], unreadable = [];
  const visit = (dir, depth, dev) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { unreadable.push(dir); return; }
    const g = ents.find((e) => e.name === '.git');
    if (g?.isDirectory()) repos.push(dir);
    for (const e of ents) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (PROJECT_HEAVY.has(e.name)) { heavy.push(p); continue; }
      if (depth >= maxDepth) continue;
      try { if (fs.lstatSync(p).dev !== dev) continue; } catch { continue; }
      visit(p, depth + 1, dev);
    }
  };
  for (const r of roots) { try { visit(r, 0, fs.lstatSync(r).dev); } catch { unreadable.push(r); } }
  return { repos, heavy, unreadable };
}

export async function projectFolders(heavy, open) {
  const items = await Promise.all(heavy.map(async (p) => {
    const dir = path.dirname(p), name = path.basename(p);
    const [ign, tracked, top] = await Promise.all([git(dir, 'check-ignore', '-q', '--', name), git(dir, 'ls-files', '-z', '--', name), git(dir, 'rev-parse', '--show-toplevel')]);
    return ign.ok && tracked.ok && !tracked.out && top.ok ? { p, repo: real(top.out.trim()) } : null;
  }));
  return items.filter(Boolean).map(({ p, repo }) => {
    const isNode = path.basename(p) === 'node_modules';
    let odd = false; // a repository or secret inside means it is not only cache
    const full = measure(p, { skip: (_, n) => { if (n === '.git' || (!isNode && SECRET.test(n))) odd = true; return false; } }), m = pick(full);
    return odd || full.otherDisk ? null : { kind: 'project', path: p, repo, usage: usage(repo, open), ...m };
  }).filter(Boolean);
}

function cacheList() {
  const L = process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local');
  const E = process.env;
  const mac = (a, w) => (IS_WIN ? w : a);
  const list = [
    ['npm (pacotes)', path.join(E.npm_config_cache ?? mac(path.join(HOME, '.npm'), path.join(L, 'npm-cache')), '_cacache'), 'npm cache clean --force'],
    ['npx', path.join(E.npm_config_cache ?? mac(path.join(HOME, '.npm'), path.join(L, 'npm-cache')), '_npx'), null],
    ['pnpm', mac(path.join(HOME, 'Library/pnpm/store'), path.join(L, 'pnpm', 'store')), 'pnpm store prune'],
    ['Bun', E.BUN_INSTALL_CACHE_DIR ?? path.join(HOME, '.bun/install/cache'), 'bun pm cache prune'],
    ['Playwright', E.PLAYWRIGHT_BROWSERS_PATH && E.PLAYWRIGHT_BROWSERS_PATH !== '0' ? E.PLAYWRIGHT_BROWSERS_PATH : mac(path.join(HOME, 'Library/Caches/ms-playwright'), path.join(L, 'ms-playwright')), 'npx playwright uninstall --all'],
    ['Gradle', path.join(E.GRADLE_USER_HOME ?? path.join(HOME, '.gradle'), 'caches'), null],
    ['Cargo', path.join(E.CARGO_HOME ?? path.join(HOME, '.cargo'), 'registry'), null],
    ['pip', mac(path.join(HOME, 'Library/Caches/pip'), path.join(L, 'pip', 'Cache')), 'pip cache purge'],
    ['uv', E.UV_CACHE_DIR ?? mac(path.join(HOME, '.cache/uv'), path.join(L, 'uv', 'cache')), 'uv cache prune'],
    ['Hugging Face (modelos)', E.HF_HOME ?? path.join(HOME, '.cache/huggingface'), null],
  ];
  if (IS_MAC) list.push(['Xcode DerivedData', path.join(HOME, 'Library/Developer/Xcode/DerivedData'), null]);
  try { for (const n of fs.readdirSync(os.tmpdir())) if (/^jest(_|$)/.test(n)) list.push(['Jest', path.join(os.tmpdir(), n), 'npx jest --clearCache']); } catch {}
  return list;
}

function appData() {
  const list = [];
  if (IS_MAC) {
    const c = path.join(HOME, 'Library/Application Support/Claude');
    list.push(['App do Claude: máquina virtual', path.join(c, 'vm_bundles'), 'menu Help > Troubleshooting do app'],
      ['App do Claude: sessões sem projeto', path.join(c, 'scratch-workspaces'), 'apagar a sessão no app'],
      ['Simuladores do iOS', path.join(HOME, 'Library/Developer/CoreSimulator/Devices'), 'xcrun simctl delete unavailable']);
  }
  list.push(['Codex: imagens geradas', path.join(HOME, '.codex/generated_images'), 'conferir as imagens antes']);
  if (!IS_WIN) list.push(['Claude Code: temporários de sessões', `${IS_MAC ? '/private' : ''}/tmp/claude-${process.getuid()}`, 'encerrar as sessões antes']);
  return list;
}

// Which conversations belong to the desktop app, and which are open now.
// Claude Code does not hold the transcript open, so lsof cannot tell.
export function sessionInfo(home = HOME) {
  const app = new Set(), live = new Set();
  let known = true;
  try {
    for (const f of fs.readdirSync(path.join(home, '.claude/sessions')).filter((x) => x.endsWith('.json'))) {
      const j = JSON.parse(fs.readFileSync(path.join(home, '.claude/sessions', f), 'utf8'));
      let alive = true;
      try { process.kill(j.pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
      if (alive) live.add(j.sessionId);
    }
  } catch { known = false; }
  const root = IS_WIN ? path.join(process.env.APPDATA ?? '', 'Claude') : path.join(home, 'Library/Application Support/Claude');
  const visit = (d, depth) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') known = false; return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 4) visit(f, depth + 1); } else if (/^local_.*\.json$/.test(e.name)) {
        try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); for (const k of ['cliSessionId', 'lastAssistantCliSessionId']) if (j[k]) app.add(j[k]); } catch { known = false; }
      }
    }
  };
  visit(path.join(root, 'claude-code-sessions'), 0);
  return { app, live, known };
}

// Sizes and dates only. File contents are never opened, memory is never listed.
export function claudeConversations(root) {
  const items = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { return items; }
  for (const pr of projects.filter((e) => e.isDirectory())) {
    const dir = path.join(root, pr.name);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names.filter((x) => x.endsWith('.jsonl'))) {
      const id = n.slice(0, -6);
      const main = measure(path.join(dir, n));
      const extra = names.includes(id) ? measure(path.join(dir, id), { skip: (_, x) => x === 'memory' }) : { bytes: 0, newest: 0 };
      items.push({ kind: 'conversation', tool: 'Claude Code', project: pr.name, id, path: path.join(dir, n), bytes: main.bytes + extra.bytes, extraBytes: extra.bytes, newest: Math.max(main.newest, extra.newest) });
    }
  }
  return items;
}
function codexConversations(root) {
  const items = [], stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (/\.jsonl(\.zst)?$/.test(e.name)) { const m = measure(p); items.push({ kind: 'conversation', tool: 'Codex', project: '', id: e.name, path: p, bytes: m.bytes, extraBytes: 0, newest: m.newest }); }
    }
  }
  return items;
}

export async function requirements() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('Precisa do Node.js 20 ou mais novo.');
  const v = (await run('git', ['--version'])).out.match(/(\d+)\.(\d+)/);
  if (!v || Number(v[1]) < 2 || (Number(v[1]) === 2 && Number(v[2]) < 36)) throw new Error('Precisa do git 2.36 ou mais novo.');
}
export function defaultRoots() {
  return ['Developer', 'dev', 'code', 'projects', 'repos', 'src', path.join('source', 'repos')].map((d) => path.join(HOME, d)).filter(exists);
}
const encodedHome = HOME.replace(/[^a-zA-Z0-9]/g, '-');
export const projectName = (n) => (n.startsWith(`${encodedHome}-`) ? n.slice(encodedHome.length + 1) : n);

export async function scan({ roots, idleHours = 24, machine = true, trustLocalRemote = false }) {
  roots = roots.map(real);
  const open = await openPaths();
  const found = discover(roots);
  const lists = await Promise.all(found.repos.map((r) => git(r, 'worktree', 'list', '--porcelain', '-z')));
  const servers = await Promise.all(lists.map((l, i) => (l.ok && parseWorktrees(l.out).length > 1 ? serverState(found.repos[i], { trustLocalRemote }) : null)));
  const seen = new Set(), wts = [], failed = [], unsafe = [];
  lists.forEach((l, i) => {
    if (!l.ok) { (l.unsafe ? unsafe : failed).push(found.repos[i]); return; }
    for (const w of parseWorktrees(l.out).slice(1)) { const k = fold(real(w.path)); if (!seen.has(k)) { seen.add(k); wts.push({ ...w, server: servers[i], repo: real(parseWorktrees(l.out)[0].path) }); } }
  });
  const worktrees = await Promise.all(wts.map((w) => judgeWorktree(w, { open, server: w.server, idleHours })));
  const wtRoots = wts.map((w) => real(w.path));
  const projects = await projectFolders(found.heavy.filter((p) => !wtRoots.some((w) => inside(real(p), w))), open);
  const bySize = (a, b) => (b.bytes ?? 0) - (a.bytes ?? 0);
  const named = (rows, kind) => rows.filter(([, p]) => exists(p)).map(([name, p, how]) => ({ kind, name, path: p, how, ...pick(measure(p)) })).filter((x) => x.bytes > 1e6).sort(bySize);
  const info = machine ? sessionInfo() : null;
  const own = (c) => ({ ...c, app: c.tool === 'Claude Code' && info.app.has(c.id) });
  return {
    version: 1, createdAt: new Date().toISOString(), platform: process.platform, roots, repos: found.repos.length,
    unreadable: found.unreadable, failedRepos: failed, unsafeRepos: unsafe,
    worktrees: worktrees.sort(bySize), projects: projects.filter((x) => x.bytes > 1e6).sort(bySize),
    caches: machine ? named(cacheList(), 'cache') : [], apps: machine ? named(appData(), 'app') : [],
    conversations: machine ? [...claudeConversations(path.join(HOME, '.claude/projects')), ...codexConversations(path.join(HOME, '.codex/sessions'))].map(own).sort(bySize) : [],
  };
}

export const size = (b = 0) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 5e5 ? `${Math.round(b / 1e6)} MB` : `${Math.ceil(b / 1e3)} KB`).replace('.', ',');
const sum = (l) => l.reduce((t, x) => t + (x.bytes ?? 0), 0);
// Names come from disk and are read by an agent, so they never break a line.
export const clean1 = (s) => String(s).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
export const short = (p) => clean1(inside(p, HOME) ? '~' + p.slice(HOME.length) : p);
export const unsafeNote = (l) => `ATENÇÃO: a configuração do git em ${l.map(short).join(', ')} pode executar programas. Não mexi nesses projetos. Se você não reconhece a origem deles, não rode o git lá.`;
const age = (t) => (t ? `${Math.max(0, Math.floor((Date.now() - t) / 864e5))} d` : '?');
const cell = (s) => clean1(s).replace(/[|`]/g, ' ');

export function render(r, top = 10) {
  const o = ['# Varredura de resíduos de agentes', '', `Só leitura: nada foi apagado. ${r.repos} repositórios em ${r.roots.map(short).join(', ')}. Tamanhos são o máximo que pode ser liberado.`, ''];
  const table = (title, note, head, rows, total) => {
    o.push(`## ${title}${total === undefined ? '' : `: ${size(total)}`}`, '');
    if (note) o.push(note, '');
    if (!rows.length) { o.push('Nada encontrado.', ''); return; }
    o.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((x) => `| ${x.map(cell).join(' | ')} |`), '');
  };
  const most = (l) => (l.length > top ? ` As ${top} maiores de ${l.length}; o total inclui todas.` : '');
  const ask = r.worktrees.filter((w) => w.verdict === 'ask'), keep = r.worktrees.filter((w) => w.verdict === 'keep');
  table('Worktrees que podem sair', 'Passaram em todas as checagens. Só saem com o seu ok.', ['Worktree', 'Branch', 'Tamanho', 'Observações'], ask.map((w) => [short(w.path), w.branch, size(w.bytes), w.notes.join('; ') || 'nenhuma']), sum(ask));
  table('Worktrees que ficam', '', ['Worktree', 'Branch', 'Tamanho', 'Motivo'], keep.map((w) => [short(w.path), w.branch, size(w.bytes), w.keep.join('; ')]), sum(keep));
  table('Pastas recriáveis dos projetos', 'Voltam quando você reinstala ou recompila o projeto. Todas são ignoradas pelo git.' + most(r.projects), ['Pasta', 'Tamanho', 'Última mudança', 'Projeto em uso'], r.projects.slice(0, top).map((x) => [short(x.path), size(x.bytes), age(x.newest), { 'in-use': 'sim', 'not-seen': 'não visto', unknown: 'não sei' }[x.usage]]), sum(r.projects));
  table('Caches de ferramentas', 'Compartilhados entre projetos. Limpe pelo comando da própria ferramenta.', ['Ferramenta', 'Tamanho', 'Comando'], r.caches.map((x) => [x.name, size(x.bytes), x.how ?? 'sem comando próprio: revisar']), sum(r.caches));
  table('Conversas', 'Não têm cópia. Só saem se você escolher cada uma.' + most(r.conversations), ['Ferramenta', 'Projeto ou arquivo', 'Tamanho', 'Última mudança', 'Por onde apagar'], r.conversations.slice(0, top).map((x) => [x.tool, x.project ? `${projectName(x.project)} / ${x.id.slice(0, 8)}` : x.id, size(x.bytes), age(x.newest), x.tool === 'Codex' ? 'Codex' : x.app ? 'app do Claude' : 'esta skill']), sum(r.conversations));
  table('Dados de outros apps', 'Podem ter arquivos seus. A skill só mostra o tamanho.', ['Item', 'Tamanho', 'Por onde limpar'], r.apps.map((x) => [x.name, size(x.bytes), x.how]), sum(r.apps));
  const blind = r.unreadable.length + [...r.worktrees, ...r.projects, ...r.caches, ...r.apps].reduce((t, x) => t + (x.unreadable ?? 0), 0);
  if (blind) o.push(`Não deu para ler ${blind} pasta(s) ou arquivo(s), então o total pode ser maior.`, '');
  if (r.failedRepos.length) o.push(`O git falhou em: ${r.failedRepos.map(short).join(', ')}.`, '');
  if (r.unsafeRepos.length) o.push(unsafeNote(r.unsafeRepos), '');
  return o.join('\n');
}

async function main() {
  const a = process.argv.slice(2), roots = [];
  let out, idleHours = 24, json = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--root' && a[i + 1]) roots.push(path.resolve(a[++i]));
    else if (a[i] === '--out' && a[i + 1]) out = path.resolve(a[++i]);
    else if (a[i] === '--idle-hours' && Number(a[i + 1]) >= 0) idleHours = Number(a[++i]);
    else if (a[i] === '--json') json = true;
    else { console.error('Uso: node scan.mjs [--root PASTA]... [--idle-hours N] [--json] [--out PASTA]'); process.exit(2); }
  }
  const missing = roots.find((d) => !exists(d));
  if (missing) { console.error(`A pasta não existe: ${missing}`); process.exit(2); }
  try { await requirements(); } catch (e) { console.error(e.message); process.exit(2); }
  if (!roots.length) roots.push(...defaultRoots());
  const r = await scan({ roots, idleHours });
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'varredura.json'), JSON.stringify(r, null, 2));
    fs.writeFileSync(path.join(out, 'varredura.md'), render(r));
  }
  console.log(json ? JSON.stringify(r, null, 2) : render(r));
}
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) await main();
