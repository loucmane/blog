# Roll back or forward-repair a migration

**Status:** Procedure for the reviewed migrations; not yet exercised on a hosted database

**Updated:** 2026-12-05

Read this before you apply a release that contains migrations, and before you undo one. It lists every forward migration in [`packages/web/migrations`](../../../packages/web/migrations/) with its down file, what that file destroys or refuses, the decision for a production database, and the application releases that expect the migration. The [deployment runbook](deployment.md) sends you here from its migration step. The [rollback rehearsal](rollback-rehearsal.md) exercises one rollback and one refusal on disposable fixtures.

## Choose between rollback and forward repair

The [target platform](../target-platform.md#rollback) rule applies: data rollback uses a verified restore or forward repair, never an unexamined destructive reset.

1. **Roll back the application first.** Redeploy the last known-good image ([container guide](../container.md#roll-back-an-image)). This needs no schema change when the target release already expects every applied migration (last column of the table). The first revision with a container build is `41e702f` (#169), and every image from it onward expects migrations 0001 to 0010 below. Images from `5034842` (#171) onward also expect 0011, which only adds a table, so an older image ignores it. Rolling back between retained images therefore never needs a down file.
2. **Forward-repair a defective migration.** Write a new reviewed forward migration with the next number, its own down file and a row here. It corrects the schema or the data, and you deploy it through the normal sequence. Never edit an applied migration: its ledger checksum would differ and the migration command stops.
3. **Restore lost or corrupted data** with the [restore steps](#restore-lost-rows) below. They restore the whole database into a new one. They carry over the subscriber records that changed after the backup when the damaged database's history proves each change. They stop, with a named reason, when they cannot account for a change.
4. **Run a down file only** when its row allows it for the data you have and the running release does not need the migration. A verified backup must also exist. Down files are reviewed reversal artifacts, not recovery tools: several destroy data, and one refuses on purpose.

The migration command applies every pending migration in one transaction, under an advisory lock, and checks every recorded migration against its reviewed checksum. A failed apply leaves nothing half-applied: correct the cause, then rerun the dry run. Only a connection lost during `COMMIT` leaves the outcome uncertain. The dry run then shows which IDs are recorded.

## Run a down file

Before you start:

- Install PostgreSQL 18 `psql` on the operator host. Connect as the migration role through libpq settings from the secret manager: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGSSLMODE=verify-full`, `PGSSLROOTCERT=system` and a mode-0600 `PGPASSFILE`. Set `DATABASE_URL` for the same role from the same secret entry, because the migration command reads only that. Use a direct connection for both, not a transaction pooler. Never put a connection URL or password in a command argument.
- Confirm that both name the same database. From the repository root of the release you are rolling back:

  ```sh
  node packages/web/scripts/migrate.mjs
  psql --no-psqlrc --command='\conninfo'
  ```

  **Pass:** `\conninfo` names the host, port and database of the dry run's `Target:` line. Stop on any difference.

- Take a verified independent backup after the last write you intend to keep: `backup:create`, then `backup:verify` ([backup runbook](../backup-restore.md#run-the-independent-backup)).
- Pause the publication-worker and outbox-drain schedulers and ask the owner to stop editing.
- Stop every pipeline and person that could run the migration command. Then hold the migration command's advisory lock for the whole rollback, because down files do not take it. In a second terminal, with the same libpq settings:

  ```sh
  psql --no-psqlrc --tuples-only --no-align \
    --command="SELECT pg_try_advisory_lock(hashtext('magazine-content-migrations'))" \
    --command="\prompt 'Holding the migration lock. Press Enter to release it. ' released"
  ```

  **Pass:** it prints `t` and waits. `f` means a migration command holds the lock now: stop and find it. While this session waits, an apply that starts anyway waits for it instead of re-applying what you roll back. If the session ends early, the lock is gone: check the dry run again before you continue.

- Roll the application back to a release that needs none of the migrations you will roll back (see their rows).

Roll back one migration at a time, newest first, and keep the list of IDs rolled back so far: it is the pending list you expect. Each down file except 0001's deletes its own ledger row. You cannot skip one, because the migration command refuses a ledger with an ordering gap.

For each migration, from the repository root of the release you are rolling back, with its ID in `migration`:

```sh
migration='<migration-id>'
node packages/web/scripts/migrate.mjs
psql --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
  --file="packages/web/migrations/$migration.down.sql"
node packages/web/scripts/migrate.mjs
```

**Pass:**

- The first dry run lists exactly the IDs rolled back so far, oldest first. Before the first down file, that is `Pending migrations (0)`.
- `psql` exits 0. With `ON_ERROR_STOP` it exits 3 when any statement fails or refuses, and `--single-transaction` then rolls the whole file back.
- The second dry run lists the same IDs plus the one you just rolled back, oldest first. After 0011 and then 0010, for example, it lists `0010_subscriber_privacy_events` and `0011_operation_runs` under `Pending migrations (2):`.

Stop on any other list: something applied a migration or changed the ledger in between. Record each dry run, the `psql` exit status and the backup set name, without connection details.

`0011_operation_runs.down.sql` and `0010_subscriber_privacy_events.down.sql` each run their own `BEGIN` … `COMMIT`. Run them without `--single-transaction`; their own transaction makes a refusal change nothing. If one exits 3 with its refusal, stop the whole rollback there. Nothing changed and that migration stays applied. No older migration can be rolled back past it, so forward-repair instead. The refusals are:

- 0011: `Cannot reverse operation runs while recorded backup or restore-drill runs exist.` ([0011 entry](#0011_operation_runs));
- 0010: `Cannot reverse subscriber privacy events while privacy history exists.` ([0010 entry](#0010_subscriber_privacy_events)).

To re-apply, release the lock first (press Enter in the second terminal), then use the normal apply:

```sh
node packages/web/scripts/migrate.mjs --apply --environment production
node packages/web/scripts/migrate.mjs
```

The apply re-applies every rolled-back ID in reviewed order, oldest first, in one transaction. It reports `Applied: <k>; already applied: <n>.`, where `<k>` is the number you rolled back; it cannot re-apply only some of them. The final dry run reports `Pending migrations (0)`. The checksums match because the SQL is the reviewed files, unchanged.

## Migration table

One row per forward migration. [`migration-runbook.test.ts`](../../../packages/web/tests/docs/migration-runbook.test.ts) fails when a forward migration has no row or no down file, or when a row names a migration that does not exist. A new migration needs a row in this form and a section with the same heading:

```md
| `NNNN_name` | [`NNNN_name.down.sql`](../../../packages/web/migrations/NNNN_name.down.sql) | What the down refuses or destroys | Roll back, Forward-repair or Restore, with the condition ([steps](#NNNN_name)) | Releases that expect it; expand, migrate or contract |
```

<!-- migration-rollback:start -->

| Migration                        | Down file                                                                                                             | When the down refuses or loses data                                                                                                                  | Decision on a production database                                                                                                              | Application rollback window                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `0001_content_foundation`        | [`0001_content_foundation.down.sql`](../../../packages/web/migrations/0001_content_foundation.down.sql)               | Loses all content: drops every content table. Fails while `article_authors` (0005) exists. Leaves its own ledger row                                 | Restore or forward-repair; never run the down on a database with content ([steps](#0001_content_foundation))                                   | Baseline: every PostgreSQL release since `8f7678e` (#39) needs it                                         |
| `0002_owner_auth`                | [`0002_owner_auth.down.sql`](../../../packages/web/migrations/0002_owner_auth.down.sql)                               | Loses the owner's account, passkeys and sessions, job time zones and revision titles. Setup stays closed, so the owner is locked out                 | Forward-repair; if the down ran on data, the restore stops ([steps](#0002_owner_auth))                                                         | Releases since `a346c90` (#49). Expand and migrate, but `previous_status` is required, so not expand-only |
| `0003_publication_version`       | [`0003_publication_version.down.sql`](../../../packages/web/migrations/0003_publication_version.down.sql)             | Loses only the publication counter, but current releases fail every reader request until it is re-applied                                            | Forward-repair; the down is data-safe only under a release older than `767efab` ([steps](#0003_publication_version))                           | Releases since `767efab` (#52). Expand-only                                                               |
| `0004_media_asset_animation`     | [`0004_media_asset_animation.down.sql`](../../../packages/web/migrations/0004_media_asset_animation.down.sql)         | Loses the measured `animated` flags, which is harmless, but current releases fail every media upload and media edit                                  | Forward-repair; the down is data-safe only under a release older than `b9c6c4b` ([steps](#0004_media_asset_animation))                         | Releases since `b9c6c4b` (#54). Expand-only                                                               |
| `0005_article_authors`           | [`0005_article_authors.down.sql`](../../../packages/web/migrations/0005_article_authors.down.sql)                     | Loses every byline (which authors are credited on which story, in order)                                                                             | Forward-repair; if the down ran on data, the restore stops ([steps](#0005_article_authors))                                                    | Releases since `094024a` (#84). Expand-only                                                               |
| `0006_search_query_support`      | [`0006_search_query_support.down.sql`](../../../packages/web/migrations/0006_search_query_support.down.sql)           | Loses no data: drops two indexes and `pg_trgm` when nothing else uses it. Current releases need `pg_trgm` for the search typo fallback               | Forward-repair; the down is data-safe only under a release older than `b6ea3b5` ([steps](#0006_search_query_support))                          | Releases since `b6ea3b5` (#148). Expand-only                                                              |
| `0007_outbox_retry_state`        | [`0007_outbox_retry_state.down.sql`](../../../packages/web/migrations/0007_outbox_retry_state.down.sql)               | Loses dead-letter marks and retry times. After a re-apply, former dead letters and backed-off failures are due at once, and their handlers run again | Forward-repair; if the down must run, save the retry state first and restore it before the drain resumes ([steps](#0007_outbox_retry_state))   | Releases since `b71e0f5` (#151). Expand-only                                                              |
| `0008_subscribers_consent`       | [`0008_subscribers_consent.down.sql`](../../../packages/web/migrations/0008_subscribers_consent.down.sql)             | Loses every subscriber, consent record, subscription history entry and token, and every confirmation email event                                     | Forward-repair; never run the down while any subscriber row exists ([steps](#0008_subscribers_consent))                                        | Releases since `175bf4d` (#155). Expand-only                                                              |
| `0009_distribution_telemetry`    | [`0009_distribution_telemetry.down.sql`](../../../packages/web/migrations/0009_distribution_telemetry.down.sql)       | Loses the aggregate page-view and Web Vitals history (aggregates only, no personal data)                                                             | Forward-repair; roll back only as the chain 0010 then 0009, when every prerequisite in its steps holds ([steps](#0009_distribution_telemetry)) | Releases since `2145a43` (#160). Expand-only                                                              |
| `0010_subscriber_privacy_events` | [`0010_subscriber_privacy_events.down.sql`](../../../packages/web/migrations/0010_subscriber_privacy_events.down.sql) | Refuses once any `exported` or `erased` subscription event exists; otherwise loses nothing                                                           | Forward-repair; the down is data-safe only before the first export or erasure ([steps](#0010_subscriber_privacy_events))                       | Releases since `ddf6331` (#163). Expand-only                                                              |
| `0011_operation_runs`            | [`0011_operation_runs.down.sql`](../../../packages/web/migrations/0011_operation_runs.down.sql)                       | Refuses once any backup or restore-drill run is recorded; otherwise loses nothing                                                                    | Forward-repair; the down is data-safe only before the first recorded run ([steps](#0011_operation_runs))                                       | Releases since `5034842` (#171). Expand-only                                                              |

<!-- migration-rollback:end -->

The commit in the last column introduced the migration; releases from it onward read or write what it adds. Expand-only means the migration only adds tables, nullable or defaulted columns, indexes or wider checks, so code from before it ignores the addition.

## Per-migration steps

### 0001_content_foundation

- **Forward:** creates the seventeen content tables: settings, authors, articles, revisions, autosaves, taxonomies, redirects, media, reusable blocks, publishing jobs, outbox, audit, idempotency records and search documents.
- **Down:** drops all of them with their rows. Media originals stay in object storage, orphaned. It does not delete its ledger row or the ledger table, and it fails while `article_authors` (0005) still references `articles`.
- **Decision:** never run the down on a database with content.
- **Forward repair:** a failed first apply leaves nothing behind, because the apply is one transaction; fix the cause and apply again. Correct a defective table with a new forward migration. Recover lost or corrupted rows with the [restore steps](#restore-lost-rows). If this down ran on content, the damaged database has lost its content tables, so the restore's inventory reports them as missing. The steps then stop, because nothing recorded proves what changed in a dropped table after the backup ([restore step 8](#restore-lost-rows)).
- **Disposable databases:** to reset a local or preview database, drop and recreate it instead of running this file. Running it leaves `content_schema_migrations` recording 0001, so the migration command would skip 0001 and then fail on 0002.
- **Application rollback window:** every release that uses PostgreSQL needs it.

### 0002_owner_auth

- **Forward:** creates `owner_users`, `owner_sessions`, `owner_accounts`, `owner_verifications` and `owner_passkeys`. Adds `publishing_jobs.previous_status`, backfilled from each article's status, then `NOT NULL` with a check. Adds `publishing_jobs.time_zone` (`NOT NULL DEFAULT 'UTC'`) and nullable `article_revisions.title` and `dek`.
- **Down:** drops the five owner tables, the two job columns and the two revision columns, then deletes its ledger row.
- **Loses:** the owner's account, password hash, passkeys, sessions and recovery tokens; each scheduled job's time zone and previous status; and each revision's title and dek snapshot. Setup does not reopen: its completion marker lives in `idempotency_records` (0001), so after a re-apply the owner has no account and setup stays closed.
- **Decision:** forward-repair. Never run the down on a database with an owner.
- **Forward repair:** fix authentication or scheduling defects with a new forward migration or a code release. If the down ran on real data, do not delete the setup completion record to reopen setup. Follow the [restore steps](#restore-lost-rows), which restore the whole database, because owner, job and revision rows have to stay consistent with one another. The down dropped the owner tables, so the inventory reports them as missing. The steps then stop, because nothing recorded proves what changed in a dropped table after the backup ([restore step 8](#restore-lost-rows)).
- **Application rollback window:** releases since `a346c90` (#49). `previous_status` is `NOT NULL` without a default, so code that predates it cannot insert publishing jobs.

### 0003_publication_version

- **Forward:** creates `content_publication_state` with one row (`id` 1, `version` 0).
- **Down:** drops the table and deletes its ledger row.
- **Loses:** only the counter. Current releases read it on every reader request (cache keys and slug resolution) and advance it with every publication change, so readers get errors while it is missing. A re-apply restarts it at 0.
- **Decision:** forward-repair.
- **Forward repair:** if the counter is ever reset, by a re-apply or a restore from an older backup, restart every application instance. Reader caches are scoped to their process, so a fresh process cannot reuse entries keyed by an earlier version number.
- **Application rollback window:** releases since `767efab` (#52). Expand-only.

### 0004_media_asset_animation

- **Forward:** adds the nullable `media_assets.animated` column, which records whether an original was measured as animated.
- **Down:** drops the column and deletes its ledger row.
- **Loses:** the measured flags. A re-apply leaves every row `NULL` ("not measured"), which current releases already handle by loading a variant before answering, so nothing wrong is served. Current releases name the column in every media insert and update, so uploads and media edits fail while it is missing.
- **Decision:** forward-repair.
- **Forward repair:** correct the column with a new forward migration. A `NULL` flag needs no repair.
- **Application rollback window:** releases since `b9c6c4b` (#54). Expand-only.

### 0005_article_authors

- **Forward:** creates `article_authors` (article, author and byline position).
- **Down:** drops the table and deletes its ledger row. Authors themselves stay in `authors`.
- **Loses:** every byline. Current releases read bylines for stories, author pages, related stories and the portable export.
- **Decision:** forward-repair.
- **Forward repair:** correct the table with a new forward migration. If the down ran on real data, follow the [restore steps](#restore-lost-rows). The down dropped `article_authors`, and with it every byline change since the backup, so the inventory reports the table as missing. The steps then stop, because nothing recorded proves those bylines ([restore step 8](#restore-lost-rows)).
- **Application rollback window:** releases since `094024a` (#84). Expand-only.

### 0006_search_query_support

- **Forward:** checks that `pg_trgm` is offered, creates it in schema `public`, and adds a trigram index on search titles and a newest-first covering index. When the extension is missing or in another schema, it stops with a reason and a hint, and nothing is applied.
- **Down:** drops both indexes, then drops `pg_trgm` when nothing else depends on it and the role may drop it (otherwise it keeps it with a notice), and deletes its ledger row.
- **Loses:** no data. Re-applying rebuilds the indexes. Current releases call `public.strict_word_similarity` for the typo fallback, so a search whose words match nothing fails while the extension is missing.
- **Decision:** forward-repair.
- **Forward repair:** if the apply refused, follow its hint: install the PostgreSQL contrib modules, run `ALTER EXTENSION pg_trgm SET SCHEMA public`, or ask a database administrator to run `CREATE EXTENSION pg_trgm WITH SCHEMA public`. Then apply again. Correct an index with a new forward migration.
- **Application rollback window:** releases since `b6ea3b5` (#148). Expand-only.

### 0007_outbox_retry_state

- **Forward:** adds `outbox_events.next_attempt_at` and `dead_lettered_at` and widens the status check with `dead_letter`.
- **Down:** turns every dead letter into a failed event (its reason stays in `last_error`), narrows the status check, drops both columns and deletes its ledger row.
- **Loses:** which events were dead letters, when they were set aside, and every retry time. After a re-apply those events are `failed` with no next attempt. The drain treats that as due at once: former dead letters run their handlers again, including email events, and failed events lose their backoff. Current releases read both columns when they claim events, so the drain fails while they are missing.
- **Decision:** forward-repair.
- **Forward repair:** correct retry state with a new forward migration. If the down has to run, keep the drain paused from before the down until the retry state is back. First save that state: event IDs, statuses and times, never payloads. Keep the file in the private incident record:

  ```sh
  psql --no-psqlrc --variable=ON_ERROR_STOP=1 \
    --command="\copy (SELECT id, status, next_attempt_at, dead_lettered_at FROM outbox_events WHERE status = 'dead_letter' OR next_attempt_at IS NOT NULL ORDER BY id) TO '/absolute/private/incident/outbox-retry-state.csv' WITH (FORMAT csv, HEADER)"
  ```

  After the re-apply, before the drain resumes, put it back. Every saved event is `failed` again by then, and the update restores its status, its next attempt and its dead-letter time:

  ```sh
  psql --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction --file=- <<'SQL'
  CREATE TEMP TABLE outbox_retry_state (
    id text PRIMARY KEY,
    status text NOT NULL,
    next_attempt_at timestamptz,
    dead_lettered_at timestamptz
  ) ON COMMIT DROP;
  \copy outbox_retry_state FROM '/absolute/private/incident/outbox-retry-state.csv' WITH (FORMAT csv, HEADER)
  UPDATE outbox_events AS event
  SET status = saved.status,
      next_attempt_at = saved.next_attempt_at,
      dead_lettered_at = saved.dead_lettered_at
  FROM outbox_retry_state AS saved
  WHERE event.id = saved.id AND event.status = 'failed';
  SQL
  ```

  **Pass:** both `\copy` commands print the same `COPY <n>`, and the update prints `UPDATE <n>` with that number. A smaller update count means an event changed in between: stop and compare with the saved file before the drain resumes.

- **Application rollback window:** releases since `b71e0f5` (#151). Expand-only.

### 0008_subscribers_consent

- **Forward:** creates `subscribers`, `subscriber_consents`, `subscription_events` (append-only through a trigger) and `subscription_tokens`.
- **Down:** drops the four tables and the trigger function, deletes every `email.subscription-confirm` outbox event (queued or completed), and deletes its ledger row. It does not refuse. The 0010 down has to run first, and it refuses once privacy history exists, so the reverse chain stops there.
- **Loses:** every subscriber address, consent record, subscription history entry and token, and every confirmation email event. The consent records are the magazine's proof of consent.
- **Decision:** forward-repair. Never run the down while any subscriber row exists.
- **Forward repair:** correct subscriber tables with a new forward migration. If the down ran on real data, follow the [restore steps](#restore-lost-rows), which restore the whole database, because consent and history rows have to stay consistent with the subscriber rows and the outbox. The down dropped the subscriber tables. An unsubscribe or erasure made after the backup is gone with them, and the restored copy would bring that address back. The inventory reports the tables as missing, and the steps stop. Nothing outside those tables records what changed in them after the backup: the down file also deleted the confirmation emails of the outbox ([restore step 8](#restore-lost-rows)).
- **Application rollback window:** releases since `175bf4d` (#155). Expand-only.

### 0009_distribution_telemetry

- **Forward:** creates `analytics_page_views_daily`, `web_vitals_daily` and the `telemetry_histogram_p75` function.
- **Down:** drops both tables and the function and deletes its ledger row. Its first line says to select the no-op sink before rolling back.
- **Loses:** the aggregate page-view and Web Vitals history. It holds aggregates only, no personal data, and new visits rebuild it from the re-apply onward.
- **Decision:** forward-repair. 0009 is not the newest migration, so its down file can run only after 0011's and 0010's, as the chain 0011, 0010, then 0009 in [Run a down file](#run-a-down-file). Run that chain only when all of these hold:
  - `0011_operation_runs.down.sql` can succeed: no backup or restore-drill run is recorded. After the first recorded backup that never holds again, so the chain stops before 0010.
  - `0010_subscriber_privacy_events.down.sql` can succeed: no `exported` or `erased` subscription event exists. Otherwise it refuses, and the chain stops before 0009.
  - The running release needs none of the three migrations. Current releases write aggregates from `/api/vitals`, which fails while the 0009 tables are missing, unless the release selects the no-op sink, `getAnalyticsSink('off')` in [`runtime.ts`](../../../packages/web/src/server/analytics/runtime.ts). They also write privacy events when the owner exports or erases a subscriber, which fails while 0010 is rolled back, and they read and record backup and restore-drill runs, which fails while 0011 is rolled back. Every container image since `41e702f` expects 0009 and 0010, so the chain first needs a new reviewed release that selects the no-op sink, and the owner must not need subscriber export or erasure until 0010 is applied again.
  - The owner accepts losing the aggregates.
  - The rollback holds the migration lock, checks the expected pending list after each down file, and re-applies all three migrations together.

  When any newer migration has to stay applied, including 0011 because a run is recorded and 0010 because privacy history exists or the release needs it, forward-repair instead.

- **Forward repair:** if the aggregates are needed, keep a copy in the private analytics record before any down file runs, for example with `psql --no-psqlrc --command="\copy analytics_page_views_daily TO 'page-views.csv' WITH (FORMAT csv, HEADER)"`. Do the same for `web_vitals_daily`. Correct a defect with a new forward migration.
- **Application rollback window:** releases since `2145a43` (#160). Expand-only.

### 0010_subscriber_privacy_events

- **Forward:** widens the `subscription_events` type check with `exported` and `erased`, and the matching consent check.
- **Down:** in its own transaction, takes an exclusive lock on `subscription_events` and refuses with `Cannot reverse subscriber privacy events while privacy history exists.` when any `exported` or `erased` event exists. Otherwise it restores the narrower checks and deletes its ledger row.
- **Loses:** nothing. It refuses rather than discard privacy history.
- **Decision:** forward-repair. Before the first export or erasure the down is data-safe, but current releases write privacy events when the owner exports or erases a subscriber, so those operations would fail. 0010 is not the newest migration: its down file can run only after 0011's, which refuses once any run is recorded.
- **Forward repair:** correct the checks with a new forward migration. A refusal is the intended outcome. Never delete or rewrite privacy events to make the down pass: the history is append-only and is audit evidence.
- **Application rollback window:** releases since `ddf6331` (#163). Expand-only.

### 0011_operation_runs

- **Forward:** creates `operation_runs`, one row per finished run of the backup or restore-drill command: its kind, outcome, fixed failure code, start and finish times, and for a drill the recovery point and time it measured. It adds an index on the latest run of each kind. No path, key, host, URL, set name or payload is stored.
- **Down:** in its own transaction, takes an `ACCESS EXCLUSIVE` lock on `operation_runs` and refuses with `Cannot reverse operation runs while recorded backup or restore-drill runs exist.` when any run is recorded. Otherwise it drops the table and deletes its ledger row.
- **Loses:** nothing. It refuses rather than discard the run history, which is recovery evidence.
- **Decision:** forward-repair. Before the first recorded run the down is data-safe, but current releases read the table for the health check and the owner job view, and the backup and drill commands record every run in it. While it is missing, health reports the `backup` and `restoreDrill` checks `unavailable`, and each backup keeps its set but exits 3 because its run was not recorded ([health reporting](../backup-restore.md#health-reporting)).
- **Forward repair:** correct the table with a new forward migration. A refusal is the intended outcome. Never delete or rewrite runs to make the down pass: the health check, the provider exit and the restore steps below rely on them to show that the scheduled backup ran.
- **Application rollback window:** releases since `5034842` (#171). Expand-only.

## Restore lost rows

Use this when a down file ran on real data, or when rows are lost or corrupted another way. It is small on purpose. It restores the whole database from a verified backup set into a new database, and lists what the damaged database holds that the restored copy lacks.

Subscriber records are privacy records. An unsubscribe, a consent withdrawal, an export or an erasure made after the backup must not be lost. So a reviewed plan carries the subscriber records that changed after the backup into the new database. It does so in one transaction, while the new database is still closed, and only when the damaged database's own history proves each change. No other row is merged: the owner accepts each other listed row as lost, or enters it again. The restored copy opens once every listed row is accounted for. Whenever these steps cannot account for a change safely, they stop. Each stop names its reason, and whether the damaged database may reopen or both databases stay closed. A reopen needs one more check of the damaged database, right before it: the reopen check of step 8.

The database and the media originals are restored together. A restored row names its original by key and SHA-256, so the bucket the application uses must hold every one of them before writes resume.

A whole-database restore moves the application to a new database, as a [provider exit](provider-exit.md) does, and uses that runbook's freeze and checks. Define the libpq services of its [Connect to both databases](provider-exit.md#connect-to-both-databases): `magazine-old` and the `magazine-old-app` services name the damaged database, and `magazine-new` and `magazine-new-app` the new database of step 3.

1. **Freeze the damaged database** with [step 6 of the provider exit](provider-exit.md#6-freeze-the-old-provider), items 1 to 8, as written there, and keep its freeze record. First run four checks of that runbook's [step 1](provider-exit.md#1-inventory-the-old-provider) against the damaged database, because step 6 relies on them: the database roles, the application connection roles, the lockout privileges and the application endpoints. Read its old database as the damaged one, and its write-enable checkpoint as step 10 below. The freeze pauses both schedulers and the scheduled backup, serves the maintenance page, lets worker runs finish and stops the application, then locks every application connection role out and proves it. Its probes and checks read only `pg_stat_activity`, `pg_roles` and the maintenance page. They therefore work after a down file dropped tables, as the down files of 0001 and 0008 do. Pausing the schedulers and owner edits is not enough on its own: the public subscription form still writes to the damaged database, and a subscription accepted there after the snapshot would be lost at the switch. The damaged database needs no final backup, because it stays unchanged. Record the freeze time, and keep the damaged database unchanged for investigation. To give up instead, reopen it as at the end of that step 6, but never after a source-side stop of step 8: that stop keeps both databases closed. From the inventory of step 7 on, reopen it only once the reopen check of step 8 passes, right before the reopen.
2. Choose the newest verified independent backup set that predates the damage. Restore it with the [local restore drill](../backup-restore.md#repeatable-local-drill) from the encrypted set into a fresh isolated loopback database and bucket. That proves the set. The drill keeps both targets, and its bucket holds the set's verified originals.
3. **Database.** For a whole-database restore, create an empty database on the provider with PostgreSQL 18 and `pg_trgm` available. Move the restored copy into it with the standard tools, as the migration role: `pg_dump --format=custom --no-owner --no-privileges` from the drill's target database, then `pg_restore --no-owner --no-privileges --exit-on-error --single-transaction` into the new database. The provider's point-in-time recovery into a new database is an alternative when its window covers the moment before the damage. The drill restores encrypted sets only into loopback targets; no command yet restores a set directly into a hosted database.
4. **Media originals.** Choose the bucket the application will use, and copy the originals into it from the drill's target bucket. Use an S3-compatible client, for example rclone with both remotes in a private configuration file.
   - Usually keep the live bucket. Originals are immutable, so copy in only the ones it lacks: `rclone copy --immutable --checksum 'drill:<drill-target-bucket>' 'live:<live-bucket>'`. With `--immutable`, rclone stops instead of replacing an object whose bytes differ. Investigate any such object before you continue.
   - If the live bucket is damaged too, create a new private bucket, copy every original into it the same way, and switch the application's media settings and the scheduled backup to it in step 9.
   - Never point the application at the drill's bucket. It is an isolated loopback target, removed after the drill.
5. **Give the new database an application role.** The restore copies no grants (`--no-privileges`), so no separate application role can read the restored tables yet. Use a role that the freeze did not lock out:
   - When the new database is in the same PostgreSQL cluster as the damaged one, create a new role for it, as [step 1 of the provider exit](provider-exit.md#1-inventory-the-old-provider) does, with `CREATE ROLE` and `\password` in `psql --dbname=service=magazine-new --no-psqlrc`, or through the provider. Roles belong to the whole cluster, so the locked-out role stays locked out, and nothing reaches the damaged database through it.
   - In another cluster, such as the provider's point-in-time recovery into a new branch, roles are separate: use the application's role there, or create it as above when it does not exist.

   Then grant the role its privileges and check its access with items 1 and 2 of [step 10 of the provider exit](provider-exit.md#10-start-and-check-the-new-provider-closed-to-the-public). Item 1 runs the same `GRANT` statements as that runbook's step 1, in `magazine-new`. Item 2 counts the stories and reads the health check's publication version as the role, through `magazine-new-app`, which passes on an empty magazine too. Both must pass before the application uses the new database in step 9.

6. **Check the database and the bucket together, before writes resume.** With `DATABASE_URL` set for the new database and the migration role, `node packages/web/scripts/migrate.mjs` must name the new database on its `Target:` line and report `Pending migrations (0)` for the release you will run. Then run the [media check](provider-exit.md#9-copy-and-check-media-originals), with `private_dir` set to the private directory and `new_bucket` to the chosen bucket's remote. It checks `magazine-new`, and must print `media check passed`. Compare the new database's row counts with the counts in the drill's evidence.
7. **List what the damaged database has that the restored copy lacks.** Compare by row identity, never by time. The application stamps a change before the change commits, and the backup reads one snapshot. So a change stamped before the set's `snapshotAt` can still commit after the snapshot, and a filter on timestamps would miss it. As the migration role, with `private_dir` set as in step 6:

   ```sh
   bash docs/deployment/runbooks/restore-inventory.sh "$private_dir/inventory"
   ```

   [`restore-inventory.sh`](restore-inventory.sh) reads `magazine-new`, then `magazine-old`, each in a read-only transaction, and changes nothing. It reads the damaged database last, so that its verdict rests on the newest read of it. On each side it lists the tables before it reads any, so a table that is missing on one side is reported as missing and not read, and the inventory goes on with the others. It identifies each row by its primary key. Each run writes its files into a new directory of its own inside `$private_dir/inventory`, named after the run's start time and process ID. `mkdir` refuses a directory that exists, so no two runs share a file, and a second run, at the same time or later, cannot change another run's files or verdict. The run prints `Run directory: <path>`, then the `report.txt` of that directory:
   - `missing in the frozen source: <table>` or `missing in the restored copy: <table>`;
   - `only in the frozen source: <table> <key>` for each row that the damaged database has and the restored copy lacks, in every table that both sides have;
   - for the subscriber tables (`subscribers`, `subscriber_consents`, `subscription_events` and `subscription_tokens`), also `only in the restored copy: <table> <key>`; `differs between the two sides: <table> <key>` for a row that both sides hold under the same key with other contents, which it finds by a SHA-256 fingerprint of each row; and each subscriber whose address was erased on one side only;
   - `erasure contradicted in the frozen source: subscribers <key>`, or `in the restored copy`, for each subscriber whose history on that side records an erasure that its rows there contradict: its row keeps an address, a `confirmed_at` or another status than `unsubscribed`, one of its consents is open, or a token of it is left.

   From the same snapshot, it also records facts about each subscriber record and each confirmation email of the outbox, which step 8 checks:
   - its subscriber, and the consent that it names; for a confirmation email, also the subscriber that its payload names;
   - its status, type or purpose;
   - whether it is erased, withdrawn or consumed, and for a used token, whether it was used between its `created_at` and its `expires_at`;
   - for a subscription event, its place in the history of its subscriber, by `created_at`, then by ID;
   - for a token, the place of its issue in that history: how many events of its subscriber were stamped before its `created_at`, and how many no later, because issuing a token writes no event. Also how long it was issued for: the time from its `created_at` to its `expires_at`;
   - fingerprints of the columns that the application never changes;
   - a fingerprint of each time that the application sets, such as `confirmed_at`, a consent's `granted_at` or an event's `created_at`, so that step 8 can match a change to the event that made it;
   - for a confirmation email, a fingerprint of the whole row, so that step 8 carries only the email that the inventory read. The inventory compares no outbox row between the two sides.

   It never records an address or a token.

   The last line is the verdict:
   - `STOP, keep both databases closed: a table is missing on one side; no recorded evidence proves its rows`: stop, as step 8 says for a source-side stop;
   - `RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh`: reconcile them in step 8, which also stops on a contradicted erasure;
   - `STOP, keep both databases closed: a database's rows contradict an erasure that its history records`: no subscriber record differs, but a subscriber's rows contradict the erasure that the history records, on both sides, since they hold the same rows. Stop, as step 8 says for a source-side stop;
   - `Inventory complete. Rows to account for: <n>`: no subscriber record differs, and every erasure that each side's history records shows in that side's rows. Account for the listed rows in step 8.

   Without one of these lines the inventory did not complete: correct the cause and run it again. Keep the run's `report.txt` with the private incident record. Step 8 reads the run's other files, so delete them only once the restore is accepted.

   The inventory cannot show a row that changed in place or was deleted after the snapshot, apart from the subscriber records, which it compares both ways and by contents. The restored copy holds such rows as they were at the snapshot. For example, an outbox event completed after the snapshot is pending again there, and the drain sends its email a second time. The email handlers check the subscriber again before they send. So once step 8 has carried the subscriber records over, nobody who unsubscribed or was erased after the snapshot receives that email.

8. **Reconcile the subscriber records, then stop or account for every listed row.** When the inventory's verdict is `RECONCILE`, plan the reconciliation, with `inventory_run` set to the run directory that the inventory printed:

   ```sh
   inventory_run='<inventory run directory>'
   bash docs/deployment/runbooks/restore-reconcile.sh "$inventory_run" "$private_dir/reconcile"
   ```

   [`restore-reconcile.sh`](restore-reconcile.sh) plans to make the restored copy's subscriber tables equal to the damaged database's, row by row, by identity. It does so only when the damaged database's own history, which is append-only, explains every difference as changes that the application made after the snapshot. A "new" event is one that only the damaged database holds, matched by its ID. For each subscriber, the script starts from the restored copy's state of it: its row, its consents and its tokens. It then replays the subscriber's new events in the order of the damaged database's history, by `created_at`, then by ID, each as the application applies it:

   | Event                    | Needs                                                                   | Changes the subscriber                                                                                         | Consents                                                    | Tokens                               |
   | ------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------ |
   | `confirmation-requested` | no subscriber yet, or a `pending` or `unsubscribed` one with an address | creates it `pending`; makes an `unsubscribed` one `pending`, with `confirmed_at` and `unsubscribed_at` cleared | opens the new consent that it names, of the same subscriber | none                                 |
   | `confirmed`              | a `pending` subscriber, one of its consents, and the token that it used | `confirmed`, `confirmed_at`                                                                                    | none                                                        | uses every unused confirmation token |
   | `unsubscribed`           | a `pending` or `confirmed` subscriber, and the token that it used       | `unsubscribed`, `unsubscribed_at`                                                                              | withdraws every open consent                                | uses every unused token              |
   | `exported`               | an address                                                              | nothing                                                                                                        | none                                                        | none                                 |
   | `erased`                 | an address                                                              | no address, no `confirmed_at`, `unsubscribed`, and `unsubscribed_at` when it had none                          | withdraws every open consent                                | deletes every token                  |

   Every transition also sets `updated_at`. The application writes a change and its event in one transaction, with one clock reading, so each time that the replay sets, a consent's `granted_at` included, is the time of its event. The plan is ready only when all of these hold:
   - every subscriber, consent and subscription event of the restored copy is still in the damaged database, and no event changed;
   - the replay ends with the damaged database's row, consents and tokens of each subscriber, exactly, and the columns that the application never changes, the address included, are unchanged, except that an erasure clears the address. So a new event whose effects the damaged database lacks stops the plan, as does a change that no new event makes, or a new event that the application never records in the state before it, such as a request of a confirmed subscriber. A subscriber without new events is the same on both sides;
   - every consent names the same subscriber on both sides, and a new event names only consents of its own subscriber;
   - every new `confirmed` or `unsubscribed` event has, in the damaged database, the token that the application used for it: a confirmation token of the event's consent, or an unsubscribe token, which the replay holds unused right before the event, and which was used at the event's time, no earlier than its `created_at` and before its `expires_at`. The application records neither event without that token. A later erasure deletes every token, so a missing token passes only when the subscriber's replay ends erased, which it does then whatever the event did. So a confirmation without its token never puts a reader on the list;
   - a token that only the damaged database holds is the one row without an event, because issuing a token writes none, and the email with its link has already gone out. The replay issues it where its `created_at` places it in the subscriber's history: after every event stamped before it, before every event stamped after it, and after every event that the restored copy holds, where the replay starts. An event stamped at the same time may come on either side. There, the application must be able to issue it: a confirmation token for a consent that is open then, of a `pending` subscriber, and an unsubscribe token to a `confirmed` one. From then on the replay holds it as it holds every token: the events after it use it or delete it, and only then can it authorize a confirmation or an unsubscribe. So a token dated before its consent was granted, after its consent was withdrawn, or while its subscriber could not receive it stops the plan. It must also expire when the application lets a token of its purpose expire. The application sets `expires_at` from `created_at` with one clock reading, and the lifetime of [`tokens.ts`](../../../packages/web/src/server/subscriptions/tokens.ts): three days for a confirmation token, and 365 days for an unsubscribe token, which the script mirrors and a test pins. So its `expires_at` must be its `created_at` plus that lifetime, exactly. It is then its true expiry, and a use before it is a use within the lifetime. A token whose expiry was moved, such as a confirmation token used four days after its issue with an expiry ten days after it, stops the plan: the replay never issues it, so it authorizes no event and does not travel;
   - on each side, every subscriber that the history there records as erased, by a new `erased` event or an older one, has no address, no `confirmed_at` and the status `unsubscribed` there, no open consent and no token. This holds even when the subscriber's rows are the same on both sides.

   A confirmation email of the outbox travels with the new consent it was queued for, in the state it has. The application queues it for that consent's subscriber, and names that subscriber in its `aggregate_id` and its payload: an email that names another stops the plan. The plan carries the email only as the inventory read it: it checks the email's fingerprint again when it reads the damaged database. Its handler checks the subscriber again before it sends. The plan carries no other row.

   Nothing is compared with the snapshot's time: the replay orders the new events by their own times, and matches each time only with the time of an event in the damaged database's own history. So a privacy change stamped before `snapshotAt` and committed after it is carried like any other change.

   The script reads the inventory's files, and both databases in read-only transactions: the restored copy first, and the damaged database last, so that its verdict rests on the newest read of the damaged database. It changes nothing. It reads the restored copy for exactly the rows it plans, and the damaged database for those rows and the fingerprint of every other row of its subscriber tables. Each must still be as the inventory read it, a confirmation email that it carries included: the replay cleared the damaged database's privacy records as the inventory read them, and a change after that, on either side, stops the plan. It writes into a new run directory of its own inside `$private_dir/reconcile`, as the inventory does, and prints `Run directory: <path>`, then that directory's `summary.txt`:
   - one line for each planned row, `insert:`, `update:` or `delete:` with its table and key, in the order the plan applies them;
   - or a `stop:` line for each record that it cannot carry.

   The last line is the verdict: `Plan ready. Rows to apply: <k>; rows left for the owner: <m>`, or a stop whose verdict line names its kind, `STOP, keep both databases closed: <reasons>` or `STOP, the frozen source may reopen: <reasons>`, as the stops below say.

   It never prints an address or a token. A token row's key is the SHA-256 that the database keeps in place of the token. The run directory also holds two more files:
   - `plan.sql`, which holds the rows that the plan carries, addresses included, as hexadecimal bind parameters, so it never leaves the private directory;
   - `expected-report.txt`, the report that the inventory must print after the apply.

   Keep `summary.txt` with the incident record. Delete the run's other files, `plan.sql` included, once the restore is accepted. A run that ends without its verdict line, on an error or a hangup, interrupt or termination signal, removes the working files that held rows. A run killed with `SIGKILL` cannot: delete its run directory.

   When the plan is ready, apply it to the restored copy in one transaction, while the copy is still closed to the public. Set `plan_run` to the run directory that the plan printed:

   ```sh
   plan_run='<reconcile run directory>'
   psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
     --quiet --tuples-only --no-align --file="$plan_run/plan.sql"
   ```

   **Pass:** `psql` exits 0 and prints `Plan applied: <k> rows as planned`, with the `<k>` of the summary.

   Before it sends any row, the plan checks that it runs in one transaction, and that it runs on the database that the inventory read as the restored copy: its name, OID and server start time. A plan pointed at another database stops there, and that database receives no row. Then it checks that the server would log none of its rows (see **Server log** below). Each of its statements sees every change committed before it starts: the plan sets the isolation level `READ COMMITTED` as its first statement, whatever default the database sets. It locks the subscriber tables and the outbox against every other writer until it ends, before it reads any row. So no other session can change a row between the plan's checks and its changes: a session that writes to these tables meanwhile waits until the apply ends. The plan waits a minute at most for a session that is already writing to them, then fails. It then checks:
   - that every row it changes is still as the inventory read it;
   - that it carries the damaged database's rows unchanged;
   - that no address would be held by two subscribers;
   - that every row it inserts names a subscriber, and a consent of that same subscriber, that the restored copy then holds;
   - that the restored copy still holds what the replay started from: for each subscriber whose records the plan changes, its row and every consent, event and token of it, unchanged ones included, as the inventory read them, and no other row of it. A consent or an event added after the plan, or an erasure, fails the apply.

   So none of its statements fails on a constraint, and the plan changes only the state that it replayed. After its changes, it checks that every planned row matches the damaged database. A failed check prints a fixed message, with a table and key at most, never a row. Any failure rolls the whole transaction back, and nothing changes: run the inventory and the plan again, once. A plan applies only once: a second apply fails its checks and changes nothing.

   **Server log.** The rows that the plan carries travel only as bind parameters, so no statement's text holds an address or a token. The plan sets `log_parameter_max_length_on_error` to 0, so an error report leaves the parameters out. Statement logging would still write every row that the plan loads, as a parameter. So before it loads any row, the plan reads the settings that apply to its session on the restored copy. It changes none of them, and it goes on only when all of these hold:
   - `log_statement` is `none` or `ddl`, and `log_min_duration_statement` is `-1`;
   - `log_min_duration_sample` is `-1` or `log_statement_sample_rate` is 0, and `log_transaction_sample_rate` is 0;
   - `log_parameter_max_length` is 0, or statement logging is off as above;
   - `debug_print_parse`, `debug_print_rewritten` and `debug_print_plan` are `off`;
   - neither `auto_explain` nor `pgaudit` is loaded: neither is named in `shared_preload_libraries`, `session_preload_libraries` or `local_preload_libraries`, and neither has defined its own settings. A role that may not read the first two lists still sees those settings.

   A setting that the role cannot read counts as logging. Otherwise the plan stops before it loads any row, with `restore-reconcile: the restored copy would log the rows of the plan (<settings>); turn that logging off and apply the plan again`. The message names the settings, never their values, and nothing changes. Never apply the plan with that logging on. Turn it off on the recovered database first, in the provider's console or with `ALTER DATABASE … SET`, for example `SET log_statement = 'none'`, which needs a role that may change that setting. Then apply the plan again: a new `psql` session reads the new settings. Set them back after the apply if the database needs them.

   An error that the checks do not foresee, such as a constraint that the restored copy has and the damaged database lacks, can still list a row in its detail. So the restored copy's server log belongs to the private incident record.

   Then run the inventory again, and compare its report with the plan's expectation:

   ```sh
   bash docs/deployment/runbooks/restore-inventory.sh "$private_dir/inventory"
   after_run='<new inventory run directory>'
   cmp "$plan_run/expected-report.txt" "$after_run/report.txt"
   ```

   **Pass:** `cmp` prints nothing and exits 0. The new report lists no subscriber record, and ends with `Inventory complete. Rows to account for: <m>`, with the `<m>` of the summary. It lists the rows left for the owner, and nothing else.

   Stop when any of these holds. Each stop is of one of two kinds, and its verdict line names the kind, which decides what may open after it.

   **Source-side stops: keep both databases closed.** Their verdict line begins with `STOP, keep both databases closed:`. Each shows that the damaged database's own records may be unsafe to serve, or comes before any check could clear them: the damaged database may lack privacy records, contradict an erasure, have lost a table, or hold a privacy record that its own history does not explain. Opening it could email a reader whose unsubscribe or erasure it lost, or keep an address that its history says was erased. So switch nothing: keep the site in maintenance, with both databases closed, the restored copy and the damaged database alike. These steps alone cannot resolve a source-side stop. The owner and the operator resolve by hand what the stop names, as listed below, and record each decision in the incident record before any database opens.
   - **A table is missing on one side** (the inventory's `STOP`), as after a down file that dropped it. What changed in that table after the snapshot is gone with it, and nothing recorded proves its rows. Only one thing would prove them: a complete copy of the table, taken from the damaged database after its last possible write and before the down file ran, with its row count and SHA-256 recorded at that time. No step here takes one. For the subscriber tables nothing else can stand in for it, because the 0008 down file also deletes every confirmation email of the outbox. The inventory stops before step 8 can check the damaged database's privacy records. Resolve: what each missing table held after the snapshot, and for a subscriber table, every unsubscribe and erasure after it, which neither database holds.
   - **The frozen source lacks privacy records that the restored copy holds** (the plan's `STOP`). This is a subscriber, consent or subscription event that only the restored copy holds, or a token that only it holds without an erasure of its subscriber in the damaged database's history. The damaged database's history is then incomplete, so a change after the snapshot may be lost as well. Resolve: why the damaged database lacks each listed record, and which change after the snapshot was lost with it.
   - **A privacy record changed in a way the application never makes.** Examples are:
     - a consent with another consent version, or another subscriber, and a subscription event that differs;
     - an address that changed or came back after an erasure;
     - a new event whose effects the damaged database lacks, such as an unsubscribe of a reader who is still confirmed there, with an open consent and an unused token;
     - a new event that the application never records in the state before it, such as a request of a confirmed subscriber, or a request or confirmation that names the consent of another subscriber;
     - a new confirmation or unsubscribe without the token that it used, such as a confirmation whose token is unused, used at another time or expired, or missing without a later erasure;
     - a `confirmed_at` at another time than its new `confirmed` event;
     - a token that only the damaged database holds, which the application could not issue at the time of its issue, such as a confirmation token dated before its consent was granted or after it was withdrawn, or an unsubscribe token dated while its subscriber was not confirmed;
     - a token that only the damaged database holds, whose `expires_at` is not its `created_at` plus the lifetime of its purpose;
     - a confirmation email that names another subscriber than the consent that it was queued for, in its `aggregate_id` or its payload.
   - **A privacy change has no matching event in the frozen source's history.** Examples are a withdrawal without a new `unsubscribed` or `erased` event, a new status without the event that leads to it, and a `confirmed_at` that changed with an export as the only new event. For this stop and the one above, either side may hold the damage, and nothing in either database tells which. Resolve: which side holds the true state of each listed record, from the owner's records and the readers' own requests.
   - **The frozen source's rows contradict an erasure that its history records** (the plan's `STOP`), **the restored copy's rows contradict an erasure that its history records** (the plan's `STOP`), or, when no subscriber record differs, **a database's rows contradict an erasure that its history records** (the inventory's `STOP`). That side's history records the erasure of a subscriber, but its row there still has an address, a `confirmed_at` or another status than `unsubscribed`, a consent is open, or a token is left. A damaged database can keep an erasure's event and lose its effect: carrying the event alone would record an erasure while the address survives. A restored copy that contradicts its own history is no state to replay from, and the plan does not replay its subscriber, so it cannot clear that subscriber's records on the damaged database either. Resolve: each listed erasure, completed on the database that is to open.
   - **The two sides' subscriber or outbox tables differ in their columns** (the plan's `STOP`). The plan stops before its replay, so nothing has checked the damaged database's privacy records. Resolve: which side's schema differs from the release's migrations, and why.
   - **The frozen source changed after the inventory** (the plan's `STOP`, and that of the check below). A read of the damaged database after the inventory found a privacy record that is no longer as the inventory read it: a row that changed, appeared or went. A confirmation email that the plan would carry counts too, for the check as for the plan. The replay cleared the records that the inventory read, not the ones that the damaged database holds now, so no check has cleared them. The freeze of step 1 keeps the damaged database unchanged, so something still writes to it. Resolve: what wrote to the damaged database after the freeze, and stop it, with the lockout of step 1 proved again. Then start again from the inventory of step 7. Neither database opens until a new plan is ready, which clears the damaged database as it is then, or a new inventory is complete. A new stop is handled as its own kind says.
   - **`cmp` reports a difference** after the apply. A database changed after the plan, or the apply did not do what it planned, and no check has cleared what changed. Resolve: what changed, and on which side.

   **Other stops: the damaged database may reopen.** Their verdict line, when they have one, begins with `STOP, the frozen source may reopen:`. They say nothing against the damaged database's privacy records: each comes only after the inventory found no subscriber record that differs, or after the plan explained every one that differs from the damaged database's own history and found every one of them still as the inventory read it. The plan reads the damaged database last, after the restored copy, so a change of the damaged database while the restored copy is read keeps both databases closed.
   - **The restored copy changed after the inventory** (the plan's `STOP`). The plan's second read found a row that it plans no longer as the inventory read it in the restored copy, and the damaged database's privacy records unchanged. Run the inventory and the plan again once, and stop if the plan stops again.
   - The apply fails again.
   - You cannot account for every row left for the owner.

   After one of these, switch nothing. Keep the site in maintenance, or reopen the damaged database as at the end of [step 6 of the provider exit](provider-exit.md#6-freeze-the-old-provider), but only once the reopen check below passes, right before the reopen. None of these stops lets it reopen by itself. Each rests on a read of the damaged database that grows stale while you decide, and an apply that fails again rests on the read of its plan, which came before the apply. Record the reports, the plan's summary and the decision in the incident record.

   **Reopen check.** Check the damaged database once more, right before you reopen it, while the lockout of step 1 is still in force. Reopen only when the check passes:
   1. **Keep the lockout in force.** Undo no line of the freeze record yet: no application connection role gets its login back, and the provider lifts no block. Prove the lockout again with items 6 and 7 of [step 6 of the provider exit](provider-exit.md#6-freeze-the-old-provider): no application connection role can log in, no other session is open in the damaged database, and the application's credentials are refused.
   2. **Check the damaged database.** Set `cleared_run` to the inventory run that the last plan read, or, when no plan ran, to the last inventory run of step 7:

      ```sh
      cleared_run='<inventory run directory>'
      bash docs/deployment/runbooks/restore-reconcile.sh --reopen-check "$cleared_run" "$private_dir/reconcile"
      ```

      It decides as the plan does, from that run's files: its replay must explain every subscriber record of the damaged database as that run read it. Then it reads the damaged database alone, in one read-only transaction: the fingerprint of every row of its subscriber tables, and of each confirmation email that the plan would carry, never a row itself. The damaged database must still hold exactly the privacy records that the run read, and each of those emails as the run read it: an email sent, retried or deleted since then stops the check. It reads nothing of the restored copy, which an apply or the checks of step 9 may have changed since. It changes nothing and plans nothing. It writes into a new run directory of its own, prints `Run directory: <path>`, then that directory's `summary.txt`.

      **Pass:** the last line is `Reopen check passed: the frozen source holds the privacy records that the replay cleared`. Any other last line is a source-side stop, `STOP, keep both databases closed: …`: switch nothing, keep both databases closed, and resolve it as the source-side stops above say. The script refuses an inventory run that ended with a stop, because such a run cleared nothing.

   3. **Reopen right away,** as at the end of step 6 of the provider exit. Its first item undoes the freeze record, which ends the lockout. Run nothing on the damaged database between the check and the reopen. If anything ran on it, prove the lockout again and repeat the check.

   Record the check's summary with the decision.

   Otherwise, account for the rows of the last report: these are the rows left for the owner. For each, record whether the owner accepts it as lost, or will enter it again by hand in the workspace after step 10. For example, the owner's sign-in sessions are lost, and the owner signs in again. Page-view and Web Vitals aggregates are lost too; they hold no personal data. An edit made after the snapshot shows as its revisions and audit events: the owner makes it again, or accepts its loss. Subscriber records are never in that list, because the plan carried them. No other row is copied from the damaged database into the new one.

9. **Check the restored copy before opening, closed to the public.** Keep the public on the maintenance page. First add a settings line to the freeze record of step 1: the secret-manager entries of the service's current `DATABASE_URL` and media settings, which a [reopen](provider-exit.md#6-freeze-the-old-provider) puts back. Then point the application's `DATABASE_URL` at the new database and the role of step 5, and its media settings at the chosen bucket when it changed. A container keeps the environment it was created with: start a new container from the same image under a new name, and leave the one that the freeze stopped as it is. Start it with the schedulers still disabled, reachable from the verifying machine only, as in [step 10 of the provider exit](provider-exit.md#10-start-and-check-the-new-provider-closed-to-the-public). The firewall or proxy sends only that machine to the application, and everyone else still gets the maintenance page (provider not chosen). From that machine, run the full [restore contract](../backup-restore.md#restore-drill) against it, with every check of item 3 of that step 10: health and the revision evidence, a published story with its images, owner sign-in with a draft preview and sign-out, the redirects, the schedule records, search, export generation and audit readability. Three of them use this restore's own evidence instead of the old database:
   - **Content kinds:** run that item's count of each kind on `magazine-new-app` alone. The new database holds the verified set, whose row counts step 6 compared with the drill's evidence, so a kind that counts `0` there is in its empty state. Rows that only the damaged database holds are those that step 8 carried over or accounted for.
   - **Export generation:** the drill of step 2 generated and validated the portable export of this set, and step 3 copied the drill's target. Its evidence records the export digest. The owner still exports one subscriber on the restored copy, or the check is not applicable when no subscriber has an address, as that item says. Here the incident record and its private directory take the place of the move record and the exit's private directory. Use an address that the owner holds. If the owner holds none, they first subscribe their own address from the verifying machine. That subscription is real and stays, its confirmation email goes out once the drain resumes, and it is one of the checks' own writes.
   - **Audit readability:** compare the count with the `audit_events` count in the drill's evidence, not with the damaged database, which can hold events from after the snapshot.

   Health alone is not enough. Its database check reads only the publication version, so it passes while sign-in, images, redirects or schedules are broken. Keep to the checks' own writes, as item 4 of that step 10 says.

   Then point the paused backup at the recovered pair with item 5 of that step 10, as written there. Read its new database as the database of step 3, and its new bucket as the bucket that step 4 chose, which is the live bucket when step 4 kept it. Read its step 11 as step 10 below. Its settings line joins the service's in the freeze record of step 1. The job's new source file names both targets: the new database, and the chosen bucket with a credential that may only list and get its objects. That is the job's current credential when step 4 kept the live bucket, and a new one for a replacement bucket. When step 10 resumes the job, it backs up the recovered pair, never the damaged database or a damaged bucket. A reopen points it back at its old source file instead.

   **Pass:** every check passes from the verifying machine, and a machine that the firewall does not admit still gets the maintenance page. Item 5's pass holds as well: the freeze record has the backup's settings line, the job's configuration names the new file, the job is still paused, and `backup:check` matched its effective configuration with the new database, as the source and where the job records its runs, and with the chosen bucket. If a check fails, correct the cause and check again, or stop as after one of the other stops of step 8: step 8 passed, so its checks cleared the damaged database's privacy records, and it may reopen once the reopen check of step 8 passes. A reopen then undoes the settings lines first, newest first, so that the backup job goes back to its old source file, and the service to the damaged database and its bucket, before maintenance ends.

10. **Open the restored copy: the write-enable checkpoint.** Only after every check of step 9 passes, search, export generation and audit readability included. First, still in maintenance, take the first backup of the recovered pair with the job's new source file of step 9, as [item 3 of step 13 of the provider exit](provider-exit.md#13-accept-and-decommission) says, with the incident record in place of the move record. It backs up the new database and the chosen bucket together. Without its set name in the incident record, stop: keep the site in maintenance. That backup ran from your shell, so it proves your shell's settings, not the job's. From the release that records backup runs (blog-0046.3), also have the scheduler run the job once, still in maintenance and with its schedule still paused: its run-now action, or one run scheduled a few minutes ahead (scheduler not chosen). When that run exits 0, match it to its row in the new database, as item 4 of that same step 13 says, with the start of this step in place of the step 11 checkpoint: the first backup above is the only one from a shell, and the scheduler's run must start at least one minute after that backup's second `date` time, as that item says. Run no other backup, and let no other person or pipeline run one, until the match passes. Without a match, stop: keep the site in maintenance, pause the job again, check its effective configuration as in step 9, and repeat the run. Then record the time in the incident record: this is the write-enable checkpoint. End maintenance, so that everyone reaches the application through the proxy or the host. Enable both schedulers, resume the scheduled backup, which step 9 pointed at the new database and the chosen bucket, and tell the owner to resume and to enter again the rows that step 8 marked.

    **Pass:** as in [step 11 of the provider exit](provider-exit.md#11-open-the-new-provider-the-write-enable-checkpoint). The canonical origin's health check passes, the first scheduler runs answer HTTP 200, stories that fell due during the freeze are published, and the owner can sign in and save. The incident record holds the set name of the first backup of the recovered pair and, from the release that records backup runs, the scheduler-run backup matched to its row in the new database, both from before the checkpoint. From the checkpoint on, the new database holds writes that the damaged one lacks, so going back is no longer a reopen. Keep the damaged database, with the lockout of its freeze record in place, until the owner confirms the content.

Record the following in the incident record, without content or credentials:

- the set ID, the freeze record and the freeze time;
- the inventory reports, the plan's summary, the apply's output and the comparison;
- each row left for the owner, with whether it was accepted as lost or entered again;
- the set name of the first backup of the recovered pair, and the logged times of the matched scheduler-run backup;
- the write-enable checkpoint time;
- the steps and the outcome.
