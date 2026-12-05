---
classification: internal
bead: blog-dudc
---

# Health check: readiness needs readable content worklog

## 2026-12-05 — Scope

- Claimed `blog-dudc` in `/home/loucmane/dev/blog-worktrees/blog-dudc` on `codex/blog-dudc-health-check-must-fail-readiness-when-readers-cannot-load-co` at `d3a80fd` (main, includes blog-xx1a). The tree was clean apart from the untracked sandbox dotfiles that were there at claim time; they were left alone.
- **The defect** (Codex audit `blog-n93l`, `~/scratch/blog-n93l/review.md`, finding 1):
  - The image health check (`Dockerfile:58`) passes on any successful HTTP answer.
  - The database probe read only `content_publication_state` (`runtime.ts:180` at the base).
  - Take an application role that can read the publication version but not `articles` (42501). Only the job-queue probe failed. A `down` job queue makes the site only `degraded`, so `/api/health` answered 200 and Docker reported healthy while reader requests failed.
- Every edit is inside the admitted write set. `health.ts`, `container-smoke.mjs` and the Dockerfile are unchanged. No commit, push or PR was made.

## What changed and why

### 1. The database probe also reads an article (`runtime.ts`)

- `runtime.ts:44-53`: a new constant, `probeArticleId`, whose comment gives the reasons below.
  - **Why `articles`.** It is the one table that every reader page reads. The home, section, author and topic views call `listVisibleArticles`, which calls `listArticles`. A story page calls `loadPublishedStory`, which calls `getArticleBySlug` (`server/content/reader.ts`, `reader/read-model.ts`). The feed, the sitemaps and slug resolution read it through `listVisibleArticles` as well.
  - **Why this read.** `transaction.getArticle(id)` sends `SELECT * FROM articles WHERE id = $1` (`postgres-content-repository.ts:349`).
    - The primary key's index serves it, so it stays cheap however many articles there are, and it returns at most one row.
    - It selects every column, as the readers' `SELECT * FROM articles …` reads do, so it needs the same table and column privileges.
    - Whether an article has the id `health-probe` does not matter. PostgreSQL checks privileges when the statement starts, before it reads any row. So a role without `SELECT` gets 42501 even when the table is empty or no row matches.
  - **Why through the content port, not SQL on the pool:**
    - It runs in a content transaction (`repository.transaction`), the path every reader view takes. So it also proves that a pooled connection and a transaction work.
    - It works the same in the in-memory runtime of owner test mode.
    - `runtime.ts` stays free of SQL. A new repository method would have meant editing `postgres-content-repository.ts` and `ports.ts`, which are outside the write set.
- `runtime.ts:192-199`: the database probe reads the publication version, then the article.
  - The order is a reader request's: `reader/cache.ts:79` reads the version, then the view's transaction reads content.
  - When the version read fails, the article read is not sent, and the probe holds at most one pooled connection at a time.
- `runtime.ts:169-181`: the `healthProbesFor` doc says what the database check reads and why its failure takes the site down. It also says that the job queue keeps its own verdict.
- **Result.** When either read fails, `database` is `down`: `unavailable`, or `timeout` past the 2-second limit. `overallStatus` (`health.ts:197-206`, unchanged) then gives `down`, and `/api/health` answers 503. The Dockerfile health check fails on that answer with no Dockerfile change.

### 2. Every other degradation stays non-fatal

- `health.ts` is unchanged, and only the database check can make the site down. These still make the site only `degraded`, answered with 200:
  - a backup or restore drill that is missing, failed, stale, off target, unreadable or dated ahead (blog-xx1a's `clock_ahead`);
  - search, email or the job queue failing.
- **The job queue.** Its probe reads every article through `listArticles` (`jobs.ts:147`), so a 42501 makes it `down` with `unavailable`, as before. That now repeats the database check's verdict. As the brief asks, its classification stays as it is: the database check is the one that takes the site down.

### 3. Time limit

- The article read runs inside the database probe, so it has the probe's limit (`defaultHealthTimeoutMs`, 2 s). Past that limit, the check is `down` with `timeout`.
- The version read has no server-side `statement_timeout` either, and I did not add one. It would need SQL outside the content port, which is outside the write set.
- A `SELECT` by primary key blocks no writer. It waits only behind an `ACCESS EXCLUSIVE` lock on `articles`, as the readers' reads do. See the follow-ups.

### 4. The route comment (`route.ts:8-21`)

- **503.** The route answers 503 when its database is not configured, does not answer in time, or fails a read that every reader page makes: the publication version or an article.
- **The image health check** takes any successful answer as healthy, so this 503 is what makes it fail when readers cannot load content.
- **Only degraded, answered with 200:**
  - a slow database;
  - a failing search, email adapter or job queue;
  - a backup or drill that is missing, failed, stale, dated ahead of the site's clock or missed its targets.

### 5. Container smoke

- `container-smoke.mjs` is unchanged. `waitForHealth` (`:165-185`) needs a 200 whose `status` is `ok` or `degraded` and whose `database` is `up` or `degraded`.
- The smoke's application connects as the role that applied the migrations. That role can read `articles`, so the smoke still passes.
- A container whose role cannot read `articles` now answers 503. The smoke then stops at "Wait for application health", where before it failed later, at the story page. No Docker step was added.

## Tests

- **`runtime.test.ts`:**
  - `:217` (extended): a healthy PostgreSQL run also sends exactly one `SELECT * FROM articles WHERE id = $1`, with `['health-probe']`.
  - `:252` (new): the pool answers the publication version but refuses every `FROM articles` statement with 42501.
    - `database` and `jobQueue` are `down` with `unavailable`. Search, email, the backup and the drill are `up`. The site is `down`.
    - The log holds the 42501 error under `database`, and the job queue's failure.
  - `:292` (new): an article read that never answers times the database check out at 2 s. The check is `down` with `timeout`, the site is `down`, and only that timeout is logged.
- **`health.test.ts`:**
  - `:272` (new): the in-memory runtime, through `healthProbesFor` and `checkHealth`.
    - It is first `ok`, with `database` `up`.
    - Then the store refuses its content transaction (42501) while `readPublicationVersion` still answers. `database` and `jobQueue` are `down` with `unavailable`, and the site is `down`.
  - `:295` (new): the database is up while every other check fails at once. Search, email and the job queue are down, the backup is `clock_ahead` and the drill `targets_missed`. The site is only `degraded`.
- **`route.test.ts`:**
  - `:28-44`: `postgresRuntime` takes an optional third argument, the error that a refused statement throws. It defaults to the existing driver error.
  - `:194` (new): the 42501 role gets 503.
    - `response.ok` is false, which is what the Dockerfile's health command tests.
    - `database` and `jobQueue` are `down` with `unavailable`, and search is `up`.
    - The body contains no `permission`, `42501` or `articles`. The log holds the 42501 error under `database`.
  - `:224` (new): a backup and a drill dated a year ahead answer 200, both `clock_ahead`, with the database `up`.
  - Existing tests, unchanged, still answer 200 for:
    - a healthy role (`:80` in memory, `:104` on PostgreSQL);
    - a missing, stale or failed backup or drill (`:104`);
    - search down (`:256`).
- **`container-smoke.test.mjs`:**
  - `:165` (new): a 503 health answer with `status: down` stops the smoke at the health stage. The message is "Wait for application health: GET /api/health returned HTTP 503; expected 200.".
  - The smoke stops before the revision check and the seed, and the containers are removed.

## Check results (worker, Node 24.18.0 by absolute path, two workers)

| Check | Result |
| --- | --- |
| Baseline before any edit: Vitest on `runtime.test.ts`, `health.test.ts`, the health `route.test.ts` and `container-smoke.test.mjs` | 4 files, 39 tests passed. |
| After the change, the same four files (`node node_modules/vitest/vitest.mjs run --maxWorkers=2 …`) | 4 files, 46 tests passed, 7 of them new. None failed or skipped. |
| Mutation: the database probe set back to the version read alone | 5 tests failed. The route's 503 test showed the audit's symptom: `response.ok` was true while `articles` was refused. Reverted. |
| `next typegen packages/web`, then `tsc --noEmit --project packages/web/tsconfig.json`, then `tsc --noEmit --project tsconfig.test.json` | Passed. |
| ESLint, `--max-warnings 0`, on the six touched code files | Passed. |
| `prettier --check` on the six touched code files | Passed. `prettier --write` first reflowed one call in `route.test.ts`. |
| `git diff --check` | Passed. |

No full suite was run, as the brief asks.

**Left for the host (no Docker or PostgreSQL here):**

- `pnpm test:content:integration`. Four tests in `operation-runs.integration.test.ts` (`:176`, `:218`, `:282`, `:347`) run `healthProbesFor` against PostgreSQL. Two of them (`:176`, `:218`) expect `database` `up`.
  - Each test applies every content migration first, so `articles` exists.
  - The stalled-table case locks only `operation_runs`.
  - So they should pass unchanged, but only the host can confirm it.
- The container smoke, which needs Docker.
- The browser suite. `tests/e2e/owner-jobs.spec.ts:127` expects `database` `up` from the in-memory runtime, whose article read succeeds.

## For the coordinator: docs that may want a line

I did not edit these files. They are outside the write set, and the brief reserves `container.md` and `deployment.md` for another open PR.

- **`docs/deployment/container.md:43`** says that the image health check calls `/api/health`. It could add that the check now fails (503) when the application role cannot read the publication version or `articles`.
- **`docs/deployment/runbooks/provider-exit.md:418`** calls the publication version "the health check's database read". The probe now also reads one article by primary key.
  - The step's `SELECT count(*) FROM articles` already checks the same privilege.
  - So only that wording is out of date.
- **`docs/deployment/runbooks/deployment.md:193` and `:240`** run `curl --fail` on `/api/health`. It now also fails when the role cannot read `articles`. The commands need no change. A note could say what a 503 with `database: unavailable` means: check the application role's grants.

## Follow-ups and proposals

- **A server-side limit for the database probe.** Neither of its reads sets a `statement_timeout`.
  - The health check stops waiting at 2 s, but PostgreSQL keeps running the statement.
  - The latest-runs read already limits itself (`postgres-operation-runs.ts:62`).
  - Doing the same here needs a repository method in `postgres-content-repository.ts`, or `transactionOnConnection` with `SET LOCAL statement_timeout`. This defect does not need it.

## 2026-12-05 — coordinator review and host verification

- **Diff review:**
  - the database probe reads the publication version and then one article by primary key (`probeArticleId`) in a content transaction, as reader pages read it;
  - a failure of either read makes the database check `down`, so the overall status is `down` and `/api/health` answers 503. That fails the image's health check, which accepts any successful answer, with no Dockerfile change;
  - the job-queue probe still only marks itself `down`;
  - backup, drill (including `clock_ahead`), search and email stay non-fatal degradations;
  - the route comment is updated.
- **Host gates, Node 24.18.0:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,111; `pnpm test:content:integration` passed 118/118.
- **Container smoke** (`~/scratch/blog-dudc/container-smoke.sh`): the image was built from this tree and run through `container-smoke.mjs` on a fresh `blog-container-smoke` project. Every step passed (image config and revision label, migrations, `/api/health` against migrated PostgreSQL, served revision, published article, RSS, sitemap, owner sign-in and the unconfigured drain). The project was removed.

## 2026-12-05 — Fix round 1 (Codex review `blog-mhon`: HOLD on one P2)

- **Start.** `pwd` was this worktree and `git log -1` was `9ff39e8`, as the brief requires. The review is `/home/loucmane/scratch/blog-dudc/review-r1.md`.
- **The P2.** The article read added in `9ff39e8` ran through `repository.transaction` with no server-side limit.
  - Stalled behind a lock on `articles`, it ignored the probe's abort signal, and its pooled connection stayed checked out after `/api/health` had answered 503.
  - Repeated checks could therefore use up the pool of eight (`owner/runtime.ts:82`). The cleanup that held the connection is `postgres-content-repository.ts:1053`.
  - The publication-version read (`readPublicationVersion`, on `pool.query`) had the same unbounded shape.
- **Write set.** Every edit is inside the admitted write set: `runtime.ts`, `runtime.test.ts`, the health `route.test.ts` and this worklog. `health.ts`, `route.ts`, `container-smoke.mjs` and its test are unchanged. No commit, push or PR was made.

### What changed (`runtime.ts`)

- **One bounded message on PostgreSQL** (`databaseProbeReads`, `runtime.ts:68-78`). It follows `latestRuns` (`postgres-operation-runs.ts:62`):

  ```sql
  SET LOCAL statement_timeout = '1500ms';
  SELECT version FROM content_publication_state WHERE id = 1;
  SELECT * FROM articles WHERE id = 'health-probe'
  ```

  - **One implicit transaction.** The statements go in one simple-protocol message, so they share one implicit transaction. `SET LOCAL` limits these reads alone and ends with them, so the pooled connection keeps its own setting. The reads cost one round trip.
  - **The reader path's statements.** The first read is `readPublicationVersion`'s statement. The second selects `*` from `articles`, as `getArticleBySlug` and `listArticles` do, so the privileges match.
  - **The id is written in.** A simple-protocol message takes no parameters, so the constant `health-probe` is part of the SQL. It has no quote, and the comment on `probeArticleId` (`:46-56`) says it must stay that way.
  - **The answer is checked.** `checkProbeAnswer` (`:106-120`) requires three results and a version that is a whole number of at least 0. That is the check `readPublicationVersion` makes, and the error message is the same. An answer of any other shape fails as "unexpected answer".
- **The connection** (`readAsReaderPages`, `:122-146`), taken with `pool.connect()`:
  - **Cancelled at the limit.** When PostgreSQL cancels a read at the limit (57014), the probe closes the connection (`release(true)`) and throws a `TimeoutError`. The check is then `down` with `timeout`, as for the runs read.
  - **Other failures.** Any other failure, a 42501 for example, also closes the connection and keeps its error. The check is `down` with `unavailable`.
  - **The abort signal.** The probe now honours it. When the health check stops waiting at 2 s while the read is still running, the probe rejects at once and closes the connection. This covers what the server-side limit cannot: a slow checkout before the read, or a cancel that cannot reach the site.
  - **A late connection.** One that comes only after the abort goes back to the pool unused, and no statement is sent on it.
  - **Success.** A read that works gives its connection back with `release()`.
- **The limit** (`databaseProbeStatementTimeoutMs = 1_500`, `:58-66`). It is exported for the tests.
  - It is above `defaultHealthSlowMs` (1 s). So a database that answers in 1 to 1.5 s still reads as `slow`: degraded, answered with 200, as `route.ts` documents.
  - It is under `defaultHealthTimeoutMs` (2 s). So a read stalled behind a lock is cancelled, and its connection closed, about half a second before the health check gives up.
  - `latestRunsStatementTimeoutMs` (1 s) was not reused. At 1 s, a database that answers in 1 to 2 s would turn from slow into down.
  - PostgreSQL 13 and later apply `statement_timeout` to each statement of a simple-protocol message separately; the project runs `postgres:18.4`. If both reads were slow, the probe's own abort at 2 s still closes the connection.
- **No `lock_timeout`.** The statement limit already ends a lock wait at 1.5 s.
  - A shorter lock timeout would end it sooner only by reporting a lock held for 1 to 1.5 s as down instead of slow. Readers wait through such a lock.
  - So it would not make the lock-wait case meaningfully faster without breaking the split between slow and down. The comment on the constant says so.
- **The in-memory runtime is unchanged.** With no pool, the probe still calls `readPublicationVersion()` and then `getArticle` in a content transaction (`:288-297`).
- **The doc.** The `healthProbesFor` comment (`:262-277`) says how each runtime is read.

### Tests

- **`runtime.test.ts`:**
  - **`answeringPool`** (`:98-155`) hands out a new connection per request.
    - Each records the statements sent on it, and whether it went back with `release()` or `release(true)`.
    - A statement still running when its connection is closed then fails, as pg fails it.
    - The pool answers the probe's message with pg's three results.
  - **Healthy** (`:268`): the probe sends exactly `probeReads`, once, on one connection, and gives it back.
  - **42501** (`:300`): the message is refused and the connection is closed. The rest is as before.
  - **New, the lock** (`:342`). The stand-in acts as PostgreSQL does: the probe's message waits for a lock held for `lockHeldMs`. It is cancelled with 57014 after the `statement_timeout` its own text sets, and with no `SET LOCAL` it never ends.
    - **Held throughout:** nothing is closed at 1,499 ms. At 1,500 ms the connection is closed, before the 2 s limit. The database is `down` with `timeout` and a `durationMs` of 1,500, and one warning is logged.
    - **Held for 1,200 ms:** the database is `degraded` with `slow`, the site is degraded, and the connection is given back.
    - It also pins the order: slow mark < statement limit < health limit.
  - **New, cut off** (`:402`): a read that never answers is still running at 1,999 ms. At 2,000 ms the connection is closed and the check is `timeout`. pg's late failure of the closed read is not left unhandled.
  - **New, a late connection** (`:436`): a connection that comes after the abort is given back unused, with no statement. The probe rejects with the abort reason.
  - **New, wrong answers** (`:460`): a missing version row, and one result instead of three, each give `down` with `unavailable` and log their own message. The connection is given back.
  - The old test "times the database check out when its article read does not answer" is replaced by the cut-off test. That test checks the same timeout and also the connection.
- **`route.test.ts`:** `postgresRuntime` (`:33-70`) answers the probe's message with three results. Every route test passes unchanged, including the 503 for a role refused `articles`.
- **`health.test.ts` and `container-smoke.test.mjs`** are unchanged and pass.

### Check results (worker, Node 24.18.0 by absolute path, two workers)

| Check | Result |
| --- | --- |
| Baseline at `9ff39e8`: the four files | 46 passed. |
| After the change: the same four files | 49 passed: one test replaced, four new. |
| Mutation M1: no `SET LOCAL` | 3 failed: the lock test (nothing closed at 1.5 s) and the two message pins. |
| M2: the read not raced with the abort | 1 failed: the cut-off test (nothing closed at 2 s). |
| M3: 57014 not mapped to `TimeoutError` | 1 failed: the lock test (`unavailable` instead of `timeout`). |
| M4: a late connection not given back | 1 failed: the late-connection test. |
| M5: the answer not checked | 1 failed: the wrong-answers test. |
| M6: the article read dropped from the message | 3 failed, the route's 503 test among them. `response.ok` was true, the audit's symptom. |
| `tsc --noEmit` for `packages/web/tsconfig.json` and for `tsconfig.test.json` | Passed. The route types from the lane's `next typegen` were current; no route changed. |
| ESLint, `--max-warnings 0`, on the three touched code files | Passed. |
| `prettier --check` on the three touched code files | Passed. `prettier --write` first reflowed `runtime.test.ts`. |
| `git diff --check` | Passed. |

Every mutation was reverted, and the final run is the 49 above. No full suite was run, as the brief asks.

### Integration case for the coordinator to run by hand

- **Why it is not in this round.** There is no PostgreSQL here. Every `*.integration.test.ts` file, existing or new, is outside the write set, so, as the brief says, this round has the unit tests only.
- **The case.** Add it to a new `packages/web/src/server/database/health-probe.integration.test.ts`, or to `operation-runs.integration.test.ts`. Set it up as that file does (`:36-52`): a schema per test, an `admin` pool with `max: 1`, an app pool with `-c search_path=<schema>`, then `applyContentMigrations`. Give the app pool an `application_name` so its sessions can be told apart.
  1. A `holder` session from `admin` runs `BEGIN`, then `LOCK TABLE "<schema>".articles IN ACCESS EXCLUSIVE MODE`.
  2. Run only the database probe, built by `healthProbesFor({ pool, repository }, undefined, null)`, through `checkHealth` with every other check set to null.
     - Do not run the full probe set. The job-queue probe also reads `articles`, with no limit, and keeps its connection (follow-up 1), so the connection checks below would fail because of it.
  3. Expect `database` to be `down` with `timeout`, with `databaseProbeStatementTimeoutMs` ≤ `durationMs` < `defaultHealthTimeoutMs`. The status is `down`.
  4. While the lock is still held, check four things:
     - `pool.waitingCount` is 0;
     - `pool.totalCount === pool.idleCount`, so no client is checked out;
     - waiting with `vi.waitFor`, no ungranted lock on `<schema>.articles` remains in `pg_locks`, because PostgreSQL ended the read (as `operation-runs.integration.test.ts:222-255` checks for `operation_runs`);
     - no session with the app pool's `application_name` is `idle in transaction` in `pg_stat_activity`.
  5. `ROLLBACK` and release the holder. The same probe then reports `database` `up`.
  6. On a pool with `max: 1`, `SHOW statement_timeout` gives the same value before and after a probe, as `operation-runs.integration.test.ts:262-279` checks for the runs read.
- **Also for the host**, as after the lane:
  - `pnpm test:content:integration`: `operation-runs.integration.test.ts:176` and `:218` expect `database` `up`, now through the new message;
  - the container smoke;
  - the browser suite. Its in-memory path is unchanged.

### Follow-ups

1. **The job-queue probe has the same failure mode, and predates blog-dudc.**
   - Its read (`jobs.ts:143-156`) lists every article in `repository.transaction`, with no server-side limit, and it ignores the probe's abort signal.
   - While another session holds `articles` in `ACCESS EXCLUSIVE` mode, each health check therefore keeps one more pooled connection after `/api/health` has answered. The image checks every 5 s (`Dockerfile:57`), so a lock held for about 40 s uses up the pool of eight.
   - Bounding it needs `jobs.ts` and `postgres-content-repository.ts`, which are outside this write set. It wants its own bead.
2. **Pending connection requests (minor, also older).**
   - The probe's `pool.connect()` cannot be withdrawn. A check that gives up while the pool is exhausted leaves one queued request, and that request gives its connection back unused when it is served.
   - The runs store shares one request per pool (`pooledConnection`, `postgres-operation-runs.ts:123`). That helper is outside the write set.
3. **Superseded in this worklog.** Fix round 1 replaces these earlier statements for the PostgreSQL runtime:
   - the reasons in section 1 for using the content port rather than SQL on the pool;
   - section 3's statement that the version read has no server-side limit;
   - the first proposal under "Follow-ups and proposals", which is now done.

## 2026-12-05 — coordinator host verification of fix round 1

- **Manual integration case** (a temporary `zz-coordinator-health-probe.integration.test.ts`, run once against the Compose PostgreSQL 18, then deleted; not committed):
  - with `articles` held `ACCESS EXCLUSIVE` by another session, the database probe alone reports `down` with `timeout`, after at least `databaseProbeStatementTimeoutMs` and before the health limit;
  - while the lock is still held, the pool has 0 waiting and every client idle, `pg_locks` shows no ungranted lock on `articles`, and no app session is `idle in transaction`;
  - after `ROLLBACK`, the probe reports `up`;
  - `SHOW statement_timeout` is unchanged after a probe on a one-connection pool.

  The case passed.
- **Host gates, Node 24.18.0:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,114; `pnpm test:content:integration` passed 118/118.
- **Container smoke:** every step passed again.
- **Follow-up filed:** **blog-tzxo** (P2). The job-queue probe's unbounded article read, found by the worker, needs `jobs.ts` and `postgres-content-repository.ts`, outside this write set.
