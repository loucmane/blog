---
classification: internal
bead: blog-6zrs
---

# Operation runs: follow-ups from the blog-xx1a reviews worklog

## 2026-12-06 — Scope

- Claimed `blog-6zrs` in `/home/loucmane/dev/blog-worktrees/blog-6zrs` on `codex/blog-6zrs-operation-runs-follow-ups-from-the-blog-xx1a-reviews` at `c17ebda` (main). The tree was clean apart from the untracked sandbox dotfiles (`.bashrc`, `.zshrc`, …) that were there at claim time; they were left alone.
- Sources: the non-blocking follow-ups in reviews `blog-iu99` (`~/scratch/blog-xx1a/review-r1.md`) and `blog-1fvi` (`review-r2.md`) of `blog-xx1a`, and item 2 of `blog-4buh` (the runs-store release-listener guard), which moved into this lane.
- Every edit is inside the admitted write set. Migration 0011 is unchanged (applied migrations are checksummed, `migrations.ts:77-84`). No migration was added, recorders are not serialized, and no commit, push or PR was made.
- `postgres-operation-runs.test.ts` was not created. The store's unit tests, and the stand-in pool helpers they share (`postgresPool`, `saturatedPool`), live in `operations/operation-runs.test.ts`, so the regression test went next to its siblings there.

## What changed and why

### 1. Stale comments: the skew check reads the finish

`runAgeMs` (`operation-runs.ts:252-256`) returns no age when `finishedAt` is more than `clockSkewAllowanceMs` ahead of `now`. Since round 1 of `blog-xx1a` it has read the finish, which is the latest time a run carries. Four comments still said it reads the time the age counts from, which for a backup is its start. Comments only; no behaviour changed.

- `operation-runs.ts:217-223`, `clockSkewAllowanceMs` (review `blog-1fvi`, `:218`): the allowance bounds how far ahead a run's finish may be while its age is still known. A run that finished further ahead has no known age, even when the time its age counts from is not ahead. Within the allowance, a run whose age counts from a time ahead of the clock is 0 old.
- `health.ts:44-52`, `HealthFinding` (review `blog-1fvi`, `:49`): `clock_ahead` means the run's finish is more than a few minutes later than the site's clock.
- Found in the same sweep:
  - `operation-runs.ts:258-261`, `ageFinding`, said its finding came from "the time a run's age counts from". It now says `clock_ahead` comes from the run having finished too far ahead (`runAgeMs`).
  - `health.ts:73-78`, `HealthCheckResult.ageMs`, said the age is absent "when that time", meaning the backup start, is too far ahead. It is absent when the run finished too far ahead.
- The same wording sits in two files outside the write set, so they are left as follow-ups below: `jobs.ts:382-384` and `docs/deployment/backup-restore.md:381-385`.

### 2. Recording order is the order the `id`s were taken, not commit order

- **Documentation:** `postgres-operation-runs.ts:62-74`, after the existing `latestRuns` comment (`:57-61`).
  - **What latest means.** Recorded last is the highest `id` among the rows the read can see. An INSERT takes its identity value when it runs, not when it commits, and one that rolls back leaves that value unused.
  - **The overlap case.** A run that took a lower `id` but commits after a same-kind run with a higher `id` is never read as the latest. Before it commits the read cannot see it; after, its `id` is lower. So the latest run never goes back to a lower `id`.
  - **Why the health check can rely on it.** Each run is recorded by one INSERT that commits as it ends (`record` uses `pool.query`). `id` order and commit order can only differ when two INSERTs of the same kind overlap. Those two runs were recorded at the same moment, either is a fair latest run, and the next run recorded replaces it.
  - **Commit order.** Following it would mean serializing a kind's recorders before they take an `id`. Nothing needs that, so recorders are not serialized.
  - **The SQL-side note.** It goes in the TS documentation, as the brief asks: 0011's comment on `operation_runs_latest_idx` ("by when it finished") describes the read before `blog-xx1a`, and the migration text stays as it is because it is checksummed.
- **Test:** `operation-runs.integration.test.ts:400`, *"takes the run with the higher id as the latest, both before and after a run that took a lower id commits after it"*.
  - Two pool connections each record through the store's own `record`, inside an open transaction, using a write-only `PostgresOperationRunStore` over the connection (`:403-408`).
  - The first records a failed backup (lower `id`) and stays open. The second records a successful backup (higher `id`) and commits.
  - The read returns the success. The first then commits; the read still returns the success, and `SELECT outcome … ORDER BY id` gives `['failed', 'succeeded']`, which shows the lower `id` was the failure that committed last.
  - The `finally` rolls back whatever a failed expectation left open before releasing both connections.
  - **Not run here** (no PostgreSQL in this sandbox). It is for the host's `pnpm test:content:integration`.

### 3. Does the per-kind index go unused? Measurement steps for the coordinator

I could not reach PostgreSQL. This sandbox has no `psql` or `pg_isready`, and I did not use the host's Docker, because integration runs on the host and belongs to the coordinator. The worker allowlist refused both a presence check of `TASK42_DATABASE_URL` and a TCP probe of `127.0.0.1:25442`, and I did not work around either. As the brief says, the exact SQL and steps are below for the coordinator. **Nothing below is measured.** The expectations are reasoning about how the planner costs these paths, to be replaced by the real output.

**What is measured:**

- The read as the store sends it: `latestRuns`, `postgres-operation-runs.ts:75-80`, without its `SET LOCAL`, because EXPLAIN takes one statement.
- Its sparse branch alone.
- Three layouts of 50,000 dense rows (`backup`) and a sparse kind (`restore-drill`):
  - A: 20 drills, all older than every backup. This is the worst case for a backward primary-key scan.
  - B: 20 drills interleaved about every 2,500 backups, with the latest drill 1,251 rows back.
  - C: no drill at all.
- For each layout, four runs:
  1. The whole read, with 0011's indexes.
  2. The sparse branch, with 0011's indexes.
  3. The sparse branch without `operation_runs_latest_idx`: first the planner's own choice, then the backward primary-key scan forced with `enable_seqscan = off`.
  4. The sparse branch with a candidate `(kind, id)` index.
- Indexes are dropped or created only inside transactions that roll back, in a throwaway schema.

**Steps** (host, from the lane worktree; not while `pnpm test:content:integration` runs, because that runner brings the same Compose project down at its start and end):

```sh
cd /home/loucmane/dev/blog-worktrees/blog-6zrs
docker compose --file packages/web/tests/content/docker-compose.yml up --detach --wait postgres
# Save the SQL below as /home/loucmane/scratch/blog-6zrs/measure.sql, then:
{ printf '%s\n' 'CREATE SCHEMA measure_6zrs;' 'SET search_path = measure_6zrs;'
  cat packages/web/migrations/0011_operation_runs.sql /home/loucmane/scratch/blog-6zrs/measure.sql
  printf '%s\n' 'RESET search_path;' 'DROP SCHEMA measure_6zrs CASCADE;'
} | docker compose --file packages/web/tests/content/docker-compose.yml exec -T postgres \
    psql -X -v ON_ERROR_STOP=1 -U task42 -d magazine > /home/loucmane/scratch/blog-6zrs/measure.out 2>&1
docker compose --file packages/web/tests/content/docker-compose.yml down --volumes --remove-orphans
```

The real migration file is piped in, so the table and both indexes are exactly 0011's. The Compose service is `postgres:18.4-bookworm`. Inside the container, psql connects as `task42` over the local socket.

**`measure.sql`:**

```sql
-- blog-6zrs item 3: how the latest-run read finds a sparse kind's latest run. Piped after migration
-- 0011 into the throwaway schema measure_6zrs. Not a migration: the candidate index lives only in a
-- transaction that rolls back.
\pset pager off
SELECT version();
SHOW random_page_cost;
SHOW shared_buffers;

-- The read the store sends (latestRuns) without its SET LOCAL statement, and its sparse branch.
\set read '(SELECT kind, outcome, failure_reason, started_at, finished_at, rpo_ms, rto_ms FROM operation_runs WHERE kind = ''backup'' ORDER BY id DESC LIMIT 1) UNION ALL (SELECT kind, outcome, failure_reason, started_at, finished_at, rpo_ms, rto_ms FROM operation_runs WHERE kind = ''restore-drill'' ORDER BY id DESC LIMIT 1)'
\set sparse 'SELECT kind, outcome, failure_reason, started_at, finished_at, rpo_ms, rto_ms FROM operation_runs WHERE kind = ''restore-drill'' ORDER BY id DESC LIMIT 1'

-- Layout A: 20 drills, all recorded before 50,000 backups.
TRUNCATE operation_runs RESTART IDENTITY;
INSERT INTO operation_runs (kind, outcome, started_at, finished_at, rpo_ms, rto_ms)
SELECT kind, 'succeeded', at - interval '10 minutes', at,
       CASE WHEN kind = 'restore-drill' THEN 3600000 END,
       CASE WHEN kind = 'restore-drill' THEN 600000 END
FROM (SELECT n, CASE WHEN n <= 20 THEN 'restore-drill' ELSE 'backup' END AS kind,
             timestamptz '2020-01-01 00:00:00+00' + n * interval '1 hour' AS at
      FROM generate_series(1, 50020) AS n) AS seeded
ORDER BY n;
VACUUM (ANALYZE) operation_runs;
SELECT kind, count(*) AS runs, min(id), max(id) FROM operation_runs GROUP BY kind ORDER BY kind;
SELECT relname, pg_size_pretty(pg_relation_size(oid)) FROM pg_class
  WHERE relnamespace = 'measure_6zrs'::regnamespace ORDER BY relname;
-- A1: the whole read, twice; report the second (warm) run.
EXPLAIN (ANALYZE, BUFFERS) :read;
EXPLAIN (ANALYZE, BUFFERS) :read;
-- A2: the sparse branch with 0011's indexes.
EXPLAIN (ANALYZE, BUFFERS) :sparse;
-- A3: without operation_runs_latest_idx: the planner's choice, then the backward primary-key scan.
BEGIN;
DROP INDEX operation_runs_latest_idx;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
SET LOCAL enable_seqscan = off;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;
-- A4: with a candidate (kind, id) index.
BEGIN;
CREATE INDEX operation_runs_kind_id_idx ON operation_runs (kind, id);
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;

-- Layout B: one drill after about every 2,500 backups; 1,251 backups follow the latest drill.
TRUNCATE operation_runs RESTART IDENTITY;
INSERT INTO operation_runs (kind, outcome, started_at, finished_at, rpo_ms, rto_ms)
SELECT kind, 'succeeded', at - interval '10 minutes', at,
       CASE WHEN kind = 'restore-drill' THEN 3600000 END,
       CASE WHEN kind = 'restore-drill' THEN 600000 END
FROM (SELECT n, CASE WHEN n % 2501 = 1250 THEN 'restore-drill' ELSE 'backup' END AS kind,
             timestamptz '2020-01-01 00:00:00+00' + n * interval '1 hour' AS at
      FROM generate_series(1, 50020) AS n) AS seeded
ORDER BY n;
VACUUM (ANALYZE) operation_runs;
SELECT kind, count(*) AS runs, min(id), max(id) FROM operation_runs GROUP BY kind ORDER BY kind;
-- B1
EXPLAIN (ANALYZE, BUFFERS) :read;
EXPLAIN (ANALYZE, BUFFERS) :read;
-- B2
EXPLAIN (ANALYZE, BUFFERS) :sparse;
-- B3
BEGIN;
DROP INDEX operation_runs_latest_idx;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
SET LOCAL enable_seqscan = off;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;
-- B4
BEGIN;
CREATE INDEX operation_runs_kind_id_idx ON operation_runs (kind, id);
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;

-- Layout C: a kind never recorded: 50,000 backups and no drill.
TRUNCATE operation_runs RESTART IDENTITY;
INSERT INTO operation_runs (kind, outcome, started_at, finished_at)
SELECT 'backup', 'succeeded', at - interval '10 minutes', at
FROM (SELECT n, timestamptz '2020-01-01 00:00:00+00' + n * interval '1 hour' AS at
      FROM generate_series(1, 50000) AS n) AS seeded
ORDER BY n;
VACUUM (ANALYZE) operation_runs;
SELECT kind, count(*) AS runs, min(id), max(id) FROM operation_runs GROUP BY kind ORDER BY kind;
-- C1
EXPLAIN (ANALYZE, BUFFERS) :read;
EXPLAIN (ANALYZE, BUFFERS) :read;
-- C2
EXPLAIN (ANALYZE, BUFFERS) :sparse;
-- C3
BEGIN;
DROP INDEX operation_runs_latest_idx;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
SET LOCAL enable_seqscan = off;
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;
-- C4
BEGIN;
CREATE INDEX operation_runs_kind_id_idx ON operation_runs (kind, id);
EXPLAIN (ANALYZE, BUFFERS) :sparse;
ROLLBACK;
```

**What to record** for each of A1–C4: the plan nodes, with the index used and any Filter or Sort; `Buffers: shared hit/read`; `Planning Time`; and `Execution Time`, using the warm run where there are two. Also record the row counts and relation sizes.

**Expected, not measured:**

- **Backup branch.** `Limit → Index Scan Backward using operation_runs_pkey`, with Filter `kind = 'backup'`. It stops at the first row it reads, so a few buffers.
- **Drill branch, layouts A and C (A2, C2).** After ANALYZE the planner knows drills are rare (A) or absent (C), so it costs a `LIMIT 1` backward primary-key scan as a walk through most of the table. I expect it to read the drill rows instead through `operation_runs_latest_idx`'s leading `kind` column, as an Index Scan or Bitmap Heap Scan with Index Cond `kind = 'restore-drill'`, and then top-N sort them by `id`. That is a handful of buffers, well under 1 ms. If so, the index the review suspected was unused is what keeps the sparse read cheap, through its `kind` prefix rather than its `finished_at` order.
- **Drill branch, layout B (B2).** The two paths cost about the same here: the 20 drills through `operation_runs_latest_idx` plus a sort, or the backward primary-key scan, which walks back 1,251 rows. Either way it is tens of buffers.
- **Forced backward primary-key scan (A3, C3, second EXPLAIN).** It walks every row: 50,001 rows before the first drill in A, and all 50,000 rows without a match in C. That reads every page of the table and of the primary key: hundreds of buffers and a few milliseconds.
- **Candidate `(kind, id)` index (A4–C4).** `Index Scan Backward using operation_runs_kind_id_idx` with Index Cond `kind = 'restore-drill'`. It returns at most one row and reads about 3–4 buffers in every layout.

**Recommendation (provisional until the run): no change.**

- Even the forced worst case is a few milliseconds at 50,000 rows. The read's statement limit is 1,000 ms (`latestRunsStatementTimeoutMs`).
- 50,000 rows is far beyond this site's scale. With the 24-hour recovery point target, a daily backup and a monthly drill add under 400 rows a year. Even hourly backups take more than five years to reach 50,000.

**Decision rule once measured:**

- File a follow-up for a forward migration only if A2 or C2 shows the planner choosing the backward primary-key scan for the sparse kind and reading more than about 100 buffers or taking more than about 5 ms warm.
- If one is filed:
  - Use one forward migration that adds `(kind, id)` and drops `operation_runs_latest_idx` together.
  - Never drop `operation_runs_latest_idx` alone. If A2 and C2 show it in use, dropping it alone sends the sparse read down the full-table walk of A3 and C3.
  - `migrations.test.ts:397` pins the 0011 index text, and the new migration needs its own test.

### 4. Release-listener guard (blog-4buh item 2)

- **The window.** `requestConnection`'s success callback clears `checkout.requested` and then either hands the connection to the oldest waiter or, when none waits, calls `connection.release()`. pg-pool's `release()` emits `release` synchronously before it returns (`pg-pool@3.14.0` `_release`, `index.js:384-389`). So a listener can start a read in that window. The read finds no request pending and asks for its own connection. Then the callback saw a waiter and asked again: two `connect()` requests outstanding at once. The boolean `requested` flag was also cleared by whichever request settled first. The window is latent, since the app registers no release listener.
- **The fix.** `postgres-operation-runs.ts:119-121` now re-requests only while waiters remain and no request is pending: `if (checkout.waiters.length > 0 && !checkout.requested) requestConnection(pool, checkout)`. This is the shape `blog-tzxo` used in `postgres-content-repository.ts` (commit `44c36ff`, PR #180).
  - When the guard skips, a request is pending and it serves the waiters. When that request settles it hands over one connection and re-requests if more wait, or it fails every waiter. So no waiter is left without a request.
- **The test.** `operation-runs.test.ts:534`, *"keeps one connection request when a pool release listener starts a read as an unused connection goes back"*.
  - The stand-in pool is an `EventEmitter`. Its connection's `release()` emits `release` before it returns, as pg-pool's does, and it hands out a connection only when the test grants a request.
  - A read gives up while its request still waits. When that request is granted, the unused connection goes back, and a `release` listener starts another read inside `release()`.
  - The test records how many requests are outstanding at each `connect()` call, and asserts `[1, 1]`: at most one at any time. It also asserts that the second read resolves, that `connect` was called twice with none left outstanding, one statement ran, and both connections went back with plain `release()`.
- **It fails without the guard.** Run before the fix, it failed with `AssertionError: expected [ 1, 1, 2 ] to deeply equal [ 1, 1 ]` at `operation-runs.test.ts:574`, which is the third `connect()` made while the listener's request was still outstanding. With the guard it passes.

## Check results (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| The new regression test alone, before the guard (`node node_modules/vitest/vitest.mjs run --maxWorkers=2 …operation-runs.test.ts -t "release listener"`) | 1 failed: `expected [ 1, 1, 2 ] to deeply equal [ 1, 1 ]`. |
| The same, after the guard | Passed. |
| Vitest on `operation-runs.test.ts`, plus `runtime.test.ts` and `health.test.ts`, which exercise the touched sources (`--maxWorkers=2`) | 3 files, 53 tests passed, 1 of them new. None failed or skipped. |
| `tsc --noEmit --project tsconfig.test.json` (includes the integration test) | Passed. |
| `tsc --noEmit --project packages/web/tsconfig.json` | Passed. `next typegen` was not run because it writes generated files outside the write set. The host `pnpm typecheck` covers it. |
| ESLint `--max-warnings 0` on the five touched TypeScript files | Passed. |
| `prettier --check` on the five touched TypeScript files | Passed. |
| `git diff --check` | Passed. |

No full suite was run, as the brief asks.

**Left for the host:**

- `pnpm test:content:integration`, which runs the new two-connection case at `operation-runs.integration.test.ts:400`.
- The item 3 measurement above.
- The standard gates.

## Follow-ups

- **Same stale wording, outside the write set.**
  - `packages/web/src/server/observability/jobs.ts:382-384` (`OwnerRecoveryCheck.ageMs`) says the age is null when "that time" (the backup start or drill finish) is too far ahead.
  - `docs/deployment/backup-restore.md:381-385` says the age is unknown when "that time, a backup's start or a drill's finish" is more than five minutes ahead.
  - For a backup, both should name the finish, as the table row at `backup-restore.md:423` already does.
  - Each is a comment or doc-only fix.
- **Item 3 decision.** Once `measure.out` exists, record the plans and numbers here and apply the decision rule above. If the planner serves the sparse kind through `operation_runs_latest_idx`, the existing sentence "The primary key's index serves that order" (`postgres-operation-runs.ts:59-60`) could say that the primary key serves the dense kind and the 0011 index's `kind` prefix serves a sparse one.
- **Optional.** `docs/deployment/backup-restore.md:373-375` says the database numbers runs "in the order it stores them". It could add the nuance documented in the store: the order the `id`s were taken, which can differ from commit order only for overlapping INSERTs.

## 2026-12-06 — coordinator measurement and host checks

**Item 3, measured on the host** (Compose `postgres:18.4-bookworm`, the steps and `measure.sql` above verbatim; full output in `~/scratch/blog-6zrs/measure.out`). Each layout has 50,000 `backup` rows; the table is 3,744 kB. Warm runs:

| Layout | Sparse read with 0011 (A2/B2/C2) | Without `operation_runs_latest_idx`, planner's choice | Forced backward PK scan | Candidate `(kind, id)` |
| --- | --- | --- | --- | --- |
| A: 20 drills, all oldest | Index Scan `operation_runs_latest_idx` (Index Cond `kind`) + Sort, 4 buffers, 0.037 ms | Backward PK scan, 606 buffers, 3.18 ms | 606 buffers, 2.66 ms | Index Scan Backward, 3 buffers, 0.024 ms |
| B: interleaved | `operation_runs_latest_idx` + Sort, 23 buffers, 0.046 ms | Backward PK scan, 18 buffers, 0.078 ms | 18 buffers, 0.079 ms | 3 buffers, 0.037 ms |
| C: no drill | `operation_runs_latest_idx`, 0.017 ms | Seq Scan, 1.26 ms | 2.57 ms | 0.020 ms |

The backup branch is always `Index Scan Backward using operation_runs_pkey`, stopping at the first row, with 3 buffers. The whole read takes 0.03–0.13 ms in every layout.

**Result:** the worker's expectation holds. `operation_runs_latest_idx` is used, through its leading `kind` column, and it is what keeps the sparse read cheap. Dropping it alone costs up to 606 buffers and about 3 ms at 50,000 rows. A `(kind, id)` index would save only hundredths of a millisecond. By the decision rule: **no change, and no follow-up migration.**

**Host checks so far:** `operation-runs.integration.test.ts` 7/7 on PostgreSQL 18, including the two-connection id-order case. The full gates follow after the HQ host hold.

## 2026-12-06 — Fix round 1 (review `blog-zmho`: HOLD on the two-connection test)

- Claimed `blog-6zrs` in the same worktree. `pwd` and HEAD (`21c1bc0`) matched the brief. The untracked sandbox dotfiles are still there, still untouched.
- `~/scratch/blog-6zrs/review-r1.md` holds only `NO VERDICT`. The review itself is in the notes of `blog-zmho` (closed, `gc.work_outcome=hold`). Its findings match the brief: one blocking finding, one wording follow-up, and the known skew wording.
- Every edit is inside the widened write set. No migration, query or runtime code changed, and nothing was committed or pushed.

### 1. [Blocking] The two-connection test gives both connections back on every path

- **The defect** (`blog-zmho`; `operation-runs.integration.test.ts:411` and `:428` at `21c1bc0`). Both `pool.connect()` calls ran before the `try`, so a refused second checkout stranded the first connection. Once both were out, a rejected first `ROLLBACK` skipped both releases. Either way afterEach's `pool.end()` (`:49`) never finished and the schema drop (`:50`) never ran.
- **The fix** (`operation-runs.integration.test.ts:409-447`):
  - `rollBackAndRelease` (`:409-419`) rolls a connection back, then gives it back with a plain `release()`. When the `ROLLBACK` fails, it closes the connection with `release(true)` and rethrows. So the test still fails, and a connection never goes back to the pool inside a transaction.
  - Nested `try/finally` (`:422-447`). The first connection is protected before the second is taken (`:424-426`). Each has its own `finally`: the second is cleaned up at `:443` and the first at `:446`, whatever happened to the other.
  - The test's statements and assertions are unchanged. They are only indented one level, and one comment was rewrapped to stay within 100 columns.
- **Probe, no database.** `/tmp/claude-1000/-home-loucmane-dev-blog-worktrees-blog-6zrs/6bda0fab-fc6f-4da9-bdea-ab701cfc1233/scratchpad/cleanup-probe.mjs` is session scratch, not in the repo.
  - It copies the cleanup shape before and after the fix, with the test's statements stubbed.
  - It runs that shape against the installed `pg` Pool (`pg@8.22.0`, `pg-pool@3.14.0`), using a client that can refuse a checkout or fail its `ROLLBACK`.
  - After each scenario it calls `pool.end()` and waits up to 1 s.

| Scenario | Before (`21c1bc0`) | After |
| --- | --- | --- |
| No fault | Passes; both returned; `end()` resolves | Passes; both returned; `end()` resolves |
| An expectation fails | Its error; both returned; resolves | Its error; both returned; resolves |
| Second checkout refused | Its error; 1 connection held; `end()` still pending | Its error; first returned; resolves |
| First `ROLLBACK` fails | Its error; 2 held; pending | Its error; first closed, second returned; resolves |
| Second `ROLLBACK` fails | Its error; 1 held; pending | Its error; second closed, first returned; resolves |
| Both `ROLLBACK`s fail | First's error; 2 held; pending | First's error; both closed; resolves |

The "before" rows reproduce the reviewer's finding: one connection held after a refused second checkout, and two after a failed first rollback. The integration test itself was not run here (no PostgreSQL in the sandbox). It is for the host's `pnpm test:content:integration`.

### 2. Wording: the INSERTs overlap (`blog-zmho` follow-up)

- `postgres-operation-runs.ts:68-74`. The old text said that two runs whose `id` order and commit order differ "were recorded at the same moment".
- `:70-71` now say their INSERTs overlap, though the two may take their `id`s at different instants. Either run is then a fair latest run.
- The rest of the paragraph was only rewrapped.

### 3. Stale skew wording in the two newly admitted files

- **`jobs.ts:381-385`** (`OwnerRecoveryCheck.ageMs`). It no longer says "that time", which for a backup meant its start. `ageMs` is now null when "the run finished too far ahead of the site's clock" (`:383-384`).
- **`docs/deployment/backup-restore.md:381-387`.**
  - The age is not known when "a run's finish, the latest time it carries" is more than five minutes ahead, "even for a backup whose start is not ahead".
  - Within those five minutes, "a backup whose start or a drill whose finish is ahead of the site's clock" counts as just recorded, with `ageMs` 0 (`:384-386`).
  - The old second sentence said "a run dated ahead by five minutes or less" counts as just recorded. That is wrong for a backup that started before the site's clock and finished up to five minutes ahead of it: such a backup is aged from its start, not given 0. The runbook now matches `clockSkewAllowanceMs` (`operation-runs.ts:217-223`).
- Comments and docs only. No test pins either text: the only other matches are comments in `jobs.test.ts:736` and `operation-runs.test.ts:700`, and both are accurate for their cases, where every time a run carries is ahead.

### Check results (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `tsc --noEmit --project tsconfig.test.json` (includes the integration test) | Passed. |
| `tsc --noEmit --project packages/web/tsconfig.json` | Passed. |
| ESLint `--max-warnings 0` on the lane's six TypeScript files | Passed. |
| `prettier --check` on the three touched TypeScript files | Passed. |
| `prettier --check` on `backup-restore.md` and this worklog | Flags only compact tables and `*…*` emphasis. In the runbook that is the reason table (`:415-426`), which this round did not touch; the edited paragraph is clean. In this worklog it is the earlier sections and the two new tables, which keep the file's compact style. `docs/` is outside the repo's `format:check` globs (`package.json:23`), so nothing was reformatted. |
| Vitest on `operation-runs.test.ts` and `jobs.test.ts` (`--maxWorkers=2`), a sanity check, since the source changes are comment-only | 2 files, 39 tests passed. |
| The cleanup probe above | All six scenarios end with no connection held and `pool.end()` resolved. The fault scenarios still throw. |
| `git diff --check` | Passed. |

**Left for the host:** `pnpm test:content:integration`, which runs the reworked case at `operation-runs.integration.test.ts:400`, and the standard gates.

## 2026-12-06 — coordinator correction: the out-of-set wording moves to a companion bead

- **What went wrong:** the fix round 1 brief widened `lanes.write_set` on this started bead, to add `jobs.ts` and `docs/deployment/backup-restore.md`. Lanes then put a recovery hold on every start in blog ("admitted write set changed").
- **Why it can't be re-admitted:** `readmit-scope.py` refused, because `jobs.ts` is also in blog-tzxo's reservation, which stays until PR #180 merges.
- **The correction:**
  - the exact admitted write set is restored, which clears the hold;
  - the two out-of-set edits are reversed, so both files again match 21c1bc0;
  - the reversed wording is saved in `~/scratch/blog-6zrs/out-of-set-wording.diff`, for a companion bead to apply after #180 merges.
- **What stays in this lane from fix round 1:** the test cleanup and the overlap wording at `postgres-operation-runs.ts:69`. The "Fix round 1" items for `jobs.ts:381-385` and `backup-restore.md:381-387` above are therefore not in this lane's final diff.
