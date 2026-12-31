import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { claudeConversations, measure, git, render, scan, sessionInfo } from '../scripts/scan.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'faxina-test-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true })); // only this test's own folder
const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (p, s = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

let n = 0;
function setup() {
  const root = path.join(TMP, `c${n++}`), repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(root, 'remote.git')]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  put(path.join(repo, '.gitignore'), '.env\nnode_modules\ntmp\n');
  put(path.join(repo, 'a.txt'), 'a\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'init');
  g(repo, 'remote', 'add', 'origin', path.join(root, 'remote.git'));
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  g(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
  return { root, repo, wt };
}
const judge = async (c, o = {}) => {
  const r = await scan({ roots: [c.root], idleHours: 0, machine: false, trustLocalRemote: true, ...o });
  assert.equal(r.worktrees.length, 1);
  return r.worktrees[0];
};
const keeps = async (c, re, o) => { const w = await judge(c, o); assert.equal(w.verdict, 'keep'); assert.match(w.keep.join('; '), re); };
const commit = (c, name = 'b.txt') => { put(path.join(c.wt, name), 'b\n'); g(c.wt, 'add', '.'); g(c.wt, 'commit', '-qm', name); };

describe('worktrees', { concurrency: 6 }, () => {
  test('clean and merged can leave, even with node_modules', async () => {
    const c = setup(); put(path.join(c.wt, 'node_modules/x/i.js'));
    const w = await judge(c); assert.deepEqual(w.keep, []); assert.equal(w.verdict, 'ask');
  });
  test('ignored .env', async () => { const c = setup(); put(path.join(c.wt, '.env')); await keeps(c, /\.env/); });
  test('nested ignored .env', async () => { const c = setup(); put(path.join(c.wt, 'app/web/.env')); await keeps(c, /app\/web\/\.env/); });
  test('ignored tmp folder', async () => { const c = setup(); put(path.join(c.wt, 'tmp/notes.md')); await keeps(c, /tmp/); });
  test('changed file', async () => { const c = setup(); put(path.join(c.wt, 'a.txt'), 'changed'); await keeps(c, /sem commit/); });
  test('untracked file with showUntrackedFiles=no', async () => { const c = setup(); g(c.repo, 'config', 'status.showUntrackedFiles', 'no'); put(path.join(c.wt, 'n.txt')); await keeps(c, /sem commit/); });
  test('assume-unchanged edit', async () => { const c = setup(); g(c.wt, 'update-index', '--assume-unchanged', 'a.txt'); put(path.join(c.wt, 'a.txt'), 'hidden'); await keeps(c, /esconde/); });
  test('unpushed commit', async () => { const c = setup(); commit(c); await keeps(c, /não estão no servidor/); });
  test('detached commit', async () => { const c = setup(); g(c.wt, 'checkout', '-q', '--detach'); commit(c); await keeps(c, /não estão no servidor/); });
  test('pushed but not merged', async () => { const c = setup(); commit(c); g(c.wt, 'push', '-q', 'origin', 'feat'); await keeps(c, /fora da branch principal/); });
  test('no remote', async () => { const c = setup(); g(c.repo, 'remote', 'remove', 'origin'); await keeps(c, /sem servidor/); });
  test('squash merged on the remote', async () => {
    const c = setup(); commit(c, 'b.txt'); commit(c, 'c.txt');
    g(c.repo, 'merge', '-q', '--squash', 'feat'); g(c.repo, 'commit', '-qm', 'squash'); g(c.repo, 'push', '-q', 'origin', 'main');
    const w = await judge(c); assert.deepEqual(w.keep, []); assert.match(w.notes.join(), /squash/);
  });
  test('squash merged only locally', async () => {
    const c = setup(); commit(c); g(c.repo, 'merge', '-q', '--squash', 'feat'); g(c.repo, 'commit', '-qm', 'squash');
    await keeps(c, /não estão no servidor/);
  });
  test('local folder as remote is not a backup', async () => { await keeps(setup(), /não um backup/, { trustLocalRemote: false }); });
  test('branch deleted on the server after push', async () => {
    const c = setup(); commit(c); g(c.wt, 'push', '-q', 'origin', 'feat');
    execFileSync('git', ['-C', path.join(c.root, 'remote.git'), 'branch', '-q', '-D', 'feat']);
    await keeps(c, /não estão no servidor/);
  });
  test('main moved on the server', async () => {
    const c = setup(), o = path.join(c.root, 'other'); execFileSync('git', ['clone', '-q', path.join(c.root, 'remote.git'), o]);
    put(path.join(o, 'z')); g(o, 'add', '.'); g(o, 'commit', '-qm', 'z'); g(o, 'push', '-q');
    fs.renameSync(o, path.join(TMP, `other${n++}`)); await keeps(c, /git fetch/);
  });
  test('lost .git file inside the parent repository', async () => {
    const c = setup(), w = path.join(c.repo, '.claude/worktrees/w'); g(c.repo, 'worktree', 'remove', c.wt);
    put(path.join(c.repo, '.git/info/exclude'), '.claude\n'); g(c.repo, 'worktree', 'add', '-q', w); put(path.join(w, 'new.txt')); fs.rmSync(path.join(w, '.git'));
    await keeps(c, /perdeu a ligação/);
  });
  test('rebase in progress', async () => { const c = setup(); fs.mkdirSync(path.join(c.repo, '.git/worktrees/wt/rebase-merge')); await keeps(c, /pela metade/); });
  test('repository hidden inside node_modules', async () => { const c = setup(); put(path.join(c.wt, 'node_modules/lib/.git/HEAD')); await keeps(c, /outro repositório/); });
  test('missing folder', async () => { const c = setup(); fs.renameSync(c.wt, `${c.wt}-moved`); await keeps(c, /não existe mais/); });
  test('commit left only in the worktree history is mentioned', async () => {
    const c = setup(); g(c.wt, 'checkout', '-q', '--detach'); commit(c); g(c.wt, 'reset', '-q', '--hard', 'origin/main');
    assert.match((await judge(c)).notes.join(), /só existem no histórico/);
  });
  test('a clone where the worktree used to be', async () => {
    const c = setup(); fs.rmSync(c.wt, { recursive: true }); execFileSync('git', ['clone', '-q', path.join(c.root, 'remote.git'), c.wt]);
    g(c.wt, 'checkout', '-q', '-b', 'only-here'); commit(c); g(c.wt, 'checkout', '-q', 'main'); await keeps(c, /não é a worktree/);
  });
  test('content hidden by a clean filter', async () => {
    const c = setup(); put(path.join(c.repo, '.git/info/attributes'), '*.ipynb filter=strip\n'); g(c.repo, 'config', 'filter.strip.clean', 'sed /OUT/d');
    put(path.join(c.repo, 'n.ipynb'), 'code\n'); g(c.repo, 'add', '.'); g(c.repo, 'commit', '-qm', 'n'); g(c.repo, 'push', '-q'); g(c.wt, 'merge', '-q', 'main');
    put(path.join(c.wt, 'n.ipynb'), 'code\nOUT: hours\n'); g(c.wt, 'add', '.');
    g(c.repo, 'config', '--remove-section', 'filter.strip'); await keeps(c, /filtros/); // as with a filter set for the whole computer
  });
  test('commit that differs only in whitespace', async () => {
    const c = setup(); put(path.join(c.wt, 'p.py'), 'if a:\n    b()\n'); g(c.wt, 'add', '.'); g(c.wt, 'commit', '-qm', 'p');
    put(path.join(c.repo, 'p.py'), 'if a:\nb()\n'); g(c.repo, 'add', '.'); g(c.repo, 'commit', '-qm', 'p'); g(c.repo, 'push', '-q'); await keeps(c, /não estão no servidor/);
  });
  test('unreadable folder', { skip: process.platform === 'win32' }, async () => {
    const c = setup(), d = path.join(c.wt, 'secret'); put(path.join(d, 'w')); fs.chmodSync(d, 0); try { await keeps(c, /não deu para ler/); } finally { fs.chmodSync(d, 0o700); }
  });
  test('replace refs do not fake a merge', async () => {
    const c = setup(); commit(c); const feat = g(c.wt, 'rev-parse', 'HEAD').trim(), main = g(c.repo, 'rev-parse', 'main').trim();
    const fake = g(c.repo, 'commit-tree', `${main}^{tree}`, '-p', feat, '-m', 'x').trim(); g(c.repo, 'replace', main, fake); await keeps(c, /não estão no servidor/);
  });
  test('same-size edit with the old date', async () => {
    const c = setup(), f = path.join(c.wt, 'a.txt'); g(c.repo, 'config', 'core.checkStat', 'minimal'); g(c.repo, 'config', 'core.trustctime', 'false');
    fs.utimesSync(f, 1e9, 1e9); g(c.wt, 'update-index', '--refresh'); await new Promise((r) => setTimeout(r, 1200)); /* git compares whole seconds */ fs.writeFileSync(f, 'b\n'); fs.utimesSync(f, 1e9, 1e9); await keeps(c, /sem commit/);
  });
  test('process inside a folder with accents', { skip: process.platform === 'win32' }, async () => {
    const c = setup(), w = path.join(c.root, 'projeção'); g(c.repo, 'worktree', 'move', c.wt, w);
    const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { cwd: w, env: { PATH: process.env.PATH } }); await new Promise((r) => setTimeout(r, 400));
    try { await keeps(c, /em uso/); } finally { p.kill(); }
  });
  test('submodules', async () => { const c = setup(); put(path.join(c.repo, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = y\n'); g(c.repo, 'add', '.'); g(c.repo, 'commit', '-qm', 's'); g(c.repo, 'push', '-q'); g(c.wt, 'merge', '-q', 'main'); await keeps(c, /submódulos/); });
  test('skip-worktree edit', async () => { const c = setup(); g(c.wt, 'update-index', '--skip-worktree', 'a.txt'); put(path.join(c.wt, 'a.txt'), 'hidden'); await keeps(c, /esconde/); });
  test('refs that only this worktree has', async () => { const c = setup(); g(c.wt, 'update-ref', 'refs/worktree/x', 'HEAD'); await keeps(c, /só existem nela/); });
  test('secret inside a cache folder', async () => { const c = setup(); put(path.join(c.repo, '.git/info/exclude'), '.next\n'); put(path.join(c.wt, '.next/.env')); await keeps(c, /chave ou banco/); });
  test('fsmonitor program is never run', async () => {
    const c = setup(), h = path.join(c.root, 'hook'), mark = path.join(c.root, 'ran'); put(h, `#!/bin/sh\ntouch "${mark}"\n`); fs.chmodSync(h, 0o755);
    g(c.repo, 'config', 'core.fsmonitor', h); await judge(c); assert.ok(!fs.existsSync(mark));
  });
  test('locked', async () => { const c = setup(); g(c.repo, 'worktree', 'lock', c.wt); await keeps(c, /travada/); });
  test('recent', async () => { await keeps(setup(), /menos de 24 h/, { idleHours: 24 }); });
  test('process inside', { skip: process.platform === 'win32' }, async () => {
    const c = setup(); const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { cwd: c.wt });
    await new Promise((r) => p.once('spawn', r)); await new Promise((r) => setTimeout(r, 300));
    try { await keeps(c, /em uso/); } finally { p.kill(); }
  });
  test('scan changes no byte in the repository', async () => {
    const c = setup(); commit(c); put(path.join(c.wt, '.env')); fs.utimesSync(path.join(c.wt, 'a.txt'), 1, 1);
    const snap = () => { const h = crypto.createHash('sha256'); const w = (d) => fs.readdirSync(d).sort().forEach((x) => { const p = path.join(d, x), s = fs.lstatSync(p); h.update(p + s.mtimeMs); s.isDirectory() ? w(p) : h.update(fs.readFileSync(p)); }); w(c.root); return h.digest('hex'); };
    const before = snap(); await judge(c); assert.equal(snap(), before);
  });
});

test('size: hard links once, links elsewhere not counted, symlinks not followed', () => {
  const d = path.join(TMP, 'size'), big = Buffer.alloc(1e6, 1);
  put(path.join(d, 'in/a'), big); fs.linkSync(path.join(d, 'in/a'), path.join(d, 'in/b'));
  put(path.join(d, 'out'), big); fs.linkSync(path.join(d, 'out'), path.join(d, 'in/c'));
  if (process.platform !== 'win32') fs.symlinkSync(d, path.join(d, 'in/link'));
  const m = measure(path.join(d, 'in'));
  assert.ok(m.bytes >= 1e6 && m.bytes < 1.2e6, String(m.bytes)); assert.ok(m.sharedBytes >= 1e6);
});
test('project folders: tracked or unignored ones are not offered', async () => {
  const c = setup(), big = Buffer.alloc(2e6, 1);
  put(path.join(c.repo, 'node_modules/m'), big); put(path.join(c.repo, 'pkg/.next/m'), big);
  const r = await scan({ roots: [c.root], machine: false });
  assert.deepEqual(r.projects.map((p) => path.basename(p.path)), ['node_modules']);
});
test('a project whose git settings run programs is left alone', { skip: process.platform === 'win32' }, async () => {
  const cases = {
    ext: (c, m) => { g(c.repo, 'config', 'protocol.ext.allow', 'always'); g(c.repo, 'remote', 'set-url', 'origin', `ext::sh -c touch% ${m}`); },
    ssh: (c, m) => { g(c.repo, 'config', 'core.sshCommand', `touch ${m}; false`); g(c.repo, 'remote', 'set-url', 'origin', 'git@example.invalid:x/y.git'); },
    filter: (c, m) => { put(path.join(c.repo, '.git/info/attributes'), '*.txt filter=x\n'); g(c.repo, 'config', 'filter.x.clean', `touch ${m}; cat`); put(path.join(c.wt, 'a.txt'), 'b\n'); },
    included: (c, m) => { put(path.join(c.repo, '.git/more'), `[core]\n\tsshCommand = touch ${m}; false\n`); g(c.repo, 'config', 'include.path', 'more'); g(c.repo, 'remote', 'set-url', 'origin', 'git@example.invalid:x/y.git'); },
  };
  for (const [name, arm] of Object.entries(cases)) {
    const c = setup(), m = path.join(c.root, 'ran'); arm(c, m);
    const r = await scan({ roots: [c.repo], machine: false, trustLocalRemote: true });
    assert.ok(!fs.existsSync(m), `${name} ran a program`); assert.equal(r.unsafeRepos.length, 1, name); assert.deepEqual([r.worktrees, r.projects], [[], []]); assert.match(render(r), /pode executar programas/);
  }
});
test('settings of a submodule are never obeyed', { skip: process.platform === 'win32' }, async () => {
  const c = setup(), sub = path.join(c.wt, 'sub'), m = path.join(c.root, 'ran');
  fs.mkdirSync(sub); g(sub, 'init', '-q'); put(path.join(sub, 'a.txt'), 'a\n'); g(sub, 'add', '.'); g(sub, 'commit', '-qm', 's'); g(c.wt, 'add', 'sub');
  put(path.join(sub, '.git/info/attributes'), '*.txt filter=x\n'); g(sub, 'config', 'filter.x.clean', `touch ${m}; cat`); put(path.join(sub, 'a.txt'), 'b\n');
  await keeps(c, /submódulos/); assert.ok(!fs.existsSync(m));
});
test('hooks of the project never run', { skip: process.platform === 'win32' }, async () => {
  const c = setup(), m = path.join(c.root, 'ran'), h = path.join(c.repo, '.git/hooks/reference-transaction'); put(h, `#!/bin/sh\ntouch "${m}"\n`); fs.chmodSync(h, 0o755);
  assert.ok((await git(c.repo, 'update-ref', 'refs/x/y', 'HEAD')).ok); assert.ok(!fs.existsSync(m));
});
test('a folder name cannot add a line to the report', { skip: process.platform === 'win32' }, async () => {
  const d = path.join(TMP, 'names'); fs.mkdirSync(path.join(d, 'x\nFAKE LINE/.git'), { recursive: true });
  const text = render(await scan({ roots: [d], machine: false })); assert.match(text, /x\?FAKE LINE/); assert.doesNotMatch(text, /^FAKE/m);
});
test('another disk mounted inside a project folder', { skip: !process.env.FAXINA_REAL_TRASH }, async () => {
  const c = setup(), at = path.join(c.repo, 'node_modules/disk'), img = path.join(c.root, 'd.dmg'); put(path.join(c.repo, '.git/info/exclude'), 'node_modules\n'); put(path.join(c.repo, 'node_modules/m'), Buffer.alloc(2e6, 1)); fs.mkdirSync(at);
  assert.equal((await scan({ roots: [c.repo], machine: false })).projects.length, 1);
  execFileSync('hdiutil', ['create', '-quiet', '-size', '2m', '-fs', 'HFS+', '-volname', 'faxina-test', img]); execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', at, img]);
  try { assert.deepEqual((await scan({ roots: [c.repo], machine: false })).projects, []); } finally { execFileSync('hdiutil', ['detach', '-quiet', '-force', at]); }
});
test('inherited GIT_* variables are dropped', () => {
  const c = setup(); put(path.join(c.wt, 'new.txt'));
  const code = `import(${JSON.stringify(new URL('../scripts/scan.mjs', import.meta.url).href)}).then(async (m) => process.stdout.write((await m.git(${JSON.stringify(c.wt)}, 'status', '--porcelain')).out))`;
  assert.match(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, GIT_DIR: path.join(c.repo, '.git'), GIT_WORK_TREE: c.repo } }), /new\.txt/);
});
test('project folders with a repository, secret or tracked file inside are not offered', async () => {
  const c = setup(), big = Buffer.alloc(2e6, 1); put(path.join(c.repo, '.git/info/exclude'), '.next\n.turbo\n');
  put(path.join(c.repo, 'node_modules/m'), big); put(path.join(c.repo, 'node_modules/x/.git/HEAD')); put(path.join(c.repo, '.next/m'), big); put(path.join(c.repo, '.next/.env')); put(path.join(c.repo, '.turbo/m'), big); g(c.repo, 'add', '-f', '.turbo/m');
  assert.deepEqual((await scan({ roots: [c.root], machine: false })).projects, []);
});
test('open and app conversations are recognised', () => {
  const h = path.join(TMP, 'home'); put(path.join(h, '.claude/sessions/1.json'), JSON.stringify({ pid: process.pid, sessionId: 'open' })); put(path.join(h, '.claude/sessions/2.json'), JSON.stringify({ pid: 99999999, sessionId: 'closed' }));
  put(path.join(h, 'Library/Application Support/Claude/claude-code-sessions/a/b/local_x.json'), JSON.stringify({ cliSessionId: 'app' }));
  const i = sessionInfo(h); assert.deepEqual([[...i.live], i.known], [['open'], true]); if (process.platform !== 'win32') assert.deepEqual([...i.app], ['app']);
  assert.equal(sessionInfo(path.join(TMP, 'none')).known, false);
});
test('conversations never list memory', () => {
  const d = path.join(TMP, 'conv'); put(path.join(d, 'p/s1.jsonl')); put(path.join(d, 'p/memory/MEMORY.md')); put(path.join(d, 'p/s1/subagents/x.jsonl'));
  const l = claudeConversations(d); assert.equal(l.length, 1); assert.ok(!JSON.stringify(l).includes('memory'));
});
test('scanner source has no deleting or moving call', () => {
  const s = fs.readFileSync(new URL('../scripts/scan.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(s, /\b(rm|rmdir|unlink|rename|truncate|copyFile|cp)(Sync)?\s*\(/);
  assert.equal(s.match(/writeFileSync\(/g).length, 2);
});
test('names cannot break the report table', async () => {
  const r = await scan({ roots: [], machine: false });
  r.caches = [{ name: 'a|b\nc', bytes: 1, how: 'x' }]; assert.match(render(r), /\| a b\?c \|/);
});
