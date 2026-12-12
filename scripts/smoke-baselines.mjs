// Local, immutable source fixtures. Do not fetch a tag, install a release or
// run historical lifecycle scripts. These are not release artifacts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { modules } from './package-files.mjs';

const revisions = {
  '0.9.6': 'f1c4bfa7ecd67de744f1e3f51f9fe6be44df194e',
  '0.10.1': '584e43ab4e14a656fba9cc858182f97a6c8ae487',
  '0.11.0': '66d21aa9ee835a91f46858fefc3b691caafeada4',
};
// For fixtures and offline preflight only. Never used by prepack.
export function transpile(sourceDir, dir) {
  for (const file of modules(sourceDir)) {
    const source = readFileSync(join(sourceDir, file), 'utf8');
    const output = join(dir, 'dist', file.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(output), { recursive: true });
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    writeFileSync(output, outputText);
  }
}

export function prepareBaselines(target) {
  mkdirSync(target);
  for (const [version, ref] of Object.entries(revisions)) {
    const dir = join(target, version);
    mkdirSync(dir);
    const input = execFileSync(
      'git',
      [
        'archive',
        ref,
        'src',
        'index.ts',
        'setup-entry.ts',
        'secret-contract-api.ts',
        'package.json',
        'openclaw.plugin.json',
      ],
      {
        cwd: resolve(import.meta.dirname, '..'),
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    execFileSync('tar', ['-xf', '-', '-C', dir], { input });
    assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).version, version);
    transpile(dir, dir);
    rmSync(join(dir, 'src'), { recursive: true });
    console.log('Prepared', version, ref);
  }
}

if (import.meta.main) prepareBaselines(resolve(process.argv[2]));
