// One process per phase. This file must only depend on Node and the installed
// plugin, not the checkout's node_modules or any real OpenClaw configuration.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, phase, version, host] = process.argv.slice(2);
const sdkEntry = (dir) =>
  createRequire(join(dir, 'package.json')).resolve('openclaw/plugin-sdk/channel-core');
assert.equal(sdkEntry(root), sdkEntry(host));
const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const load = (file) => import(pathToFileURL(join(root, file)));
const pkg = read('package.json');
const manifest = read('openclaw.plugin.json');
assert.equal(pkg.version, version);
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.id, 'openclaw-max');
assert.equal(manifest.channelConfigs.max.schema.type, 'object');

// Secret discovery precedes setup and full registration on a clean host.
const secrets = await load('dist/secret-contract-api.js');
assert(
  secrets.secretTargetRegistryEntries.some(
    (item) => item.pathPattern === 'channels.max.accounts.*.botToken',
  ),
);
const { plugin } = (await load(pkg.openclaw.setupEntry)).default;
assert.equal(plugin.id, 'max');
assert.equal(plugin.secrets, secrets.channelSecrets);
assert.equal(plugin.configSchema.schema.type, 'object');
assert.deepEqual(pkg.openclaw.extensions, [pkg.main]);
const entry = (await load(pkg.main)).default;
assert.equal(entry.id, manifest.id);
const registrations = [];
await entry.register({
  registrationMode: 'full',
  runtime: {},
  registerChannel: ({ plugin }) => registrations.push(plugin),
});
assert.equal(registrations.length, 1);
assert.equal(registrations[0], plugin);
assert.equal(plugin.security.resolveDmPolicy({ cfg: {} }).policy, 'pairing');
assert.equal(plugin.groups.resolveRequireMention({ cfg: {}, groupId: '-1' }), true);

const config = JSON.parse(readFileSync('config.json', 'utf8'));
const accounts = ['alpha', 'beta'];
const context = {
  sourceConfig: config,
  env: {},
  cache: {},
  warnings: [],
  warningKeys: new Set(),
  assignments: [],
};
secrets.collectRuntimeConfigAssignments({ config, context });
assert.deepEqual(
  context.assignments.map((item) => item.ownerId).sort(),
  accounts.map((id) => 'max:' + id),
);
for (const item of context.assignments) item.apply('synthetic:' + item.ownerId);
assert.deepEqual(plugin.config.listAccountIds(config).sort(), accounts);

const { openMaxUpdateJournal, resolveMaxJournalDir } = await load('dist/src/update-journal.js');
for (const [index, accountId] of accounts.entries()) {
  const account = plugin.config.resolveAccount(config, accountId);
  assert.equal(account.accountId, accountId);
  assert.equal(account.token, 'synthetic:max:' + accountId);
  assert.equal(account.config.dmPolicy, 'allowlist');
  assert.equal(account.config.groupPolicy, 'disabled');
  const chat = -(index + 1);
  assert.deepEqual(account.config.allowFrom, [index + 1]);
  const update = (mid) => ({
    update_type: 'message_created',
    timestamp: 1000,
    message: { body: { mid, text: accountId }, recipient: { chat_id: chat } },
  });
  // Use the plugin's own account-to-directory mapping in the temporary state
  // root. Identical keys exercise cross-account dedupe isolation.
  assert.equal(
    resolveMaxJournalDir(accountId),
    join(process.env.OPENCLAW_STATE_DIR, 'max', 'inbox-' + accountId),
  );
  const journal = await openMaxUpdateJournal({ accountId });
  const { entries, unreadable } = await journal.readPending();
  assert.equal(unreadable, 0);
  if (phase === 'seed') {
    assert.deepEqual(entries, []);
    await journal.complete(await journal.append(update('completed'), 'completed'));
    await journal.append(update('pending'), 'pending');
  } else {
    const expected = phase === 'upgrade' ? 'pending' : 'new';
    assert.deepEqual(
      entries.map((item) => item.update),
      [update(expected)],
    );
    assert.equal(entries[0].key, expected);
    assert(journal.isDuplicate('completed'));
    assert(journal.isDuplicate('pending'));
    assert.equal(journal.isDuplicate('new'), phase === 'rollback');
    await journal.complete(entries[0]);
    if (phase === 'upgrade') await journal.append(update('new'), 'new');
  }
}
console.log(phase, version, 'entry/setup/secrets, accounts and journal OK');
