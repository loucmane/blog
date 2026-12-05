---
classification: internal
bead: blog-tzxo
---

# Job-queue health probe: a bounded read worklog

## 2026-12-05 — Scope

- Claimed `blog-tzxo` in `/home/loucmane/dev/blog-worktrees/blog-tzxo` on `codex/blog-tzxo-job-queue-health-probe-bound-its-article-read-so-a-lock-stal` at `c17ebda` (main, which includes blog-dudc, #179).
  - The first check passed: `pwd` is this worktree, the branch is the lane branch, and `git log --oneline -3` shows the #179 merge.
- `git status` also lists untracked entries such as `.bashrc`, `.gitconfig`, `.mcp.json` and some under `.claude/`.
  - They are `/dev/null` device nodes, owned by `nobody` and dated 29 Nov: the sandbox's mount points, not files of this lane.
  - They were left alone.
- **Write set.** Every edit is inside the admitted write set:
  - `postgres-content-repository.ts` and its test;
  - `runtime.ts` and its test;
  - `jobs.ts`;
  - this worklog.
- `jobs.test.ts` is unchanged. No commit, push or PR was made.

## The defect

- The job-queue probe read its records as the owner job view does, through `jobRecordSource(...).read()` (`jobs.ts:143-156` at the base). That read makes two transactions on the pool:
  - one `repository.transaction` that lists every article, outbox event and publication job;
  - one, through `PostgresOutboxStore.listDeadLetters`, for the dead letters.
- Neither had a server-side limit, and the probe ignored its abort signal.
- Suppose another session holds `articles` in `ACCESS EXCLUSIVE` mode:
  - the article read waits;
  - the health check gives up at 2 s, but the probe's pooled connection stays checked out until the lock goes;
  - the image checks every 5 s (`Dockerfile:57`), so about 40 s of lock uses up the pool of eight (`owner/runtime.ts:82`).
- blog-dudc fixed this failure mode for the database probe. This lane bounds the job-queue probe the same way.

## What changed and why

### 1. Transactions with limits (`postgres-content-repository.ts`)

- **`withTransactionLimits(limits)`** (`:1030-1051`).
  - It returns a copy of the repository on the same pool, whose transactions are limited. The repository it is called on is unchanged.
  - `TransactionLimits` (`:984-996`) holds two things:
    - `statementTimeoutMs`: how long PostgreSQL lets each statement run, waiting for a lock included;
    - `signal`: when it aborts, a running transaction gives up at once.
- **A limited transaction** (`limitedTransaction`, `:1130-1152`) takes its own pooled connection, as every transaction does. It sends the same statements as an unlimited one, plus one after `BEGIN`:

  ```sql
  BEGIN;
  SET LOCAL statement_timeout = '1500ms';
  SET CONSTRAINTS ALL DEFERRED;
  -- the reads
  COMMIT
  ```

  - **Cancelled at the limit.** PostgreSQL cancels a statement that waited longer (57014). The transaction then closes its connection (`release(true)`) and rejects with a `TimeoutError`. The health check reports that as `timeout`.
  - **The abort signal.**
    - When it aborts, the transaction rejects at once with the abort reason and closes its connection. A statement may still be running on that connection.
    - A transaction whose signal has already aborted asks for no connection.
    - A connection that comes only after the abort goes back to the pool unused, with no statement sent.
  - **Other failures**, a 42501 for example, also close the connection and keep their error.
    - No `ROLLBACK` is sent: it would queue behind a statement that may still run.
    - Closing the connection rolls the transaction back.
  - **Success** commits and gives the connection back with `release()`. `SET LOCAL` ends with the transaction, so the connection keeps its own `statement_timeout`.
- **The default path is unchanged for every other caller.** Those callers are `transaction`, `transactionOnConnection`, exclusive work, the outbox store and the subscriptions store.
  - Its statements moved into `inTransaction` (`:1154-1184`), which both paths share. A limited transaction therefore keeps the same semantics: deferred constraints, the publication-version bump and the exclusive session's checks.
  - The default path sends exactly the statements it sent before. On a failure it still rolls back and gives its connection back. The tests pin both (see Tests).
- **Guards** (`:1042-1051`):
  - **The limit must be a whole number of milliseconds above 0.** A `statement_timeout` of 0 turns the limit off. The value is written into the `SET LOCAL` statement, which takes no parameters, so this check also keeps that statement a plain integer.
  - **Work under an exclusive lock refuses limits.** It runs on its lock's own session, which has limits of its own. A limited copy would run its transactions on the pool, outside that session.
- **Only transactions are limited.** `readPublicationVersion` reads as before, and the job queue does not call it. The doc comment says so.

### 2. The job-queue probe reads through a limited copy (`runtime.ts`)

- **`jobQueueRecords`** (`:171-190`). On PostgreSQL the probe reads through `jobRecordsFor` over `repository.withTransactionLimits({ signal, statementTimeoutMs: jobQueueProbeStatementTimeoutMs })`. The in-memory runtime reads its store as before.
  - **Both reads are limited.** `outboxStoreFor` builds the dead-letter store on that same limited copy. `PostgresOutboxStore.listDeadLetters` reads through the repository's `transactionOnConnection`, so the dead-letter read is limited as well as the content transaction. `postgres-outbox-store.ts` is unchanged.
  - **Why the owner view's code, and not a separate SQL message as the database probe sends.**
    - The probe runs the owner view's own code: `jobRecordSource`, the content port's list reads and the outbox store's dead-letter query. By construction, the two read the same tables and columns and project them the same way.
    - A separate message would have copied four queries. One of them is private to `postgres-outbox-store.ts`, outside the write set, and the copies could drift.
- **The limit** (`jobQueueProbeStatementTimeoutMs`, `:69-77`) is the database probe's 1,500 ms, for the same reasons:
  - it is above `defaultHealthSlowMs` (1 s), so a read that answers in 1 to 1.5 s reads as `slow`: degraded, not down;
  - it is under `defaultHealthTimeoutMs` (2 s), so a read stalled behind a lock is cancelled, and its connection closed, about half a second before the check gives up.
  - It limits each statement. The check's own abort at 2 s bounds the read as a whole. That abort closes the connection of any read still running, for example when PostgreSQL's cancel cannot reach the site.
- **The probe** (`:331-337`) passes the health check's signal on.
  - `healthProbesFor` no longer builds one unlimited source up front.
  - Its doc comment (`:295-310`) says how the job queue is read.
- **The verdict is unchanged.**
  - A job-queue read that fails, is cancelled or is cut off makes only the job-queue check `down`, with `unavailable` or `timeout`.
  - Whether the site is down is still the database check's to say (`health.ts`, unchanged).
- **The owner job view (`/owner/jobs`) is unchanged.** `ownerJobViewFor` still reads through `jobRecordsFor(runtime)`: no limit, the same statements, the same round trips.

### 3. `jobs.ts`

- `jobs.ts:133-139`: the doc of `jobRecordSource` now says that the health probe reads through it over a limited repository. A read added there stays limited only if it goes through the repository or the outbox store. The code is unchanged.

## Tests

### `postgres-content-repository.test.ts`

- **`sessionPool`** (`:37-93`) opens one stand-in PostgreSQL session per connection.
  - **The lock.** While another session holds `articles`, a statement that reads it waits. It is cancelled with 57014 once it has waited as long as its transaction's `SET LOCAL statement_timeout` allows. With no such statement, it waits for good.
  - **What it records.** Each session keeps its statements, and whether it went back with `release()` or was closed with `release(true)`.
  - **Closing.** A statement still running when its connection is closed then fails, as in pg.
- **`:154`, statements.**
  - A limited copy sends `BEGIN`, `SET LOCAL statement_timeout = '1500ms'`, `SET CONSTRAINTS ALL DEFERRED`, the read and `COMMIT`. So does its `transactionOnConnection`, which the outbox store uses.
  - The repository's own transaction sends what it always did, with no limit.
  - Every connection goes back to the pool.
- **`:176`, the lock held for good.**
  - Nothing is closed at 1,499 ms.
  - At 1,500 ms the read rejects with a `TimeoutError` and its connection is closed. No `ROLLBACK` is sent.
  - Under the same lock, the repository's own transaction is still waiting another 60 s later, and still holds its connection. That is the defect, which stays the default for every other caller.
- **`:210`, abort.** With no time passing, the transaction rejects with the abort reason and closes its connection.
- **`:230`, a late connection.**
  - A connection that comes after the abort goes back unused, with no statement sent.
  - Once the signal has aborted, a new transaction asks for no connection.
- **`:259`, failure.**
  - A 42501 in a limited transaction closes the connection and keeps the error.
  - The repository's own transaction still rolls back and gives its connection back.
- **`:284`, guards.**
  - A limit of 0, -1, 1.5, NaN or infinity is refused.
  - So are limits for work under an exclusive lock. This goes through `tryExclusive`, with a stand-in standalone client.

### `runtime.test.ts`

- **`answeringPool`** (`:99-183`) also gives `query` the statement timeout that the open transaction set with `SET LOCAL`. `jobConnections` finds the job queue's connections. The existing tests are unchanged.
- **`:556`, the same reads as the owner view.** The probe and `jobRecordsFor` each run on their own pool.
  - The owner view sends `jobViewReads` (`:185-204`), as before.
  - The probe sends the same statements on two connections, each transaction with the limit after `BEGIN`.
  - It sends nothing outside a transaction: the pool's `query` count equals the statements on the connections.
  - Every connection goes back to the pool.
- **`:583`, the lock.** Another session holds `articles`. The stand-in makes every article read wait, and cancels it with 57014 at the statement timeout of its message or of its transaction.
  - **Held throughout.**
    - At 1,499 ms the content transaction's connection is still open. The dead-letter read does not touch `articles`, and its connection has already gone back.
    - At 1,500 ms that connection is closed.
    - The job queue is `down` with `timeout` and a `durationMs` of 1,500. So is the database, as blog-dudc's probe does, and the site is `down`.
    - Every connection went back or was closed, exactly once. Each of the two checks logged one warning.
  - **Held for 1,200 ms.** The job queue is `degraded` with `slow` and a `durationMs` of 1,200, and its connections go back to the pool.
  - It also pins the order: slow mark < statement limit < health limit.
- **`:655`, cut off.**
  - A publication-jobs read that never answers is still running at 1,999 ms.
  - At 2,000 ms its connection is closed, and the check is `down` with `timeout`.
  - The database is `up`, so the site is only `degraded`: the site's verdict stays the database's.
- **`:691`, late connections.**
  - Both of the probe's reads ask for a connection.
  - Each connection comes after the abort and goes back unused, with no statement sent.
  - The probe rejects with the abort reason.

### Files outside the write set

- `health.test.ts` and the health `route.test.ts` are unchanged and pass.
  - Their stand-ins answer the new `SET LOCAL` statement as they answer any other.
  - A refused statement still makes the job queue `down` with `unavailable`.

## Check results (worker, Node 24.18.0 by absolute path, two workers)

| Check | Result |
| --- | --- |
| Baseline before any edit: Vitest on `runtime.test.ts`, `jobs.test.ts`, `postgres-content-repository.test.ts`, `health.test.ts` and the health `route.test.ts` | 5 files, 62 tests passed. |
| After the change, the same five files | 72 passed, 10 of them new: 6 in the repository test, 4 in the runtime test. None failed or skipped. |
| Mutation M1: no `SET LOCAL` | 5 failed: 3 repository tests, 2 runtime tests. |
| M2: the transaction not raced with the abort | 2 failed: both abort tests. The repository's test timed out; in the runtime's, the connection was not closed at 2 s. |
| M3: 57014 not mapped to `TimeoutError` | 2 failed: both lock tests. |
| M4: a late connection not given back | 2 failed: both late-connection tests. |
| M5: a failed limited transaction given back instead of closed | 5 failed. |
| M6: the probe reads the unlimited repository, which is the defect | 4 failed: every new job-queue test in `runtime.test.ts`. |
| M7: the limits set on the repository itself, not on a copy | 3 failed. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. No route changed, so `next typegen` was not rerun. |
| ESLint, `--max-warnings 0`, on the five touched code files | Passed. |
| `prettier --check` on the five touched code files | Passed. |
| `git diff --check` | Passed. |

Every mutation was reverted, and the final run is the 72 above. No full suite was run, as the brief asks.

## Integration case for the coordinator to run by hand

- **Why it is not in this lane.** No `*.integration.test.ts` file is in the write set, and there is no PostgreSQL here.
- **Where.** A new `packages/web/src/server/database/health-probe.integration.test.ts`, or `operation-runs.integration.test.ts`.
- **Setup**, as that file does (`:41-52`):
  - a schema per test;
  - an `admin` pool with `max: 1`;
  - an app pool with `-c search_path=<schema>` and its own `application_name`;
  - then `applyContentMigrations`.

**The steps:**

1. A `holder` session from `admin` runs `BEGIN`, then `LOCK TABLE "<schema>".articles IN ACCESS EXCLUSIVE MODE`.
2. Run the job-queue probe alone: `checkHealth` over the probes of `healthProbesFor({ pool, repository: new PostgresContentRepository(pool) }, undefined, null)`, with every probe except `jobQueue` set to null.
   - The database probe also reads `articles`, bounded the same way (blog-dudc). Running the job queue alone keeps its numbers clear.
3. Expect `jobQueue` to be `down` with `timeout`, with `jobQueueProbeStatementTimeoutMs` ≤ `durationMs` < `defaultHealthTimeoutMs`.
4. While the lock is still held, check:
   - `pool.waitingCount` is 0;
   - `pool.totalCount === pool.idleCount`, so no client is checked out;
   - with `vi.waitFor`, no ungranted lock on `<schema>.articles` remains in `pg_locks`, since PostgreSQL ended the read (as `operation-runs.integration.test.ts:222-255` checks for `operation_runs`);
   - no session with the app pool's `application_name` is `idle in transaction` in `pg_stat_activity`.
5. Run the probe more times than the pool has connections, for example five times on the file's pool of four.
   - Each run is `down` with `timeout` in time, and step 4's checks still hold.
   - Before this change, each run kept a connection, and the later runs waited for one.
6. `ROLLBACK` and release the holder. The probe then reports `jobQueue` `up`.
7. On a pool with `max: 1`, `SHOW statement_timeout` gives the same value before and after a probe, as `operation-runs.integration.test.ts:262-279` checks for the runs read.
8. The owner view keeps no limit:
   - start `jobRecordsFor({ repository }).read()` while the holder has `articles`;
   - release the lock after about 2.5 s;
   - the read resolves after the release, with no timeout.

**Also for the host:**

- `pnpm test:content:integration`. `operation-runs.integration.test.ts:176`, `:218` and `:282` run the full probe set on PostgreSQL. The job queue now sends `SET LOCAL statement_timeout` inside its transactions, which PostgreSQL accepts there. They should pass unchanged.
- The container smoke. Its `/api/health` step against migrated PostgreSQL now runs the limited job-queue read.
- The browser suite. The in-memory runtime's path is unchanged.

## Follow-ups and proposals

1. **Pending connection requests.** This is older and minor; it was blog-dudc's follow-up 2.
   - pg-pool cannot withdraw a queued `connect()`. When the pool is exhausted, a check that gives up leaves one queued request per read: two for the job queue. Each request is served later and given back unused.
   - The runs store shares one request per pool (`pooledConnection`, `postgres-operation-runs.ts:123`). Using the same here needs that helper moved out of a file outside this write set.
2. **Three copies of the abort race.**
   - `unlessAborted` and the 57014 check now live in `runtime.ts`, `postgres-operation-runs.ts` and `postgres-content-repository.ts`.
   - A shared module, for example `server/database/abort.ts`, would need a new file outside the write set.
3. **The cost of the read.**
   - The probe reads every article, outbox event and publication job, as the owner view does.
   - With the per-statement limit, a table large enough that one read takes over 1.5 s makes the job queue `down` with `timeout`, where before it was `slow` up to 2 s. Either way the site is only `degraded`.
   - A cheaper probe query, such as counts and the oldest due job, would change the projection that the brief asks to keep. So it is only a proposal.

## 2026-12-05 — coordinator review and host verification

- **Diff review:**
  - `PostgresContentRepository.withTransactionLimits` returns a repository whose transactions run with `SET LOCAL statement_timeout`. The value is validated as a whole number of milliseconds above 0.
  - An abort rejects at once and closes the connection; a failure closes it; a late connection goes back unused.
  - The job-queue probe reads through it. `/owner/jobs` keeps the unlimited default path through the same `jobRecordSource`. The verdict semantics are unchanged.
- **Manual integration case** (a temporary `zz-coordinator-health-probe.integration.test.ts`, run once against the Compose PostgreSQL 18, then deleted):
  - with `articles` held `ACCESS EXCLUSIVE`, the database and job-queue probes both report `down` within the health limit, three rounds in a row;
  - while the lock is held, the pool has 0 waiting and every client idle, no ungranted lock on `articles` remains, and no app session is busy;
  - after `ROLLBACK`, both report `up`.

  The case passed.
- **Host gates, Node 24.18.0:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,161; `pnpm test:content:integration` passed 135/135.
- **Container smoke:** every step passed.
