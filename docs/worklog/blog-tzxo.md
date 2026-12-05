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

## 2026-12-05 — Fix round 1

- **First check.** It passed: `pwd` is this worktree, and `git log -1 --format=%h` is `86a66bc`.
- **The review.** Review blog-2y3t (`/home/loucmane/scratch/blog-tzxo/review-r1.md`) said HOLD, with two findings. This round fixes both.
- **Write set.**
  - Changed: `postgres-content-repository.ts` and its test, `runtime.ts` and its test, `jobs.ts` (its doc comment only), and this worklog.
  - Unchanged: `health.ts`, `postgres-operation-runs.ts` and `jobs.test.ts`.
  - The untracked sandbox entries noted under Scope are still there, and were left alone. No commit, push or PR was made.

### P1. A failed read left the other read holding its connection

- **Cause.**
  - The job-queue read runs its two transactions, the content and the dead letters, with `Promise.all` (`jobs.ts:146` at `86a66bc`, now `:148`). Both get the health check's signal.
  - When one rejects first, `health.ts:177-187` clears its only timer and never aborts that signal.
  - So the other transaction kept its connection: one stuck in `BEGIN` before `SET LOCAL`, which PostgreSQL never ends, or one on a stalled connection.
- **Fix** (`runtime.ts:171-207`, `jobQueueRecords`).
  - The probe makes its own `AbortController`, `ended`.
  - The limited repository gets `AbortSignal.any([signal, ended.signal])`, so the health check's abort still reaches every read, with its own reason.
  - `ended` is aborted in a `finally`. That covers every exit: success, the first failure, and the health check's abort.
  - **Timing.** The abort runs before the probe settles:
    - a read still waiting for its connection leaves the queue at once;
    - a read still running rejects at once and closes its connection (`release(true)`) one microtask later, before anything awaiting the probe resumes.
  - **The abort reason** is an `AbortError`, `jobQueueProbeEnded()` (`runtime.ts:171-174`). Nothing reports it: `Promise.all` has already rejected with the first failure.
- **The verdict is unchanged.** The probe still rejects with the first failure, a `TimeoutError` (`timeout`) or the error itself (`unavailable`).
  - `health.ts` is unchanged.
  - The in-memory runtime reads as before.
- **`jobs.ts:133-141`** (doc only). The two reads run at once, and the first to fail rejects the read without waiting for the other. The probe gives up the other one. A read added there is limited, and given up with the others, only if it goes through the repository or the outbox store.

### P2. An abort during checkout left the transaction pending

- **Cause.**
  - `limitedTransaction` awaited `pool.connect()` before it raced the signal.
  - The application's pool sets no `connectionTimeoutMillis` (`owner/runtime.ts:82`), so an abort could not end the wait.
  - Each timed-out probe could also leave two queued requests.
- **Fix** (`postgres-content-repository.ts:1024-1099`). `pooledConnection` and `requestConnection` follow the runs store (`postgres-operation-runs.ts:79-150`):
  - **Already aborted.** The signal has already aborted: it rejects at once and asks the pool for nothing.
  - **One request per pool.** Every limited repository on a pool shares one request (a `WeakMap` keyed by the pool). A transaction that finds a request waits for it and adds none.
  - **Abort while waiting.** The transaction leaves the queue and rejects at once with the abort reason, before the pool grants anything.
  - **A granted connection** goes to the oldest transaction still waiting; if none waits, it goes back to the pool unused, with no statement. If more still wait, the next request is made.
  - **A failed request** fails every transaction waiting on it, with its error. The next transaction asks again.
- **`limitedTransaction`** (`:1213-1234`) takes its connection through `pooledConnection`. A connection handed over just as its transaction gave up still goes back unused (`:1219-1223`, kept).
- **Docs.** `withTransactionLimits` (`:1110-1124`) and `TransactionLimits.signal` (`:989-993`) say so.
- **The default path is unchanged.** `transaction` and `transactionOnConnection` without limits still `await this.pool.connect()`, so `/owner/jobs` reads as it did.
- **What it costs.** The probe's two reads now get their connections one after the other; only the checkout is in turn, and the reads still run at once.
  - On a pool with idle connections, the second waits about a tick.
  - When the pool must open a connection for each, the second asks only once the first's is open: a few milliseconds locally.
  - The slow mark is 1 s.

### Tests

**`runtime.test.ts`**

- **Helpers.**
  - `InstantClient` (`:192-216`) is a client for a real pg `Pool`: it connects at once and answers every statement with no rows.
  - `jobQueueAlone` (`:218-228`) runs the job-queue probe with every other probe set to null, so every connection a test sees is one of its reads.
  - `deadLetterRead` (`:233-234`) picks out the dead-letter statement.
- **`:739`, updated** (it was "gives back unused the connections that come only after the job-queue check stopped waiting").
  - The probe rejects with the check's reason before the pool grants anything.
  - Its two reads waited on one request.
  - The one connection that request brings goes back unused, with no statement.
- **`:767`, new (P1, stuck in `BEGIN`).**
  - The content read sends only `BEGIN`, which never answers, so it never sets its limit. The dead-letter read is refused (42501).
  - With no time passing, the check is `down` with `unavailable` and a `durationMs` of 0.
  - By then, both connections are closed.
  - In the next 60 s nothing more is released: each connection went back exactly once.
- **`:805`, new (P1, the review's case).**
  - Another session holds `articles`. The dead letters' connection stalls.
  - At 1,499 ms nothing has been released.
  - At 1,500 ms PostgreSQL cancels the content read (57014). The check is `down` with `timeout` and a `durationMs` of 1,500, and both connections are closed. Before this round, the dead letters' connection stayed checked out.
  - Nothing more is released afterwards.
- **`:846`, new (P2, repeated timed-out probes).**
  - Setup: a real pg `Pool` with `max: 1`, its one client held, and no connection timeout, as in the application.
  - Five job-queue checks are each `down` with `timeout` at 2,000 ms, and `pool.waitingCount` stays 1 after each. Before this round it grew by two per check.
  - Once the client is released, the queued request's connection goes back unused: 0 waiting, 1 idle.
  - The next check is `up`, and the pool ends with 0 waiting, 1 idle and 1 in total.

**`postgres-content-repository.test.ts`**

- **`:230`, updated** (it was "hands back unused a connection that comes only after its signal aborted, and asks for none once it has").
  - When the signal aborts before the pool grants anything, the transaction rejects at once with the reason. `connect` was called once, and no session exists yet.
  - The session granted later goes back unused, with no statement.
  - Once the signal has aborted, a new transaction asks for nothing.
- **`:263`, new.**
  - Five limited copies, standing in for five checks, give up while the pool has nothing to hand out. Only one request is queued.
  - A transaction still waiting when the pool frees takes the connection that request brings, commits and gives it back.
- **`:300`, new.**
  - Three transactions at once on a free pool: never more than one request at a time, and every connection goes back.
  - A request that fails (53300) fails both waiting transactions with its error. The next transaction asks again.
- **`:333`, new.**
  - A connection that comes just as its transaction gives up goes back unused, with no statement.
  - The next waiting transaction gets its own connection and commits.

### Mutations

Each one was applied alone, then reverted. Afterwards both sources were compared with `cmp` against the fixed copies, and matched.

| Mutation | Result |
| --- | --- |
| M1: the probe does not abort its other read when it ends (P1) | 2 failed: runtime `:767` and `:805`. |
| M2: `await pool.connect()` before racing the signal (P2) | 5 failed: repository `:230`, `:263` and `:300`; runtime `:739` and `:846`. |
| M3: no abort check when the connection comes | 1 failed: repository `:333`. |
| M4: a connection no transaction waits for is not given back | 3 failed: repository `:230`; runtime `:739` and `:846`. |
| M5: a failed request does not fail its waiters | 1 failed: repository `:300`. |
| M6: a transaction that gives up stays in the queue | 4 failed: repository `:230` and `:263`; runtime `:739` and `:846`. |
| M7: no new request for the transactions still waiting | 15 failed. |

### Check results (worker, Node 24.18.0 by absolute path, two workers)

| Check | Result |
| --- | --- |
| Baseline at `86a66bc`: Vitest on `runtime.test.ts`, `jobs.test.ts` and `postgres-content-repository.test.ts` | 3 files, 51 tests passed. |
| After the fix: those three, plus `health.test.ts` and the health `route.test.ts` | 5 files, 78 passed: 72 as before, and 6 new (3 in each changed test file). None failed or skipped. |
| The two changed test files, run again | 38 passed. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. |
| ESLint, `--max-warnings 0`, on the five touched code files | Passed. |
| `prettier --check` on the five touched code files | Passed. |
| `git diff --check` | Passed. |

No full suite was run, as the brief asks.

### Integration cases for the coordinator to run by hand

These add to the earlier case. Use the same setup: a schema per test, the `admin` pool, and an app pool with its own `application_name`.

1. **P1 on PostgreSQL: one read fails while the other waits for a lock.**
   - Before the lock, run `ALTER TABLE "<schema>".outbox_events RENAME COLUMN dead_lettered_at TO dead_lettered_at_moved`. The dead-letter read, which names that column, then fails at once (42703). The content read does not name it.
   - A `holder` session runs `BEGIN` and `LOCK TABLE "<schema>".articles IN ACCESS EXCLUSIVE MODE`.
   - Run the job-queue probe alone. Expect `down` with `unavailable` well under 1.5 s.
   - Right after, while the lock is still held, check:
     - `pool.totalCount === pool.idleCount`: no client is checked out;
     - with `vi.waitFor`, no ungranted lock on `<schema>.articles` remains in `pg_locks`: the content read's session ended with its connection.
   - `ROLLBACK` the holder.
2. **P2 on PostgreSQL: repeated timed-out probes.**
   - On an app pool with `max: 1`, take its one client and hold it.
   - Run the job-queue probe five times. Each is `down` with `timeout` at about 2 s, and `pool.waitingCount` is 1 after each.
   - Release the held client. Soon after, the pool has 0 waiting and 1 idle, and the next probe is `up`.

### Follow-ups, updated

1. **Pending connection requests.**
   - The job queue's are bounded by this round.
   - The database probe still asks the pool directly (`readAsReaderPages`, `runtime.ts:142`). While the pool has nothing to hand out, each check that times out leaves one queued request. That is blog-dudc's code, and the review did not raise it.
   - One checkout shared by the database probe, the job queue and the runs store needs a shared module. That would be a new file outside this write set, for example `server/database/pooled-connection.ts`, and it would also remove the copy this round adds.
2. **Copies.** `pooledConnection` and `requestConnection` now live in `postgres-operation-runs.ts` and `postgres-content-repository.ts`; `unlessAborted` lives in three files. The shared module above would hold them.
3. **The cost of the read.** Unchanged, as above.

## 2026-12-05 — coordinator host verification of fix round 1

- **Manual PostgreSQL 18 cases** (a temporary `zz-coordinator-health-probe.integration.test.ts`, run once, then deleted; 3/3 passed):
  - **the earlier case:** with `articles` locked, the database and job-queue probes are both `down` within the limit, three rounds in a row. The pool is clean and nothing waits; both are `up` after release;
  - **P1:** with the dead-letter column renamed, so that read fails at once (42703), and `articles` locked, the job-queue probe is `down`/`unavailable` in under 1.5 s. No client is checked out, and no ungranted lock on `articles` remains: the stalled content read was ended too;
  - **P2:** on a pool of one connection, held by the test, five probes in a row are `down`/`timeout` with at most one pending request. After release, the pool returns to 0 waiting and 1 idle, and the probe is `up`.
- **Host gates, Node 24.18.0:** static passed (typecheck, lint, format:check); contract passed 29; unit with coverage passed 3,167; `pnpm test:content:integration` passed 135/135.
- **Container smoke:** every step passed.

## 2026-12-05 — Fix round 2

- **First check.** It passed: `pwd` is this worktree, and `git log -1 --format=%h` is `81fac53`.
- **The review.** Review blog-c1mu (`/home/loucmane/scratch/blog-tzxo/review-r2.md`) said HOLD on one P2. This round fixes it.
- **Write set.**
  - Changed: `postgres-content-repository.ts` (one condition and its comment), its test, and this worklog.
  - Unchanged: `runtime.ts`, `jobs.ts` and their tests.
  - The untracked sandbox entries noted under Scope are still there, and were left alone. No commit, push or PR was made.

### P2. Code run inside `release()` could add a second connection request

- **Cause.**
  - When a request brings a connection, `requestConnection` (`postgres-content-repository.ts:1047-1064`) clears `checkout.requested` (`:1051`). Only then does it give the connection back unused (`:1053`) or to the oldest waiting transaction (`:1054`). Afterwards it asked again whenever transactions still waited.
  - In pg-pool 3.14.0 (pg 8.22.0), `release()` emits `release` (`index.js:389`). It may then hand the connection to a queued request (`:428`): it emits `acquire` (`:340`) and, if that request's `connect` was given a callback, calls it (`:357`). All of this runs before `release()` returns.
  - A limited transaction started there found the flag clear and asked for its own connection. The branch then asked again: two requests on one pool. The reviewer reproduced this with pg 8.22.0.
  - The app registers no `release` listener today. The invariant, at most one pending request per pool, must not depend on that.
- **Fix** (`:1055-1057`). After the connection goes back or is handed over, the branch asks again only if transactions still wait and no request is pending (`!checkout.requested`). A transaction started inside `release()` keeps the request it made.
- **Handing over** (`waiter.accept`, `:1083-1086`) only removes an abort listener and resolves a promise, so no caller code runs there. The guard covers it anyway.
- **The failure branch** (`:1059-1062`) was checked and left unchanged.
  - It clears the flag and empties the queue (`splice(0)`) before it refuses anyone, and it never asks for a connection itself.
  - `waiter.refuse` (`:1087-1090`) only removes an abort listener and rejects a promise. So a transaction started from a refusal runs only after the branch returns; it finds no request and asks once.
  - Even a transaction started synchronously in that window would ask only once, since the branch asks for nothing after it. It is not in the spliced copy, so it is not refused with the old error.

### Test

**`postgres-content-repository.test.ts`**

- **`sessionPool`, updated** (`:37-96`).
  - The pool is now an `EventEmitter`.
  - Each connection's `release` first emits `release` on the pool (`:82`), so the pool's listeners run before `release()` returns, as pg-pool's do.
  - No other test listens, so the others run as before.
- **`:303`, new.**
  - The pool hands out a connection only when the test grants a request. On each request, it records how many are ungranted.
  - A check gives up while its request is queued, and rejects with its reason.
  - A `release` listener is registered, and the test grants the queued request. That connection goes back unused, with no statement. Inside that `release()`, the listener starts another limited transaction, which asks for its own connection.
  - Never more than one request is ungranted: `[1, 1]` (`:341`).
  - The test grants the second request. The listener's transaction commits on that connection and gives it back. `connect` was called twice, and no request is left ungranted.
  - Every transaction got a connection or its abort reason.

### Mutation

- With the guard removed (`:1057` back to `if (checkout.waiters.length > 0)`), the new test fails at `:341`: `expected [ 1, 1, 2 ] to deeply equal [ 1, 1 ]`. The other 11 pass.
- The source was then restored, and `cmp` against the fixed copy matched.

### Check results (worker, Node 24.18.0 by absolute path, two workers)

| Check | Result |
| --- | --- |
| Vitest on `postgres-content-repository.test.ts` | 12 passed: 11 as before, and 1 new. |
| The same, with the guard removed | 1 failed (the new test), 11 passed. |
| Vitest on the five related files: that one, `runtime.test.ts`, `jobs.test.ts`, `health.test.ts` and the health `route.test.ts` | 5 files, 79 passed: 78 as before, and 1 new. |
| `tsc --noEmit` on `packages/web/tsconfig.json` and on `tsconfig.test.json` | Passed. |
| ESLint, `--max-warnings 0`, on the two changed code files | Passed. |
| `prettier --check` on the two changed code files | Passed. |
| `git diff --check` | Passed. |

No full suite was run, as the brief asks. This worklog is outside `format:check`, which covers `packages/**`. Like the earlier sections, this one keeps compact tables, so a direct `prettier --check` flags the file, as it did before this round.

### Follow-ups, updated

1. **The runs store has the same window.**
   - `postgres-operation-runs.ts:98-113` clears its flag (`:102`) before `release()` (`:104`), and asks again without the guard (`:106`).
   - That file is outside this write set, and was left unchanged.
   - The same condition, with a test like `:303`, would close it. The shared module proposed in fix round 1's follow-ups would cover both.
2. **The review's playbook proposal** for `content-platform-backend`: keep the pending-request guard across `release()`, or recheck it before asking. The reviewer could not write it, and it is outside this round's write set too.
3. The other follow-ups stand.

## 2026-12-05 — coordinator host verification of fix round 2

- **Diff:** one guard in `requestConnection`, which re-requests only while no request is pending, and one regression test. The failure branch never re-requests, so it needs no guard.
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,168; `pnpm test:content:integration` passed 135/135.
- The container smoke and the manual PostgreSQL cases were not rerun: the change touches only the in-process request bookkeeping, which the regression test covers.
