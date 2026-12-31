import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
test('every repository path named in the docs exists', () => {
  for (const doc of ['README.md', 'SKILL.md', 'DESIGN.md', 'AGENTS.md']) {
    const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
    const named = [...text.matchAll(/\]\(([^)#:]+)\)/g), ...text.matchAll(/((?:scripts|tests)\/[\w.-]+\.mjs)/g), ...text.matchAll(/`([A-Z]+\.md)`/g)].map((m) => m[1]);
    for (const p of named) assert.ok(fs.existsSync(path.join(ROOT, p)), `${doc} names ${p}, which does not exist`);
  }
});
