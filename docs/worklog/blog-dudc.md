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
