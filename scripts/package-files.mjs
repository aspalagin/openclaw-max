import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import build from '../tsconfig.build.json' with { type: 'json' };

export const packageAssets = [
  'package.json',
  'openclaw.plugin.json',
  'assets/icon.png',
  'LICENSE',
  'README.md',
  'README_EN.md',
  'SKILL.md',
];

// Keep the cycle checker and the artifact check on the same inputs as tsc.
export function modules(cwd = resolve(import.meta.dirname, '..')) {
  return globSync(build.include, { cwd, exclude: build.exclude }).sort();
}
