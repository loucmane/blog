---
classification: internal
bead: blog-krr4
---

# Health probes integration test: the fixture's own pools close on every path worklog

## 2026-12-07 — Scope

- Claimed `blog-krr4` in `/home/loucmane/dev/blog-worktrees/blog-krr4` on `codex/blog-krr4-health-probe-integration-test-fixture-admin-and-observer-poo` at `0349eeb`.
  - That is main. It includes blog-4buh (#182), the test this lane changes.
  - The first check passed: `pwd` is this worktree, the branch is the lane branch, and `git log --oneline -5` shows #182.
- **The finding** (review blog-9o3u of blog-4buh, `~/scratch/blog-4buh/review-r3.md`; the operator shipped #182 and filed this):
  - the `admin` and `observer` pools ran their statements with `pool.query()`;
  - if one stalled, `afterEach` stopped waiting for `admin.end()` or `observer.end()` after its 10 s step;
  - but pg-pool's `end()` still waited for that connection, so a fixture statement and its connection could outlive the teardown.
- **Write set.** Only the two admitted files changed:
  - `packages/web/src/server/database/health-probes.integration.test.ts`;
  - this worklog.
- No production code changed, and no commit, push or PR was made.
- `git status` also lists untracked entries such as `.bashrc`, `.mcp.json` and some under `.claude/`. They are the sandbox's mount points, as in earlier lanes, and were left alone.

Line numbers below, up to the coordinator host check, are those of the test file at `1925703`. Fix round 1, at the end, changes how the fixture pools track their connections; its line numbers are those after that round.

## The fix

### The fixture's pools: bounded on the server, and their connections tracked

**`fixtureLimits`** (`:56-63`) sets three limits:

- `statementMs`, 5 s, and `lockMs`, 3 s. PostgreSQL ends any statement of a fixture session within 5 s, and any wait for a lock within 3 s (55P03). The lock limit is the shorter, so a statement that waits for a lock ends with 55P03.
- `connectMs`, 5 s. pg gives up opening a connection, or waiting for the pool's one connection, after 5 s.
- All three are under `cleanupStepMs` (10 s). So on a working database, a fixture statement that stalls ends before the cleanup would stop waiting for it.

**`FixturePool`** (`:214-251`) is a pg `Pool` of one connection. It replaces the two plain pools:

- It passes the limits as `statement_timeout`, `lock_timeout` and `connectionTimeoutMillis` (`:229-236`).
  - pg sends the first two as startup parameters (`lib/client.js:549-554`), so no statement of the session runs without them.
- Its sessions carry an `application_name` of their own, `<schema>_<role>` (`fixturePool`, `:308-316`), so `pg_stat_activity` tells them apart.
  - These names never match the app sessions' name, the schema itself, so `dropSchema` never ends a fixture session.
- **It keeps each connection it opens until that connection closes** (`open`, `:222` and `:237-242`).
  - pg-pool emits `connect` with each new client (pg-pool 3.14.0, `index.js:336-338`).
  - The client leaves `open` on its `end` event, which pg emits only once the socket has closed (`lib/connection.js:62-64`, `lib/client.js:198-224`).
- `closed()` (`:245-250`) resolves once every connection still in `open` has closed.
- The `instanceof Client` guard (`:239`) is only for the types: `@types/pg` types the event's client as `PoolClient`, which has no `connection`. pg's `Pool` makes every client with pg's `Client`, so the guard always passes.
  - `stallOnArticles` asserts `open.size` is 1 after the pool's first statement (`:490`), so a client that went untracked would fail both new cases.

**`admin` and `observer`** are now made with `fixturePool('admin')` and `fixturePool('observer')` (`:362`, `:365`). `fixtures` (`:281-282`, reset at `:360`) lists every fixture pool of the test, including any a case makes.

### The teardown: wait for the connections to close, and destroy any that does not

**`closeFixturePool`** (`:253-274`) replaces the two `end()` steps.

1. **One step** (`:264-268`):
   - it ends the pool, unless a case already did;
   - then it waits for every connection to close.
   - **Why both.** pg-pool's `end()` returns once no client is handed out. It does not wait for its idle connections to close: it asks them to close and resolves (pg-pool `index.js:133-145` and `:172-188`).
2. **If that step does not finish within its bound** (`:269-273`):
   - every connection still in `open` has its socket destroyed (`client.connection.stream.destroy()`), as `dropSchema` already does for the cleanup session;
   - a second bounded step then waits for those connections to close.

**`afterEach`** (`:389-390`) closes every pool in `fixtures` with it, at the same time, where it used to call `admin.end()` and `observer.end()`.

**`Cleanup`** takes the step bound in its constructor (`stepMs`, `:133-137`). It defaults to `cleanupStepMs`, so every existing use is unchanged. `cleanupStep` takes it as an argument (`:102-126`). Only the second new case passes a shorter bound.

### Why this gives the guarantee

After `afterEach` returns, no fixture statement is running and no fixture connection is open. That holds on every path:

- **A working database, and a fixture statement that stalls.** It can stall only by waiting for a lock or by running long. PostgreSQL ends it within 3 s or 5 s, and `pool.query()` then gives its client back.
  - pg-pool closes a client given back with an error, and every client given back once the pool is ending: it sends Terminate (`index.js:384-398`).
  - The step then waits for the socket to close. PostgreSQL leaves a backend's socket open until the process exits (`socket_close` in `pqcomm.c`), and the backend clears its `pg_stat_activity` entry before that, in its shared-memory exit callbacks.
  - So once the step finishes, the session is gone from `pg_stat_activity` too.
  - Everything happens within 5 s plus a round trip, inside the 10 s step.
- **A working database, and no stall.** Idle connections get Terminate from `end()`, and the step waits for them to close. A case's own checkouts, the lock holder and the blocker, are closed first by `afterEach`'s `release(true)`, as before.
- **A database that does not answer.** The server limits do not help there. The step gives up at 10 s, and every connection still open is destroyed. That covers both kinds:
  - a `pool.query()` still waiting for its statement. It then rejects with `Connection terminated unexpectedly`. pg-pool's own `error` listener for `pool.query()` gives the client back (`index.js:454-464`), so nothing goes unhandled;
  - an idle connection whose Terminate the server never answers. pg-pool's `end()` has already resolved for it, but its socket would otherwise stay half-closed.
- **Connecting.** pg-pool destroys a connection that has not opened within 5 s (`index.js:250-263`). Once a pool is ending, it opens no new connection.

### What the new limits do not cut short

Each fixture statement normally finishes in milliseconds:

- the admin's `CREATE SCHEMA` and case 3's `ALTER TABLE … RENAME COLUMN`;
- the holder's `BEGIN`, `LOCK TABLE … ACCESS EXCLUSIVE` and `ROLLBACK`;
- the teardown case's `CREATE SCHEMA … CREATE TABLE held`, and the blocker's `BEGIN` and `LOCK TABLE … ACCESS SHARE`;
- the observer's reads of `pg_locks` and `pg_stat_activity`. `to_regclass` takes no lock.

None of them waits for a lock in these cases. The 3 s lock limit still leaves room for a short wait behind autovacuum, which PostgreSQL cancels after `deadlock_timeout`, 1 s by default.

The three waits the brief names are not affected:

- **The lock-wait polling** (`reaching`, `settling`, `sessionsGone`).
  - These are client-side budgets for repeated observer reads, and each read takes milliseconds.
- **The 1.5 s statement limit under test.**
  - The probes set it with `SET LOCAL` on app sessions, and app pools get none of the fixture settings.
  - The lock those reads wait for is held by an admin session that sits idle in its transaction for the whole case: about 5 s in case 2's three rounds.
  - `statement_timeout` counts only while a statement runs, and `lock_timeout` only while a lock is awaited. The fixture sets no `idle_in_transaction_session_timeout`.
- **The teardown case's 2 s lock limit.**
  - It is the cleanup session's (`cleanupLimits`), which is unchanged.
  - The blocker it waits for is an admin session idle in its transaction, so no fixture limit ends it early. The case's assertions, exactly one failure with 55P03 and the timing, still hold.

`connectMs` also bounds a wait for the pool's one connection. No case asks `admin` or `observer` for a second connection while the first is out. The holder and the blocker hold admin's connection while the case uses only the observer and app pools.

The five existing cases and their assertions are unchanged. `waitingForArticles` gained an optional name (`:439-451`). The cases still call it without one, so it still counts app sessions.

## The new checks

The brief asked for one check. **There are two, in `describe('teardown')`.**

- The first is the brief's example, with the teardown's own 10 s bound.
- The second exercises the destroy fallback. On a working database the real bound never reaches it, because PostgreSQL's limits end a stalled statement first.
- Each takes about 3 s.
- If only one should stay, the second covers more of the new code.

Both use `stallOnArticles` (`:483-500`) inside `whileArticlesLocked`, so the admin holder keeps `articles` locked throughout:

- it opens the fixture pool's connection with `SELECT 1`, and asserts the pool tracks it;
- it starts `SELECT count(*) FROM "<schema>".articles` on that pool;
- it waits with `vi.waitFor` (`reaching`) until that session waits for the lock;
- it returns the statement's outcome, which keeps the failure handled.

`sessionsOf` (`:453-460`) lists a fixture pool's sessions in `pg_stat_activity`.

### Case: PostgreSQL ends the stalled statement, then the pool closes (`:670-684`)

`closeFixturePool` runs with the default bound. Then the case expects:

- no cleanup failure: the step finished within 10 s;
- the statement failed with 55P03: the fixture's lock limit ended it, with the lock still held;
- no connection left in `open`;
- **no session of the pool in `pg_stat_activity`, checked at once.** That is the brief's check: after teardown, no session of the fixture.

### Case: the cleanup gives up first, and destroys the connection (`:686-710`)

`closeFixturePool` runs with a `Cleanup` bound of 1 s. That is well before the 3 s lock limit, as with a database that does not answer within the step. Then the case expects:

- exactly one failure, `Cleanup: closing the stalled pool did not finish within 1000 ms.`;
- no connection left in `open`, at once: the socket is closed;
- the statement failed with `Connection terminated unexpectedly`: its connection closed under it;
- **then, with `vi.waitFor` for up to `statementMs`, no session of the pool in `pg_stat_activity`.**
  - PostgreSQL does not notice a closed connection while its session waits for a lock. No `client_connection_check_interval` is set, and it is 0 by default.
  - So the session stays until the fixture's lock limit ends its wait, about 3 s after it began. The lock is still held then.
  - This shows the server-side limits also end a session whose client has gone.

### Mutations, reasoned through

PostgreSQL could not be run here. The rows marked *checked in memory* were run against pg and pg-pool themselves; see the next section.

| Mutation | What fails |
| --- | --- |
| No `lock_timeout` or `statement_timeout` on the fixture pools | First case: the step gives up at 10 s, the statement fails with `Connection terminated unexpectedly`, not 55P03, and its session still waits for the lock, so it is still listed. Second case: the session waits for as long as the lock is held, so the `vi.waitFor` times out. |
| `statement_timeout` without `lock_timeout` | First case: 57014 at 5 s, not 55P03. The second still passes: the session goes at 5 s, within its wait. |
| No destroy fallback: return once the first step fails | Second case: the connection is still in `open`, and the statement ends with 55P03 at the lock limit, not with the closed connection. |
| No wait after the destroy | Second case: right after the close, the connection is still in `open`. The socket's close event comes on a later turn of the event loop. *Checked in memory: 1 still open.* |
| Connections not tracked, for example the `instanceof` guard failing | Both cases: `stallOnArticles` expects `open.size` 1. |
| The first step waits for `end()` alone, not for the connections to close | **Not caught by a case.** pg-pool's `end()` returns before its idle connections close (*checked in memory: 1 still open after `end()`*). In the first case, though, the stalled client is given back with an error, and pg-pool resolves `end()` only after that client has closed. So the gap is only for idle connections: `admin` and `observer` in every `afterEach`, which no case can observe from inside. |

### The client side, checked in memory

`/tmp/claude-1000/-home-loucmane-dev-blog-worktrees-blog-krr4/11f1e726-1c0d-4934-8e16-75fea42b3df4/scratchpad/fixture-teardown-check.mjs` is outside the repository.

- **What it is.** It copies `FixturePool`, `Cleanup` and `closeFixturePool` into plain JavaScript. It runs them with pg 8.22.0 and pg-pool 3.14.0 from this checkout, against a stand-in for PostgreSQL's wire protocol on an in-memory stream.
- **What it shows.** It checks what the client does, not what PostgreSQL does. Under Node 24.18.0:
  - **The server answers the stalled statement with 55P03.** The close finished with no failure, the outcome was 55P03, and nothing was left in `open`. The server got Terminate, then the stream closed. A second close of the same pool reported nothing.
  - **The server never answers it, with a 300 ms bound.** There was one failure, `… did not finish within 300 ms.` Nothing was left in `open` at once, and the outcome was `Connection terminated unexpectedly`.
  - **The same, without the wait after the destroy.** One connection was still in `open` right after the close.
  - **An idle connection whose Terminate the server ignores.** The close gave up, destroyed the connection, and left nothing in `open`.
  - **`end()` alone, with an idle connection on a server that answers.** The connection was still open when `end()` returned.
  - **No uncaught exception or unhandled rejection** in any of these.

### Bounds

- The teardown's worst case is unchanged, about 50 s with PostgreSQL not answering at all. The admin and observer pools still close in one 10 s step, at the same time.
- After a destroy, the wait for the closes takes a few turns of the event loop. Its step bound is only a guard.

### Known, not changed

- **A request still queued in a fixture pool is never served once the pool ends.** For example, a second observer read issued while a stalled one held the pool's connection.
  - pg-pool rejects it with `timeout exceeded when trying to connect` once `connectMs` has passed since it was queued.
  - It never reaches PostgreSQL and holds no connection, but it may reject shortly after `afterEach` returns.
  - Its caller still handles the rejection: a `vi.waitFor` or the abandoned case.
  - Before this change it would have stayed pending forever.
- **An idle fixture connection that the server ends unexpectedly** makes the pool emit `error`, which nothing listens to, as before. The run fails loudly. No teardown path ends a fixture session.
- **Out of scope, as the bead says:** `pg_trgm` lands in `public` on a fresh database. That is the shared pattern of every integration file that applies the content migrations.

## Checks (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `prettier --write`, then `--check`, on the test file | Passed. `--write` reflowed `cleanupStep`'s signature and the `.then` in `stallOnArticles`. |
| ESLint, `--max-warnings 0`, on the test file | Passed. |
| `tsc --noEmit --project tsconfig.test.json`, which covers the test file | Passed. |
| `tsc --noEmit --project packages/web/tsconfig.json` | Passed. |
| `git diff --check` | Passed. |
| The in-memory client check above | As described. It is not a test of the repository. |

- **Not run here: the integration test.** It needs PostgreSQL, which is not reachable from this sandbox. As the brief says, I did not try to reach it, and the coordinator runs the test on the host.
- **Expected on the host:**
  - this file now has 7 tests, so `pnpm test:content:integration` should count 143 if nothing else changed: 141 plus 2;
  - each new case takes about 3 s, under the 3 s lock limit;
  - cases 1 to 4 and the existing teardown case are unchanged.
- No full suite was run, as the brief asks.

## 2026-12-07 — coordinator host check

- **`health-probes.integration.test.ts`:** 7/7 on the Compose PostgreSQL 18, twice in a row, at load about 5 (27 s each). That is the five earlier cases plus the two new teardown checks.
- The full host gates follow after the HQ host hold (02:56 to about 05:20).

## 2026-12-07 — Fix round 1

**The finding** (review blog-tpi2, `/home/loucmane/scratch/blog-krr4/review-r1.md`, HOLD on one P2):

- `FixturePool` added a connection to `open` only on pg-pool's `connect` event. That event fires only after a successful startup (pg-pool 3.14.0, `index.js:336-338`, reached from `_afterConnect`).
- PostgreSQL may refuse a startup with an ErrorResponse, such as 53300, too many connections. Then:
  - pg 8.22.0 clears its connection timer and calls back with the error (`lib/client.js:395-406`, from `:421-424`);
  - pg-pool clears its own timer, takes the client off its list and fails the request (`index.js:266-284`);
  - neither ends nor destroys the socket.
- PostgreSQL itself closes the socket after a FATAL error. A peer that never does left the socket open, and `closeFixturePool` found nothing to wait for, so it reported success.

**Scope.**

- The first check passed: `pwd` is this worktree, and `git log -1 --format=%h` is `1925703`.
- Only the two admitted files changed: the test file and this worklog.
- No commit or push.

### The change

- **Each connection is tracked from the moment the pool makes it** (`trackedClient`, `:215-242`).
  - pg-pool makes each connection with `options.Client` when one is given (`index.js:95`, `:241`). `FixturePool` passes `trackedClient(open)` (`:267`).
  - The client's constructor adds it to `open` (`:224-228`), before pg-pool calls `connect`.
  - It leaves `open` on its `end` event, as before. pg emits that event once the socket has closed.
  - pg-pool's `connect` event and the `instanceof Client` guard are no longer used.
- **A startup that fails destroys its socket** (`:230-240`).
  - pg-pool connects each client with a callback (`index.js:266`).
  - The override wraps that callback: on an error, it destroys `connection.stream`, then passes the error to pg-pool.
  - Destroying a socket that is already closed does nothing, for example after ECONNREFUSED or a connection timeout.
  - The promise form of `connect`, which pg-pool does not use, is left as pg has it.
- **The teardown counts those connections.** `open` now holds every connection from creation until its socket closes. So:
  - `closed()` (`:278-283`) waits for a connection whose startup failed;
  - the fallback in `closeFixturePool` (`:303`) destroys a connection still starting up;
  - `closeFixturePool`, `Cleanup` and `dropSchema` themselves are unchanged.
- **`FixturePool` takes an optional `stream`** (`:255-263`, passed on at `:273`).
  - It is pg's own option, which makes each connection's socket. Only the new case uses it.
  - `open` is now set after `super()` (`:253`, `:264`, `:275`), because the client class needs the set first.
- **Doc comments** at `:244-250`, `:252`, `:278` and `:287` now say "made" where they said "opened".

The seven existing cases are unchanged. `stallOnArticles` still asserts that `open.size` is 1 after the pool's first statement (`:523`).

### The regression: a startup refused, with no transport close (`:747-801`)

The case has its own `describe`, after the PostgreSQL one. It needs no database, schema, app pool or `beforeEach`.

- **`startupRefused`** (`:747-757`) is PostgreSQL's ErrorResponse for a refused startup: FATAL, 53300, `sorry, too many clients already`.
- **`refusingSocket`** (`:759-777`) is an in-memory `Duplex` for the pool's `stream`.
  - It answers pg's startup message with `startupRefused` on a later turn, as a socket would.
  - It never closes.
  - It has the two socket methods that pg's Connection calls before the startup, `connect` and `setNoDelay` (`lib/connection.js:39-64`).
- **The case** (`:779-801`) runs `SELECT 1` on a `FixturePool` whose sockets refuse. Then it expects:
  - `open.size` to be 1 at once, before the startup has finished;
  - the query to fail with 53300;
  - `closeFixturePool`, with the default 10 s step, to report no failure;
  - `open` to be empty;
  - the one socket to be destroyed.

### Run with and without the fix

**Not run with vitest.**

- The worker's permission policy denied `vitest run` on this file, with `TASK42_CONTENT_INTEGRATION=1` and a placeholder `TASK42_DATABASE_URL`.
- I did not look for another way to run it.
- On the host, the case runs with the rest of the file.

**Run instead in a harness outside the repository**, as the brief allows for an in-memory check:

- **Where it is.** The policy also denied writing to `/work/blog-krr4`, so the harness is in this session's scratchpad: `/tmp/claude-1000/-home-loucmane-dev-blog-worktrees-blog-krr4/3ab34581-79d5-4167-b366-2e313e0a713a/scratchpad/fixture-startup-refused-check.mjs`.
- **What it is.**
  - It copies `cleanupStep`, `Cleanup`, `trackedClient`, `FixturePool`, `closeFixturePool`, `startupRefused`, `refusingSocket` and the case into plain JavaScript. The code is the same except for the types.
  - It records each of the case's five expectations, rather than stopping at the first that fails.
- **How it ran.** `/home/loucmane/.local/share/fnm/node-versions/v24.18.0/installation/bin/node <harness>`, with pg 8.22.0 and pg-pool 3.14.0 from this checkout. No network, no PostgreSQL.

The case, run against four fixture pools:

| Fixture pool | The case | What happened |
| --- | --- | --- |
| **Fixed** (this round) | Passes. | `open` was 1 at once, and the query failed with 53300. The socket was already destroyed when the query failed. No cleanup failure, and `open` empty. |
| **Round 0** (`1925703`), given the same `stream` | Fails at the first expectation, `open.size` 1: it was 0. The socket expectation fails too. | 53300, `totalCount` 0 and `open` 0. **No cleanup failure, and the socket still open.** This is the reviewer's finding. |
| Tracked from creation, but not destroyed | Fails at "no cleanup failure". | `Cleanup: closing the refused pool did not finish within 10000 ms.` The fallback then destroyed the socket. |
| Destroyed, but tracked on the `connect` event | Fails at `open.size` 1: it was 0. | The socket was destroyed, and nothing was reported. |

**The earlier round's teardown paths still hold.** The harness reran them against the fixed pool, on an in-memory server that accepts the startup. They behave as in round 0:

- **A statement, then a close.** `open` was 1, then 0. No failure. The server got the startup, `Q`, then Terminate.
- **A stalled statement the server ends with 55P03 at 300 ms.** No failure, and `open` empty.
- **A statement never answered, with a 300 ms step.** One failure. The socket was destroyed, the statement failed with `Connection terminated unexpectedly`, and `open` was empty.
- **An idle connection whose Terminate the server ignores, with a 300 ms step.** One failure. The socket was destroyed, and `open` was empty.
- There was no uncaught exception or unhandled rejection in any run.

**A harness bug, fixed before these results.** The first run stopped silently in the working-server paths.

- My copy of the stand-in server had dropped the `ref` and `unref` stubs.
- pg-pool calls `ref` when it hands out an idle client again (`index.js:161`).
- With the stubs restored, the harness ran as above.
- The new case's socket does not need them: its connection never becomes idle.

### Checks (worker, Node 24.18.0 by absolute path)

| Check | Result |
| --- | --- |
| `prettier --check` on the test file | Passed. |
| ESLint, `--max-warnings 0`, on the test file | Passed. |
| `tsc --noEmit --project tsconfig.test.json` | Passed. |
| `tsc --noEmit --project packages/web/tsconfig.json` | Passed. |
| `git diff --check` | Passed. |
| The harness above | As described. It is not a test of the repository. |

- **Not run here: the integration file.** Its seven cases need PostgreSQL, and vitest was denied.
- **Expected on the host:**
  - this file now has 8 tests, the seven plus the new one;
  - so `pnpm test:content:integration` should count 144, if nothing else changed;
  - the new case takes milliseconds and never connects to PostgreSQL.
- No full suite was run.

## 2026-12-07 — coordinator host verification of fix round 1

- **`health-probes.integration.test.ts`:** 8/8 on PostgreSQL 18, twice in a row, at load about 6 (27 s each).
- **Host gates, Node 24.18.0:** static passed; contract passed 29; unit with coverage passed 3,169; `pnpm test:content:integration` passed 144/144.
- **The regression** (worker's harness, kept outside the repo): it passes with this round's fix. It fails on 1925703 and on both partial fixes.
