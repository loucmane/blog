---
classification: internal
bead: blog-4buh
---

# Health probes: the PostgreSQL lock cases as a committed integration test worklog

## 2026-12-06 — Scope

- Claimed `blog-4buh` in `/home/loucmane/dev/blog-worktrees/blog-4buh` on `codex/blog-4buh-health-probes-keep-the-postgresql-lock-cases-as-committed-in` at `5f8be4b`. That is main, which includes blog-dudc (#179), blog-tzxo (#180) and blog-6zrs (#181).
  - The first check passed: `pwd` is this worktree, the branch is the lane branch, and `git log --oneline -3` shows #181, #180 and #179.
- **What the lane covers.**
  - Part A is item 1 of blog-4buh.
  - Part B is the companion blog-1ezw, folded in.
  - Item 2 of blog-4buh, the runs-store release-listener guard, moved into blog-6zrs (bead notes). It is not in this lane.
- **Write set.** Every edit is inside the admitted write set:
  - `packages/web/src/server/database/health-probes.integration.test.ts`, new;
  - `packages/web/src/server/observability/jobs.ts`, one doc comment;
  - `docs/deployment/backup-restore.md`, one paragraph;
  - this worklog.
- `git status` also lists untracked entries such as `.bashrc`, `.gitconfig`, `.mcp.json` and some under `.claude/`. They are the sandbox's mount points, as in earlier lanes, and were left alone.
- No commit, push or PR was made.

## Part A: the lock cases as a committed integration test

### The file

- The new file is `packages/web/src/server/database/health-probes.integration.test.ts`.
- `contentIntegrationSuites()` (`run-content-integration.mjs:98-103`) lists every `*.integration.test.ts` in the database folder, so `pnpm test:content:integration` runs it with no other edit. The unit run excludes it (`vitest.config.ts:27`).

**Setup** (`:71-121`), as `operation-runs.integration.test.ts` does:

- a schema per test, `health_probes_<uuid>`;
- an `admin` pool with `max: 1`. It creates and drops the schema, renames the column in case 3, and provides the session that holds the lock;
- the app pool, made by `appPool` (`:82-91`):
  - `max: 4`, with `-c search_path=<schema>`;
  - the schema's name as its `application_name`, so `pg_stat_activity` can tell its sessions apart;
  - a case that needs a pool of one connection makes another the same way;
- then `applyContentMigrations` on the app pool;
- an `observer` pool (`max: 1`, `:97-99`), which reads `pg_locks` and `pg_stat_activity`.
  - **Why a separate pool.** While the lock is held, `admin`'s one connection is the holder.
  - **Why outside any transaction.** Within one transaction, `pg_stat_activity` keeps answering with its first snapshot, so the holder itself could not poll it.

**Helpers:**

- **`check`** (`:127-145`) runs `checkHealth(healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }, undefined, null), { logger })`.
  - Only the checks under test are probed.
  - Backup, restore drill, search and email are null.
- **`whileArticlesLocked`** (`:151-160`).
  - Another session runs `BEGIN`, then `LOCK TABLE "<schema>".articles IN ACCESS EXCLUSIVE MODE`, and then the case's work runs.
  - That session is rolled back and given back in a `finally`.
- **`expectTimedOut`** (`:56-60`) expects `down` with `timeout`. `durationMs` must be:
  - at least the read's statement limit less 50 ms (`earlyMs`);
  - under `defaultHealthTimeoutMs` + 500 ms (`boundMs`).
- **`poolState`** (`:63-69`): the clients checked out (`totalCount - idleCount`), the idle clients, and the requests waiting.
- **`readsEnded`** (`:188-193`) waits with `vi.waitFor`, every 100 ms for up to 5 s, until both hold:
  - `pg_locks` has no ungranted lock on `<schema>.articles`;
  - no app session is `active` or `idle in transaction%`.

### The cases

1. **The database probe under the lock** (`:195-215`).
   - The database check is `down` with `timeout`, between `databaseProbeStatementTimeoutMs` less 50 ms and `defaultHealthTimeoutMs` plus 500 ms.
   - While the lock is still held:
     - with `vi.waitFor`, nothing is checked out and nothing waits;
     - then `readsEnded`.
   - After the rollback, the probe is `up`.
   - **The connection's own setting.**
     - On a one-connection pool, the session's pid and `SHOW statement_timeout` are the same before and after a probe that is `up`.
     - The setting is first checked to differ from `1500ms`.
     - The pid shows the probe gave the same session back, so the setting check is about the connection the probe used.
2. **Both probes, three rounds** (`:217-236`).
   - With `articles` locked, the database and job-queue checks are each `down` with `timeout` within the same bounds, three rounds in a row.
   - After each round, not only the last: nothing is checked out or waiting, then `readsEnded`.
   - After the rollback, both are `up`.
3. **P1, sibling cancel** (`:238-254`).
   - `admin` renames `outbox_events.dead_lettered_at` to `dead_lettered_at_moved`, so the dead-letter read fails at once (42703). Then `articles` is locked.
   - The job-queue probe alone is `down` with `unavailable`, with a `durationMs` under `jobQueueProbeStatementTimeoutMs` (1.5 s).
   - Nothing is checked out or waiting. This is checked at once (`:250`), not with `vi.waitFor`; see "Choices to review".
   - `readsEnded`: PostgreSQL still ends the stalled content read, whose connection the probe closed while it waited.
4. **P2, one pending checkout** (`:256-277`).
   - The case uses an app pool with `max: 1`, and holds its one client.
   - Five job-queue probes are each `down` with `timeout`, and `waitingCount <= 1` after each (`:264`).
   - The held client is rolled back and released in a `finally`.
   - With `vi.waitFor`, the pool then returns to 0 waiting, 1 idle and nothing checked out.
   - The probe is then `up`, and afterwards the pool is the same again.

### Choices to review

- **P1's pool check is immediate.**
  - The probe closes the content read's connection before it settles. `jobQueueRecords`' `finally` aborts the read, and the close runs one microtask later. So the check cannot race.
  - The P1 defect would still close that connection on PostgreSQL, at the read's statement limit, about 1.4 s after the probe settled. A `vi.waitFor` could wait that out and pass, so only an immediate check catches a regression.
  - The brief attaches `vi.waitFor` to this case's lock check, which uses it.
  - Every other pool check after a probe uses `vi.waitFor`, as the brief asks.
- **Stricter than the brief in two places:**
  - the session check also counts `active` sessions, not only `idle in transaction%`, since a read still running is busy too. The lock check already covers a read that waits for `articles`;
  - the statement-timeout check also compares the session's pid.
- **P2 asserts `<= 1`, as the brief says.**
  - On a pool whose one connection is held, the count is exactly 1 after each probe.
  - The first probe makes the one request, which pg-pool cannot withdraw. The later probes reuse it.
- **Cleanup on every path:**
  - the holder and the held client are each rolled back and released in their own `finally` (`rollBackAndRelease`, `:42-50`, as in blog-6zrs's test). A client whose `ROLLBACK` fails is closed with `release(true)`;
  - `afterEach` (`:105-121`) runs every step even when an earlier one fails. It ends every app pool, drops the schema, then ends `admin` and `observer`. Finally it rethrows the first failure;
  - no case ends a pool itself, so `afterEach` never ends one twice.
- **Timing.** The only bounds are the brief's:
  - at least the statement limit less 50 ms;
  - under the health limit plus 500 ms;
  - under 1.5 s for P1.

  There is no fixed sleep.

## Part B: skew wording (blog-1ezw)

The reviewed wording from `/home/loucmane/scratch/blog-6zrs/out-of-set-wording.diff` is applied. It changes comments and docs only.

- **`packages/web/src/server/observability/jobs.ts:387-388`** (`OwnerRecoveryCheck.ageMs`).
  - It is now null when "the run finished too far ahead of the site's clock", not when "that time is too far ahead".
  - The diff's hunk header says `:380`. The comment now sits four lines lower, because blog-tzxo added doc lines above it. The removed and added lines match the diff.
- **`docs/deployment/backup-restore.md:381-387`.**
  - When a run's finish, the latest time it carries, is more than five minutes ahead, its age is not known, even for a backup whose start is not ahead.
  - Within those five minutes, a backup whose start or a drill whose finish is ahead counts as just recorded, with `ageMs` 0.
  - The file's new blob is `5d796ed`, the post-image named in the reviewed diff, so it matches byte for byte.
- **Checked against the code:**
  - `runAgeMs` (`operation-runs.ts:252-256`) is null when `finishedAt` is more than `clockSkewAllowanceMs` ahead, whatever the start. Otherwise it is `max(0, now − runAgeFrom)`, so within the allowance, a backup that started ahead or a drill that finished ahead is 0;
  - `projectRecoveryView` (`jobs.ts:529-551`) passes null for an unreadable run, so `ageMs` is null then too;
  - the wording agrees with the comments blog-6zrs corrected: `clockSkewAllowanceMs` (`operation-runs.ts:217-224`), `runAgeMs` (`:244-251`), `HealthFinding` (`health.ts:44-52`) and `HealthCheckResult.ageMs` (`health.ts:73-78`).
- No code behaviour changed.

## Check results (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `prettier --check` on the two touched TypeScript files | Passed. `prettier --write` first reflowed a few calls in the new test. |
| ESLint, `--max-warnings 0`, on the same two files | Passed. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. No route changed, so `next typegen` was not rerun. |
| `git diff --check`, and the same check over the new file | Passed. |
| Vitest on `jobs.test.ts`, whose source has the comment change | 19 passed. |
| Vitest on `run-content-integration.test.mjs` | 29 passed. One of them reads the database folder, which now holds the new file, and checks that the runner runs every suite in it. |

### Not run here: the new integration test

- It needs PostgreSQL.
- I tried to check whether the Compose PostgreSQL port (127.0.0.1:25442) answers. The session's permission policy refused the command.
- As the brief says, I did not work around it. The four cases have not run in this lane.

### For the host

- **The integration run.** `pnpm test:content:integration` now includes `health-probes.integration.test.ts`. Expect four tests:
  - case 1 waits about 1.5 s under the lock;
  - case 2 about 4.5 s;
  - case 3 up to about 1.5 s, for PostgreSQL to end the read;
  - case 4 about 10 s: five probes at 2 s each.
- **The file alone.** With the Compose services up, set:
  - `TASK42_CONTENT_INTEGRATION=1`;
  - `TASK42_DATABASE_URL=postgresql://task42:task42-local-password@127.0.0.1:25442/magazine`.

  Then run `pnpm exec vitest run packages/web/src/server/database/health-probes.integration.test.ts`.

No full suite was run, as the brief asks.

## Follow-ups

1. **The owner view's unlimited read is not covered.** The blog-tzxo worklog's first integration case had a step 8: start `jobRecordsFor({ repository }).read()` while `articles` is held, release the lock after about 2.5 s, and the read resolves with no timeout. It is not among this brief's cases, so it is not in the file.
2. **The database probe still queues one request per check.** It asks the pool directly (`readAsReaderPages`, `runtime.ts:141-157`). So on a pool with nothing to hand out, each check that times out still leaves one queued request. That is blog-tzxo's follow-up 1. Case 4 runs the job queue alone, as the brief asks, so it does not cover the database probe.

## 2026-12-06 — coordinator host verification

- **`health-probes.integration.test.ts`:** 4/4 on the Compose PostgreSQL 18, twice in a row with host load at about 10–13, and again inside the full suite.
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,169; `pnpm test:content:integration` passed 140/140 (136 plus the 4 new cases).
- **Part B:** identical to the reviewed wording in `~/scratch/blog-6zrs/out-of-set-wording.diff`.
