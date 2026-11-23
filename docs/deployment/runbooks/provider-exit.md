# Move the magazine to another provider

**Status:** Procedure; no provider exit has been performed, and the target providers are not chosen

**Updated:** 2026-11-23

This is for the maintainer who moves the magazine off its hosting providers. Examples are the managed Vercel, Neon and R2 candidates moving to the [portable container](../container.md), or one database or bucket provider moving to another. It applies the [restore contract](../backup-restore.md#provider-exit): standard PostgreSQL data, S3-compatible originals with checksums, configuration recreated for the new provider, and the same immutable revision. The owner and reader smoke paths pass before DNS changes. The old provider stays read-only until verification and approved decommissioning.

Keep the canonical origin. Owner authentication (`BETTER_AUTH_URL`), passkeys, feeds and every published link are bound to it. Changing the domain is a separate project.

## Order of steps

| Phase                   | Steps                                                                                               | Reversible?                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Prepare, days ahead     | 1–5: inventory, provision, configure, rehearse, lower the DNS TTL                                   | Yes; the old provider keeps serving and accepting writes       |
| Freeze and copy         | 6–9: stop writers, make the old database read-only, back up, copy and verify the database and media | Yes; make the old database writable again and discard the copy |
| Check and cut over      | 10–13: check the new provider, switch DNS, purge caches, resume the schedulers                      | Yes, by switching DNS back, until the point of no return       |
| Accept and decommission | 14: watch, restore the TTL, retire the old provider after approval                                  | No                                                             |

**Point of no return:** the first write the new provider accepts that you would have to keep. That can be an owner edit, a scheduled publication, an outbox completion or a reader's subscription. Owner sessions created by the checks do not count: losing them only signs the owner out. Until that write, switching DNS back loses nothing. After it, going back is a second provider exit in the other direction, run with this runbook.

## 1. Inventory the old provider

Record names, versions and settings, never secret values:

- **Database:** PostgreSQL version, database name, extensions (`pg_trgm` in `public`), size, and whether point-in-time recovery is available. The migration dry run shows the applied ledger.
- **Media:** bucket, endpoint, region, object count and size, versioning. Originals are listed in `media_assets`; renditions in `media_renditions` can be rebuilt.
- **Configuration:** every variable the deployment sets, against the [central environment table](../reader-lab-preview.md#complete-environment-table).
- **Scheduled jobs:** the callers of `POST /api/internal/publication-jobs` and `POST /api/internal/outbox/drain` ([outbox drain runbook](../outbox-drain.md)): where each runs, its schedule and its credential reference.
- **Redirects:** HTTP to HTTPS and `www` to the canonical host at the provider or proxy. The application keeps its own: `/blog/:slug` to `/stories/:slug` in `next.config.ts`, and slug history in the `slug_redirects` table.
- **Cache:** any CDN in front of the origin, its cache rules and how to purge it.
- **DNS:** the records for the canonical host and their current TTLs, the DNS provider, and who can change it.

## 2. Provision the new provider

- PostgreSQL 18 with an empty database. The restoring role needs `CREATE` on the database, because the restore creates the trusted `pg_trgm` extension. Use a direct connection, not a transaction pooler.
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

At least once before the real cutover, copy the latest data into the new provider with steps 7 to 9, but without freezing the old provider. Measure how long the database copy takes; that sets the freeze window. Check the copy with step 10's reader checks. Then drop and recreate the new database so cutover starts empty.

Also rehearse the fallback: restore the latest verified independent backup set with the [local restore drill](../backup-restore.md#repeatable-local-drill), using the encrypted-set source. That proves the set is usable before you depend on it.

## 5. Lower the DNS TTL

At least one full current TTL before cutover, lower the TTL of the canonical host's records to 300 seconds. Record the original value. Check what resolvers see:

```sh
dig +noall +answer <canonical-host>
```

**Pass:** the answer shows a TTL of 300 or less. Wait out the old TTL before you freeze.

## 6. Freeze writes

1. Ask the owner to stop editing and to leave the workspace.
2. Disable both schedulers on the old provider. A run already in progress finishes within its client timeout; wait at least two minutes. Scheduled stories that fall due during the freeze publish on the first worker run after cutover. Pending outbox events stay in the database and move with it.
3. Make the old database refuse writes, so no reader subscription or late save can be accepted there and then lost. Clients with cached DNS still reach the old deployment until the TTL passes. Run these as the database owner.

The libpq service file and pass file used here are described in step 7.

```sh
psql --dbname=service=magazine-old --no-psqlrc \
  --command='ALTER DATABASE <database> SET default_transaction_read_only = on'
psql --dbname=service=magazine-old --no-psqlrc \
  --command='SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()'
```

**Pass:** the old site still serves reads. An owner save or a subscription there now fails instead of being stored.

To reopen the old provider at any point before the point of no return, run the following, then terminate its sessions again with the second command above so the old application reconnects read-write:

```sh
psql --dbname=service=magazine-old --no-psqlrc \
  --command='SET default_transaction_read_only = off' \
  --command='ALTER DATABASE <database> RESET default_transaction_read_only'
```

## 7. Back up and copy the database

Take the final independent backup of the old database ([backup runbook](../backup-restore.md#run-the-independent-backup)). It is the fallback if the copy goes wrong:

```sh
corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source.json
corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
```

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

`backup:create` records each run in the application database, which is now read-only. So this final backup exits `3` ("Backup created and kept, but its run was not recorded"), not `0`. That is expected here, because the set is complete. `backup:verify` must still exit `0`. Take the backup after the freeze, as above, so that it holds the frozen state rather than an earlier one.

**Pass:** both copy commands exit 0. If the restore stops, nothing was restored, because it runs in one transaction. Correct the cause (for example the role's `CREATE` privilege), recreate the empty database, and restore again.

To restore from the verified backup set instead, restore it with the drill into an isolated loopback target, then dump that target with `pg_dump` and restore the dump the same way. The drill restores encrypted sets only into loopback targets; no command yet restores a set directly into a hosted database. Delete the dump file once the move is accepted.

## 8. Verify the database copy

Run the migration dry run against the new database with the reviewed release:

```sh
node packages/web/scripts/migrate.mjs
```

**Pass:** `Pending migrations (0)`. Then compare row counts on both sides:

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

Then check every original against the SHA-256 that the application recorded when it stored it:

```sh
psql --dbname=service=magazine-new --no-psqlrc --tuples-only --no-align --field-separator='  ' \
  --command='SELECT original_sha256, original_key FROM media_assets' \
  | LC_ALL=C sort > /absolute/private/exit/expected.sha256
rclone hashsum sha256 --download new:<new-bucket> \
  | LC_ALL=C sort > /absolute/private/exit/copied.sha256
LC_ALL=C comm -23 /absolute/private/exit/expected.sha256 /absolute/private/exit/copied.sha256
```

**Pass:** the last command prints nothing, so every original is present with its recorded checksum. Lines only in the copied list are renditions or unreferenced objects. Renditions can be rebuilt, and unreferenced objects need review before deletion. The files contain object keys: keep them private and delete them after acceptance.

## 10. Deploy and check the new provider

Deploy the same immutable revision: the retained image by digest, or the same commit built as in steps 2 and 5 of the [deployment runbook](deployment.md). Start it with the new configuration and the schedulers still disabled. Check it through the canonical name before DNS changes. Use `curl --resolve <canonical-host>:443:<new-host-address>` for HTTP checks. On the verifying machine only, map the name to the new address in its hosts file for the browser checks.

**Pass:** steps 6 and 7 of the deployment runbook pass against the new host, including owner sign-in on the canonical origin and a published story's images. Skip the two worker calls in step 7: they write, so they wait for step 13. Also check the redirects: an old slug answers `308` to the story's current path, a removed story answers `410`, `/blog/<slug>` answers `308` to `/stories/<slug>`, and HTTP and `www` reach the canonical HTTPS origin. The owner must not edit during these checks. Remove the hosts-file entry afterwards.

## 11. Cut over DNS

Change the canonical host's records to the new provider, still at TTL 300.

```sh
dig +noall +answer <canonical-host>
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
```

**Pass:** resolvers answer with the new provider's records. The canonical origin serves the expected revision, and requests appear in the new host's logs.

**Roll back before the point of no return:** restore the old records and reopen the old database (step 6). Re-enable the old schedulers and tell the owner to resume. Drop the new database before you try again.

## 12. Purge caches

- **Application cache:** the new host starts with empty reader caches. Cache keys belong to a process and a publication version, so nothing from the old host can be served by the new one. Nothing needs purging there.
- **CDN or proxy cache:** purge the canonical host's cache at cutover with the CDN's purge action (provider not chosen). Feeds and sitemaps allow shared caches to keep them (`s-maxage=300` with a day of `stale-while-revalidate`). Media responses must revalidate on every use (`public, no-cache` with an entity tag). Story redirects and gone pages are `no-store`.
- **One story:** to expire a story's cached views on the new host after a correction, call the authenticated revalidation route with a mode-0600 header file from the secret store. Expect `{"revalidated":true,"slug":"<slug>"}`:

  ```sh
  curl --silent --show-error --fail-with-body --request POST \
    --header @/etc/magazine/revalidate.headers --header 'content-type: application/json' \
    --data '{"slug":"<slug>"}' 'https://<canonical-host>/api/revalidate'
  ```

## 13. Resume the scheduled jobs

Enable the new provider's schedulers and leave the old ones disabled. Two schedulers must never call different databases for the same magazine. Start the outbox drain at one call a minute with `?limit=1` and no overlap, as in the [outbox drain runbook](../outbox-drain.md), and the publication worker on its agreed schedule. Tell the owner they can edit again.

**Pass:** the first runs answer HTTP 200. Scheduled stories that fell due during the freeze are published, and the owner's job view shows no unexpected dead letters. This is normally the point of no return.

## 14. Accept and decommission

1. Watch health, logs, scheduler results and subscriptions for at least one full day.
2. Raise the DNS TTL back to its original value.
3. Keep the old provider read-only, and keep its final backup set, until the owner approves decommissioning. Then delete the old resources with operator confirmation, as in the [Preview teardown](../reader-lab-preview.md#rollback-and-teardown). Revoke the old credentials and remove the old schedulers.
4. Record the move: dates, both providers, the revision and image, the backup set name, the count comparison result, the media check result, the cutover time and the point-of-no-return time. Record no credentials, object keys or personal data.
