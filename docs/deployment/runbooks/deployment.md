# Deploy a reviewed release

**Status:** Procedure; the managed host, DNS, proxy and scheduler are not provisioned yet

**Updated:** 2026-11-23

This is for the maintainer who deploys a reviewed commit; the magazine owner runs none of these commands. It follows the [target platform's deployment sequence](../target-platform.md#deployment-sequence). Each step gives its commands and the result that lets you continue. Stop at the first failure.

The target platform is still provisional: Vercel, Neon and R2 are candidates, not provisioned production services. Where a step depends on a provider that is not chosen yet (managed host, DNS, HTTPS proxy, scheduler), the step says so and gives the portable command: the [container image](../container.md), Node directly, or cron.

## Before you start

- Work from the repository root of a clean checkout, under Node 24.18.0. `corepack pnpm` runs the pinned pnpm 11.11.0.
- Have the secret manager inject secrets into the process environment. Never put them in command arguments, shell history or the deployment record. `migrate.mjs` reads `DATABASE_URL`. The backup reads its source configuration on stdin and its key through `MAGAZINE_BACKUP_KEY_FILE`. Configure the application from the [central environment table](../reader-lab-preview.md#complete-environment-table).
- Know the last known-good release: its revision, its retained image tag or digest, and its migration ledger. You roll back to it.
- Set `revision` to the reviewed full 40-character commit, and keep the deployment record open (step 9).

## 1. Verify the clean commit and frozen install

```sh
revision=<reviewed-40-character-commit>
git fetch origin
git checkout --detach "$revision"
git rev-parse HEAD
git status --porcelain
node --version
corepack pnpm --version
corepack pnpm install --frozen-lockfile
git status --porcelain
```

**Pass:** `git rev-parse HEAD` prints `$revision`. Both `git status --porcelain` commands print nothing. Node prints `v24.18.0` and pnpm prints `11.11.0`, as pinned in `config/runtime.json`. The install exits 0 without changing `pnpm-lock.yaml`.

## 2. Run the gates and build the release

The CI workflow (`.github/workflows/ci.yml`) is the gate of record. Check the run for this exact commit in the repository's Actions page, or with `gh run list --commit "$revision" --workflow CI`.

**Pass:** the run for `$revision` succeeded in every job: workspace, governance and secret scan, plus dependency review on pull requests.

To repeat the workspace gates on the release host, run the same commands as CI. `test:content:integration` needs Docker; `test:browser` needs the Playwright browser that `test:browser:install` provides.

```sh
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm format:check
corepack pnpm test:security-hotfix
corepack pnpm security:audit
corepack pnpm test:capability unit
corepack pnpm test:quality-contract
corepack pnpm test:coverage
corepack pnpm test:content:integration
corepack pnpm build
corepack pnpm test:browser:install
corepack pnpm test:capability browser
corepack pnpm test:browser
corepack pnpm test:smoke:web
```

**Pass:** every command exits 0. `test:coverage` ends with the result check printing `"status": "passed"`, and `test:smoke:web` prints its report with `"status": "passed"`. The runtime contract, the accessibility ratchet, governance and the secret scan run only in CI.

For the container deployment, build the image from this checkout and run the [local portability smoke](../container.md#run-the-local-portability-smoke) on a Docker host:

```sh
image="magazine:$revision"
docker build --build-arg REVISION="$revision" --tag "$image" .
docker image inspect --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image"
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-container-smoke up --detach --wait postgres s3-primary
node packages/web/scripts/container-smoke.mjs "$image" "$revision"
docker compose --file packages/web/tests/content/docker-compose.yml \
  --project-name blog-container-smoke down --volumes
```

**Pass:** the inspection prints an immutable `sha256:` image ID followed by `$revision`, and the smoke ends with `PASS container smoke`. Record the image ID, and the registry digest once the image is pushed.

## 3. Create and verify a backup before migrating

Inspect the target first. The dry run is read-only and lists what this release would apply:

```sh
node packages/web/scripts/migrate.mjs
```

**Pass:** the `Target:` line names the approved database host and database (credentials are redacted), and the command exits 0. For each ID under `Pending migrations (n):`, read its row in the [migration rollback table](migration-rollback.md#migration-table). Confirm the last known-good release is inside its application rollback window, and note its decision. With no pending migrations, record that and continue with step 5.

With pending migrations, follow the [independent backup runbook](../backup-restore.md#run-the-independent-backup) on the backup host:

```sh
corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source.json
corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
```

**Pass:** `backup:create` prints `"status":"created"` and a `name`. `backup:verify` prints `"status":"verified"` for the same `name`. Its `snapshotAt` is after the last owner edit you intend to keep. Copy the whole set to independent storage, then download and verify the copy as that runbook describes. Record the set name and `snapshotAt`.

Before a migration whose down file loses data (see its row), also run the [restore drill](../backup-restore.md#repeatable-local-drill) and keep its JSON evidence with the release.

## 4. Apply the reviewed migrations

Use the migration role. On Node, from the release checkout:

```sh
node packages/web/scripts/migrate.mjs
node packages/web/scripts/migrate.mjs --apply --environment production
node packages/web/scripts/migrate.mjs
```

With the container image, run the same command in one-off containers, as in the [container guide](../container.md#migrate-and-start):

```sh
docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" node scripts/migrate.mjs
docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" \
  node scripts/migrate.mjs --apply --environment production
docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" node scripts/migrate.mjs
```

The migration identity is the revision, the applied IDs and their checksums. The ledger stores each forward file's SHA-256, which `sha256sum packages/web/migrations/<id>.sql` prints.

**Pass:** the first dry run lists exactly the IDs reviewed for this release. The apply prints `Applied: n; already applied: m.` and `Migration apply complete.` The last dry run prints `Pending migrations (0):` and `(none)`. Every command exits 0.

Stop on any other result. An unknown migration means the wrong release. A checksum difference means the SQL changed after it was applied: stop, and never edit the ledger. An ordering gap means the history needs investigation. A connection lost during the apply leaves the outcome uncertain: rerun the dry run before you retry. The [migration rollback runbook](migration-rollback.md) covers undoing a migration.

## 5. Deploy the application with its revision

**Container (portable).** The HTTPS proxy in front of the host is not chosen yet. Start the candidate beside the running release, on its own loopback port, with the same read-only settings as the [container guide](../container.md#migrate-and-start):

```sh
docker run --detach --name "magazine-$revision" --read-only --network magazine \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777 \
  --publish 127.0.0.1:3001:3000 \
  --env-file /secure/path/application.env "$image"
docker inspect --format '{{.State.Health.Status}}' "magazine-$revision"
```

**Pass:** within about 30 seconds, the health status changes from `starting` to `healthy`. Keep the previous container running, and keep its image retained by tag or digest until the new release is accepted.

**Node directly.** Under the service manager, start the release checkout built in step 2 with `corepack pnpm --filter web start --hostname 127.0.0.1 --port 3001`. That build serves no `/build-revision.txt`. Record the checkout's `git rev-parse HEAD` instead.

**Managed host (not provisioned).** Deploy the reviewed commit through the host's Git integration as a non-production deployment. Record the deployment ID and the commit it reports. Its build serves no `/build-revision.txt` either, so the provider's deployment record is the revision evidence.

## 6. Check health and the reader against the deployed revision

Set `host` to the candidate's origin: a protected candidate hostname on the proxy or provider, or `http://127.0.0.1:3001` on the application host.

```sh
curl --silent --show-error --fail "$host/build-revision.txt"
curl --silent --show-error --fail "$host/api/health"
```

**Pass:** the revision file prints `$revision` (container only). The health check returns HTTP 200 with `"status":"ok"` and `"database":{"status":"up"`. `degraded` passes only after you review the named check and reason, for example `jobQueue` with `backlog`. HTTP 503 or `"status":"down"` fails. While the console email sender is configured, `email` reports `configured_for_development`.

Then request the reader and distribution routes. Replace `<published-slug>` with a story that is published now and `<previous-slug>` with a slug that story used before, if it has one:

```sh
for path in / /stories/<published-slug> /feed.xml /sitemap.xml /sitemaps/1.xml /robots.txt; do
  curl --silent --show-error --output /dev/null --write-out "%{http_code} %{content_type} $path\n" "$host$path"
done
curl --silent --show-error --output /dev/null --write-out '%{http_code} %{redirect_url}\n' \
  "$host/stories/<previous-slug>"
```

**Pass:** `200` with `text/html` for `/` and the story, `application/rss+xml` for the feed, `application/xml` for both sitemap documents and `text/plain` for robots. The old slug answers `308` with the current story path. Open the story in a browser and check that its images load from `/api/media/…`.

## 7. Verify owner, scheduling and telemetry paths

**Scheduling worker.** The scheduler is not provisioned yet; the [outbox drain runbook](../outbox-drain.md) describes cron scheduling. The operator keeps each bearer header in a scheduler-readable, mode-0600 file from the scheduler secret store. `outbox-drain.headers` is described in that runbook. `publication-worker.headers` is made the same way from `MAGAZINE_PUBLICATION_WORKER_TOKEN`. Call each worker once against the candidate:

```sh
curl --silent --show-error --fail-with-body --request POST \
  --header @/etc/magazine/publication-worker.headers "$host/api/internal/publication-jobs"
curl --silent --show-error --fail-with-body --request POST \
  --header @/etc/magazine/outbox-drain.headers "$host/api/internal/outbox/drain?limit=1"
curl --silent --output /dev/null --write-out '%{http_code}\n' --request POST \
  "$host/api/internal/outbox/drain?limit=1"
```

**Pass:** the publication worker returns HTTP 200 with a JSON report, including `processed`. The drain returns HTTP 200 with `completed`, `deadLettered` and `retrying` counts. The unauthenticated drain call prints `401`. A worker that is not configured answers 503; that is a failure only if this deployment is meant to schedule. Watch the next scheduled run in the owner's job view.

**Telemetry redaction.** Read the application log lines for these requests. **Pass:** they carry correlation IDs and show no authorization header, token, cookie, connection string or subscriber address.

**Owner sign-in and draft access.** Owner authentication is bound to the canonical HTTPS origin (`BETTER_AUTH_URL`), so it cannot be checked on a loopback candidate port. If the managed host gives the candidate a protected origin configured as its own `BETTER_AUTH_URL`, check it there now. Otherwise check it in step 8 immediately after the switch, while the previous release is still running. Either way, the owner or a designated test owner signs in at `/owner/sign-in`, opens a draft and previews it. The operator never handles the owner's password. **Pass:** the workspace loads. The draft preview renders with `Cache-Control: private, no-store` and `X-Robots-Tag` containing `noindex`. Signing out ends the session.

## 8. Promote traffic

Promote only after steps 1 to 7 pass, apart from owner sign-in where step 7 deferred it.

- **Container:** switch the HTTPS proxy's upstream from the previous container's port to `127.0.0.1:3001`. How you switch depends on the proxy, which is not chosen yet.
- **Managed host:** promote the verified deployment to production with the provider's promote action (not provisioned).

```sh
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
curl --silent --show-error --fail "https://<canonical-host>/api/health"
```

**Pass:** the canonical origin serves `$revision` and a 200 health report. The owner sign-in deferred from step 7 passes. If it fails, switch the upstream back at once (see [Roll back](#roll-back)). Keep the previous release running and retained until the owner confirms the release, then stop it.

## 9. Record deployment and rollback evidence

Keep the record with the release's recovery evidence, outside the repository. It must contain no secrets, connection strings or personal data.

- the revision, CI run link and image ID or digest (or the managed deployment ID);
- the previous known-good revision and image, and the rollback plan from each pending migration's row;
- the backup set name, `snapshotAt` and verification result, plus the drill evidence when step 3 required it;
- the migration dry run before and after, the apply output, and the checksums of the applied IDs;
- the health status, the reader, scheduling and telemetry checks, and the owner check result;
- the promotion time, the operator, and anything degraded or deferred with its follow-up task.

## Roll back

- **Application:** point the proxy back at the previous container, or start the retained image as the [container guide](../container.md#roll-back-an-image) describes. On a managed host, promote the previous deployment. Rerun steps 6 to 8 against it.
- **Schema:** the expand-only migrations in this release can stay when the previous release is inside their application rollback window. Do not run a down file just because the application rolled back. The [migration rollback runbook](migration-rollback.md) gives each migration's decision and forward-repair steps.
- **Data:** use a verified restore or a forward repair, never an unexamined destructive reset ([restore steps](migration-rollback.md#restore-lost-rows)).
- **Rehearsal:** the [rollback rehearsal](rollback-rehearsal.md) runs this sequence on disposable fixtures. Repeat it after changes to the migration or deployment tooling.
