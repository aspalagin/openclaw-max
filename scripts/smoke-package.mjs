import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { modules, packageAssets } from './package-files.mjs';
import pkg from '../package.json' with { type: 'json' };

// The host has no devDependencies. It lives outside the checkout so a missing
// runtime dependency cannot silently resolve from the development install.
const [hostPath, tgz, sdk] = process.argv.slice(2);
const host = resolve(hostPath);
const candidate = join(host, 'node_modules', pkg.name);
const installedSdk = JSON.parse(readFileSync(join(host, 'node_modules/openclaw/package.json')));
assert.equal(installedSdk.version, sdk);

// Compare all shipped source/JS paths, not just reachable static imports. Check
// contents too: an older build can have exactly the same package version.
const sources = modules();
const expected = [
  ...packageAssets,
  ...sources.filter((file) => file.startsWith('src/')),
  ...sources.map((file) => 'dist/' + file.replace(/\.ts$/, '.js')),
];
const files = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).trim().split('\n');
assert.deepEqual([...files].sort(), expected.map((file) => 'package/' + file).sort());
const installed = createHash('sha256');
for (const file of files)
  installed.update(readFileSync(join(candidate, file.slice('package/'.length))));
const contents = execFileSync('tar', ['-xOzf', tgz], { maxBuffer: 16 * 1024 * 1024 });
assert.equal(installed.digest('hex'), createHash('sha256').update(contents).digest('hex'));
console.log(
  'Verified',
  files.length,
  'files:',
  pkg.name,
  pkg.version,
  'OpenClaw',
  sdk,
  process.version,
);

function account(id, sender) {
  return { botToken: { source: 'env', provider: 'default', id }, allowFrom: [sender] };
}
const config = JSON.stringify({
  channels: {
    max: {
      dmPolicy: 'allowlist',
      groupPolicy: 'disabled',
      accounts: { alpha: account('SYNTHETIC_ALPHA', 1), beta: account('SYNTHETIC_BETA', 2) },
    },
  },
});
function run(plugin, phase, version, cwd) {
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'smoke-host.mjs'), plugin, phase, version, host],
    {
      cwd,
      stdio: 'inherit',
      timeout: 60000,
      env: { HOME: cwd, TMPDIR: cwd, OPENCLAW_STATE_DIR: join(cwd, 'state') },
    },
  );
  assert.equal(readFileSync(join(cwd, 'config.json'), 'utf8'), config);
}
for (const version of ['0.9.6', '0.10.1', '0.11.0']) {
  const previous = join(host, 'baselines', version);
  const dir = mkdtempSync(join(host, 'max-smoke-'));
  try {
    const seed = join(dir, 'seed');
    const live = join(dir, 'live');
    mkdirSync(seed);
    writeFileSync(join(seed, 'config.json'), config);
    run(previous, 'seed', version, seed);
    cpSync(seed, live, { recursive: true });
    run(candidate, 'upgrade', pkg.version, live);
    // Roll back the code, NOT the journal: keep the candidate's new tombstones.
    run(previous, 'rollback', version, live);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
