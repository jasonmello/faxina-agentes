import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { apply, dialog, makePlan, restore, settle, systemTrash, unsafePath } from '../scripts/clean.mjs';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'faxina-clean-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true })); // only this test's own folder
const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (p, s = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const BIG = Buffer.alloc(2e6, 1);
let n = 0;
function setup({ lock = true } = {}) {
  const root = path.join(TMP, `c${n++}`), repo = path.join(root, 'w', 'repo'), wt = path.join(root, 'w', 'wt'), bin = path.join(root, 'bin');
  fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(bin);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(root, 'remote.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  put(path.join(repo, '.gitignore'), '.env\nnode_modules\n.next\n.turbo\n'); put(path.join(repo, 'package.json'), '{}');
  if (lock) put(path.join(repo, 'package-lock.json'), '{"packages":{"node_modules/pkg":{}}}');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'i'); g(repo, 'remote', 'add', 'origin', path.join(root, 'remote.git')); g(repo, 'push', '-q', 'origin', 'main');
  const opts = { stateDir: path.join(root, 'state'), trashDirs: [bin], idleHours: 0, trustLocalRemote: true, confirm: async () => true,
    trash: async (p) => { const to = path.join(bin, `${n++}-${path.basename(p)}`); fs.renameSync(p, to); return { ok: true, to }; } };
  return { root, repo, wt, bin, opts, addWt: () => g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt),
    plan: async () => (await makePlan({ roots: [path.join(root, 'w')], machine: false, ...opts })).plan };
}
const leftovers = (c) => fs.readdirSync(path.join(c.root, 'w'), { recursive: true }).filter((x) => x.includes('.faxina-'));

describe('cleanup', { concurrency: 6 }, () => {
  test('worktree goes to the trash and comes back working', async () => {
    const c = setup(); c.addWt(); put(path.join(c.wt, 'node_modules/a.js'));
    const p = await c.plan(), i = p.items.find((x) => x.mode === 'worktree');
    const r = await apply(p.id, [i.id], c.opts);
    assert.equal(r.results[0].state, 'trashed', r.results[0].error); assert.ok(!fs.existsSync(c.wt)); assert.deepEqual(leftovers(c), []);
    g(c.repo, 'worktree', 'prune'); assert.match(g(c.repo, 'worktree', 'list', '--porcelain'), /locked faxina-agentes/);
    const [e] = await restore(r.id, c.opts); assert.equal(e.state, 'restored', e.error);
    assert.equal(g(c.wt, 'status', '--porcelain'), ''); assert.equal(g(c.wt, 'branch', '--show-current').trim(), 'feat');
    assert.ok(fs.existsSync(path.join(c.wt, 'node_modules/a.js'))); assert.doesNotMatch(g(c.repo, 'worktree', 'list', '--porcelain'), /locked/);
  });
  test('settle waits for the emptied trash, then pins commits and frees the branch', async () => {
    const c = setup(); c.addWt(); put(path.join(c.wt, 'z')); g(c.wt, 'checkout', '-q', '--detach'); g(c.wt, 'add', '.'); g(c.wt, 'commit', '-qm', 'lost');
    const lost = g(c.wt, 'rev-parse', 'HEAD').trim(); g(c.wt, 'checkout', '-q', 'feat');
    const p = await c.plan(), r = await apply(p.id, [p.items[0].id], c.opts);
    assert.match((await settle(r.id, c.opts))[0].error, /ainda existe/);
    fs.rmSync(path.join(c.bin, fs.readdirSync(c.bin)[0]), { recursive: true });
    assert.equal((await settle(r.id, c.opts))[0].state, 'settled'); g(c.repo, 'gc', '-q', '--prune=now');
    g(c.repo, 'cat-file', '-e', lost); g(c.repo, 'checkout', '-q', 'feat');
  });
  test('worktree edited while the dialog is open stays', async () => {
    const c = setup(); c.addWt(); const p = await c.plan();
    const r = await apply(p.id, [p.items[0].id], { ...c.opts, confirm: async () => { put(path.join(c.wt, 'new.txt')); return true; } });
    assert.equal(r.results[0].state, 'kept'); assert.match(r.results[0].error, /sem commit/); assert.ok(fs.existsSync(path.join(c.wt, 'new.txt')));
  });
  test('worktree edited after being set aside goes back', async () => {
    const c = setup(); c.addWt(); const p = await c.plan();
    const r = await apply(p.id, [p.items[0].id], { ...c.opts, onStaged: (s) => put(path.join(s, 'late.txt')) });
    assert.equal(r.results[0].state, 'kept'); assert.match(r.results[0].error, /sem commit/); assert.ok(fs.existsSync(path.join(c.wt, 'late.txt'))); assert.deepEqual(fs.readdirSync(c.bin), []);
  });
  test('node_modules changed while the dialog is open is never set aside', async () => {
    const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); const p = await c.plan(); let staged = false;
    const r = await apply(p.id, [p.items[0].id], { ...c.opts, onStaged: () => { staged = true; }, confirm: async () => { put(path.join(c.repo, 'node_modules/pkg/late'), BIG); return true; } });
    assert.equal(r.results[0].state, 'kept'); assert.equal(staged, false);
  });
  test('at most ten items at a time', async () => {
    const c = setup(), items = [...Array(11)].map((_, k) => ({ id: `aaaaaa${k + 10}`, path: '/x' })); put(path.join(c.opts.stateDir, 'plans/aaaaaaaa.json'), JSON.stringify({ createdAt: Date.now(), items }));
    await assert.rejects(apply('aaaaaaaa', items.map((i) => i.id), c.opts), /No máximo 10/);
  });
  test('settle: no answer, or commits that cannot be pinned, change nothing', async () => {
    const c = setup(); c.addWt(); const p = await c.plan(), r = await apply(p.id, [p.items[0].id], c.opts); fs.rmSync(path.join(c.bin, fs.readdirSync(c.bin)[0]), { recursive: true });
    assert.equal((await settle(r.id, { ...c.opts, confirm: async () => false }))[0].state, 'trashed');
    put(path.join(c.repo, '.git/refs/agent-cleanup'), 'blocks the folder'); const [e] = await settle(r.id, c.opts); assert.equal(e.state, 'trashed'); assert.match(e.error, /guardar os commits/);
    assert.match(g(c.repo, 'worktree', 'list', '--porcelain'), /locked faxina/);
  });
  test('refused by the trash: everything goes back, unlocked', async () => {
    const c = setup(); c.addWt(); const p = await c.plan();
    const r = await apply(p.id, [p.items[0].id], { ...c.opts, trash: async () => ({ ok: false }) });
    assert.equal(r.results[0].state, 'kept'); assert.equal(g(c.wt, 'status', '--porcelain'), ''); assert.doesNotMatch(g(c.repo, 'worktree', 'list', '--porcelain'), /locked/); assert.deepEqual(leftovers(c), []);
  });
  test('interrupted run can be restored', async () => {
    const c = setup(); c.addWt(); const p = await c.plan();
    let hang; const started = new Promise((r) => { hang = r; });
    apply(p.id, [p.items[0].id], { ...c.opts, trash: () => { hang(); return new Promise(() => {}); } });
    await started; fs.unlinkSync(path.join(c.opts.stateDir, 'lock')); assert.ok(!fs.existsSync(c.wt));
    const id = fs.readdirSync(path.join(c.opts.stateDir, 'journal'))[0].slice(0, 8);
    assert.equal((await restore(id, c.opts))[0].state, 'restored'); assert.equal(g(c.wt, 'status', '--porcelain'), '');
  });
  test('restore never overwrites', async () => {
    const c = setup(); c.addWt(); const p = await c.plan(), r = await apply(p.id, [p.items[0].id], c.opts);
    put(path.join(c.wt, 'mine')); const [e] = await restore(r.id, c.opts);
    assert.match(e.error, /já existe/); assert.deepEqual(fs.readdirSync(c.wt), ['mine']); assert.equal(fs.readdirSync(c.bin).length, 1);
  });
  test('node_modules is deleted, linked folders outside survive', async () => {
    const c = setup(), out = path.join(c.root, 'shared'); put(path.join(out, 'keep.txt')); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); fs.symlinkSync(out, path.join(c.repo, 'node_modules/link'));
    const p = await c.plan(); assert.equal(p.items[0].mode, 'delete');
    const r = await apply(p.id, [p.items[0].id], c.opts); assert.equal(r.results[0].state, 'deleted', r.results[0].error);
    assert.ok(!fs.existsSync(path.join(c.repo, 'node_modules'))); assert.ok(fs.existsSync(path.join(out, 'keep.txt'))); assert.deepEqual(leftovers(c), []);
  });
  test('without a lockfile, or another name, it goes to the trash', async () => {
    const c = setup({ lock: false }); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); put(path.join(c.repo, '.turbo/big'), BIG);
    const p = await c.plan(); assert.deepEqual(p.items.map((i) => i.mode), ['trash', 'trash']);
    const r = await apply(p.id, p.items.map((i) => i.id), c.opts); assert.ok(r.results.every((e) => e.state === 'trashed'));
    assert.ok((await restore(r.id, c.opts)).every((e) => e.state === 'restored')); assert.ok(fs.existsSync(path.join(c.repo, '.turbo/big')));
  });
  test('a lockfile in a parent folder is not enough to delete for good', async () => {
    const c = setup(); put(path.join(c.repo, 'release/stage/package.json'), '{}'); put(path.join(c.repo, 'release/stage/node_modules/pkg/big'), BIG);
    assert.deepEqual((await c.plan()).items.map((i) => i.mode), ['trash']);
  });
  test('node_modules with something an install cannot bring back goes to the trash', async () => {
    for (const f of ['pkg/.env', '.prisma/dev.db', '@me/unpublished/index.js', 'handmade/x.js']) {
      const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); put(path.join(c.repo, 'node_modules', f));
      assert.deepEqual((await c.plan()).items.map((i) => i.mode), ['trash'], f);
    }
  });
  test('killed after the move but before writing it down: restore still finds it', async () => {
    const c = setup(); c.addWt(); const p = await c.plan();
    const r = await apply(p.id, [p.items[0].id], { ...c.opts, trash: async (x) => { fs.renameSync(x, path.join(c.bin, 'renamed')); return { ok: false, to: null }; } });
    assert.equal(r.results[0].state, 'partial'); const [e] = await restore(r.id, c.opts); assert.equal(e.state, 'restored', e.error); assert.equal(g(c.wt, 'status', '--porcelain'), '');
  });
  test('half-deleted folder is never called restored', async () => {
    const c = setup(), ro = path.join(c.repo, 'node_modules/pkg/ro'); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); put(path.join(ro, 'x')); fs.chmodSync(ro, 0o500);
    const p = await c.plan(), r = await apply(p.id, [p.items[0].id], c.opts); assert.equal(r.results[0].state, 'partial');
    const [e] = await restore(r.id, c.opts); assert.equal(e.state, 'partial'); assert.match(e.error, /não volta/);
    for (const x of leftovers(c)) if (x.endsWith('ro')) fs.chmodSync(path.join(c.root, 'w', x), 0o700);
  });
  test('settle does not mistake a missing drive for an emptied trash', async () => {
    const c = setup(); c.addWt(); const p = await c.plan(), r = await apply(p.id, [p.items[0].id], c.opts); fs.renameSync(c.bin, `${c.bin}-unplugged`);
    assert.equal((await settle(r.id, c.opts))[0].state, 'trashed'); fs.renameSync(`${c.bin}-unplugged`, c.bin); assert.equal((await restore(r.id, c.opts))[0].state, 'restored');
  });
  test('journal failure names the cleanup', async () => {
    const c = setup(); c.addWt(); const p = await c.plan(), j = path.join(c.opts.stateDir, 'journal');
    await assert.rejects(apply(p.id, [p.items[0].id], { ...c.opts, trash: async (x) => { const t = await c.opts.trash(x); fs.chmodSync(j, 0o500); return t; } }), /parou no meio.*restore [0-9a-f]{8}/);
    fs.chmodSync(j, 0o700); assert.equal((await restore(fs.readdirSync(j).find((x) => x.endsWith('.json')).slice(0, 8), c.opts))[0].state, 'restored');
  });
  test('folder replaced or changed after the plan stays', async () => {
    const c = setup(), nm = path.join(c.repo, 'node_modules'); put(path.join(nm, 'pkg/big'), BIG); const p = await c.plan();
    fs.renameSync(nm, path.join(c.root, 'old')); put(path.join(nm, 'pkg/big'), BIG);
    const r = await apply(p.id, [p.items[0].id], c.opts); assert.equal(r.state, 'nothing'); assert.match(r.results[0].error, /mesma pasta/);
    const p2 = await c.plan(); put(path.join(nm, 'more'), BIG);
    assert.match((await apply(p2.id, [p2.items[0].id], c.opts)).results[0].error, /mudou/); assert.ok(fs.existsSync(path.join(nm, 'more')));
  });
  test('project in use stays', async () => {
    const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); const p = await c.plan();
    const s = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { cwd: c.repo }); await new Promise((r) => setTimeout(r, 400));
    try { assert.match((await apply(p.id, [p.items[0].id], c.opts)).results[0].error, /em uso/); } finally { s.kill(); }
  });
  test('cancel, expired plan, paths and unknown ids change nothing', async () => {
    const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); const p = await c.plan(), id = p.items[0].id;
    assert.equal((await apply(p.id, [id], { ...c.opts, confirm: async () => false })).state, 'cancelled');
    await assert.rejects(apply(p.id, [c.repo], c.opts), /ids/); await assert.rejects(apply(p.id, ['00000000'], c.opts), /não está/); await assert.rejects(apply('../../x', [id], c.opts), /ids/);
    await assert.rejects(apply(p.id, [id], { ...c.opts, platform: 'win32' }), /só funciona no Mac/);
    const f = path.join(c.opts.stateDir, 'plans', `${p.id}.json`), j = JSON.parse(fs.readFileSync(f)); j.createdAt -= 16 * 60e3; fs.writeFileSync(f, JSON.stringify(j));
    await assert.rejects(apply(p.id, [id], c.opts), /venceu/); assert.ok(fs.existsSync(path.join(c.repo, 'node_modules/pkg/big')));
  });
  test('a second cleanup cannot start', async () => {
    const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); const p = await c.plan(); const f = path.join(c.opts.stateDir, 'lock');
    for (const x of ['junk', JSON.stringify({ pid: process.pid })]) { fs.writeFileSync(f, x); await assert.rejects(apply(p.id, [p.items[0].id], c.opts), /Outra limpeza/); }
    for (const x of [{ pid: 99999999, start: 'x' }, { pid: process.pid, start: 'another process' }]) { fs.writeFileSync(f, JSON.stringify(x)); assert.equal((await apply(p.id, [p.items[0].id], { ...c.opts, confirm: async () => false })).state, 'cancelled'); }
  });
  test('dialog text shows every item, its size and what happens', async () => {
    const c = setup(); put(path.join(c.repo, 'node_modules/pkg/big'), BIG); let t; const p = await c.plan();
    await apply(p.id, [p.items[0].id], { ...c.opts, confirm: async (x) => { t = x; return false; } }); assert.match(t, /node_modules/); assert.match(t, /2 MB, APAGA DE VEZ/);
  });
});
const forge = (c, item) => { // a plan for data outside the home folder
  const s = fs.lstatSync(item.path, { bigint: true });
  put(path.join(c.opts.stateDir, 'plans/aaaaaaaa.json'), JSON.stringify({ id: 'aaaaaaaa', createdAt: Date.now(), items: [{ id: 'bbbbbbbb', bytes: 1, ident: { dev: `${s.dev}`, ino: `${s.ino}`, born: `${s.birthtimeNs}` }, ...item }] }));
  return apply('aaaaaaaa', ['bbbbbbbb'], c.opts);
};
test('conversation: transcript and its folder move and return; memory, recent and outside ones stay', async () => {
  const c = setup(), root = path.join(c.root, 'projects'), id = '11111111-2222-4333-8444-555555555555', f = path.join(root, 'p', `${id}.jsonl`), sub = path.join(root, 'p', id, 'subagents/a.jsonl');
  const info = { app: new Set(), live: new Set(), known: true }; c.opts.info = info; c.opts.conversationsRoot = root; put(f); put(sub); put(path.join(root, 'p/memory/MEMORY.md'));
  const item = { mode: 'conversation', id: 'bbbbbbbb', path: f };
  const real = (o = {}) => forge(c, { ...item, ...o });
  assert.match((await real()).results[0].error, /nome inesperado|24 h/);
  fs.utimesSync(f, 1, 1); fs.utimesSync(sub, 1, 1);
  const r = await real(); assert.equal(r.results[0].state, 'trashed', r.results[0].error);
  assert.ok(!fs.existsSync(f) && !fs.existsSync(path.dirname(path.dirname(sub)))); assert.ok(fs.existsSync(path.join(root, 'p/memory/MEMORY.md')));
  assert.equal((await restore(r.id, c.opts))[0].state, 'restored'); assert.ok(fs.existsSync(f) && fs.existsSync(sub));
  info.live.add(id); assert.match((await real()).results[0].error, /aberta agora/); info.live.clear();
  info.app.add(id); assert.match((await real()).results[0].error, /app do Claude/); info.app.clear();
  info.known = false; assert.match((await real()).results[0].error, /não deu para saber/); info.known = true;
  put(path.join(root, 'p', id, 'memory/m.md')); assert.match((await real()).results[0].error, /memória/);
  assert.match((await forge({ ...c, opts: { ...c.opts, conversationsRoot: c.root } }, item)).results[0].error, /fora da pasta/);
});
test('tool cache: runs the tool only when it reports the same folder', async () => {
  const c = setup(), cache = path.join(c.root, 'pipcache'), b = path.join(c.root, 'fake'); put(path.join(cache, 'x'));
  put(path.join(b, 'pip3'), `#!/bin/sh\nif [ "$2" = dir ]; then echo "$FAKE_DIR"; else echo "$*" >> "${c.root}/ran"; fi\n`); fs.chmodSync(path.join(b, 'pip3'), 0o755);
  const old = process.env.PATH; process.env.PATH = `${b}:${old}`; process.env.FAKE_DIR = cache;
  let text; c.opts.confirm = async (t) => { text = t; return true; };
  const item = { mode: 'command', name: 'pip', path: cache, command: ['pip3', 'cache', 'purge'] };
  try {
    assert.equal((await forge(c, item)).results[0].state, 'deleted'); assert.match(text, /APAGA DE VEZ/); assert.equal(fs.readFileSync(path.join(c.root, 'ran'), 'utf8'), 'cache purge\n');
    const s = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { cwd: cache }); await new Promise((r) => setTimeout(r, 400));
    try { assert.match((await forge(c, item)).results[0].error, /em uso/); } finally { s.kill(); }
    process.env.FAKE_DIR = c.root; assert.equal((await forge(c, item)).results[0].state, 'partial'); assert.equal(fs.readFileSync(path.join(c.root, 'ran'), 'utf8'), 'cache purge\n');
  } finally { process.env.PATH = old; }
});
test('dialog: only the button counts as yes', async () => {
  const f = path.join(TMP, 'osa'), as = async (body) => { put(f, `#!/bin/sh\n${body}\n`); fs.chmodSync(f, 0o755); return dialog('x', 'Limpar', 5, f); };
  assert.equal(await as('echo Limpar'), true); assert.equal(await as('echo timeout'), false); assert.equal(await as('echo "User canceled. (-128)" >&2; exit 1'), false);
  await assert.rejects(as('echo no window >&2; exit 1'), /janela/); await assert.rejects(as('echo Cancelar'), /janela/);
});
test('trash: success needs the item to be gone', async () => {
  const f = path.join(TMP, 'tr'), item = path.join(TMP, 'tr-item'); put(item); put(f, '#!/bin/sh\nexit 0\n'); fs.chmodSync(f, 0o755);
  assert.equal((await systemTrash(item, f)).ok, false);
});
test('protected paths', () => {
  const l = path.join(TMP, 'l'); fs.symlinkSync(TMP, l); put(path.join(TMP, 'd/e'));
  for (const p of ['/', path.dirname(os.homedir()), os.homedir(), l, path.join(l, 'd'), 'x', `${TMP}/d/../d`]) assert.ok(unsafePath(p), p);
  assert.equal(unsafePath(path.join(TMP, 'd')), null);
});
test('real macOS trash and back', { skip: !process.env.FAXINA_REAL_TRASH }, async () => {
  const c = setup(); g(c.repo, 'worktree', 'add', '-q', '-b', 'feat', path.join(c.root, 'w', 'teste "ação"')); c.wt = path.join(c.root, 'w', 'teste "ação"'); const p = await c.plan(), r = await apply(p.id, [p.items[0].id], { ...c.opts, trash: systemTrash });
  assert.equal(r.results[0].state, 'trashed', r.results[0].error); assert.match(r.results[0].parts[0].to, /\.Trash\//);
  assert.equal((await restore(r.id, c.opts))[0].state, 'restored'); assert.equal(g(c.wt, 'status', '--porcelain'), '');
});
test('unanswered dialog means no', { skip: !process.env.FAXINA_REAL_TRASH }, async () => { assert.equal(await dialog('Teste automático. Fecha sozinho.', 'Limpar', 2), false); });
