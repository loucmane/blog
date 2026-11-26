# Move the magazine to another provider

**Status:** Procedure; no provider exit has been performed, and the target providers are not chosen

**Updated:** 2026-11-26

This is for the maintainer who moves the magazine off its hosting providers. Examples are the managed Vercel, Neon and R2 candidates moving to the [portable container](../container.md), or one database or bucket provider moving to another. It applies the [restore contract](../backup-restore.md#provider-exit): standard PostgreSQL data, S3-compatible originals with checksums, configuration recreated for the new provider, and the same immutable revision. The owner and reader smoke paths pass before DNS changes. The old database stays fenced, readable but refusing the application's writes, until verification and approved decommissioning.

Keep the canonical origin. Owner authentication (`BETTER_AUTH_URL`), passkeys, feeds and every published link are bound to it. Changing the domain is a separate project.

## Order of steps

| Phase                   | Steps                                                                                                | Reversible?                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Prepare, days ahead     | 1–5: inventory, provision, configure, rehearse, lower the DNS TTL                                    | Yes; the old provider keeps serving and accepting writes            |
| Freeze and copy         | 6–9: let the workers settle, fence the old database, back up, copy and verify the database and media | Yes; lift the old fence and discard the copy                        |
| Check and cut over      | 10–12: check the new provider and fence its database, switch DNS, purge caches                       | Yes, by switching DNS back, because neither database accepts writes |
| Enable writes           | 13: lift the new fence at the recorded write-enable checkpoint, then resume the schedulers           | No; this is the point of no return                                  |
| Accept and decommission | 14: watch, restore the TTL, retire the old provider after approval                                   | No                                                                  |

**Point of no return:** the write-enable checkpoint in step 13, when the new database starts accepting the application's writes. Record its time. Until then both databases are fenced. The only writes the new one has taken are the sessions of the step 10 checks, and losing them only signs the owner out, so switching DNS back loses nothing. After the checkpoint the new database holds owner edits, scheduled publications, outbox completions and reader subscriptions that the old one lacks. Going back is then a second provider exit in the other direction, run with this runbook.

## The write fence

Steps 6 and 10 fence a database: the application's role can still read, but every insert, update, delete or truncate it tries fails. A setting such as `default_transaction_read_only` is not a fence, because any session can override it. Revoked privileges cannot be overridden by the application. Run the fence as the migration role that owns the tables, through the libpq service names of step 7: `magazine-old` for the old database, `magazine-new` for the new one. The commands below show `magazine-old`. `<application-role>` is the role in the application's `DATABASE_URL` on that provider.

1. The role must not be a superuser, because a superuser ignores privileges:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
     --command="SELECT rolsuper FROM pg_roles WHERE rolname = '<application-role>'"
   ```

   **Pass:** `f`. With `t`, stop: give the application a role that is not a superuser first.

2. Save how to lift the fence: one `GRANT` for each write privilege the role holds now. Keep the file private:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
     --output=/absolute/private/exit/magazine-old-unfence.sql \
     --command="SELECT format('GRANT %s ON TABLE %I.%I TO %I;', p.privilege, t.schemaname, t.tablename, '<application-role>') FROM pg_tables AS t CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p (privilege) WHERE t.schemaname = 'public' AND has_table_privilege('<application-role>', format('%I.%I', t.schemaname, t.tablename), p.privilege) ORDER BY t.tablename, p.privilege"
   ```

3. Revoke the writes, then end the role's sessions, so that a transaction still open rolls back and the application reconnects fenced. Ending another role's sessions needs that role or membership in `pg_signal_backend`:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --command='REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM "<application-role>"' \
     --command="SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = '<application-role>' AND pid <> pg_backend_pid()"
   ```

4. Check the fence:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
     --command="SELECT count(*) FROM pg_tables AS t CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p (privilege) WHERE t.schemaname = 'public' AND has_table_privilege('<application-role>', format('%I.%I', t.schemaname, t.tablename), p.privilege)"
   ```

   **Pass:** `0`. Any other count means the role still writes through membership in another role. Lift the fence, correct the role's memberships, and start again.

**To lift the fence**, run the saved file in one transaction:

```sh
psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
  --file=/absolute/private/exit/magazine-old-unfence.sql
```

**Pass:** the check in item 4 prints the number of lines in the saved file. The application's next statements can write again without a restart.

## 1. Inventory the old provider

Record names, versions and settings, never secret values:

- **Database:** PostgreSQL version, database name, extensions (`pg_trgm` in `public`), size, and whether point-in-time recovery is available. The migration dry run shows the applied ledger. Also record the application's role and confirm it is not a superuser (fence item 1).
- **Media:** bucket, endpoint, region, object count and size, versioning. Originals are listed in `media_assets`; renditions in `media_renditions` can be rebuilt.
- **Configuration:** every variable the deployment sets, against the [central environment table](../reader-lab-preview.md#complete-environment-table).
- **Scheduled jobs:** the callers of `POST /api/internal/publication-jobs` and `POST /api/internal/outbox/drain` ([outbox drain runbook](../outbox-drain.md)): where each runs, its schedule and its credential reference.
- **Redirects:** HTTP to HTTPS and `www` to the canonical host at the provider or proxy. The application keeps its own: `/blog/:slug` to `/stories/:slug` in `next.config.ts`, and slug history in the `slug_redirects` table.
- **Cache:** any CDN in front of the origin, its cache rules and how to purge it.
- **DNS:** the records for the canonical host and their current TTLs, the DNS provider, and who can change it.

## 2. Provision the new provider

- PostgreSQL 18 with an empty database. The restoring role needs `CREATE` on the database, because the restore creates the trusted `pg_trgm` extension. Use a direct connection, not a transaction pooler. The application's role must not be a superuser, so that the write fence holds.
- A private S3-compatible bucket and a credential scoped to it.
- The application host: the container image or Node, as in the [container guide](../container.md), behind an HTTPS proxy. Issue the TLS certificate for the canonical host before cutover with a DNS-validated challenge; HTTP validation needs DNS that already points at the new host.
- The schedulers for both jobs, created **disabled**.

## 3. Recreate the configuration

Build the new deployment's environment from the central table. The operator re-provisions every secret in the new provider's secret store from the secret manager. Never copy a value into a document, ticket, chat or command argument.

- The database URL and media credentials are new.
- Keep `BETTER_AUTH_URL`, `MAGAZINE_RUNTIME_SITE_URL` and `NEXT_PUBLIC_SITE_URL` at the canonical origin. `NEXT_PUBLIC_SITE_URL` is read at build time.
- Decide for each generated secret whether to carry its value or rotate it. Rotating `BETTER_AUTH_SECRET` signs the owner out. Rotating `MAGAZINE_PREVIEW_TOKEN_SECRET` or `MAGAZINE_PREVIEW_COOKIE_SECRET` invalidates open draft previews. Rotating `MAGAZINE_PUBLICATION_WORKER_TOKEN` or `MAGAZINE_OUTBOX_DRAIN_SECRET` means updating the new schedulers' secret stores as well.
- Leave out the seed, setup and test variables that the table marks as Preview-only or omitted in Production.

## 4. Rehearse the move

At least once before the real cutover, copy the latest data into the new provider with steps 7 to 9, but without freezing the old provider. Measure how long the database copy takes; that sets the freeze window. Check the copy with step 10's reader checks. Fence the new database and lift the fence again, so both procedures are known to work there. Then drop and recreate the new database so cutover starts empty.

Also rehearse the fallback: restore the latest verified independent backup set with the [local restore drill](../backup-restore.md#repeatable-local-drill), using the encrypted-set source. That proves the set is usable before you depend on it.

## 5. Lower the DNS TTL

At least one full current TTL before cutover, lower the TTL of the canonical host's records to 300 seconds. Record the original value. Check what resolvers see:

```sh
dig +noall +answer <canonical-host>
```

**Pass:** the answer shows a TTL of 300 or less. Wait out the old TTL before you freeze.

## 6. Freeze writes

1. Ask the owner to stop editing and to leave the workspace.
2. Disable both schedulers on the old provider. Scheduled stories that fall due during the freeze publish on the first worker run after the write-enable checkpoint. Pending outbox events stay in the database and move with it.
3. Confirm on the database that no worker run is still working. A scheduler's client timeout does not prove it, because the server can keep working after the client gives up. A publication run holds a 30-second lease on each job it claims, and a drain run keeps its claimed event locked until it records the event's outcome:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
     --command="SELECT (SELECT count(*) FROM publishing_jobs WHERE status = 'claimed' AND lease_until > now()) || ' ' || (SELECT count(*) FROM pg_locks WHERE relation = 'outbox_events'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND mode = 'RowShareLock' AND pid <> pg_backend_pid())"
   ```

   **Pass:** it prints `0 0` each time you run it over two minutes, which is longer than a job lease or one event's 30-second handler timeout. A run that is cut short anyway loses nothing: its job or event stays due and runs again on the new provider, so an email can be sent twice at most.

4. Fence the old database as in [The write fence](#the-write-fence), with `magazine-old`. Clients with cached DNS still reach the old deployment until the TTL passes, and it now serves reads only.

**Pass:** the old site still serves reads, and the fence check prints `0`. An owner save or a reader's subscription there now fails instead of being stored.

To reopen the old provider at any point before the write-enable checkpoint, lift its fence with `magazine-old-unfence.sql`, re-enable its schedulers and tell the owner to resume.

## 7. Back up and copy the database

Take the final independent backup of the old database ([backup runbook](../backup-restore.md#run-the-independent-backup)). It is the fallback if the copy goes wrong:

```sh
corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source.json
corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
```

The exit status of `backup:create` here depends on the release you run it from:

- Before the release that records backup runs in the application database (blog-0046.3), it exits `0` once the set is created.
- From that release on, it also records the run in the database that `DATABASE_URL` names. When that is the fenced old database, the record fails. The command then exits `3`, says the backup was created and kept but its run was not recorded, and keeps the set. That is expected here.

Either way the set is complete, and `backup:verify` must exit `0`. Take the backup after the freeze, as above, so that it holds the frozen state rather than an earlier one.

Copy the database with the standard PostgreSQL 18 tools. Define both connections in a private libpq service file (mode 0600) with `sslmode=verify-full` and `sslrootcert=system`, and keep the passwords in a mode-0600 pass file. Only service names appear in the commands:

```ini
[magazine-old]
host=<old-database-host>
dbname=<database>
user=<migration-role>
sslmode=verify-full
sslrootcert=system

[magazine-new]
host=<new-database-host>
dbname=<database>
user=<migration-role>
sslmode=verify-full
sslrootcert=system
```

```sh
export PGSERVICEFILE=/absolute/private/exit/pg_service.conf PGPASSFILE=/absolute/private/exit/pgpass
pg_dump --dbname=service=magazine-old --format=custom --no-owner --no-privileges \
  --file=/absolute/private/exit/magazine.dump
pg_restore --dbname=service=magazine-new --no-owner --no-privileges \
  --exit-on-error --single-transaction /absolute/private/exit/magazine.dump
```

**Pass:** both copy commands exit 0. If the restore stops, nothing was restored, because it runs in one transaction. Correct the cause (for example the role's `CREATE` privilege), recreate the empty database, and restore again. The restore does not copy grants. If the application's role on the new provider is not the restoring role, grant it the table privileges it needs before step 10.

To restore from the verified backup set instead, restore it with the drill into an isolated loopback target, then dump that target with `pg_dump` and restore the dump the same way. The drill restores encrypted sets only into loopback targets; no command yet restores a set directly into a hosted database. Delete the dump file once the move is accepted.

## 8. Verify the database copy

Run the migration dry run against the new database with the reviewed release, with `DATABASE_URL` set for the new database:

```sh
node packages/web/scripts/migrate.mjs
```

**Pass:** the `Target:` line names the new database, and it reports `Pending migrations (0)`. Then compare row counts on both sides:

```sh
counts="SELECT json_build_object(
  'articles', (SELECT count(*) FROM articles),
  'article_revisions', (SELECT count(*) FROM article_revisions),
  'slug_redirects', (SELECT count(*) FROM slug_redirects),
  'media_assets', (SELECT count(*) FROM media_assets),
  'publishing_jobs', (SELECT count(*) FROM publishing_jobs),
  'outbox_events', (SELECT count(*) FROM outbox_events),
  'audit_events', (SELECT count(*) FROM audit_events),
  'owner_users', (SELECT count(*) FROM owner_users),
  'subscribers', (SELECT count(*) FROM subscribers),
  'subscriber_consents', (SELECT count(*) FROM subscriber_consents),
  'subscription_events', (SELECT count(*) FROM subscription_events),
  'content_schema_migrations', (SELECT count(*) FROM content_schema_migrations))"
psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align --command="$counts"
psql --dbname=service=magazine-new --no-psqlrc --tuples-only --no-align --command="$counts"
```

**Pass:** the two lines are identical. A difference means a write reached the old database during the copy, or the restore was incomplete. Find out which before you continue.

## 9. Copy and check media originals

Copy with an S3-compatible client that can read the old bucket and write the new one. rclone is one example, with both remotes in a private configuration file. Originals are immutable: a key never receives new bytes. You can therefore copy most of them during the rehearsal and copy only the new ones now:

```sh
rclone copy --immutable --checksum old:<old-bucket> new:<new-bucket>
```

Then check every original against the SHA-256 that the application recorded when it stored it. Run the check as one block. It stops at the first failed command, so a failed `psql` or `rclone` cannot leave an empty list that passes. It also compares the number of listed originals with the database's own count:

```sh
(
  set -euo pipefail
  cd /absolute/private/exit
  psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
    --field-separator='  ' --command='SELECT original_sha256, original_key FROM media_assets' \
    | LC_ALL=C sort > expected.sha256
  rclone hashsum sha256 --download new:<new-bucket> | LC_ALL=C sort > copied.sha256
  originals=$(psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 \
    --tuples-only --no-align --command='SELECT count(*) FROM media_assets')
  test "$(wc -l < expected.sha256)" -eq "$originals"
  LC_ALL=C comm -23 expected.sha256 copied.sha256 > missing.sha256
  test ! -s missing.sha256
  echo "media check passed: $originals originals"
)
```

**Pass:** the block prints `media check passed` with the number of originals. Without that line the check failed: a command failed, the list does not match the database's count, or `missing.sha256` lists originals that are missing from the new bucket or have another checksum there. Lines only in `copied.sha256` are renditions or unreferenced objects. Renditions can be rebuilt, and unreferenced objects need review before deletion. The files contain object keys: keep them private and delete them after acceptance.

## 10. Deploy, check and fence the new provider

Deploy the same immutable revision: the retained image by digest, or the same commit built as in steps 2 and 5 of the [deployment runbook](deployment.md). Start it with the new configuration and the schedulers still disabled. Check it through the canonical name before DNS changes. Use `curl --resolve <canonical-host>:443:<new-host-address>` for HTTP checks. On the verifying machine only, map the name to the new address in its hosts file for the browser checks.

**Pass:** steps 6 and 7 of the deployment runbook pass against the new host, including owner sign-in on the canonical origin, a published story's images and the revision evidence for the new host's platform. Step 7 calls neither worker with its credential. Also check the redirects: an old slug answers `308` to the story's current path, a removed story answers `410`, `/blog/<slug>` answers `308` to `/stories/<slug>`, and HTTP and `www` reach the canonical HTTPS origin. The owner must not edit during these checks. Remove the hosts-file entry afterwards.

Then fence the new database as in [The write fence](#the-write-fence), with `magazine-new` in every command and the saved file named `magazine-new-unfence.sql`. From now on the new host serves reads only, like the old one: an owner save or a subscription fails on both. The sessions these checks created are the only writes the new database holds.

## 11. Cut over DNS

Change the canonical host's records to the new provider, still at TTL 300.

```sh
dig +noall +answer <canonical-host>
curl --silent --show-error --fail "https://<canonical-host>/api/health"
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
```

The last command is for the container only.

**Pass:** resolvers answer with the new provider's records, and requests appear in the new host's logs. The health check passes as in step 6 of the deployment runbook: the top-level `status` is `ok` and `checks.database.status` is `up`. The revision evidence for the new host's platform shows the expected revision: the container's revision file prints it, and on Node or a managed host, use the checkout or the provider's deployment record ([deployment step 5](deployment.md#5-deploy-the-application-with-its-revision)).

**Roll back, only before the write-enable checkpoint:** restore the old records, lift the old fence (step 6), re-enable the old schedulers and tell the owner to resume. Drop the new database before you try again. Switching back loses nothing only while the new database is fenced. Once step 13 lifts its fence, switching DNS back would discard the writes it has accepted.

## 12. Purge caches

- **Application cache:** the new host starts with empty reader caches. Cache keys belong to a process and a publication version, so nothing from the old host can be served by the new one. Nothing needs purging there.
- **CDN or proxy cache:** purge the canonical host's cache at cutover with the CDN's purge action (provider not chosen). Feeds and sitemaps allow shared caches to keep them (`s-maxage=300` with a day of `stale-while-revalidate`). Media responses must revalidate on every use (`public, no-cache` with an entity tag). Story redirects and gone pages are `no-store`.
- **One story:** to expire a story's cached views on the new host after a correction, call the authenticated revalidation route with a mode-0600 header file from the secret store. Expect `{"revalidated":true,"slug":"<slug>"}`:

  ```sh
  curl --silent --show-error --fail-with-body --request POST \
    --header @/etc/magazine/revalidate.headers --header 'content-type: application/json' \
    --data '{"slug":"<slug>"}' 'https://<canonical-host>/api/revalidate'
  ```

## 13. Enable writes and resume the scheduled jobs

This is the write-enable checkpoint. Pass it only after step 11 passes and you accept the move.

1. Lift the new database's fence with `magazine-new-unfence.sql` ([The write fence](#the-write-fence)). Record the time in the move record: it is the point of no return.
2. Enable the new provider's schedulers and leave the old ones disabled. Two schedulers must never call different databases for the same magazine. Start the outbox drain at one call a minute with `?limit=1` and no overlap, as in the [outbox drain runbook](../outbox-drain.md), and the publication worker on its agreed schedule.
3. Tell the owner they can edit again.

**Pass:** the fence check on `magazine-new` prints the number of lines in `magazine-new-unfence.sql`. The first scheduler runs answer HTTP 200. Scheduled stories that fell due during the freeze are published, and the owner's job view shows no unexpected dead letters. The owner can sign in and save.

## 14. Accept and decommission

1. Watch health, logs, scheduler results and subscriptions for at least one full day.
2. Raise the DNS TTL back to its original value.
3. Keep the old database fenced, and keep its final backup set, until the owner approves decommissioning. Then delete the old resources with operator confirmation, as in the [Preview teardown](../reader-lab-preview.md#rollback-and-teardown). Revoke the old credentials and remove the old schedulers.
4. Record the move: dates, both providers, the revision and image, the backup set name, the count comparison result, the media check result, the cutover time and the write-enable checkpoint time. Record no credentials, object keys or personal data.
