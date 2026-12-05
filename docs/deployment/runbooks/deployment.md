# Deploy a reviewed release

**Status:** Procedure; the managed host, DNS, proxy and scheduler are not provisioned yet

**Updated:** 2026-12-05

This is for the maintainer who deploys a reviewed commit; the magazine owner runs none of these commands. It follows the [target platform's deployment sequence](../target-platform.md#deployment-sequence). Each step gives its commands and the result that lets you continue. Stop at the first failure.

The target platform is still provisional: Vercel, Neon and R2 are candidates, not provisioned production services. Where a step depends on a provider that is not chosen yet (managed host, DNS, HTTPS proxy, scheduler), the step says so and gives the portable command: the [container image](../container.md), Node directly, or cron.

## Before you start

- Work from the repository root of a clean checkout, under Node 24.18.0. `corepack pnpm` runs the pinned pnpm 11.11.0.
- Have the secret manager inject secrets into the process environment. Never put them in command arguments, shell history or the deployment record. `migrate.mjs` reads `DATABASE_URL`. The backup reads its source configuration on stdin and its key through `MAGAZINE_BACKUP_KEY_FILE`. Configure the application from the [central environment table](../reader-lab-preview.md#complete-environment-table).
- Build the application's, the migration's and the backup's database settings from the same secret-manager entry, so that all three name one approved database. Step 3 checks this.
- Know the last known-good release: its revision, its retained image tag or digest, and its migration ledger. You roll back to it.
- Set `revision` to the reviewed full 40-character commit, and keep the deployment record open (step 10).

## 1. Verify the clean commit and frozen install

```sh
revision='<reviewed-40-character-commit>'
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

## 3. Check the target, then create and verify a backup

Inspect the target first. The dry run is read-only and lists what this release would apply. Run it with the environment the migration will use. On Node, that is `DATABASE_URL` in this shell; with the container, it is the migration environment file:

```sh
node packages/web/scripts/migrate.mjs
docker run --rm --read-only --network magazine \
  --env-file /secure/path/migration.env "$image" node scripts/migrate.mjs
```

**Pass:** the `Target:` line names the approved database host, port and database (credentials are redacted), and the command exits 0. For each ID under `Pending migrations (n):`, read its row in the [migration rollback table](migration-rollback.md#migration-table). Confirm the last known-good release is inside its application rollback window, and note its decision.

Then confirm that the application and the backup use that same database. The first command is the same read-only dry run with the application's environment; on Node, run the dry run in a shell that has the application's environment instead. The second compares the backup source's database with the host, port and database of the migration's `Target:` line, which you give it as `<host>:<port>/<database>` (no port means 5432). It prints only whether they match, never a value from the file:

```sh
docker run --rm --read-only --network magazine \
  --env-file /secure/path/application.env "$image" node scripts/migrate.mjs
node --input-type=module \
  --eval "import { readFileSync } from 'node:fs'; const target = (value) => { const url = new URL(value); if (['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname && url.pathname.length > 1 && url.pathname.indexOf('/', 1) < 0) return [url.hostname.toLowerCase(), url.port || '5432', url.pathname].join(' '); throw new Error() }; try { if (target(JSON.parse(readFileSync(0, 'utf8')).databaseUrl) === target('postgresql://' + process.argv[1])) console.log('the backup source names the expected database'); else { console.error('the backup source names a different database'); process.exitCode = 1 } } catch { console.error('no database to compare in this file'); process.exitCode = 1 }" \
  '<host>:<port>/<database>' < /absolute/private/backup-source.json
```

**Pass:** the dry run prints the same `Target:` line and pending list as the migration's, and the second command prints `the backup source names the expected database`. Stop on any difference: the migration, the application or the backup would act on another database. When the file cannot be read, is not JSON or holds no database URL with a host and a database name, the second command prints only `no database to compare in this file` and exits 1, never what the file holds: correct the file and check again.

**A new, empty database.** When the dry run lists every reviewed migration as pending, the database has no migration ledger yet, and there is nothing to back up: `backup:create` refuses a database without one. Check that the database really is empty before the first apply, with PostgreSQL 18 `psql` connected as the migration role:

```sh
psql --no-psqlrc --command='\conninfo'
psql --no-psqlrc --tuples-only --no-align \
  --command="SELECT count(*) FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND NOT starts_with(n.nspname, 'pg_')"
```

**Pass:** `\conninfo` names the host, port and database of the `Target:` line, and the count is `0`: no table, view, sequence or index exists outside the system schemas. Record "empty database, no backup", continue with step 4, and take the first backup after the apply. Any other count means the database holds data that no migration ledger accounts for: stop.

With no pending migrations, record that and continue with step 5. With some pending, but not all, follow the [independent backup runbook](../backup-restore.md#run-the-independent-backup) on the backup host:

```sh
corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source.json
corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
```

**Pass:** both commands exit `0`. `backup:create` prints `"status":"created"` and a `name`. `backup:verify` prints `"status":"verified"` for the same `name`. Its `snapshotAt` is after the last owner edit you intend to keep. Copy the whole set to independent storage, then download and verify the copy as that runbook describes. Record the set name and `snapshotAt`.

**Before 0011 is first applied.** From the release that records backup runs (blog-0046.3), `backup:create` records each run in the `operation_runs` table, which migration 0011 creates. While the dry run above lists `0011_operation_runs` as pending, that table does not exist yet. The backup then keeps a valid set, but exits `3` with a warning that starts `Backup created and kept, but its run was not recorded in the application database (operation_failed).` That exit `3` passes here only while 0011 is pending, only with that warning and its `operation_failed`, and only when `backup:verify` of the same set exits `0`. Record the set name and `snapshotAt` as above, and that recording failed with `operation_failed` while 0011 was pending. That code also covers other recording failures, so the record states what was observed, not a cause; the verified set is what lets the deployment continue. After the apply, the health check reports the backup as `never_run` until the next backup records its run. Any other exit `3`, and every exit `1`, stops the deployment.

Before a migration whose down file loses data (see its row), also run the [restore drill](../backup-restore.md#repeatable-local-drill) and keep its JSON evidence with the release.

## 4. Apply the reviewed migrations

Use the migration role, with the environment that step 3 checked. On Node, from the release checkout:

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

The migration identity is the revision, the applied IDs and their checksums. The ledger stores each forward file's SHA-256, which `sha256sum 'packages/web/migrations/<id>.sql'` prints.

**Pass:** the first dry run prints the `Target:` line step 3 checked and lists exactly the IDs reviewed for this release. The apply prints `Applied: n; already applied: m.` and `Migration apply complete.` The last dry run prints `Pending migrations (0):` and `(none)`. Every command exits 0.

Stop on any other result. An unknown migration means the wrong release. A checksum difference means the SQL changed after it was applied: stop, and never edit the ledger. An ordering gap means the history needs investigation. A connection lost during the apply leaves the outcome uncertain: rerun the dry run before you retry. The [migration rollback runbook](migration-rollback.md) covers undoing a migration.

## 5. Deploy the application with its revision

Choose `candidate_port`, a loopback port that the running release does not use. Alternate between two ports, for example 3001 and 3002, so that a repeat release never takes the port of the release it replaces:

```sh
candidate_port='<3001 or 3002, whichever the running release does not use>'
ss -Hltn "sport = :$candidate_port"
docker ps --filter "publish=$candidate_port" --format '{{.Names}}'
```

**Pass:** both commands print nothing: no process and no container holds that port.

**Container (portable).** The HTTPS proxy in front of the host is not chosen yet. Start the candidate beside the running release, with the same read-only settings as the [container guide](../container.md#migrate-and-start):

```sh
docker run --detach --name "magazine-$revision" --read-only --network magazine \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777 \
  --publish "127.0.0.1:$candidate_port:3000" \
  --env-file /secure/path/application.env "$image"
docker inspect --format '{{.State.Health.Status}}' "magazine-$revision"
```

**Pass:** within about 30 seconds, the health status changes from `starting` to `healthy`. Keep the previous container running, and keep its image retained by tag or digest until the new release is accepted.

**Node directly.** Under the service manager, start the release checkout built in step 2 with `corepack pnpm --filter web start --hostname 127.0.0.1 --port "$candidate_port"`.

**Managed host (not provisioned).** Deploy the reviewed commit through the host's Git integration as a non-production deployment. Record the deployment ID and the commit it reports.

Each platform proves the deployed revision its own way. Only the container image serves `/build-revision.txt`:

| Platform     | Revision evidence                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------ |
| Container    | `/build-revision.txt` prints `$revision`, and the image's revision label is `$revision` (step 2) |
| Node         | `git rev-parse HEAD` prints `$revision` in the checkout that the service manager runs            |
| Managed host | the provider's deployment record shows `$revision` as the deployment's commit                    |

## 6. Check health and the reader against the deployed revision

Set `host` to the candidate's origin: a protected candidate hostname on the proxy or provider, or `http://127.0.0.1:$candidate_port` on the application host.

```sh
curl --silent --show-error --fail "$host/api/health"
curl --silent --show-error --fail "$host/build-revision.txt"
```

The second command is for the container only. On Node or a managed host, check the revision evidence from the step 5 table instead.

**Pass:** the health check returns HTTP 200, and in its JSON the top-level `status` is `ok` and `checks.database.status` is `up`. `degraded` passes only after you review the named check and its reason, for example `checks.jobQueue` with `backlog`. HTTP 503 or `"status":"down"` fails. While the console email sender is configured, `checks.email.status` is `configured_for_development`. The container's revision file prints `$revision`.

Then request the reader and distribution routes. Set `published_slug` to a story that is published now and `previous_slug` to a slug that story used before, if it has one:

```sh
published_slug='<published-slug>'
previous_slug='<previous-slug>'
for route in / "/stories/$published_slug" /feed.xml /sitemap.xml /sitemaps/1.xml /robots.txt; do
  curl --silent --show-error --output /dev/null --write-out "%{http_code} %{content_type} $route\n" "$host$route"
done
curl --silent --show-error --output /dev/null --write-out '%{http_code} %{redirect_url}\n' \
  "$host/stories/$previous_slug"
```

**Pass:** `200` with `text/html` for `/` and the story, `application/rss+xml` for the feed, `application/xml` for both sitemap documents and `text/plain` for robots. The old slug answers `308` with the current story path. Open the story in a browser and check that its images load from `/api/media/…`.

## 7. Verify owner, scheduling and telemetry paths

**Scheduled workers: none before promotion.** The candidate shares the production database with the running release. A publication-worker call publishes every due story, and a drain call completes outbox events and sends their email. Those changes stay even if the candidate is then rejected. So do not call either worker with its credential before promotion: the previous release keeps running the schedulers until step 9 hands them over. Here, only check that both routes are deployed and refuse a call without the credential, which writes nothing:

```sh
curl --silent --output /dev/null --write-out '%{http_code}\n' --request POST \
  "$host/api/internal/publication-jobs"
curl --silent --output /dev/null --write-out '%{http_code}\n' --request POST \
  "$host/api/internal/outbox/drain?limit=1"
```

**Pass:** the publication worker prints `404` and the drain prints `401`. `503` means the route's credential is not configured, which is a failure only if this deployment is meant to schedule.

**Telemetry redaction.** Read the application log lines for these requests. **Pass:** they carry correlation IDs and show no authorization header, token, cookie, connection string or subscriber address.

**Owner sign-in and draft access.** Owner authentication is bound to the canonical HTTPS origin (`BETTER_AUTH_URL`), so it cannot be checked on a loopback candidate port. If the managed host gives the candidate a protected origin configured as its own `BETTER_AUTH_URL`, check it there now. Otherwise check it in step 8 immediately after the switch, while the previous release is still running. Either way, the owner or a designated test owner signs in at `/owner/sign-in`, opens a draft and previews it. The operator never handles the owner's password. **Pass:** the workspace loads. The draft preview renders with `Cache-Control: private, no-store` and `X-Robots-Tag` containing `noindex`. Signing out ends the session.

## 8. Promote traffic

Promote only after steps 1 to 7 pass, apart from owner sign-in where step 7 deferred it.

- **Container or Node:** switch the HTTPS proxy's upstream from the previous release's port to `127.0.0.1:$candidate_port`. How you switch depends on the proxy, which is not chosen yet. The proxy must also replace the client address headers that the rate limits read: see the [requirement and its check](../container.md#set-the-client-address-at-the-proxy), and run the check after the switch.
- **Managed host:** promote the verified deployment to production with the provider's promote action (not provisioned).

```sh
curl --silent --show-error --fail "https://<canonical-host>/api/health"
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
```

The second command is for the container only.

**Pass:** the canonical origin's health check passes as in step 6. Its revision evidence shows `$revision`: the container's revision file prints it, the proxy points at the Node checkout whose `git rev-parse HEAD` printed it, or the provider shows the deployment with `$revision` as production. The owner sign-in deferred from step 7 passes. If anything fails, switch the upstream back at once (see [Roll back](#roll-back)). Keep the previous release running and retained until the owner confirms the release, then stop it.

## 9. Hand the scheduled jobs to the new release

The schedulers call the canonical origin, so their first runs after the switch reach the new release. From then on it changes data on its own: the publication worker publishes due stories, and the drain completes outbox events and sends their email. Watch the first run of each in the scheduler's results and the owner's job view.

While no scheduler is provisioned, call each worker once instead. Use the scheduler-readable, mode-0600 header files from the scheduler secret store: `outbox-drain.headers` as the [outbox drain runbook](../outbox-drain.md) describes, and `publication-worker.headers` made the same way from `MAGAZINE_PUBLICATION_WORKER_TOKEN`. Never let a manual drain call overlap a scheduled one:

```sh
curl --silent --show-error --fail-with-body --request POST \
  --header @/etc/magazine/publication-worker.headers "https://<canonical-host>/api/internal/publication-jobs"
curl --silent --show-error --fail-with-body --request POST \
  --header @/etc/magazine/outbox-drain.headers "https://<canonical-host>/api/internal/outbox/drain?limit=1"
```

**Pass:** the publication worker returns HTTP 200 with a JSON report that includes `processed`. The drain returns HTTP 200 with `completed`, `deadLettered` and `retrying` counts. The owner's job view shows no unexpected retries or dead letters. Record when these first runs happened.

**What a rollback keeps from here.** An application rollback no longer undoes what the new release's workers did. Stories they published stay published, and outbox events they completed stay completed, with their email sent. The previous release works with that data, because it is inside the rollback window of every migration that this release applied (step 3).

## 10. Record deployment and rollback evidence

Keep the record with the release's recovery evidence, outside the repository. It must contain no secrets, connection strings or personal data.

- the revision, CI run link and image ID or digest (or the managed deployment ID);
- the previous known-good revision and image, and the rollback plan from each pending migration's row;
- the `Target:` line that steps 3 and 4 checked, without credentials;
- the backup set name, `snapshotAt` and verification result, plus the drill evidence when step 3 required it, or "empty database, no backup";
- the migration dry run before and after, the apply output, and the checksums of the applied IDs;
- the candidate port, the health status, the reader, scheduling and telemetry checks, and the owner check result;
- the promotion time, the time of the first worker runs on the new release, the operator, and anything degraded or deferred with its follow-up task.

## Roll back

- **Application:** point the proxy back at the previous release's port, or start the retained image as the [container guide](../container.md#roll-back-an-image) describes. On a managed host, promote the previous deployment. Rerun steps 6 to 8 against it. What the new release's workers did after step 9 stays done, and the previous release serves it.
- **Schema:** the expand-only migrations in this release can stay when the previous release is inside their application rollback window. Do not run a down file just because the application rolled back. The [migration rollback runbook](migration-rollback.md) gives each migration's decision and forward-repair steps.
- **Data:** use a verified restore or a forward repair, never an unexamined destructive reset ([restore steps](migration-rollback.md#restore-lost-rows)).
- **Rehearsal:** the [rollback rehearsal](rollback-rehearsal.md) runs this sequence on disposable fixtures. Repeat it after changes to the migration or deployment tooling.
