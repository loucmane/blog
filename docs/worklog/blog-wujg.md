---
classification: internal
bead: blog-wujg
---

# cross-spawn 7.1.2 override worklog

## 2026-12-01 — why and route

- Since 2026-12-01, CI's dependency policy (`node scripts/ci/check-dependency-security.mjs`) fails on every PR because of npm advisory 1250823: cross-spawn `>=7.0.0 <7.1.0`, critical, patched in `>=7.1.0`. It was found on PR #173 (blog-0046.13).
- The only copy in the tree is cross-spawn 7.0.6, a dependency of eslint 10.6.0 (dev tooling). In the lockfile it is the `cross-spawn: 7.0.6` edge in the eslint snapshot, next to `@humanwhocodes/retry`, `@types/estree` and `ajv`.
- The fix follows blog-v2yp (minimatch, e071758, PR #146): one override in `pnpm-workspace.yaml`, the same entry in the `config/runtime.json` override map, a regenerated `pnpm-lock.yaml`, and new `lockfileSha256` / `workspaceFileSha256`.
- Lane: Claude implementation worker, branch `codex/blog-wujg-override-cross-spawn-7-0-x-to-7-1-2-for-npm-advisory-1250823`, base main `af1027c`. Nothing is committed or pushed.

## 2026-12-01 — change (done, uncommitted)

- `pnpm-workspace.yaml` `overrides:` adds `'cross-spawn@>=7.0.0 <7.1.0': 7.1.2`, in the same quoted range-selector style as the minimatch entries.
- `config/runtime.json` `securityOverrides` adds `"cross-spawn@>=7.0.0 <7.1.0": "7.1.2"`.
- Placement: the entry sits between `browserslist` and `flatted` in both maps. The brief says "next to the minimatch entries" for the workspace file and "keeping its order" for runtime.json. Both maps are alphabetical and mirror each other line for line, so I kept them alphabetical and identical rather than putting `cross-spawn` after `minimatch`. `check-runtime-contract.mjs` sorts keys before comparing (`stableObject`), so placement is cosmetic. Move both lines if you want them beside minimatch.
- `lockfileSha256` and `workspaceFileSha256` are **unchanged**, as the brief says to do when they cannot be computed, because the lockfile was not regenerated (see below). Current state:
  - `lockfileSha256` `ab886d6c921f6aa894168bd546cf4999f2e27e8498fd8c61f54f348f95134a99` still matches the unchanged `pnpm-lock.yaml`.
  - `workspaceFileSha256` `6206c4b5f97218f493f4a7af212eb887da858dd039db6b6cdcbcc935afed7ec2` is now stale.
  - `sha256sum` of the edited `pnpm-workspace.yaml` in the sandbox is `d56a72eb830aa45b412d29bdb780f878ab6a899e627b457bba139114b4560b5f`. Use it only as a cross-check, and recompute after the host install in case pnpm rewrites the file.
- `tests/ci/security-hotfix.test.mjs` and `tests/ci/runtime-contract.test.mjs` do not pin the override list, so the new entry needs no test change outside the write set.

## 2026-12-01 — blocked: lockfile regeneration

- Step 3 did not run. The managed permission allowlist (don't-ask mode) refused the brief's own command, `PATH=/home/loucmane/.local/share/fnm/node-versions/v24.18.0/installation/bin:$PATH corepack pnpm install --lockfile-only`. It had also refused `PATH=<node24 bin>:/usr/bin:/bin corepack --version`.
- I did not try any equivalent route: no absolute-path Node 24, no system `pnpm` shim under the default Node 22.17.0, no `--offline` install.
- If the command had been allowed, the sandbox would still have blocked it:
  - the network proxy denies `registry.npmjs.org:443` ("user denied");
  - the pnpm store (`/home/loucmane/.local/share/pnpm/store/v11`, from `node_modules/.modules.yaml`) is outside the sandbox write allowlist.
- As a result:
  - `pnpm-lock.yaml` is unchanged.
  - `pnpm install --frozen-lockfile` and `pnpm why cross-spawn -r` were not run, so there is no `pnpm why` result.
  - It is not confirmed that `cross-spawn@7.1.2` resolves.
  - There is no list of other lockfile changes yet.

## 2026-12-01 — check results (sandbox, before lockfile regeneration)

| Check                                        | Result                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node scripts/ci/check-runtime-contract.mjs` | failed with exactly two errors, both expected until the host step: `pnpm-workspace.yaml bytes must match the canonical zero-drift digest` and `pnpm-lock.yaml security overrides must exactly match the canonical contract` |
| `node scripts/ci/check-dependency-security.mjs` | could not run: `pnpm audit` was denied `registry.npmjs.org:443` by the sandbox proxy, so the script threw `pnpm audit payload is missing metadata.vulnerabilities`; no `ci-artifacts/` file was written |

- The runtime check did not report `pnpm-workspace.yaml security overrides must exactly match the canonical contract`, so the workspace override and the runtime.json map agree exactly.

## Remaining work (coordinator, on the host)

1. Under Node 24.18.0 run `corepack pnpm install --lockfile-only`, then `corepack pnpm install --frozen-lockfile`. `corepack pnpm why cross-spawn -r` should list only 7.1.2.
2. Check that the lockfile's `overrides:` gained `cross-spawn@>=7.0.0 <7.1.0: 7.1.2`, and that the eslint 10.6.0 snapshot now points at cross-spawn 7.1.2. List any other package the lockfile drops or changes. If the override cannot resolve, or another advisory appears, the brief says to stop.
3. Run `sha256sum pnpm-lock.yaml pnpm-workspace.yaml` and write both values into `config/runtime.json` (`lockfileSha256`, `workspaceFileSha256`).
4. Re-run both checks. The dependency check must report `status: passed` and the runtime contract must pass.

## Sandbox notes

- The brief's `TMPDIR=/work/blog-wujg/tmp` could not be created because `/work` is a read-only filesystem in this sandbox. The sandbox `TMPDIR` (`/tmp/claude-1000`) was used instead.
- The untracked dotfiles at the worktree root (`.bashrc`, `.bash_profile`, `.gitconfig`, `.gitmodules`, `.idea`, `.mcp.json`, `.profile`, `.ripgreprc`, `.vscode`, `.zprofile`, `.zshrc`) are `/dev/null` character-device mount points created by the sandbox, as are the untracked `.claude/*` entries. They are not lane changes and must not be committed.

## 2026-12-01 — coordinator completion on the host

The worker made both override edits and stopped BLOCKED: its sandbox denies the npm registry and pnpm store writes. The coordinator parked the bead, ended the session and finished on the host under Node 24.18.0:

- **Lockfile:** `corepack pnpm install --lockfile-only`, then `--frozen-lockfile`. The diff in `pnpm-lock.yaml` adds the override and replaces `cross-spawn@7.0.6` with `7.1.2` (integrity `sha512-8BPK2r…`); nothing else changed. `corepack pnpm why cross-spawn -r` lists only `cross-spawn@7.1.2`, under `eslint@10.6.0`.
- **Digests in `config/runtime.json`:** `lockfileSha256` is `3779bfe6…4004` and `workspaceFileSha256` is `d56a72eb…0b5f`, the `sha256sum` of the two files.
- **Checks:** `check-dependency-security.mjs` passed (0 advisories) and `check-runtime-contract.mjs` passed.
- **Host gates:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,100; `pnpm test:content:integration` passed 117/117.
