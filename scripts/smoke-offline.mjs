// Local preflight, not a release build: no install, lifecycle scripts, or type checking.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { packageAssets } from './package-files.mjs';
import { prepareBaselines, transpile } from './smoke-baselines.mjs';

const repo = resolve(import.meta.dirname, '..');
const host = mkdtempSync(join(tmpdir(), 'max-preflight-'));
try {
  const stage = join(host, 'stage');
  for (const file of [...packageAssets, 'src']) {
    cpSync(join(repo, file), join(stage, file), { recursive: true });
  }
  transpile(repo, stage);
  const [pack] = JSON.parse(
    execFileSync(
      'npm',
      ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', host],
      {
        cwd: stage,
        env: { PATH: process.env.PATH, HOME: host, npm_config_update_notifier: 'false' },
      },
    ),
  );
  console.log('Offline preflight:', pack.filename, pack.integrity);
  const tgz = join(host, pack.filename);
  const candidate = join(host, 'node_modules', pkg.name);
  mkdirSync(candidate, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', candidate, '--strip-components=1']);
  for (const dep of Object.keys({ ...pkg.peerDependencies, ...pkg.dependencies })) {
    symlinkSync(join(repo, 'node_modules', dep), join(host, 'node_modules', dep), 'dir');
  }
  const sdk = JSON.parse(readFileSync(join(host, 'node_modules/openclaw/package.json'))).version;
  prepareBaselines(join(host, 'baselines'));
  execFileSync(process.execPath, [join(import.meta.dirname, 'smoke-package.mjs'), host, tgz, sdk], {
    stdio: 'inherit',
  });
} finally {
  rmSync(host, { recursive: true, force: true });
}
