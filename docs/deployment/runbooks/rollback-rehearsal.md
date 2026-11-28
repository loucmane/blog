# Rehearse a rollback locally

**Status:** Procedure and script; the recorded run passed on 2026-11-28 at revision `789acd1`, in its own Compose project, with 31 tables fingerprinted and `5034842` as the previous release (evidence in docs/worklog/blog-0046.6.md)

**Updated:** 2026-11-28

This rehearses the rollback paths of the [deployment runbook](deployment.md) on the disposable Compose fixtures, with synthetic data only. One command, `packages/web/scripts/rollback-rehearsal.mjs`, runs every step against a fresh Compose project of the run's own, `blog-rollback-rehearsal-<run id>`, and stops at the first failure:

| Step                                                                              | What it proves                                                                                                         | Runbook                                                            |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Claim the fixture database and reach it through the loopback port                 | No schema holds any object, no other run owns it, and the backup reaches this same database                            | [Requirements](#requirements)                                      |
| Apply every migration with the current image, then dry-run to zero pending        | The reviewed migrations apply cleanly from empty                                                                       | [Deployment step 4](deployment.md#4-apply-the-reviewed-migrations) |
| Start the current image, seed North House and plant a confirmed subscriber        | There is real content, media and consent history to protect                                                            | [Container guide](../container.md#run-the-local-portability-smoke) |
| Create and verify an encrypted backup set                                         | The safety net exists before any down file runs                                                                        | [Backup runbook](../backup-restore.md#run-the-independent-backup)  |
| Roll back the latest migration with its down file, then dry-run                   | The down file reverses its migration and its ledger row, and every other table keeps its fingerprint                   | [Migration rollback](migration-rollback.md#run-a-down-file)        |
| Re-apply it, then dry-run to zero pending                                         | The reviewed SQL applies again with an unchanged checksum, and every table matches its fingerprint before the rollback | [Migration rollback](migration-rollback.md#run-a-down-file)        |
| Plant a subscriber export event and run `0010_subscriber_privacy_events.down.sql` | A refusing down refuses, and the ledger and every table fingerprint stay unchanged                                     | [0010 entry](migration-rollback.md#0010_subscriber_privacy_events) |
| Replace the current release with the previous image                               | The previous release serves the seeded stories, feed and owner sign-in on the current schema                           | [Deployment rollback](deployment.md#roll-back)                     |

A table's fingerprint is its row count and the SHA-256 of its rows, computed the way the [restore drill](../backup-restore.md#repeatable-local-drill) computes them. Comparing fingerprints catches a down file that changes rows in place as well as one that loses them. A down file may drop a table that its own migration created, but only an empty one.

In this tree the latest migration is `0011_operation_runs`. The script rolls it back and re-applies it, then plants privacy history and shows `0010_subscriber_privacy_events.down.sql` refusing. Neither the seed nor the rehearsal's own backup records a run in `operation_runs`, so 0011's own down applies; once a run is recorded, it refuses as its [entry](migration-rollback.md#0011_operation_runs) says. When a newer migration lands, the script rolls that one back and still uses 0010 for the refusal. The script learns the migration list and reads each down file from the current image, so it rehearses the release artifact itself.

The script passes configuration to containers through the environment, never in arguments. Its output omits configured values and raw Docker or PostgreSQL output. It removes the containers it starts, but not the Compose services. The backup uses a key that exists only in memory, runs `pg_dump` inside the Compose PostgreSQL 18 service, and deletes the set after verifying it.

## Requirements

- A Docker host with BuildKit and Compose v2, and the reviewed checkout after `corepack pnpm install --frozen-lockfile` under Node 24.18.0. The script loads the backup module, the drill's table fingerprints and the seed client from the checkout.
- The Docker CLI talks to the local daemon, the one that publishes the fixture ports on this host's loopback. The script connects to PostgreSQL through `127.0.0.1:25442` for the backup and the fingerprints. It runs everything else through the Compose service.
- Free loopback ports 25442 and 27042 for the PostgreSQL and S3 fixtures. Content integration and the container smoke use the same ports, so run each of them separately.
- No production or shared services. Every endpoint is a local fixture.

The script claims the fixture database before it changes anything. In one transaction, under an advisory lock, it checks the database's catalogs. No schema other than the system ones may hold a table, view, sequence, index, function or type. No extension other than `plpgsql`, no large object, no event trigger and no earlier claim may exist. Then it records its run in the database comment. It reads that comment back through `127.0.0.1:25442`. That proves the loopback port reaches the same database that Compose runs: a Docker context or `DOCKER_HOST` that points at another daemon makes it stop. A second rehearsal against the same fixture finds the claim and stops too.

Each run has a Compose project of its own, which every command below names, so a run's `down --volumes` removes only its own fixtures, never another run's. Two runs cannot share the loopback ports either: while one runs, the second run's `up` stops with `port is already allocated`, and its teardown leaves the first run's fixtures alone.

## Run it

From the repository root of the reviewed checkout, choose the two revisions. The previous revision is the last known-good release. For a local rehearsal, the parent commit works if it has the container build (`41e702f` or later):

```sh
git status --porcelain
current=$(git rev-parse HEAD)
previous=$(git rev-parse HEAD~1)
corepack pnpm install --frozen-lockfile
```

`git status --porcelain` must print nothing.

Build the current image, and the previous one from a temporary worktree. If the previous release image is retained, skip its build: `docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "magazine:$previous"` must print `$previous`.

```sh
docker build --build-arg REVISION="$current" --tag "magazine:$current" .
previous_tree=$(mktemp -d)
git worktree add --detach "$previous_tree/checkout" "$previous"
docker build --build-arg REVISION="$previous" --tag "magazine:$previous" "$previous_tree/checkout"
git worktree remove "$previous_tree/checkout"
rmdir "$previous_tree"
```

Name this run's Compose project after its start time and the shell's process ID, then start empty fixtures in it. The project is new, so there is nothing to remove first, and the script still refuses a database that holds anything or that another run claimed:

```sh
project="blog-rollback-rehearsal-$(date -u +%Y%m%d%H%M%S)-$$"
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name "$project" up --detach --wait postgres s3-primary
```

Run the rehearsal:

```sh
node packages/web/scripts/rollback-rehearsal.mjs \
  "magazine:$current" "$current" "magazine:$previous" "$previous" "$project"
```

Expected output. The counts come from the North House seed, and the 31 tables are every table that migrations 0001 to 0011 create. While 0011 is rolled back, its empty `operation_runs` is gone, so 30 tables keep their fingerprints. The JSON summary is the evidence record; it contains no credentials or content:

```text
PASS both images carry their source revision labels
PASS claimed an empty fixture database, and the loopback port reaches it
PASS applied 11 migrations; the dry run reports none pending
PASS current release serves seeded stories (12 articles, 13 originals, 1 subscriber)
PASS backup-<id> created and verified with 13 originals
PASS rolled back 0011_operation_runs; the dry run lists it as pending, and 30 tables keep their row counts and SHA-256 fingerprints
PASS re-applied 0011_operation_runs; the dry run reports none pending, and all 31 table fingerprints match those before the rollback
PASS 0010_subscriber_privacy_events.down.sql refused; the migration ledger and all 31 table fingerprints are unchanged
PASS previous release serves the seeded stories, feed and owner sign-in on the current schema
PASS rollback rehearsal
{
  "status": "passed",
  "project": "blog-rollback-rehearsal-<run id>",
  "startedAt": "<UTC timestamp>",
  "finishedAt": "<UTC timestamp>",
  "current": { "revision": "<current>", "image": "sha256:<id>" },
  "previous": { "revision": "<previous>", "image": "sha256:<id>" },
  "migrations": {
    "applied": 11,
    "rolledBack": "0011_operation_runs",
    "reapplied": "0011_operation_runs",
    "refused": "0010_subscriber_privacy_events"
  },
  "backup": { "name": "backup-<id>", "snapshotAt": "<UTC timestamp>", "originals": 13 },
  "rows": {
    "articles": 12,
    "article_revisions": 12,
    "media_assets": 13,
    "subscribers": 1,
    "subscriber_consents": 1,
    "subscription_events": 1,
    "content_schema_migrations": 11
  },
  "fingerprintedTables": 31
}
```

The real output prints the JSON summary across more lines. Then remove this run's fixtures, even after a failure:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name "$project" down --volumes
```

## If a step fails

The command exits 1 and prints `FAIL rollback rehearsal: <step>: <reason>`. It still removes its own containers. The Compose services stay up so that you can inspect the fixture before removing it:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name "$project" exec postgres \
  psql --username=task42 --dbname=magazine --command='SELECT id FROM content_schema_migrations ORDER BY id'
```

- **`up` stops with `port is already allocated`:** another rehearsal, content integration or the container smoke holds the loopback ports. Remove this run's project with `down --volumes`, wait until the other run is done, and start again with a new project name. Never remove another run's project.
- **`Start from an empty database`:** the fixture database holds an object in some schema, or another run has claimed it. Remove this run's project with `down --volumes`, and start again with a new project name.
- **`does not reach the blog-rollback-rehearsal-<run id> PostgreSQL service`:** the Docker CLI talks to another daemon, through a Docker context or `DOCKER_HOST`, or another PostgreSQL holds port 25442 on this host. Use the local daemon and free the port.
- **`is not labelled with revision`:** rebuild that image with the matching `REVISION`.
- **A rollback step reports pending migrations, changed row counts or `Table contents changed`:** the down file does not reverse exactly its own migration. `Table contents changed` names each table whose rows differ even when the counts match. Tables outside the drill's fixed list of names appear as SHA-256 labels. Fix the down file in a reviewed change, and treat the migration's runbook row as unverified until the rehearsal passes.
- **`ran although privacy history exists`, or the refusal step reports changed tables or `changed the migration ledger`:** the refusal is broken. Do not deploy, because production privacy history depends on it.
- **The previous release step:** the previous release is outside the compatibility window of a migration it predates. Record that in the migration's runbook row and do not roll back to that release.

Keep the failure output with the evidence. A later pass does not erase it.

## Run the down files by hand

To watch the 0010 down file without the script, use a fresh fixture in a project of its own, with `project` set and the fixtures started as in [Run it](#run-it). Apply the migrations first: the down file needs the tables they create. Export `DATABASE_URL` so that `docker run --env DATABASE_URL` passes it on without putting it in an argument. The fixture password is in `packages/web/tests/content/docker-compose.yml`:

```sh
export DATABASE_URL='postgresql://task42:<fixture password>@postgres/magazine'
docker run --rm --read-only --network "${project}_default" --env DATABASE_URL \
  "magazine:$current" node scripts/migrate.mjs --apply --environment production
```

**Expected:** `Applied: 10; already applied: 0.` and `Migration apply complete.`

With no privacy events, the 0010 down file applies:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name "$project" exec -T postgres \
  psql --no-psqlrc --variable=ON_ERROR_STOP=1 --username=task42 --dbname=magazine \
  --file=- < packages/web/migrations/0010_subscriber_privacy_events.down.sql
echo "psql exit $?"
```

```text
BEGIN
LOCK TABLE
DO
ALTER TABLE
ALTER TABLE
ALTER TABLE
ALTER TABLE
DELETE 1
COMMIT
psql exit 0
```

Apply it again, then plant a synthetic subscriber with a consent, a confirmation and an export event. These are the rows the script plants:

```sh
docker run --rm --read-only --network "${project}_default" --env DATABASE_URL \
  "magazine:$current" node scripts/migrate.mjs --apply --environment production
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name "$project" exec -T postgres \
  psql --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
  --username=task42 --dbname=magazine --file=- <<'SQL'
INSERT INTO subscribers (id, email_canonical, status, created_at, updated_at, confirmed_at)
VALUES ('rehearsal-subscriber', 'rehearsal-subscriber@example.test', 'confirmed', now(), now(), now());
INSERT INTO subscriber_consents (id, subscriber_id, consent_text_version, source, granted_at)
VALUES ('rehearsal-consent', 'rehearsal-subscriber', 'v1', 'rehearsal', now());
INSERT INTO subscription_events (id, subscriber_id, type, consent_id, created_at)
VALUES ('rehearsal-confirmed', 'rehearsal-subscriber', 'confirmed', 'rehearsal-consent', now());
INSERT INTO subscription_events (id, subscriber_id, type, consent_id, created_at)
VALUES ('rehearsal-exported', 'rehearsal-subscriber', 'exported', NULL, now());
SQL
```

**Expected:** `Applied: 1; already applied: 9.`, then `INSERT 0 1` four times.

Run the same down-file command as before. With an `exported` or `erased` subscription event present, it refuses and changes nothing:

```text
BEGIN
LOCK TABLE
psql:<stdin>:11: ERROR:  Cannot reverse subscriber privacy events while privacy history exists.
CONTEXT:  PL/pgSQL function inline_code_block line 4 at RAISE
psql exit 3
```

Down files without their own `BEGIN` need `--single-transaction`, as in the [migration rollback runbook](migration-rollback.md#run-a-down-file). Remove the fixture with `down --volumes` and `--project-name "$project"` when you are done.

## Record the evidence

Paste the PASS lines and the JSON summary into the Bead's worklog or the release's recovery evidence. Add the date, the host's `docker version --format '{{.Server.Version}}'`, and who ran it. Do not paste Compose logs. This local run proves the mechanics with synthetic data. The target platform's hosted rollback rehearsal on the managed preview remains separate acceptance work.
