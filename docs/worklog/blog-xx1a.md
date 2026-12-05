---
classification: internal
bead: blog-xx1a
---

# Recovery health: future-dated runs worklog

## 2026-12-05 — Scope

- Claimed `blog-xx1a` in `/home/loucmane/dev/blog-worktrees/blog-xx1a` on `codex/blog-xx1a-recovery-health-a-future-dated-successful-run-must-not-hide-` at `dd4fa16` (main). The tree was clean apart from the untracked sandbox dotfiles that were there at claim time; they were left alone.
- **The defect.** The Codex audit `blog-y3vg` (`~/scratch/blog-y3vg/review.md`) found two problems:
  - The store chose each kind's latest run by the caller-supplied `finished_at`.
  - `runAgeMs` set a negative age to 0.
  - Together they hide failures. A backup host whose clock read 2027-01-01 records successful runs. Once its clock is corrected, its later failed backups and drills are never chosen. The checks stayed `up` with `ageMs` 0, the overall status stayed `ok`, and the owner job view agreed.
- Every edit is inside the admitted write set. Migration 0011, `runtime.ts` and `recovery-status.tsx` are unchanged. No commit, push or PR was made.

## What changed and why

### 1. The latest run is the one recorded last

- **Store.** In `packages/web/src/server/database/postgres-operation-runs.ts:62-67`, both branches of the read now use `ORDER BY id DESC LIMIT 1`. Before, they ordered by `finished_at DESC, id DESC`.
  - `operation_runs.id` is `bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY` (`0011_operation_runs.sql:6`). PostgreSQL assigns it from a sequence when the row is inserted. The store's insert names no `id`, and `GENERATED ALWAYS` refuses a caller-supplied one unless the statement says `OVERRIDING SYSTEM VALUE`.
  - The primary key's index serves that order. No migration was needed.
- **Why recording order can be trusted.** Each run is recorded once, right after it finishes:
  - `backup.mjs` records through `backupRun`.
  - `restore-drill.mjs` records through `recordOperationRun`.
  - Nothing records an older run later. A run that could not be recorded exits `3` and is never recorded.
  - So with honest clocks, recording order is finish order. A clock that is wrong can no longer reorder runs. A host whose clock lags makes its run look older, which can only make it stale sooner.
- **In-memory store.** In `operation-runs.ts:194-203`, `InMemoryOperationRunStore.latest` returns the last recorded run of each kind. The finish-time helper `isLater` is removed.
- **Comments updated:**
  - the `latestRuns` comment (`postgres-operation-runs.ts:57-61`), which no longer names `operation_runs_latest_idx`;
  - `PostgresOperationRunStore.latest` (`:220-225`);
  - `LatestOperationRuns` (`operation-runs.ts:74-81`) and the port's `latest` (`:84-90`);
  - `runAgeFrom` (`:232-240`), which now says the latest run goes by recording order, never by its times.
- **The old index.** `operation_runs_latest_idx` on `(kind, finished_at DESC, id DESC)` (`0011_operation_runs.sql:32`) no longer serves this read. Migration 0011 is merged, applied and checksummed, and `migrations.test.ts:397` pins the index, so I left it. See the follow-ups.

### 2. A run dated in the future degrades its check

- **Allowance.** `clockSkewAllowanceMs = 5 * 60_000` (`operation-runs.ts:217-222`). Hosts that keep time differ by seconds, so five minutes covers modest drift. Anything more ahead is a clock problem.
- **What the rule compares.** As the brief asks, it compares the time the run's age counts from: a backup's start, a drill's finish. Take a backup that started in time but whose finish is dated ahead. It is aged from its start, which is a safe upper bound on its snapshot's age, and it reports normally. Recording order means its future finish hides nothing any more. A unit test pins this choice.
- **Age.** `runAgeMs` (`operation-runs.ts:242-251`) returns `null` when that time is more than the allowance later than `now`. It never sets such a run's age to 0. A run dated ahead by the allowance or less is still 0 old, as before.
  - `runtime.ts`'s probe already leaves out a null age, so `/api/health` reports no `ageMs` for such a run. `runtime.ts` is unchanged.
  - The owner view's `ageMs` is `null` for such a run.
- **Finding.** `ageFinding` (`operation-runs.ts:253-265`) returns `clock_ahead` when the age is unknown, and otherwise `stale` or nothing. `backupFinding` (`:276-287`) and `restoreDrillFinding` (`:289-304`) use it.
- **Precedence:**
  1. `never_run`.
  2. A failed run: `last_run_failed`, or `targets_missed` for `rpo_exceeded` and `rto_exceeded`.
  3. A passed drill whose measurements miss today's targets: `targets_missed`.
  4. `clock_ahead`.
  5. `stale`.

  A run's outcome and measurements do not depend on the wall clock, and a failure must never be hidden. So `clock_ahead` replaces only the time-based finding, `stale`, which cannot be worked out for such a run. A failed run dated ahead reports `last_run_failed` without `ageMs`.
- **Why a new finding, not a reused one.** No existing finding fits honestly:
  - `stale` says a run is older than allowed. Its next step asks for the schedule to be checked and a newer backup taken, which leaves the clock as it is.
  - `last_run_failed` would claim the run failed.
  - `needs_attention` is the job queue's.
  - `invalid_clock` is a drill failure code, not a health finding. The drill records it when its own timings are inconsistent (`restore-drill-contract.ts:219`), and the health check already reports it as `last_run_failed`. Reusing the name would give one word two meanings.

  So I added `clock_ahead`:
  - to `HealthReason` (`health.ts:32-43`) and `HealthFinding` (`health.ts:44-59`), with their doc comments;
  - to the `degraded` status doc (`health.ts:18-23`) and both `ageMs` docs (`health.ts:63-66`, `:72-77`);
  - to `RecoveryFinding` (`operation-runs.ts:224-228`). `BackupFinding` picks it up from there.
- **Health check.** A `clock_ahead` run makes its check `degraded` with reason `clock_ahead` and no `ageMs`. The site is degraded, never down.
- **Owner job view.** In `jobs.ts`:
  - The backup next step (`:455`) and the drill next step (`:464`) ask the maintainer to check the clock of the machine that runs the backups or the drill, then run a new one.
  - The summaries (`:484-486`, `:503-505`) say the run worked, give the time its record carries, say that time is later than now, and say the site cannot tell how old it is.
  - The `ageMs` doc is at `:381-386`.
- **No other file needed a change.** `recovery-status.tsx` branches only on `finding === null` and renders `summary` and `nextStep`. A `git grep` found no other file that switches over the finding names: no UI, contract, route or PRD file.

### 3. Tests

- **`operation-runs.test.ts`:**
  - `:283`: the in-memory store returns the run recorded last, even one dated earlier, and a refused run changes nothing. This replaces the finish-time test.
  - `:300`: the review's scenario in memory. A backup and a drill dated 2027-01-01 that worked are `clock_ahead` with no age. A failed backup and drill recorded after them are the latest, report `last_run_failed`, and have their true ages.
  - `:374-375`: the read orders each branch by `id DESC` and orders by neither time.
  - `:638`: the allowance.
    - At exactly five minutes ahead, the age is 0 and there is no finding.
    - One millisecond more, and a year more, give `clock_ahead` with a null age, for both kinds.
    - A failure or a missed target dated ahead keeps its own finding, and a failure dated ahead has no age.
    - A backup that started in time but finished ahead is aged from its start.
- **`health.test.ts`:**
  - `:249`: a `clock_ahead` probe degrades only its check, never the site.
  - `:272`: the review's scenario through the real `healthProbesFor` and `checkHealth`, over an in-memory store.
    - The runs dated 2027 give `clock_ahead` on both checks, no `ageMs`, and an overall `degraded`.
    - The failures recorded after them give `last_run_failed` with `ageMs` of 2 h and 1 h.
    - Runs dated ahead by exactly the allowance are `up` with `ageMs` 0, and the overall status is `ok`.
- **`jobs.test.ts`:**
  - `:620`: the existing "one next step each" test now includes `clock_ahead` for both kinds. All eight next steps are distinct, start with "Ask your maintainer to" and point to the runbook.
  - `:712`: the owner view of a run dated a day ahead: its finding, null age, summary and next step. At exactly the allowance, a run is fine with age 0. A failure dated ahead is still `last_run_failed`, with no age.
- **Integration, `operation-runs.integration.test.ts:347`, over PostgreSQL:**
  - The store records a backup and a drill dated 2027-01-01 that worked. They are the latest, and the checks report `clock_ahead` without `ageMs`.
  - The store then records a failed backup and drill dated now. They finished earlier, but they are the latest, and the checks report `last_run_failed` with ages of 2 h and 1 h.
- **Existing integration tests.** I re-read them under recording order, and their assertions still hold:
  - "keeps only runs that follow the table rules" records `older`, `failed`, `drill` and then `sameFinishLater`. Its direct-SQL drill row is inserted last.
  - In "reads a latest row … as unreadable", the unreadable row is inserted last.
  - "reports fresh, stale, failed and never-run" records its runs in time order.

### 4. Docs

`docs/deployment/backup-restore.md`, Health Reporting and Failure Handling:

- `:372-386`: the latest run is the one recorded last, by `operation_runs.id`, not by its times. `ageMs` is left out, never reported as 0, for a run dated more than five minutes ahead (`clockSkewAllowanceMs`). A run dated ahead by five minutes or less counts as just recorded.
- `:405-412`: `up` needs the run's time to be at most five minutes ahead. The constant is named, and the precedence is stated: a failure or a missed target is reported as such; only a run that worked reports `clock_ahead`.
- `:423`: a new table row, either check, `clock_ahead`, with its meaning and the operator action. Compare the clock of the host that ran the command with the site's clock and correct the wrong one, then run a new backup or drill. The run recorded after the correction becomes the latest.
- `:440-441`: the owner view says when a run is dated ahead.
- `:455-459`: the Failure Handling bullets name `clock_ahead`.

This file is outside the `format:check` globs and was not Prettier-formatted before this change. I edited it by hand in its existing style.

## Check results (worker, Node 24.18.0 by absolute path, eight workers)

| Check | Result |
| --- | --- |
| Baseline before any edit: Vitest on `operation-runs.test.ts`, `health.test.ts`, `jobs.test.ts`, `runtime.test.ts`, the health `route.test.ts` and the jobs `page.test.tsx` | 6 files, 72 tests passed. |
| After the change: the same six files plus `migrations.test.ts` (`node node_modules/vitest/vitest.mjs run --maxWorkers=8 …`) | 7 files, 90 tests passed, 4 of them new. None failed or skipped. |
| `next typegen packages/web`, then `tsc --noEmit --project packages/web/tsconfig.json`, then `tsc --noEmit --project tsconfig.test.json` | Passed. The test project includes the integration test. |
| ESLint, `--max-warnings 0`, on the eight touched TypeScript files | Passed. |
| `prettier --check` on the eight touched TypeScript files | Passed. |
| `git diff --check` | Passed. |
| Mutation: `runAgeMs` set back to `Math.max(0, age)` | 5 tests failed. The health test showed the review's symptom: both checks `up` with `ageMs` 0, overall `ok`. Reverted. |
| Mutation: the in-memory store set back to finish-time order | 3 tests failed: the failures stayed hidden behind the runs dated 2027. Reverted. |

No full suite was run, as the brief asks.

**Left for the host (no Docker here):** `pnpm test:content:integration`, which covers the new case at `operation-runs.integration.test.ts:347` and the existing cases above. Recording order there comes from PostgreSQL's identity sequence, which the unit tests can only check as SQL text (`operation-runs.test.ts:374-375`).

## Follow-ups and proposals

- **Possible later cleanup.** `operation_runs_latest_idx` on `(kind, finished_at DESC, id DESC)` no longer serves the latest-run read.
  - A later migration could drop it, or replace it with `(kind, id DESC)`. With the primary key alone, the drill branch walks back through backup rows until it finds the last drill.
  - At one or two backups a day and a monthly drill, that is a few dozen rows inside a 1-second statement limit, so it is not needed now.
  - I did not touch 0011.
- **Allowance size.** Five minutes is a judgement call. If the backup host and the site run on hosts without time sync, a larger allowance trades earlier clock detection for fewer false `clock_ahead` reports. The constant is the one place to change.

## 2026-12-05 — coordinator review and host verification

- **Diff review:**
  - the latest run of each kind is now the one recorded last (`ORDER BY id DESC`, and insertion order in the in-memory store);
  - a run dated more than `clockSkewAllowanceMs` (5 minutes) ahead gets the `clock_ahead` finding with no age, instead of age 0;
  - the owner job view gives plain-language next steps for both kinds;
  - the docs describe the order and the new finding.

  No migration. The `operation_runs_latest_idx` index may go unused; that is a possible later cleanup.
- **Host gates, Node 24.18.0:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,104; `pnpm test:content:integration` passed 118/118, including the new clock-correction case. Browser suites were not run, because HQ's timing window is open; CI runs the build.

## 2026-12-05 — review round 1 fix (coordinator)

The Codex review of `0281afd` (blog-iu99) said HOLD. A backup recorded as started an hour ago and finished an hour ahead reported `up` with an age of one hour, because the skew check read only the start, which is where a backup's age counts from. A finish ahead of the site's clock shows the clock ran ahead, so the start cannot be trusted either.

- **The change:**
  - `runAgeMs` now returns no age (`clock_ahead`) when the run's finish, the latest time a run carries since it never finishes before it starts, is more than `clockSkewAllowanceMs` ahead. A backup with credible times is still aged from its start. A failure and a missed target still take precedence.
  - The owner copy for a backup names the finish time.
  - The docs say a run is `clock_ahead` when it finished more than five minutes ahead.
- **Tests:**
  - the review's case (start an hour ago, finish an hour ahead) is `clock_ahead`;
  - a finish just within the allowance is still aged from the start;
  - a failed run with a future finish stays `last_run_failed`;
  - `backupAhead` and the health test's allowance case now place the finish at the offset.
- **Checks:** `operation-runs.test.ts`, `jobs.test.ts`, `health.test.ts` and `runtime.test.ts` passed 64 on one worker; eslint and tsc are clean. The full host gates wait for HQ's END (host hold).
