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

Fix round 1, below, changed cases 1 to 3, the helpers and the cleanup. The line numbers in this part are those of `08ca136`.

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
  - `TASK42_DATABASE_URL`, for the Compose PostgreSQL that `packages/web/tests/content/docker-compose.yml` defines.

  Then run `pnpm exec vitest run packages/web/src/server/database/health-probes.integration.test.ts`.

No full suite was run, as the brief asks.

## Follow-ups

1. **The owner view's unlimited read is not covered.** The blog-tzxo worklog's first integration case had a step 8: start `jobRecordsFor({ repository }).read()` while `articles` is held, release the lock after about 2.5 s, and the read resolves with no timeout. It is not among this brief's cases, so it is not in the file.
2. **The database probe still queues one request per check.** It asks the pool directly (`readAsReaderPages`, `runtime.ts:141-157`). So on a pool with nothing to hand out, each check that times out still leaves one queued request. That is blog-tzxo's follow-up 1. Case 4 runs the job queue alone, as the brief asks, so it does not cover the database probe.

## 2026-12-06 — coordinator host verification

- **`health-probes.integration.test.ts`:** 4/4 on the Compose PostgreSQL 18, twice in a row with host load at about 10–13, and again inside the full suite.
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,169; `pnpm test:content:integration` passed 140/140 (136 plus the 4 new cases).
- **Part B:** identical to the reviewed wording in `~/scratch/blog-6zrs/out-of-set-wording.diff`.

## 2026-12-06 — Fix round 1 (review blog-k6es: HOLD)

- **First check.** `pwd` is this worktree, and `git log -1 --format=%h` is `08ca136`.
- **The review file.** `/home/loucmane/scratch/blog-4buh/review-r1.md` holds only `NO VERDICT`. I worked from the fix brief in the bead's design, which lists the review's findings.
- **Write set.** Only the test file and this worklog changed. No production code changed, and no commit or push was made.

Line numbers in this section are those of `packages/web/src/server/database/health-probes.integration.test.ts` after this round, unless another file is named.

### Item 1: cases 1 and 2 prove PostgreSQL's own statement limit ended the read

**Two paths, one result.** A probe stalled behind the lock ends `down` with `timeout` in either of two ways:

- PostgreSQL cancels the read at its statement limit, 1.5 s (57014). The probe then rejects with a `TimeoutError` (`runtime.ts:153`, `postgres-content-repository.ts:1232`).
- The check's own timer fires at `defaultHealthTimeoutMs`, 2 s, and aborts the probe (`health.ts:165-169`).

The old bounds (at least 1,450 ms, under 2,500 ms) accepted both.

**The log line names the path** (`expectEndedByPostgres`, `:58-84`):

- `check` (`:224-252`) now gives `checkHealth` a logger whose sink keeps each line, parsed.
- The two paths log differently:
  - the timer path logs `health.check.timeout` with `timeoutMs` and no error (`health.ts:167`);
  - the probe path logs the same message with the probe's error instead (`health.ts:181`).
- So each check must log exactly one line: `health.check.timeout`, with `error.name` `TimeoutError` and no `timeoutMs` (`:74-81`).
- Each probe raises a `TimeoutError` only when PostgreSQL answered 57014. When the check's timer aborts a probe, the probe rejects with an `AbortError` instead.
- The 57014 itself never reaches the log: both probes replace it with a `TimeoutError` that has no `cause`.
- `durationMs` must be at least the statement limit less 50 ms, as before, and now under `defaultHealthTimeoutMs`, not 500 ms over it. `boundMs` is gone.
  - That bound alone is not the proof. Node's timers count whole milliseconds on the event loop's clock, so the timer path can report just under 2,000 ms. The log line is the proof.

**PostgreSQL's cancel, seen on the server:**

- **While the check runs,** `vi.waitFor` sees the probe's read wait for the lock on `<schema>.articles`.
  - Case 1 expects one app session there (`:306`).
  - Case 2 expects two (`:337`): the database read and the job queue's content read.
  - It polls with `reaching` (`:35-40`): every 20 ms, for up to 1 s. The reads wait about 1.5 s.
- **Right after the check returns,** with the lock still held, the case checks at once, without waiting, that no app session waits for that lock (`:310`, `:351`).
  - PostgreSQL takes a cancelled read off the lock's queue (`LockErrorCleanup`) before it reports the 57014. So once the probe has its `TimeoutError`, the wait is gone.
  - The check's timer closes the connection on the client side only. PostgreSQL does not notice that during a lock wait: the fixture sets no `client_connection_check_interval`, so it is 0, PostgreSQL's default. On that path the read would still be waiting.
- **`waitingForArticles`** (`:269-278`) counts app sessions, by `application_name`, holding an ungranted lock on `to_regclass('"<schema>".articles')`. It replaces `ungrantedArticleLocks`, in `readsEnded` too.

**Margins on a loaded host:**

- No margin tells the two paths apart: the log line and the lock state do.
- The one timing condition left is the property itself: the read must end before the check's 2 s limit, 500 ms after its statement limit.
- To keep opening a connection out of those 500 ms, each check now starts on connections already open. `openIdleConnections` (`:160-168`) opens them and gives them back.
  - Case 1 opens one (`:303`).
  - Case 2 opens three before each round (`:334`), since each round closes the two cancelled reads' connections.
- What remains is the statement limit plus a few round trips: about 1.5 s, against the 2 s limit.

**Mutations, reasoned through.** PostgreSQL could not be run here.

| Mutation | What fails |
| --- | --- |
| The statement limit removed: no `SET LOCAL` in `databaseProbeReads` or in `inTransaction`. | The check's timer ends the probe at 2 s. Its line has `timeoutMs` and no error, so `expectEndedByPostgres` fails. Right after, the read still waits for the lock, so the check at `:310` or `:351` fails too. |
| The limit raised above the check's, say to 2,500 ms. | The same. The timer wins at 2 s, and at that moment the read still waits, until 2.5 s. |
| The limit set just under 2 s, say 1,990 ms. | PostgreSQL's answer and the timer race, so the case may pass or fail. That value leaves no margin. The 500 ms gap in `runtime.ts:59-77` exists to prevent it, and this case cannot pin it. |
| 57014 no longer mapped to a `TimeoutError`. | The check is `unavailable`, not `timeout`. |
| `SET` instead of `SET LOCAL`. | Case 1's last part catches it, unchanged: the session's own `statement_timeout` changes. |

- **What the old case 1 caught.** It caught a removed limit only indirectly: `readsEnded`, run while the lock is held, would wait 5 s for a read that never ends.
- **What it missed.** It missed a limit raised above the check's but under about 7 s. The timer gives `timeout` at 2 s, and PostgreSQL then ends the read within `readsEnded`'s 5 s.

### Item 2: teardown cannot hang on a leaked checkout

**The cases' own checkouts are tracked** (`ownCheckouts`, `:113-114`):

- `checkOut` (`:131-136`) adds each client a case checks out itself:
  - the lock holder;
  - the held clients of cases 3 and 4;
  - the connections `openIdleConnections` opens.
- `giveBack` (`:138-144`) takes a client out of the set, then releases it, or closes it with `destroy`.
  - A client afterEach has already closed is left alone, so none is released twice.
- `rollBackAndRelease` (`:146-158`) now gives back through `giveBack`.

**`afterEach`** (`:183-222`) has five steps:

1. It closes any client a case still holds with `release(true)` (`:196`), which also ends the holder's lock. This covers, for example, a case that timed out before its `finally` ran.
2. It ends every app pool, at the same time.
3. On the admin pool, it ends every app session still connected, by `application_name`, with `pg_terminate_backend(pid, 1000)` (`:208-213`).
   - It waits up to 1 s for each session to go, so `DROP SCHEMA` cannot block on one.
4. It drops the schema.
5. It ends `admin` and `observer`, at the same time.

**Each step is bounded** by `cleanupStep` (`:86-105`):

- After `cleanupStepMs` (10 s, `:43-47`), the step fails with `Cleanup: <step> did not finish within 10000 ms.`, and the next step runs.
- A step given up has a rejection handler, so a late failure is not unhandled.
- There are at most four steps in a row, so 40 s at worst, inside the hook's 60 s.
- As before, the first failure is thrown after the last step.

**Known limit.** Suppose code under test leaks a client with no query running. Step 3 ends its session, and pg emits an `error` event on that client, which nothing listens to. Vitest then also reports an unhandled error. The run still fails, and does not hang.

### Item 3: the sibling-cancel case now makes sure the content read reached the lock

**Why the old case was not robust:**

- The content read and the dead-letter read started together, on a pool of four.
- On a loaded host, the dead-letter read could fail before the content read sent its statement.
- The probe would then give up a transaction that never waited for the lock, and the case would still pass.

**The case now uses a gate** (`:363-399`):

- `pair` is a pool of two. Both connections are opened first, and the case holds one as a gate (`:372-374`).
- The probe's content read asks for a connection first, so it takes the idle one and waits for the lock.
  - `jobRecordSource.read` (`jobs.ts:148-158`) starts the content read first.
  - Limited transactions share one pool request, served oldest first (`postgres-content-repository.ts:1041-1101`).
- The dead-letter read's request waits in pg-pool for the gate.
- With `vi.waitFor` (`:377-380`), the case sees one app session wait for the lock on `articles`, and `pair.waitingCount` at 1.
- Only then does it give the gate back (`:381`), and the dead-letter read fails at once (42703).

**New assertion.** The check's only log line is `health.check.failed` with `error.code` 42703 (`:385-391`), so it was the dead-letter read's failure that ended the probe.

**As before:**

- the check is `unavailable`;
- `durationMs` is under the content read's statement limit;
- the pool check runs at once: nothing checked out and nothing waiting;
- `readsEnded` sees the lock wait end.

**Timing.** The gate opens within the first `reaching` polls, tens of milliseconds after the read starts waiting. The content read would wait 1.5 s, so the dead-letter read fails long before.

**The P1 regression is still caught.** Without the sibling cancel, the content read's connection stays checked out until its statement limit, so the immediate pool check fails.

### Item 4: this worklog

- "For the host" no longer carries the full fixture connection string.
- It names `TASK42_DATABASE_URL` and points to `packages/web/tests/content/docker-compose.yml`.

### Known, not in scope

- **The review's item 3:** `pg_trgm` is installed in `public` on a fresh database.
- Every integration file that applies the content migrations shares this pattern: 13 of them.
- It is not new here, and it belongs to the shared fixture, not this lane.

### Checks (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `prettier --write`, then `--check`, on the test file | Passed; `--write` left it unchanged. |
| ESLint, `--max-warnings 0`, on the test file | Passed. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. `tsconfig.test.json` covers the test file. |
| `git diff --check` | Passed. |

- **Not run here:** the integration test needs PostgreSQL, which the coordinator runs on the host.
- **Expected times on the host:**
  - case 1: about 1.5 s under the lock;
  - case 2: about 4.5 s;
  - case 3: the probe answers within tens of milliseconds of the gate opening, then up to about 1.5 s for PostgreSQL to end the read;
  - case 4: about 10 s, unchanged.

## 2026-12-06 — coordinator host verification of fix round 1

- **`health-probes.integration.test.ts`:** 4/4 on PostgreSQL 18, twice in a row at host load about 6–7.
- **A real mutation on the host:**
  - `databaseProbeReads` was temporarily set to `SET LOCAL statement_timeout` = the limit + 1,000 ms (in `runtime.ts`), then restored; `runtime.ts` is unchanged.
  - Cases 1 and 2 both failed: "expected [ … ] to deeply equal [ ObjectContaining … ]" on the log line. Each failed in about 2.1 s, and the teardown did not hang. Cases 3 and 4 passed.
  - So the cases now prove PostgreSQL's own statement limit, not the health timer.
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,169; `pnpm test:content:integration` passed 140/140.
- **Review item 3 (`pg_trgm` in `public` on a fresh database):** this is the shared pattern of all 13 integration files that apply the content migrations. It is recorded as known and is out of scope here.

## 2026-12-06 — Fix round 2 (review blog-6cy4: HOLD)

- **First check.** `pwd` is this worktree, and `git log -1 --format=%h` is `f64576f`.
- **The review.** `/home/loucmane/scratch/blog-4buh/review-r2.md` finds round 1's timeout finding resolved. It holds on one teardown point: the cleanup could leave a database operation running after the hook returned.
  - The step deadline only ended the await (`:101` at `f64576f`).
  - `pg_terminate_backend(pid, 1000)` (`:210`) returns false when the backend has not exited by then, and the result was discarded.
  - `DROP SCHEMA` (`:215`) could then wait for that backend, and `admin.end()` (`:218`) for the admin client running the drop.
  - So round 1's claim in this worklog, that the 1 s wait meant `DROP SCHEMA` could not block (Item 2, step 3), did not hold.
- **Write set.** Only the test file and this worklog changed. No production code changed, and no commit or push was made. `git status` still lists the sandbox's untracked mount points, which were left alone.

Line numbers in this section are those of `packages/web/src/server/database/health-probes.integration.test.ts` after this round, unless another file is named.

### The fix: the schema drops on a session of its own

**`afterEach`** (`:278-301`) ends the app pools as before. It then calls `dropSchema(schema, cleanup)` (`:294-295`), and ends the admin and observer pools last.

**`dropSchema`** (`:138-194`) opens a `pg.Client` of its own, the cleanup session, named `<schema>_cleanup` (`cleanupSessionName`, `:133-136`). On it:

1. **It ends the app sessions still connected** (`:165-171`): `pg_terminate_backend(pid)` for each session whose `application_name` is the schema.
   - The filter now also requires the current database and leaves out the cleanup session's own pid. That is part of the review's second follow-up.
2. **It waits for them to go** (`:172-186`). It looks at `pg_stat_activity` every 100 ms, for up to 5 s (`sessionsGone`, `:54-55`), until no app session is listed.
   - Without a timeout, `pg_terminate_backend` only sends the signal. So the check is that the sessions are gone, not the function's result.
   - A session still listed at 5 s fails the step: `Cleanup: the app sessions <pids> were still connected 5000 ms after pg_terminate_backend.` The drop still runs, within the limits below.
3. **It drops the schema** (`:187-189`).
4. **It ends the session** (`:191-193`).
   - pg's `end()` destroys the socket at once when a statement is still running (pg 8.22.0, `lib/client.js:747-750`).
   - If `end()` still has not finished within its step, the hook destroys the socket itself (`session.connection.stream.destroy()`).
   - So no connection of the cleanup stays open once the hook returns.

If the session cannot open, no statement runs on it (`:163-164`), since each would only wait for a connection. The failure is reported.

**PostgreSQL bounds each statement of the cleanup session** (`cleanupLimits`, `:48-53`):

- `lock_timeout` is 2 s and `statement_timeout` 5 s.
  - pg sends both as startup parameters (`lib/client.js:549-553`). PostgreSQL applies them as `SET` would, before the session's first statement, so no cleanup statement runs without them.
- A drop that waits for a lock, held by a session that stayed say, fails at 2 s with 55P03. Any statement ends by 5 s.
  - Both are under `cleanupStepMs` (10 s), so PostgreSQL ends a statement before the hook stops waiting for it, and the hook reports PostgreSQL's error.
- `connectionTimeoutMillis` is 5 s, so pg itself gives up a connection attempt that stalls.

**The admin pool keeps no client.** The drop no longer runs on it, so ending it waits only for the cases' own clients, which the afterEach closes first.

### Other teardown changes

- **`Cleanup`** (`:116-131`) replaces the afterEach's local `attempt` and failure list.
  - Each step still runs within `cleanupStepMs`, and its failure is kept, in order.
  - `attempt` now also returns whether the step finished. `dropSchema` uses that twice: to skip the statements when the session did not open, and to destroy the socket when `end()` did not finish.
- **`cleanupStep`'s comment** (`:94-98`) now says that failing a step only stops the wait, so each step bounds its own work.
- **The afterEach's first comment** (`:279-280`) no longer says that every pool ends and the schema is dropped, the guarantee the review found broken. It now says what holds: one failed step does not skip the rest.
- **57P01 from an app pool is expected during teardown** (`appPool`, `:217-221`).
  - pg-pool's `end()` resolves as soon as it has asked its idle clients to close (pg-pool 3.14.0, `index.js:133-145` and `:172-188`), before their sessions are gone. Closing a client with `release(true)` is the same.
  - The cleanup may end such a session first. pg-pool then emits `error` with 57P01 on the pool, which with no listener would be an uncaught error.
  - The listener lets 57P01 through and rethrows anything else, as `restore-reconcile.integration.test.ts:105-107` does.
  - Round 1's teardown had the same race, with a smaller gap, since the admin connection was already open.
- **`appPool`** (`:205-224`) takes an optional schema, for the new case. The four cases call it as before.

### The new case: the teardown, exercised

`describe('teardown')` (`:503-547`) holds one case, which uses `dropSchema` on a second schema.

**Setup:**

- A second schema with one table, `held` (`:505-507`).
- **A leaked client** (`:510-517`). A client of an app pool on that schema is never given back. It holds `held` in a transaction (`ACCESS SHARE`), as a client the code under test never gave back would. It records its `error` events.
- **A blocker that is not an app session** (`:518-523`). An admin client holds `held` the same way. The cleanup ends only app sessions, so this one stands for a session that stayed.

**Then `dropSchema` runs, timed** (`:524-527`). The case expects:

- **exactly one failure, the drop's 55P03** (`:530`). So the wait step passed: the leaked client's session was gone before the drop;
- **57P01 on the leaked client** (`:531`): the cleanup ended its session;
- **a duration of at least the lock limit less 50 ms, and under `cleanupStepMs`** (`:532-533`): PostgreSQL's lock limit ended the drop, not the hook's timer;
- **no session named for the schema or for its cleanup session** in `pg_stat_activity` (`:534-539`).
  - This is checked at once. `end()` resolves only when the socket has closed. A backend clears its `pg_stat_activity` entry in its shared-memory exit callbacks, which run before the process-exit callback that closes its socket.

**Afterwards** (`:540-545`):

- In a `finally`, the case closes its clients, which ends their transactions and locks.
- It then drops the schema with `dropSchema` again, which must report no failure.

The four existing cases and their assertions are unchanged.

### Mutations, reasoned through

PostgreSQL could not be run here, so these are reasoned, not run.

| Mutation | What fails in the new case |
| --- | --- |
| No `pg_terminate_backend` step. | The wait step fails at 5 s, and the drop then also waits for the leaked client: two failures, not one. There is no 57P01, and the leaked client's session is still listed. |
| No `lock_timeout`. | The drop ends at the 5 s statement limit with 57014, not 55P03. |
| Neither limit. | The drop's step gives up at 10 s with "did not finish", not 55P03. `end()` then destroys the socket. |
| The cleanup session not ended. | Its session is still listed. |
| No wait step: terminate, then drop at once. | **Not caught.** The leaked session ends within milliseconds, so the drop still waits only for the blocker. A session that outlives `pg_terminate_backend` cannot be made on demand on a real PostgreSQL, so the wait step's failure path is reasoned through, not exercised. |

### Bounds

- **The hook stays bounded.** Every step has a bound, and the cleanup session's statements end within PostgreSQL's limits.
  - Once one statement on the cleanup session runs past its step, the next ones queue behind it, and `end()` then destroys the socket at once.
  - So one run takes at most about 50 s, with PostgreSQL not answering at all. The hook's own 60 s timeout stays the outer bound.
- **A bad case on a working PostgreSQL:** a leaked client, plus a drop that another session holds. The app pool's end takes about 10 s and the drop about 2 s, so about 12 s in all.

### Known, unchanged

- **A leaked client with no `error` listener.** As in round 1, when the code under test never gives a client back, the cleanup ends its session and pg emits `error` on that client.
  - Nothing listens, so Vitest also reports an unhandled error. The run fails, as it should, and does not hang.
  - The new case adds a listener to its own leaked client, so it reports none.
- **The review's first follow-up**, the 1 s reach budget, is not in this round's brief.

### Checks (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `prettier --write`, then `--check`, on the test file | Passed. `--write` left it unchanged, and `--check` passed after the last edit. |
| ESLint, `--max-warnings 0`, on the test file | Passed. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. |
| `git diff --check` | Passed. |

- **Not run here:** the integration test, which needs PostgreSQL. I did not try to reach PostgreSQL from this session. The coordinator runs the test on the host.
- **Expected on the host:**
  - this file now has 5 tests, so `pnpm test:content:integration` should count 141;
  - the teardown case takes about 2.5 s, of which about 2 s is the drop waiting for the lock limit;
  - cases 1 to 4 are unchanged.

## 2026-12-06 — coordinator host verification of fix round 2

- **`health-probes.integration.test.ts`:** 5/5 on PostgreSQL 18, twice in a row at host load about 10, including the new teardown case.
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,169; `pnpm test:content:integration` passed 141/141, which is 136 plus 5.
