# Rehearse a rollback locally

**Status:** Procedure and script; first recorded run passed on 2026-11-23 (evidence in docs/worklog/blog-0046.6.md)

**Updated:** 2026-11-23

This rehearses the rollback paths of the [deployment runbook](deployment.md) on the disposable Compose fixtures, with synthetic data only. One command, `packages/web/scripts/rollback-rehearsal.mjs`, runs every step against a fresh `blog-rollback-rehearsal` Compose project and stops at the first failure:

| Step                                                                              | What it proves                                                                               | Runbook                                                            |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Apply every migration with the current image, then dry-run to zero pending        | The reviewed migrations apply cleanly from empty                                             | [Deployment step 4](deployment.md#4-apply-the-reviewed-migrations) |
| Start the current image, seed North House and plant a confirmed subscriber        | There is real content, media and consent history to protect                                  | [Container guide](../container.md#run-the-local-portability-smoke) |
| Create and verify an encrypted backup set                                         | The safety net exists before any down file runs                                              | [Backup runbook](../backup-restore.md#run-the-independent-backup)  |
| Roll back the latest migration with its down file, then dry-run                   | The down file reverses its migration and its ledger row, and no other row changes            | [Migration rollback](migration-rollback.md#run-a-down-file)        |
| Re-apply it, then dry-run to zero pending                                         | The reviewed SQL applies again with an unchanged checksum                                    | [Migration rollback](migration-rollback.md#run-a-down-file)        |
| Plant a subscriber export event and run `0010_subscriber_privacy_events.down.sql` | A refusing down refuses, and the ledger and rows stay unchanged                              | [0010 entry](migration-rollback.md#0010_subscriber_privacy_events) |
| Replace the current release with the previous image                               | The previous release serves the seeded stories, feed and owner sign-in on the current schema | [Deployment rollback](deployment.md#roll-back)                     |

In this tree the latest migration is `0010_subscriber_privacy_events`, so the same down file runs twice: once with no privacy history (it applies), and once with it (it refuses). When a newer migration lands, the script rolls that one back and still uses 0010 for the refusal. The script learns the migration list and reads each down file from the current image, so it rehearses the release artifact itself.

The script passes configuration to containers through the environment, never in arguments. Its output omits configured values and raw Docker or PostgreSQL output. It removes the containers it starts, but not the Compose services. The backup uses a key that exists only in memory, runs `pg_dump` inside the Compose PostgreSQL 18 service, and deletes the set after verifying it.

## Requirements

- A Docker host with BuildKit and Compose v2, and the reviewed checkout after `corepack pnpm install --frozen-lockfile` under Node 24.18.0. The script loads the backup module and the seed client from the checkout.
- Free loopback ports 25442 and 27042 for the PostgreSQL and S3 fixtures. Content integration and the container smoke use the same ports, so run each of them separately.
- No production or shared services. Every endpoint is a local fixture.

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

Start empty fixtures. The first command removes any earlier rehearsal volumes; the script refuses a database that already has tables:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-rollback-rehearsal down --volumes
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-rollback-rehearsal up --detach --wait postgres s3-primary
```

Run the rehearsal:

```sh
node packages/web/scripts/rollback-rehearsal.mjs \
  "magazine:$current" "$current" "magazine:$previous" "$previous"
```

Expected output. The first recorded run (2026-11-23) took 12 seconds after the image builds. The counts come from the North House seed. The JSON summary is the evidence record; it contains no credentials or content:

```text
PASS both images carry their source revision labels
PASS applied 10 migrations; the dry run reports none pending
PASS current release serves seeded stories (12 articles, 13 originals, 1 subscriber)
PASS backup-<id> created and verified with 13 originals
PASS rolled back 0010_subscriber_privacy_events; the dry run lists it as pending and no other rows changed
PASS re-applied 0010_subscriber_privacy_events; the dry run reports none pending
PASS 0010_subscriber_privacy_events.down.sql refused; the ledger and rows are unchanged
PASS previous release serves the seeded stories, feed and owner sign-in on the current schema
PASS rollback rehearsal
{
  "status": "passed",
  "project": "blog-rollback-rehearsal",
  "startedAt": "<UTC timestamp>",
  "finishedAt": "<UTC timestamp>",
  "current": { "revision": "<current>", "image": "sha256:<id>" },
  "previous": { "revision": "<previous>", "image": "sha256:<id>" },
  "migrations": {
    "applied": 10,
    "rolledBack": "0010_subscriber_privacy_events",
    "reapplied": "0010_subscriber_privacy_events",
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
    "content_schema_migrations": 10
  }
}
```

The real output prints the JSON summary across more lines. Then remove the fixtures, even after a failure:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-rollback-rehearsal down --volumes
```

## If a step fails

The command exits 1 and prints `FAIL rollback rehearsal: <step>: <reason>`. It still removes its own containers. The Compose services stay up so that you can inspect the fixture before removing it:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-rollback-rehearsal exec postgres \
  psql --username=task42 --dbname=magazine --command='SELECT id FROM content_schema_migrations ORDER BY id'
```

- **`Start from an empty database`:** remove the project with `down --volumes` and start it again.
- **`is not labelled with revision`:** rebuild that image with the matching `REVISION`.
- **A rollback step reports pending migrations or changed row counts:** the down file does not reverse exactly its own migration. Fix the down file in a reviewed change, and treat the migration's runbook row as unverified until the rehearsal passes.
- **`ran although privacy history exists`:** the refusal is broken. Do not deploy, because production privacy history depends on it.
- **The previous release step:** the previous release is outside the compatibility window of a migration it predates. Record that in the migration's runbook row and do not roll back to that release.

Keep the failure output with the evidence. A later pass does not erase it.

## Run the down files by hand

To watch the down file without the script, use the same fixture after `up`. With no privacy events, the 0010 down file applies:

```sh
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-rollback-rehearsal exec -T postgres \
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

With an `exported` or `erased` subscription event present, the same command refuses and changes nothing:

```text
BEGIN
LOCK TABLE
psql:<stdin>:11: ERROR:  Cannot reverse subscriber privacy events while privacy history exists.
CONTEXT:  PL/pgSQL function inline_code_block line 4 at RAISE
psql exit 3
```

Down files without their own `BEGIN` need `--single-transaction`, as in the [migration rollback runbook](migration-rollback.md#run-a-down-file). Reapply with the migration command from the current image on the fixture network. Set `DATABASE_URL` to `postgresql://task42:<fixture password>@postgres/magazine` in the shell first, using the password from `packages/web/tests/content/docker-compose.yml`:

```sh
docker run --rm --read-only --network blog-rollback-rehearsal_default --env DATABASE_URL \
  "magazine:$current" node scripts/migrate.mjs --apply --environment production
```

## Record the evidence

Paste the PASS lines and the JSON summary into the Bead's worklog or the release's recovery evidence. Add the date, the host's `docker version --format '{{.Server.Version}}'`, and who ran it. Do not paste Compose logs. This local run proves the mechanics with synthetic data. The target platform's hosted rollback rehearsal on the managed preview remains separate acceptance work.
