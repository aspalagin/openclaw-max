# Contributing to openclaw-max

Thanks for improving the MAX channel for OpenClaw.

## Before opening a pull request

1. Open an issue first for substantial changes, so the approach can be discussed.
2. Keep each pull request focused on one problem.
3. Do not include credentials, access tokens, chat identifiers, or production data.
4. Add or update tests when behavior changes.

## Local checks

Use Node.js `>=24.16.0 <25 || >=26.1.0`, matching the OpenClaw host. From a clean checkout:

```bash
npm ci --ignore-scripts
npm run format:check
npm run lint
npm run check:cycles
npm run test:packaging
npm run typecheck
npm test
```

The regular type check includes tests. The build uses `tsconfig.build.json` and preserves
subdirectories under `dist/src`. Put fixtures under `__fixtures__` and use `*.test.ts` for tests.
Keep the npm file filters and the build exclusions in sync. The cycle check counts type-only
edges; use `npm run check:cycles -- --runtime` to diagnose runtime edges separately.

## Smoke the packed plugin

For a quick offline preflight with the existing dependencies, use
`node scripts/smoke-offline.mjs`. It transpiles files individually, skips npm lifecycle hooks,
links the local runtime dependencies into a temporary host, and runs the same archive and
state checks as CI. It neither type-checks nor tests a fresh dependency install. The temporary
archive is discarded; **do not release a preflight build**.

CI builds one `plugin-package` archive, then checks its SHA-256 before installing it on each
clean host: Node 24.16.0 and 26.x with the locked OpenClaw, 2026.12.3 and 2026.12.9.
To reproduce on Linux, use a checkout with the pinned release commits in its history and the
dev dependencies installed. Build once (or use the verified CI archive instead of repacking):

```bash
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack --pack-destination "$work"
tgz=$(echo "$work"/*.tgz)
sha256sum "$tgz" > "$work/checksum"
locked=$(node -p "require('./package-lock.json').packages['node_modules/openclaw'].version")
for sdk in "$locked" 2026.12.3 2026.12.9; do
  host=$(mktemp -d "$work/host-XXXXXX")
  echo '{"private":true}' > "$host/package.json"
  node scripts/smoke-baselines.mjs "$host/baselines"
  sha256sum --check "$work/checksum"
  npm install --prefix "$host" --ignore-scripts --no-audit --no-fund --save-exact "openclaw@$sdk" "$tgz"
  node scripts/smoke-package.mjs "$host" "$tgz" "$sdk"
done
```

The baselines are local per-file transpilations of pinned 0.9.6, 0.10.1 and 0.11.0 Git revisions,
not downloads or reproductions of the published npm archives. Each phase runs in a fresh
process with a synthetic two-account configuration and temporary state. It checks the secret
contract, setup and full entry, safe defaults, pending updates and deduplication across an
upgrade and a code-only rollback. Never restore the old queue over newer completions. No
Gateway, live bot, credentials or delivery to MAX are involved.

## Pull request notes

Describe the user-visible change, relevant MAX Bot API behavior, and how you tested it. Keep documentation in Russian when editing existing Russian-language documentation.
