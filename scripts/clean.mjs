#!/usr/bin/env node
// Cleans items from a plan made by this script. It accepts ids, never paths.
// A person confirms in a macOS dialog. There is no flag to skip it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clean1, unsafeNote, defaultRoots, projectName, requirements, SECRET, sessionInfo, exists, fold, git, inside, judgeWorktree, measure, openPaths, parseWorktrees, projectFolders, real, run, scan, serverState, short, size, usage } from './scan.mjs';

const HOME = real(os.homedir());
const TTL = 15 * 60e3;
const MAX_ITEMS = 10; // everything must fit in the dialog
const PERMANENT = new Set(['node_modules', '.next']);
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'];
export const STATE = path.join(process.platform === 'win32' ? process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local') : path.join(HOME, '.local', 'state'), 'faxina-agentes');

const newId = () => crypto.randomBytes(4).toString('hex');
const okId = (s) => /^[0-9a-f]{8}$/.test(s);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(v, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, p);
}
export function identity(p) {
  const s = fs.lstatSync(p, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino), born: String(s.birthtimeNs) };
}
// Inode and creation time only: device numbers can change after a reboot.
const sameFile = (p, id) => { try { const n = identity(p); return n.ino === id.ino && n.born === id.born; } catch { return false; } };
const same = (p, id) => { try { const n = identity(p); return n.dev === id.dev && n.ino === id.ino && n.born === id.born; } catch { return false; } };

// Refuses links in the path, the home folder, its parents and drive roots.
export function unsafePath(p) {
  if (!path.isAbsolute(p) || path.normalize(p) !== p) return 'caminho inválido';
  if (inside(HOME, p) || path.dirname(p) === p) return 'pasta protegida';
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return 'é um link';
    if (real(p) !== p) return 'há um link no caminho';
  } catch { return 'não existe mais'; }
  return null;
}

// Permanent deletion needs proof that an install brings everything back: a
// lockfile beside it, tracked by git, that lists every top-level package.
async function listedInLockfile(p) {
  const dir = path.dirname(p);
  const name = LOCKFILES.find((f) => { try { return fs.lstatSync(path.join(dir, f)).isFile(); } catch { return false; } });
  if (!name || !(await git(dir, 'ls-files', '--error-unmatch', '--', name)).ok) return false;
  try {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const npm = name.endsWith('.json') ? JSON.parse(text) : null;
    const listed = (n) => (npm ? Boolean(npm.packages?.[`node_modules/${n}`] ?? npm.dependencies?.[n])
      : new RegExp(`(^|[\\s"'/,])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(@|:|"|')`, 'm').test(text));
    const names = fs.readdirSync(p, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') && !e.isSymbolicLink())
      .flatMap((e) => (e.name.startsWith('@') && e.isDirectory() ? fs.readdirSync(path.join(p, e.name), { withFileTypes: true }).filter((x) => !x.isSymbolicLink()).map((x) => `${e.name}/${x.name}`) : [e.name]));
    return names.length > 0 && names.every(listed);
  } catch { return false; }
}
async function projectMode(p) {
  const n = path.basename(p);
  if (!PERMANENT.has(n)) return 'trash';
  let unique = false;
  const m = measure(p, { skip: (_, x) => { if (x === '.git' || SECRET.test(x)) unique = true; return false; } });
  if (unique || m.unreadable) return 'trash';
  return (n === 'node_modules' ? await listedInLockfile(p) : exists(path.join(path.dirname(p), 'package.json'))) ? 'delete' : 'trash';
}

// Tool cleaning commands, used only when the tool agrees about its folder.
const TOOLS = {
  pip: { bins: ['pip3', 'pip'], where: ['cache', 'dir'], clean: ['cache', 'purge'] },
  'npm (pacotes)': { bins: ['npm'], where: ['config', 'get', 'cache'], clean: ['cache', 'clean', '--force'], sub: '_cacache' },
  pnpm: { bins: ['pnpm'], where: ['store', 'path'], clean: ['store', 'prune'], parent: true, prune: true },
  uv: { bins: ['uv'], where: ['cache', 'dir'], clean: ['cache', 'prune'], prune: true },
};
async function toolFor(item) {
  const t = TOOLS[item.name];
  if (!t) return null;
  for (const bin of t.bins) {
    const w = await run(bin, t.where, { cwd: HOME, timeout: 15000 });
    if (!w.ok) continue;
    const at = real(path.join(w.out.trim(), t.sub ?? ''));
    if (at === real(item.path) || (t.parent && inside(at, real(item.path)))) return [bin, ...t.clean];
  }
  return null;
}

const conversationParts = (i) => [i.path, i.path.slice(0, -'.jsonl'.length)].filter(exists);
const CONVERSATIONS = path.join(HOME, '.claude', 'projects');
function conversationProblem(i, open, { conversationsRoot: root = CONVERSATIONS, info = sessionInfo() } = {}, now = Date.now()) {
  if (path.dirname(path.dirname(i.path)) !== root) return 'fora da pasta de conversas';
  if (!/^[0-9a-f-]{36}\.jsonl$/i.test(path.basename(i.path))) return 'nome inesperado';
  const id = path.basename(i.path, '.jsonl');
  if (!info.known) return 'não deu para saber se está aberta';
  if (info.app.has(id)) return 'é do app do Claude: apague a sessão por lá';
  if (info.live.has(id)) return 'está aberta agora';
  const parts = conversationParts(i);
  let newest = 0, memory = false;
  for (const p of parts) {
    const m = measure(p, { skip: (_, n) => { if (n === 'memory' || n === 'agent-memory') memory = true; return false; } });
    if (m.unreadable) return 'não deu para ler tudo';
    newest = Math.max(newest, m.newest);
  }
  if (memory) return 'tem memória do Claude dentro';
  if (now - newest < 864e5) return 'usada há menos de 24 h';
  if (!open) return 'não deu para saber se está em uso';
  if (parts.some((p) => usage(p, open) === 'in-use')) return 'em uso por um programa aberto';
  return null;
}

export async function makePlan({ roots, stateDir = STATE, ...opts }) {
  const r = await scan({ roots, ...opts });
  const items = [];
  const add = (x) => { try { items.push({ ...x, id: newId(), ident: identity(x.path) }); } catch {} };
  for (const w of r.worktrees) if (w.verdict === 'ask') add({ ...w, mode: 'worktree' });
  for (const p of r.projects) if (p.usage === 'not-seen') add({ ...p, mode: await projectMode(p.path) });
  for (const c of r.caches) { const command = await toolFor(c); if (command) add({ ...c, mode: 'command', command }); }
  const open = await openPaths(), info = sessionInfo();
  for (const c of r.conversations) if (c.tool === 'Claude Code' && !conversationProblem(c, open, { info })) add({ ...c, mode: 'conversation' }); // Codex has its own delete command
  const plan = { version: 1, id: newId(), createdAt: Date.now(), items };
  const dir = path.join(stateDir, 'plans');
  for (const f of exists(dir) ? fs.readdirSync(dir) : []) { // our own expired plans
    const old = path.join(dir, f);
    if (/^[0-9a-f]{8}\.json$/.test(f) && Date.now() - fs.statSync(old).mtimeMs > TTL) fs.unlinkSync(old);
  }
  writeJson(path.join(dir, `${plan.id}.json`), plan);
  return { plan, report: r };
}

const HOW = { worktree: 'vai para a Lixeira', trash: 'vai para a Lixeira', conversation: 'vai para a Lixeira. Sem ela não dá para retomar a conversa; cópias de arquivos editados e o histórico de comandos continuam no Mac', delete: 'APAGA DE VEZ; volta quando você reinstalar ou recompilar o projeto', command: 'APAGA DE VEZ, pelo comando da ferramenta' };
const how = (i) => (i.mode === 'command' && TOOLS[i.name]?.prune ? `${HOW.command}. Tira só o que não está em uso, então pode liberar bem menos` : HOW[i.mode]);
const label = (i) => (i.mode === 'conversation' ? `Conversa ${path.basename(i.path, '.jsonl')} de ${projectName(path.basename(path.dirname(i.path)))}, parada há ${Math.floor((Date.now() - i.newest) / 864e5)} dia(s)` : i.mode === 'command' ? `Cache: ${i.name}` : short(i.path));

export async function dialog(text, button, seconds = 120, bin = '/usr/bin/osascript') {
  const script = 'on run argv\nset r to display dialog (item 1 of argv) with title "Faxina de agentes" buttons {"Cancelar", item 2 of argv} default button "Cancelar" cancel button "Cancelar" with icon caution giving up after ((item 3 of argv) as integer)\nif gave up of r then return "timeout"\nreturn button returned of r\nend run';
  const r = await run(bin, ['-e', script, text, button, String(seconds)], { timeout: (seconds + 15) * 1000 });
  if (r.ok && r.out.trim() === button) return true;
  if ((r.ok && r.out.trim() === 'timeout') || r.err.includes('-128')) return false;
  throw new Error('Não deu para abrir a janela de confirmação. Nada saiu.');
}
export async function systemTrash(p, bin = '/usr/bin/trash') {
  const r = await run(bin, ['-v', p]);
  const pre = `# Moved "${p}" to "`, i = r.out.indexOf(pre);
  const to = i >= 0 ? r.out.slice(i + pre.length).replace(/"\n?$/, '') : null;
  return { ok: r.ok && !exists(p), to };
}

const startOf = async (pid) => (await run('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } })).out.trim();
async function withLock(stateDir, fn) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const f = path.join(stateDir, 'lock'), mine = JSON.stringify({ pid: process.pid, start: await startOf(process.pid) });
  const take = () => { try { fs.writeFileSync(f, mine, { flag: 'wx', mode: 0o600 }); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; return false; } };
  if (!take()) {
    let old = {};
    try { old = readJson(f); } catch {}
    const now = old.pid ? await startOf(old.pid) : 'unknown';
    if (now && (!old.start || now === old.start)) throw new Error('Outra limpeza está em andamento. Espere ela terminar.');
    fs.unlinkSync(f); // left by a run that no longer exists
    if (!take()) throw new Error('Outra limpeza está em andamento. Espere ela terminar.');
  }
  try { return await fn(); } finally { try { if (fs.readFileSync(f, 'utf8') === mine) fs.unlinkSync(f); } catch {} }
}

// Full check, run before the dialog, after it and again on the set-aside copy.
async function problem(i, at, opts) {
  const open = await openPaths();
  if (!open) return 'não deu para saber se está em uso';
  if (i.mode === 'conversation') {
    if (at === i.path) for (const p of conversationParts(i)) { const u = unsafePath(p); if (u) return u; }
    return same(i.path, i.ident) ? conversationProblem(i, open, opts) : 'mudou desde a varredura';
  }
  const u = unsafePath(at);
  if (u) return u;
  if (!same(at, i.ident)) return 'não é mais a mesma pasta';
  if (i.mode === 'command') return usage(at, open) === 'in-use' ? 'cache em uso por um programa aberto' : null;
  if (i.mode === 'worktree') {
    const list = await git(i.repo, 'worktree', 'list', '--porcelain', '-z');
    const w = list.ok && parseWorktrees(list.out).slice(1).find((x) => fold(real(x.path)) === fold(i.path) || fold(x.path) === fold(at));
    if (!w) return 'o git não reconhece mais esta worktree';
    if (w.HEAD !== i.head) return 'recebeu commits desde a varredura';
    if (at !== i.path) delete w.locked; // our own lock
    const j = await judgeWorktree({ ...w, path: at, repo: i.repo }, { open, server: await serverState(i.repo, opts), idleHours: opts.idleHours ?? 24 });
    return j.keep.length ? j.keep.join('; ') : null;
  }
  if (at === i.path) {
    const [p] = await projectFolders([at], open);
    if (!p || p.repo !== i.repo) return 'não é mais só uma pasta recriável';
    if (p.usage !== 'not-seen') return 'projeto em uso por um programa aberto';
    if (p.newest !== i.newest || p.bytes !== i.bytes) return 'mudou desde a varredura';
    if (i.mode === 'delete' && (await projectMode(at)) !== 'delete') return 'não há mais como recriar';
    return null;
  }
  if (open.some((x) => inside(x, at))) return 'em uso por um programa aberto';
  const m = measure(at);
  return m.newest !== i.newest || m.bytes !== i.bytes ? 'mudou durante a limpeza' : null;
}

const binOf = (to) => { try { return { path: path.dirname(to), ...identity(path.dirname(to)) }; } catch { return null; } };
async function moveOne(i, entry, save, { trash, opts }) {
  const parts = i.mode === 'conversation' ? conversationParts(i) : [i.path];
  const stage = path.join(path.dirname(i.path), `.faxina-${entry.id}`);
  const reason = `faxina-agentes ${entry.id}`;
  let locked = false;
  entry.parts = parts.map((p) => ({ from: p, stage: path.join(stage, path.basename(p)), ident: identity(p), to: null }));
  const undo = async () => {
    for (const p of entry.parts) if (!p.to && !p.deleted && same(p.stage, p.ident) && !exists(p.from)) fs.renameSync(p.stage, p.from);
    if (locked && exists(i.path)) await git(i.repo, 'worktree', 'unlock', i.path);
    try { fs.rmdirSync(stage); } catch {}
  };
  entry.state = 'moving';
  save(); // journal first, so an interrupted run can be restored
  try {
    if (i.mode === 'worktree') {
      if (!(await git(i.repo, 'worktree', 'lock', '--reason', reason, i.path)).ok) throw new Error('o git não deixou travar a worktree');
      locked = true;
    }
    fs.mkdirSync(stage, { mode: 0o700 });
    for (const p of entry.parts) fs.renameSync(p.from, p.stage);
    opts.onStaged?.(entry.parts[0].stage); // tests only
    if (i.mode !== 'conversation') {
      const bad = await problem(i, entry.parts[0].stage, opts);
      if (bad) throw new Error(bad);
    }
    for (const p of entry.parts) {
      if (!same(p.stage, p.ident)) throw new Error('não é mais a mesma pasta');
      if (i.mode === 'delete') { entry.state = 'deleting'; p.deleting = true; save(); fs.rmSync(p.stage, { recursive: true }); p.deleted = true; }
      else {
        const t = await trash(p.stage);
        p.to = t.to ?? null;
        if (p.to) p.bin = binOf(p.to);
        if (!t.ok) throw new Error('a Lixeira recusou o item');
      }
      save();
    }
    try { fs.rmdirSync(stage); } catch {}
    entry.state = i.mode === 'delete' ? 'deleted' : 'trashed';
  } catch (e) {
    if (entry.state === 'deleting') entry.state = 'partial';
    else if (entry.parts.some((p) => p.to || (!same(p.stage, p.ident) && !same(p.from, p.ident)))) entry.state = 'partial';
    else { await undo(); entry.state = entry.parts.every((p) => same(p.from, p.ident)) ? 'kept' : 'partial'; }
    entry.error = e.message;
  }
  save();
}

export async function apply(planId, ids, { stateDir = STATE, confirm = (t) => dialog(t, 'Limpar'), trash = systemTrash, platform = process.platform, ...opts } = {}) {
  if (platform !== 'darwin') throw new Error('A limpeza só funciona no Mac por enquanto. Aqui a skill só varre.');
  if (trash === systemTrash && !exists('/usr/bin/trash')) throw new Error('Precisa do macOS 15 ou mais novo.');
  if (!okId(planId) || !ids.length || !ids.every(okId)) throw new Error('Use só os ids do plano, nunca caminhos.');
  let plan;
  try { plan = readJson(path.join(stateDir, 'plans', `${planId}.json`)); } catch { throw new Error('Plano não encontrado.'); }
  const age = Date.now() - plan.createdAt;
  if (!(age >= 0 && age <= TTL)) throw new Error('O plano venceu (15 minutos). Faça outro.');
  const chosen = [...new Set(ids)].map((id) => plan.items.find((x) => x.id === id));
  if (chosen.includes(undefined)) throw new Error('Há um id que não está neste plano.');
  if (chosen.length > MAX_ITEMS) throw new Error(`No máximo ${MAX_ITEMS} itens por vez, para caberem todos na confirmação.`);
  return withLock(stateDir, async () => {
    const results = [], ready = [];
    const checks = await Promise.all(chosen.map((i) => problem(i, i.path, opts)));
    chosen.forEach((i, n) => (checks[n] ? results.push({ id: i.id, path: i.path, state: 'kept', error: checks[n] }) : ready.push(i)));
    if (!ready.length) return { state: 'nothing', results };
    const total = ready.reduce((t, i) => t + i.bytes, 0);
    const text = `Limpar ${ready.length} item(ns), até ${size(total)}?\n\n${ready.map((i) => `• ${clean1(label(i))}\n   ${size(i.bytes)}, ${how(i)}${i.notes?.length ? `\n   Atenção: ${clean1(i.notes.join('; '))}` : ''}`).join('\n')}`;
    if (!(await confirm(text))) return { state: 'cancelled', results };
    const cleanup = { version: 1, id: newId(), planId, at: new Date().toISOString(), entries: [] };
    const file = path.join(stateDir, 'journal', `${cleanup.id}.json`);
    const save = () => writeJson(file, cleanup);
    const free = () => { const s = fs.statfsSync(HOME); return s.bavail * s.bsize; };
    const before = free();
    try {
      for (const i of ready) {
        const entry = { id: i.id, mode: i.mode, path: i.path, repo: i.repo, head: i.head, bytes: i.bytes, state: 'kept' };
        cleanup.entries.push(entry);
        const bad = await problem(i, i.path, opts);
        if (bad) { entry.error = bad; save(); continue; }
        if (i.mode === 'command') {
          save();
          const command = await toolFor(i);
          const r = command && command.join() === i.command.join() ? await run(command[0], command.slice(1), { cwd: HOME, timeout: 300000 }) : { ok: false };
          entry.state = r.ok ? 'deleted' : 'partial';
          if (!r.ok) entry.error = 'o comando da ferramenta falhou';
          save();
        } else await moveOne(i, entry, save, { trash, opts });
      }
    } catch (e) { throw new Error(`A limpeza ${cleanup.id} parou no meio (${e.message}). Rode: node clean.mjs restore ${cleanup.id}`); }
    cleanup.freed = Math.max(0, free() - before);
    save();
    return { state: 'done', id: cleanup.id, freed: cleanup.freed, results: [...results, ...cleanup.entries] };
  });
}

// Where the item is now, even if the run died before writing it down.
function locate(p, trashDirs) {
  const name = path.basename(p.from), dirs = trashDirs ?? [path.join(HOME, '.Trash')];
  if (!trashDirs) for (let d = path.dirname(p.from); path.dirname(d) !== d; d = path.dirname(d)) if (path.dirname(d) === '/Volumes') dirs.push(path.join(d, '.Trashes', String(process.getuid())));
  const list = [p.to, p.stage, ...dirs.map((d) => path.join(d, name))];
  for (const d of dirs) try { list.push(...fs.readdirSync(d).map((n) => path.join(d, n))); } catch {}
  return list.find((x) => x && sameFile(x, p.ident));
}

const journal = (stateDir, id) => {
  if (!okId(id)) throw new Error('Id de limpeza inválido.');
  const file = path.join(stateDir, 'journal', `${id}.json`);
  let data;
  try { data = readJson(file); } catch { throw new Error('Limpeza não encontrada.'); }
  return { data, save: () => writeJson(file, data) };
};

export async function restore(id, { stateDir = STATE, trashDirs } = {}) {
  return withLock(stateDir, async () => {
    const { data, save } = journal(stateDir, id);
    for (const e of data.entries.filter((x) => x.parts && !['deleted', 'restored', 'settled', 'kept'].includes(x.state))) {
      const errors = [];
      for (const p of e.parts) {
        if (p.deleted || p.deleting) { errors.push('foi apagada em parte e não volta: rode o install ou o build'); continue; }
        if (sameFile(p.from, p.ident)) continue;
        const src = locate(p, trashDirs);
        if (!src) { errors.push(`não encontrei ${path.basename(p.from)}: confira a Lixeira antes de esvaziar`); continue; }
        if (exists(p.from)) { errors.push(`já existe algo em ${short(p.from)}`); continue; }
        if (!exists(path.dirname(p.from))) { errors.push(`a pasta ${short(path.dirname(p.from))} não existe mais`); continue; }
        try { fs.renameSync(src, p.from); } catch (x) { errors.push(`não deu para mover (${x.code})`); }
      }
      if (e.mode === 'worktree' && sameFile(e.path, e.parts[0].ident)) {
        const l = await git(e.repo, 'worktree', 'list', '--porcelain', '-z');
        const w = l.ok && parseWorktrees(l.out).find((x) => x.locked === `faxina-agentes ${e.id}`);
        if (w) await git(e.repo, 'worktree', 'unlock', w.path);
        if (!(await git(e.repo, 'worktree', 'repair', e.path)).ok) errors.push('voltou, mas o git não conseguiu religar a worktree');
      }
      try { fs.rmdirSync(path.dirname(e.parts[0].stage)); } catch {}
      if (errors.length) e.error = errors.join('; ');
      else { e.state = 'restored'; delete e.error; }
      save();
    }
    return data.entries;
  });
}

// After the Trash is emptied, removes git's record of the worktree so the
// branch is free again. Every commit it knew is pinned first.
export async function settle(id, { stateDir = STATE, confirm = (t) => dialog(t, 'Liberar') } = {}) {
  return withLock(stateDir, async () => {
    const { data, save } = journal(stateDir, id);
    for (const e of data.entries.filter((x) => x.mode === 'worktree' && x.state === 'trashed')) {
      const p = e.parts[0];
      let gone = false;
      // The same Trash folder must be there, or the drive is just unplugged.
      if (p.to && p.bin && sameFile(p.bin.path, p.bin)) try { fs.lstatSync(p.to); } catch (x) { gone = x.code === 'ENOENT'; }
      if (!gone || exists(p.from) || exists(p.stage)) { e.error = 'a worktree ainda existe ou o disco não está ligado'; save(); continue; }
      const l = await git(e.repo, 'worktree', 'list', '--porcelain', '-z');
      const w = l.ok && parseWorktrees(l.out).find((x) => x.locked === `faxina-agentes ${e.id}`);
      if (!w || exists(w.path)) { e.error = 'o registro da worktree mudou'; save(); continue; }
      if (!(await confirm(`Liberar a branch desta worktree (cópia de trabalho)?\n\n${clean1(short(e.path))}\n\nFaça isso só se você esvaziou a Lixeira. Se a pasta foi movida para outro lugar, cancele.`))) continue;
      const common = await git(e.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      const shas = new Set([w.HEAD]);
      try {
        const base = path.join(common.out.trim(), 'worktrees');
        const dirs = fs.readdirSync(base).filter((n) => { try { return fs.readFileSync(path.join(base, n, 'locked'), 'utf8').trim() === `faxina-agentes ${e.id}`; } catch { return false; } });
        if (dirs.length !== 1) throw new Error();
        for (const line of fs.readFileSync(path.join(base, dirs[0], 'logs', 'HEAD'), 'utf8').split('\n')) for (const s of line.split(' ').slice(0, 2)) if (/^[0-9a-f]{40,64}$/.test(s) && !/^0+$/.test(s)) shas.add(s);
      } catch { e.error = 'não deu para ler o histórico da worktree'; save(); continue; }
      let pinned = true;
      for (const s of shas) if ((await git(e.repo, 'cat-file', '-e', `${s}^{commit}`)).ok) pinned &&= (await git(e.repo, 'update-ref', `refs/agent-cleanup/${e.id}/${s.slice(0, 12)}`, s)).ok;
      if (!pinned) { e.error = 'não deu para guardar os commits'; save(); continue; }
      await git(e.repo, 'worktree', 'unlock', w.path);
      if ((await git(e.repo, 'worktree', 'remove', w.path)).ok) { e.state = 'settled'; delete e.error; }
      else e.error = 'o git recusou';
      save();
    }
    return data.entries;
  });
}

const STATES = { trashed: 'na Lixeira', deleted: 'apagado', kept: 'ficou', partial: 'INCOMPLETO', restored: 'devolvido', settled: 'branch liberada', moving: 'INTERROMPIDO', deleting: 'INTERROMPIDO' };
const line = (e) => `- ${short(e.path)}: ${STATES[e.state]}${e.error ? ` (${clean1(e.error)})` : ''}`;
const HELP = `Uso:
  node clean.mjs plan [--root PASTA]... [--all]
  node clean.mjs apply PLANO ID...
  node clean.mjs history
  node clean.mjs restore LIMPEZA
  node clean.mjs settle LIMPEZA`;

async function main([cmd, ...a]) {
  await requirements();
  if (cmd === 'plan') {
    const roots = []; let all = false;
    for (let i = 0; i < a.length; i++) { if (a[i] === '--root' && a[i + 1]) roots.push(path.resolve(a[++i])); else if (a[i] === '--all') all = true; else throw new Error(HELP); }
    const missing = roots.find((d) => !exists(d));
    if (missing) throw new Error(`A pasta não existe: ${missing}`);
    if (!roots.length) roots.push(...defaultRoots());
    const { plan, report } = await makePlan({ roots });
    console.log(`Plano ${plan.id}, vale 15 minutos. Nada foi apagado.\n`);
    for (const [title, modes] of [['Worktrees', ['worktree']], ['Pastas recriáveis', ['delete', 'trash']], ['Caches', ['command']], ['Conversas', ['conversation']]]) {
      const l = plan.items.filter((i) => modes.includes(i.mode)).sort((x, y) => y.bytes - x.bytes);
      if (!l.length) continue;
      console.log(`${title}: ${l.length} itens, até ${size(l.reduce((t, i) => t + i.bytes, 0))}`);
      for (const i of all ? l : l.slice(0, 15)) console.log(`  ${i.id}  ${size(i.bytes).padStart(8)}  ${clean1(label(i))}  (${how(i)})${i.notes?.length ? `\n            Atenção: ${clean1(i.notes.join('; '))}` : ''}`);
      if (!all && l.length > 15) console.log(`  e mais ${l.length - 15}: use --all`);
      console.log('');
    }
    const app = report.conversations.filter((c) => c.app), codex = report.conversations.filter((c) => c.tool === 'Codex'), tot = (l) => size(l.reduce((t, i) => t + i.bytes, 0));
    if (app.length) console.log(`Conversas do app do Claude: ${app.length}, ${tot(app)}. Apague as sessões pelo próprio app.`);
    if (codex.length) console.log(`Conversas do Codex: ${codex.length}, ${tot(codex)}. Use o comando codex delete.`);
    if (report.failedRepos.length) console.log(`ATENÇÃO: o git falhou em ${report.failedRepos.map((x) => clean1(short(x))).join(', ')}. Esses projetos não foram conferidos.`);
    if (report.unsafeRepos.length) console.log(unsafeNote(report.unsafeRepos));
    if (report.unreadable.length) console.log(`ATENÇÃO: não deu para ler ${report.unreadable.length} pasta(s). Pode haver mais.`);
    const kept = report.worktrees.filter((w) => w.verdict === 'keep');
    if (kept.length) console.log(`Worktrees que ficam:\n${kept.map((w) => `  ${clean1(short(w.path))}: ${clean1(w.keep.join('; '))}`).join('\n')}`);
  } else if (cmd === 'apply' && a.length >= 2) {
    const r = await apply(a[0], a.slice(1));
    console.log({ cancelled: 'Cancelado ou sem resposta. Nada saiu; não insista.', nothing: 'Nada saiu.', done: `Limpeza ${r.id}. Espaço liberado agora: ${size(r.freed)}.` }[r.state]);
    r.results.forEach((e) => console.log(line(e)));
    process.exitCode = r.state === 'cancelled' ? 3 : r.results.some((e) => !['trashed', 'deleted'].includes(e.state)) ? 4 : 0;
    if (r.results.some((e) => ['trashed', 'partial'].includes(e.state) && e.parts)) console.log(`O que está na Lixeira só libera espaço quando ela for esvaziada. Para devolver: node clean.mjs restore ${r.id}`);
  } else if (cmd === 'history' && !a.length) {
    const d = path.join(STATE, 'journal');
    const all = (exists(d) ? fs.readdirSync(d) : []).filter((x) => /^[0-9a-f]{8}\.json$/.test(x)).map((f) => readJson(path.join(d, f))).sort((x, y) => (x.at < y.at ? 1 : -1));
    for (const j of all) console.log(`${j.id}  ${j.at}\n${j.entries.map(line).join('\n')}`);
    if (!all.length) console.log('Nenhuma limpeza ainda.');
  } else if ((cmd === 'restore' || cmd === 'settle') && a.length === 1) (await (cmd === 'restore' ? restore : settle)(a[0])).forEach((e) => { console.log(line(e)); if (e.error) process.exitCode = 4; });
  else throw new Error(HELP);
}
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
