# Roll back or forward-repair a migration

**Status:** Procedure for the reviewed migrations; not yet exercised on a hosted database

**Updated:** 2026-11-23

Read this before you apply a release that contains migrations, and before you undo one. It lists every forward migration in [`packages/web/migrations`](../../../packages/web/migrations/) with its down file, what that file destroys or refuses, the decision for a production database, and the application releases that expect the migration. The [deployment runbook](deployment.md) sends you here from its migration step. The [rollback rehearsal](rollback-rehearsal.md) exercises one rollback and one refusal on disposable fixtures.

## Choose between rollback and forward repair

The [target platform](../target-platform.md#rollback) rule applies: data rollback uses a verified restore or forward repair, never an unexamined destructive reset.

1. **Roll back the application first.** Redeploy the last known-good image ([container guide](../container.md#roll-back-an-image)). This needs no schema change when the target release already expects every applied migration (last column of the table). The first revision with a container build is `41e702f` (#169), and every image from it onward expects all ten migrations below. Rolling back between retained images therefore never needs a down file.
2. **Forward-repair a defective migration.** Write a new reviewed forward migration with the next number, its own down file and a row here. It corrects the schema or the data, and you deploy it through the normal sequence. Never edit an applied migration: its ledger checksum would differ and the migration command stops.
3. **Restore lost or corrupted data** with the [restore steps](#restore-lost-rows) below.
4. **Run a down file only** when its row allows it for the data you have and the running release does not need the migration. A verified backup must also exist. Down files are reviewed reversal artifacts, not recovery tools: several destroy data, and one refuses on purpose.

The migration command applies every pending migration in one transaction, under an advisory lock, and checks every recorded migration against its reviewed checksum. A failed apply leaves nothing half-applied: correct the cause, then rerun the dry run. Only a connection lost during `COMMIT` leaves the outcome uncertain. The dry run then shows which IDs are recorded.

## Run a down file

Before you start:

- Install PostgreSQL 18 `psql` on the operator host. Connect as the migration role through libpq settings from the secret manager: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGSSLMODE=verify-full`, `PGSSLROOTCERT=system` and a mode-0600 `PGPASSFILE`. Never put a connection URL or password in a command argument.
- Take a verified independent backup after the last write you intend to keep: `backup:create`, then `backup:verify` ([backup runbook](../backup-restore.md#run-the-independent-backup)).
- Pause the publication-worker and outbox-drain schedulers and ask the owner to stop editing. Make sure no other migration command is running: down files do not take the migration command's advisory lock.
- Roll the application back to a release that does not need the migration (see its row).

Roll back one migration at a time, newest first. Each down file except 0001's deletes its own ledger row. Skipping one leaves an ordering gap, and the migration command refuses to continue past a gap.

From the repository root of the release you are rolling back, with `DATABASE_URL` set for the same migration role:

```sh
node packages/web/scripts/migrate.mjs
psql --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
  --file=packages/web/migrations/<migration-id>.down.sql
node packages/web/scripts/migrate.mjs
```

The first dry run must report `Pending migrations (0)`. `psql` must exit 0. With `ON_ERROR_STOP` it exits 3 when any statement fails or refuses, and `--single-transaction` then rolls the whole file back. The second dry run must list exactly the rolled-back ID under `Pending migrations (1):`. Record both dry runs, the `psql` exit status and the backup set name, without connection details.

`0010_subscriber_privacy_events.down.sql` runs its own `BEGIN` … `COMMIT`. Run it without `--single-transaction`; its own transaction makes a refusal change nothing.

To re-apply a rolled-back migration, use the normal apply and confirm that nothing is pending:

```sh
node packages/web/scripts/migrate.mjs --apply --environment production
node packages/web/scripts/migrate.mjs
```

The apply reports `Applied: 1; already applied: <n>.`, and the final dry run reports `Pending migrations (0)`. The checksums match because the SQL is the reviewed file, unchanged.

## Migration table

One row per forward migration. [`migration-runbook.test.ts`](../../../packages/web/tests/docs/migration-runbook.test.ts) fails when a forward migration has no row or no down file, or when a row names a migration that does not exist. A new migration needs a row in this form and a section with the same heading:

```md
| `NNNN_name` | [`NNNN_name.down.sql`](../../../packages/web/migrations/NNNN_name.down.sql) | What the down refuses or destroys | Roll back, Forward-repair or Restore, with the condition ([steps](#NNNN_name)) | Releases that expect it; expand, migrate or contract |
```

<!-- migration-rollback:start -->

| Migration                        | Down file                                                                                                             | When the down refuses or loses data                                                                                                    | Decision on a production database                                                                                                         | Application rollback window                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `0001_content_foundation`        | [`0001_content_foundation.down.sql`](../../../packages/web/migrations/0001_content_foundation.down.sql)               | Loses all content: drops every content table. Fails while `article_authors` (0005) exists. Leaves its own ledger row                   | Restore or forward-repair; never run the down on a database with content ([steps](#0001_content_foundation))                              | Baseline: every PostgreSQL release since `8f7678e` (#39) needs it                                         |
| `0002_owner_auth`                | [`0002_owner_auth.down.sql`](../../../packages/web/migrations/0002_owner_auth.down.sql)                               | Loses the owner's account, passkeys and sessions, job time zones and revision titles. Setup stays closed, so the owner is locked out   | Forward-repair; restore if the down ever ran on data ([steps](#0002_owner_auth))                                                          | Releases since `a346c90` (#49). Expand and migrate, but `previous_status` is required, so not expand-only |
| `0003_publication_version`       | [`0003_publication_version.down.sql`](../../../packages/web/migrations/0003_publication_version.down.sql)             | Loses only the publication counter, but current releases fail every reader request until it is re-applied                              | Forward-repair; the down is data-safe only under a release older than `767efab` ([steps](#0003_publication_version))                      | Releases since `767efab` (#52). Expand-only                                                               |
| `0004_media_asset_animation`     | [`0004_media_asset_animation.down.sql`](../../../packages/web/migrations/0004_media_asset_animation.down.sql)         | Loses the measured `animated` flags, which is harmless, but current releases fail every media upload and media edit                    | Forward-repair; the down is data-safe only under a release older than `b9c6c4b` ([steps](#0004_media_asset_animation))                    | Releases since `b9c6c4b` (#54). Expand-only                                                               |
| `0005_article_authors`           | [`0005_article_authors.down.sql`](../../../packages/web/migrations/0005_article_authors.down.sql)                     | Loses every byline (which authors are credited on which story, in order)                                                               | Forward-repair; restore bylines if the down ran ([steps](#0005_article_authors))                                                          | Releases since `094024a` (#84). Expand-only                                                               |
| `0006_search_query_support`      | [`0006_search_query_support.down.sql`](../../../packages/web/migrations/0006_search_query_support.down.sql)           | Loses no data: drops two indexes and `pg_trgm` when nothing else uses it. Current releases need `pg_trgm` for the search typo fallback | Forward-repair; the down is data-safe only under a release older than `b6ea3b5` ([steps](#0006_search_query_support))                     | Releases since `b6ea3b5` (#148). Expand-only                                                              |
| `0007_outbox_retry_state`        | [`0007_outbox_retry_state.down.sql`](../../../packages/web/migrations/0007_outbox_retry_state.down.sql)               | Loses dead-letter marks and retry times. After a re-apply, former dead letters are due at once and their handlers run again            | Forward-repair; if the down must run, keep the dead-letter IDs first ([steps](#0007_outbox_retry_state))                                  | Releases since `b71e0f5` (#151). Expand-only                                                              |
| `0008_subscribers_consent`       | [`0008_subscribers_consent.down.sql`](../../../packages/web/migrations/0008_subscribers_consent.down.sql)             | Loses every subscriber, consent record, subscription history entry and token, and every confirmation email event                       | Forward-repair; never run the down while any subscriber row exists ([steps](#0008_subscribers_consent))                                   | Releases since `175bf4d` (#155). Expand-only                                                              |
| `0009_distribution_telemetry`    | [`0009_distribution_telemetry.down.sql`](../../../packages/web/migrations/0009_distribution_telemetry.down.sql)       | Loses the aggregate page-view and Web Vitals history (aggregates only, no personal data)                                               | Roll back only after a release selects the no-op sink and the owner accepts losing the aggregates ([steps](#0009_distribution_telemetry)) | Releases since `2145a43` (#160). Expand-only                                                              |
| `0010_subscriber_privacy_events` | [`0010_subscriber_privacy_events.down.sql`](../../../packages/web/migrations/0010_subscriber_privacy_events.down.sql) | Refuses once any `exported` or `erased` subscription event exists; otherwise loses nothing                                             | Forward-repair; the down is data-safe only before the first export or erasure ([steps](#0010_subscriber_privacy_events))                  | Releases since `ddf6331` (#163). Expand-only                                                              |

<!-- migration-rollback:end -->

The commit in the last column introduced the migration; releases from it onward read or write what it adds. Expand-only means the migration only adds tables, nullable or defaulted columns, indexes or wider checks, so code from before it ignores the addition.

## Per-migration steps

### 0001_content_foundation

- **Forward:** creates the seventeen content tables: settings, authors, articles, revisions, autosaves, taxonomies, redirects, media, reusable blocks, publishing jobs, outbox, audit, idempotency records and search documents.
- **Down:** drops all of them with their rows. Media originals stay in object storage, orphaned. It does not delete its ledger row or the ledger table, and it fails while `article_authors` (0005) still references `articles`.
- **Decision:** never run the down on a database with content.
- **Forward repair:** a failed first apply leaves nothing behind, because the apply is one transaction; fix the cause and apply again. Correct a defective table with a new forward migration. Recover lost or corrupted content with the [restore steps](#restore-lost-rows).
- **Disposable databases:** to reset a local or preview database, drop and recreate it instead of running this file. Running it leaves `content_schema_migrations` recording 0001, so the migration command would skip 0001 and then fail on 0002.
- **Application rollback window:** every release that uses PostgreSQL needs it.

### 0002_owner_auth

- **Forward:** creates `owner_users`, `owner_sessions`, `owner_accounts`, `owner_verifications` and `owner_passkeys`. Adds `publishing_jobs.previous_status`, backfilled from each article's status, then `NOT NULL` with a check. Adds `publishing_jobs.time_zone` (`NOT NULL DEFAULT 'UTC'`) and nullable `article_revisions.title` and `dek`.
- **Down:** drops the five owner tables, the two job columns and the two revision columns, then deletes its ledger row.
- **Loses:** the owner's account, password hash, passkeys, sessions and recovery tokens; each scheduled job's time zone and previous status; and each revision's title and dek snapshot. Setup does not reopen: its completion marker lives in `idempotency_records` (0001), so after a re-apply the owner has no account and setup stays closed.
- **Decision:** forward-repair. Never run the down on a database with an owner.
- **Forward repair:** fix authentication or scheduling defects with a new forward migration or a code release. If the down ran on real data, do not delete the setup completion record to reopen setup. Restore the latest verified backup as a whole database ([restore steps](#restore-lost-rows)): owner, job and revision rows have to stay consistent with one another.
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
- **Forward repair:** if the down ran, re-apply 0005, then copy the byline rows back from a restored copy of the latest verified backup ([restore steps](#restore-lost-rows)). Copy them into the empty table in one transaction, after checking that every article and author they name still exists.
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
- **Loses:** which events were dead letters, when they were set aside, and every retry time. After a re-apply those events are `failed` with no next attempt. The drain treats that as due at once and runs their handlers again, including email events. Current releases read both columns when they claim events, so the drain fails while they are missing.
- **Decision:** forward-repair.
- **Forward repair:** correct retry state with a new forward migration. If the down has to run, record the dead-letter IDs first. Keep the drain paused through the re-apply, then set those events aside again:

  ```sql
  -- Before the down. Keep the IDs, never payloads, in the private incident record.
  SELECT id FROM outbox_events WHERE status = 'dead_letter' ORDER BY id;

  -- After the re-apply, before the drain resumes. List the recorded IDs.
  UPDATE outbox_events SET status = 'dead_letter', dead_lettered_at = now()
  WHERE status = 'failed' AND id IN ('<recorded-id>');
  ```

- **Application rollback window:** releases since `b71e0f5` (#151). Expand-only.

### 0008_subscribers_consent

- **Forward:** creates `subscribers`, `subscriber_consents`, `subscription_events` (append-only through a trigger) and `subscription_tokens`.
- **Down:** drops the four tables and the trigger function, deletes every `email.subscription-confirm` outbox event (queued or completed), and deletes its ledger row. It does not refuse. The 0010 down has to run first, and it refuses once privacy history exists, so the reverse chain stops there.
- **Loses:** every subscriber address, consent record, subscription history entry and token, and every confirmation email event. The consent records are the magazine's proof of consent.
- **Decision:** forward-repair. Never run the down while any subscriber row exists.
- **Forward repair:** correct subscriber tables with a new forward migration. If the down ran on real data, restore the whole database from the latest verified backup ([restore steps](#restore-lost-rows)). Consent and history rows have to stay consistent with the subscriber rows and the outbox.
- **Application rollback window:** releases since `175bf4d` (#155). Expand-only.

### 0009_distribution_telemetry

- **Forward:** creates `analytics_page_views_daily`, `web_vitals_daily` and the `telemetry_histogram_p75` function.
- **Down:** drops both tables and the function and deletes its ledger row. Its first line says to select the no-op sink before rolling back.
- **Loses:** the aggregate page-view and Web Vitals history. It holds aggregates only, no personal data, and new visits rebuild it from the re-apply onward.
- **Decision:** roll back only after a deployed release selects the no-op sink, `getAnalyticsSink('off')` in [`runtime.ts`](../../../packages/web/src/server/analytics/runtime.ts), and the owner accepts losing the aggregates. Current releases write aggregates from `/api/vitals`, so those writes fail while the tables are missing.
- **Forward repair:** if the aggregates are needed, keep a copy in the private analytics record before the down, for example with `psql --no-psqlrc --command="\copy analytics_page_views_daily TO 'page-views.csv' WITH (FORMAT csv, HEADER)"`. Do the same for `web_vitals_daily`. Correct a defect with a new forward migration.
- **Application rollback window:** releases since `2145a43` (#160). Expand-only.

### 0010_subscriber_privacy_events

- **Forward:** widens the `subscription_events` type check with `exported` and `erased`, and the matching consent check.
- **Down:** in its own transaction, takes an exclusive lock on `subscription_events` and refuses with `Cannot reverse subscriber privacy events while privacy history exists.` when any `exported` or `erased` event exists. Otherwise it restores the narrower checks and deletes its ledger row.
- **Loses:** nothing. It refuses rather than discard privacy history.
- **Decision:** forward-repair. Before the first export or erasure the down is data-safe, but current releases write privacy events when the owner exports or erases a subscriber, so those operations would fail.
- **Forward repair:** correct the checks with a new forward migration. A refusal is the intended outcome. Never delete or rewrite privacy events to make the down pass: the history is append-only and is audit evidence.
- **Application rollback window:** releases since `ddf6331` (#163). Expand-only.

## Restore lost rows

Use this when a down file ran on real data, or when rows are lost or corrupted another way.

1. Pause the schedulers, ask the owner to stop editing, and keep the damaged database unchanged for investigation.
2. Choose the newest verified independent backup set that predates the damage. Rehearse it with the [local restore drill](../backup-restore.md#repeatable-local-drill) from the encrypted set into fresh isolated loopback targets. That proves the set, and the drill keeps its targets for inspection.
3. For a whole-database restore, create an empty database on the provider with PostgreSQL 18 and `pg_trgm` available. Move the restored copy into it with the standard tools: `pg_dump --format=custom --no-owner --no-privileges` from the isolated target, then `pg_restore --no-owner --no-privileges --exit-on-error --single-transaction` into the new database. The provider's point-in-time recovery into a new database is an alternative when its window covers the moment before the damage. The drill restores encrypted sets only into loopback targets; no command yet restores a set directly into a hosted database.
4. Check the new database before switching to it. `node packages/web/scripts/migrate.mjs` must report `Pending migrations (0)` for the release you will run. Then follow the [restore contract](../backup-restore.md#restore-drill): counts, owner sign-in, public stories, redirects, schedules and media checksums.
5. Point the application's `DATABASE_URL` at the new database and redeploy. Resume the schedulers. Keep the damaged database read-only until the owner confirms the content.
6. To repair one table instead, such as bylines, copy only its rows from the restored copy into the live table in one transaction. Do this only when the rows depend on nothing that changed since the snapshot.

Writes after the backup snapshot are lost. Compare with the owner's recent work before switching, and record the set ID, the steps and the outcome in the incident record, without content or credentials.
