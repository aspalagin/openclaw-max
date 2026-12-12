import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { findCycles } from './check-cycles.mjs';
import { modules } from './package-files.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'max-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL('../package.json', import.meta.url), join(dir, 'package.json'));
  function put(file, content = '') {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return { dir, put };
}

test('parent, sibling and re-export edges, including type-only and side-effect imports', (t) => {
  const { dir, put } = fixture(t);
  put('src/a.ts', "export * from './api/b.js';");
  put('src/api/b.ts', "import '../other/c.js';");
  put('src/other/c.ts', "import { type A } from '../a.js';");
  const files = modules(dir);
  const cycle = ['src/a.ts → src/api/b.ts → src/other/c.ts → src/a.ts'];
  assert.deepEqual(findCycles(dir, files, false), cycle);
  assert.deepEqual(findCycles(dir, files, true), []);
  put('src/other/c.ts', "export const load = () => import('../a.js');");
  assert.deepEqual(findCycles(dir, files, true), cycle);
});

test('npm pack and the module graph exclude nested tests, setup and fixtures', (t) => {
  const { dir, put } = fixture(t);
  put('src/one/two/ok.ts');
  put('dist/src/one/two/ok.js');
  for (const prefix of ['src', 'src/one/two']) {
    for (const file of [
      'a.test.ts',
      'b.spec.ts',
      'test-setup.ts',
      '__fixtures__/c.ts',
      'fixtures/d.json',
      '__tests__/e.ts',
      'tests/f.ts',
    ]) {
      put(join(prefix, file));
      put(join('dist', prefix, file.replace(/\.ts$/, '.js')));
    }
  }
  const expected = ['src/one/two/ok.ts'];
  assert.deepEqual(modules(dir), expected);
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--dry-run'], {
      cwd: dir,
    }),
  );
  assert.deepEqual(pack.files.map((file) => file.path).sort(), [
    'dist/src/one/two/ok.js',
    'package.json',
    ...expected,
  ]);
});
