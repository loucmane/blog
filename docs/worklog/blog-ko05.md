---
classification: internal
bead: blog-ko05
---

# Vite and semver dependency hotfix

## 2026-12-17 — Worker changes

The coordinator reported three npm advisories blocking dependency policy on PRs 186 and 187.
The lane started at `19299bb49f41fdcf1a53c164cc1f8e149a4e783e`. The changes are uncommitted.

- `package.json:56` raises the root Vite devDependency from 8.1.6 to 8.1.7 for advisory 1253288.
- `pnpm-workspace.yaml:65-66` and `config/runtime.json:84-85` pin semver `>=6.0.0 <6.3.2` to 6.3.2 for 1253089 and `>=7.0.0 <7.8.6` to 7.8.6 for 1253088. Each override stays within its major version. No other dependency or audit exception changed.

The original lockfile resolves semver 6.3.1 for Babel core and helper-compilation-targets
(`pnpm-lock.yaml:3233,3251`) and 7.8.5 for typescript-estree, make-dir and sharp
(`pnpm-lock.yaml:4410,5125,5448`). The installed manifests allow the proposed patches.
No test or script pins Vite 8.1.6. Other tracked mentions outside the manifest and lockfile
describe an earlier patch in `docs/agent-skills/`.

## Offline verification

These checks ran from the worktree root with Node 24.18.0 and the existing installation
(`node_modules/vite/package.json:3` still reports 8.1.6).

- Both TypeScript checks passed with `tsc --project packages/web/tsconfig.json --noEmit --incremental false` and `tsc --project tsconfig.test.json --noEmit`. The latter includes `tests/e2e`.
- The root lint script's ESLint targets passed with `--max-warnings 0`. ESLint covers JS and TS here. Prettier checked the changed JSON, YAML and Markdown files.
- Node assertions confirmed the Vite pin, both exact semver selectors and targets, an empty exceptions list and identical ordered entries in the parsed workspace and runtime override maps.
- `node --test --test-isolation=none --test-concurrency=1 tests/ci/security-hotfix.test.mjs` passed 19 of 19 with no skips. The audit inputs are fixtures.
- `git diff --check` passed. The worker left the lockfile and all digests untouched.

## Coordinator handoff

The sandbox has no registry access. Installation, the live audit, runtime verification, full suites and Playwright remain host work.

4. Regenerate `pnpm-lock.yaml` and verify a frozen install. Confirm Vite 8.1.7 and semver 6.3.2 and 7.8.6 replace all affected copies without unrelated changes. Refresh `dependencyDeclarationsSha256`, `packageManifestSemanticsSha256`, `lockfileSha256` and `workspaceFileSha256` in `config/runtime.json:296-299`. Both manifest digests include root devDependencies (`scripts/ci/check-runtime-contract.mjs:175-215`). The scripts are unchanged.
5. Run `node scripts/ci/check-dependency-security.mjs` and confirm zero advisories. Run `node scripts/ci/check-runtime-contract.mjs --verify-active`, `node tests/ci/runtime-contract.test.mjs` and the host gates against the new install. Append results here.

Because sharp consumes semver 7, watch these Playwright assertions in `tests/e2e/reader.spec.ts` on the host.

- Lines 161–173 require the cabin image to decode at positive width and its AVIF request to return 200, `image/avif`, `public, no-cache` and a versioned ETag.
- Lines 288–312 require a 200 WebP variant with a versioned ETag and 304 on revalidation. Undecodable and animated variants must redirect to their originals with 307 and `no-store`, preserving the animated WebP bytes.
