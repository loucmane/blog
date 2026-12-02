---
classification: internal
bead: blog-rslv
---

# minimatch 11.0.10 override worklog

## 2026-12-02 — why and route

- Since 2026-12-02, CI's dependency policy (`node scripts/ci/check-dependency-security.mjs`) fails on every PR because of three npm advisories against minimatch. All three are patched in `>=11.0.8`:
  - 1251016, high: `>=11.0.0 <=11.0.6`;
  - 1251034, moderate: `>=7.4.0 <=11.0.7`;
  - 1251035, moderate: `>=11.0.3 <=11.0.7`.
- It was found on PR #173.
- The only copy in the tree is minimatch 11.0.3. It comes from our own override `minimatch@>=10.0.0 <11.0.1 -> 11.0.3` (blog-v2yp, e071758, PR #146). In the lockfile it has four dependents, all dev tooling:
  - `eslint@10.6.0(jiti@2.7.0)`
  - `@eslint/config-array@0.23.5`
  - `@typescript-eslint/typescript-estree@8.63.0(typescript@6.0.3)`
  - `eslint-plugin-jsx-a11y-x@0.2.0(eslint@10.6.0(jiti@2.7.0))`
- The fix follows the blog-wujg template (cross-spawn, 4e71554, PR #174). It retargets the existing override instead of adding one. `pnpm-workspace.yaml` and the `config/runtime.json` override map change together, then the lockfile is regenerated and `lockfileSha256` / `workspaceFileSha256` are updated.
- Lane: Claude implementation worker on branch `codex/blog-rslv-raise-the-minimatch-10-x-11-0-x-override-to-11-0-10-for-npm-`, base main `4e71554`. The brief gives me steps 1, 2 and 5. Steps 3 (lockfile and digests) and 4 (checks and host gates) belong to the coordinator on the host, because this sandbox has no npm registry. Nothing is committed or pushed.

## 2026-12-02 — change (done, uncommitted)

- `pnpm-workspace.yaml` `overrides:` changes `'minimatch@>=10.0.0 <11.0.1': 11.0.3` to `'minimatch@>=10.0.0 <11.0.8': 11.0.10`, on the same line.
- `config/runtime.json` `securityOverrides` changes `"minimatch@>=10.0.0 <11.0.1": "11.0.3"` to `"minimatch@>=10.0.0 <11.0.8": "11.0.10"`. The line keeps its position and style.
- As the brief says, the 3.x, 5.x and 9.x minimatch entries are unchanged in both maps. No other dependency, override or manifest changed.
- The new selector still matches all four dependents. Their installed manifests (`node_modules/.pnpm/*/package.json`) request these ranges, all inside both the old `>=10.0.0 <11.0.1` and the new `>=10.0.0 <11.0.8`:
  - `eslint` and `@eslint/config-array`: `^10.2.4`
  - `@typescript-eslint/typescript-estree`: `^10.2.2`
  - `eslint-plugin-jsx-a11y-x`: `^10.2.5`
- Some other manifests name minimatch: jsdom (`^10.2.5`), dom-accessibility-api (`^6.0.0`, `^9.0.0`), micromatch (`^5.0.1`) and `@asamuzakjp/css-color` (`^3.1.5`). None of these are lockfile dependency edges, so they are not installed copies; the lockfile lists only the four above.
- `pnpm-lock.yaml`, `lockfileSha256` and `workspaceFileSha256` are **unchanged**, because they are step 3 (coordinator):
  - `lockfileSha256` `3779bfe66cf267b47628f44a4656ca828379dc881cfd52385fd0e62d88ec4004` still matches the unchanged `pnpm-lock.yaml`.
  - `workspaceFileSha256` `d56a72eb830aa45b412d29bdb780f878ab6a899e627b457bba139114b4560b5f` is now stale.
  - In the sandbox, `sha256sum` of the edited `pnpm-workspace.yaml` is `6c986f72040aa4b6885bc7e52265b0a9f2fb0cc6aa06ee3494271d770efda0e3`. Use it only as a cross-check, and recompute after the host install in case pnpm rewrites the file.
- No test pins this override. Outside the lockfile, `git grep` for `minimatch@` and `<11.0.1` finds only the two edited files, so no test change is needed outside the write set.

## 2026-12-02 — check results (sandbox, before lockfile regeneration)

- `node scripts/ci/check-runtime-contract.mjs` (Node 22.17.0, without `--verify-active`, so the script only reads files) failed with exactly two errors. Both are expected until step 3:
  - `pnpm-workspace.yaml bytes must match the canonical zero-drift digest`
  - `pnpm-lock.yaml security overrides must exactly match the canonical contract`
- It did not report `pnpm-workspace.yaml security overrides must exactly match the canonical contract`. So the workspace override and the `config/runtime.json` map agree exactly.
- `node scripts/ci/check-dependency-security.mjs` was not run. It needs `pnpm audit` against the npm registry, which this sandbox cannot reach, and it is the coordinator's step 4.
- `pnpm why minimatch -r` was not run, because it needs the regenerated lockfile and install from step 3. The `pnpm why` result, both final check results and the list of other lockfile changes are therefore still to be recorded, below.

## Remaining work (coordinator, on the host)

1. Under Node 24.18.0, run `corepack pnpm install --lockfile-only`, then `corepack pnpm install --frozen-lockfile`. `corepack pnpm why minimatch -r` should list only `minimatch@11.0.10`, under the four dependents above.
2. In the lockfile, check that `overrides:` now has `minimatch@>=10.0.0 <11.0.8: 11.0.10`, and that `minimatch@11.0.3` is gone from `packages:` and `snapshots:`.
   - Note whether 11.0.10's own dependencies differ from 11.0.3's (`@isaacs/nonrecursive-glob-match` 1.0.3, `brace-expansion` 5.0.12).
   - List any other package the lockfile adds, drops or changes.
   - The brief says to stop if the override cannot resolve or another advisory appears.
3. Run `sha256sum pnpm-lock.yaml pnpm-workspace.yaml` and write both values into `config/runtime.json` (`lockfileSha256`, `workspaceFileSha256`).
4. Re-run both checks and the host gates. `check-dependency-security.mjs` must report `status: passed` and `check-runtime-contract.mjs` must pass. Record the `pnpm why` result, both check results and any other lockfile changes in this worklog.

## Observation (no change made)

- As the bead describes advisory 1251034 (`>=7.4.0 <=11.0.7`), its range also covers 9.0.7, the target of the dormant `minimatch@>=9.0.0 <9.0.7` override.
- No installed copy matches that selector today, so the audit is unaffected, and the brief says to leave the 9.x entry as it is.
- If a future dependency pulls in minimatch 9.x, that override would pin it to 9.0.7 and the audit would flag it. Retargeting it would be a separate change.

## Sandbox notes

- The brief's `TMPDIR=/work/blog-rslv/tmp` could not be created: `mkdir` failed with `Read-only file system` on `/work`. No step in this lane needed a temporary directory.
- The untracked dotfiles at the worktree root are `/dev/null` character-device mount points (`crw-rw-rw- 1, 3`) created by the sandbox: `.bashrc`, `.bash_profile`, `.gitconfig`, `.gitmodules`, `.idea`, `.mcp.json`, `.profile`, `.ripgreprc`, `.vscode`, `.zprofile` and `.zshrc`. So are the untracked `.claude/*` entries. They are not lane changes and must not be committed.

## 2026-12-02 — coordinator host steps

The worker made both override edits (steps 1 and 2) and finished as done. The coordinator parked the bead, ended the session and ran steps 3 and 4 on the host under Node 24.18.0:

- **Lockfile:** `corepack pnpm install --lockfile-only`, then `--frozen-lockfile`.
  - The diff in `pnpm-lock.yaml` updates the override and replaces `minimatch@11.0.3` with `11.0.10`.
  - minimatch's own dependency `@isaacs/nonrecursive-glob-match` moves from `1.0.3` to `1.1.0`, the version that 11.0.10 requires.
  - Nothing else changed. `corepack pnpm why minimatch -r` lists only `minimatch@11.0.10`.
- **Digests in `config/runtime.json`:** `lockfileSha256` is `d78362e1…f55b` and `workspaceFileSha256` is `6c986f72…a0e3`, the `sha256sum` of the two files.
- **Checks:** `check-dependency-security.mjs` passed (0 advisories) and `check-runtime-contract.mjs` passed.
- **Host gates:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,100; `pnpm test:content:integration` passed 117/117.
