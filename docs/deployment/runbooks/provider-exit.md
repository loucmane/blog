# Move the magazine to another provider

**Status:** Procedure; no provider exit has been performed, and the target providers are not chosen

**Updated:** 2026-11-26

This is for the maintainer who moves the magazine off its hosting providers. Examples are the managed Vercel, Neon and R2 candidates moving to the [portable container](../container.md), or one database or bucket provider moving to another. It applies the [restore contract](../backup-restore.md#provider-exit): standard PostgreSQL data, S3-compatible originals with checksums, configuration recreated for the new provider, and the same immutable revision. The owner and reader smoke paths pass before DNS changes. The old database stays fenced, readable but refusing the application's writes, until verification and approved decommissioning.

Keep the canonical origin. Owner authentication (`BETTER_AUTH_URL`), passkeys, feeds and every published link are bound to it. Changing the domain is a separate project.

## Order of steps

| Phase                   | Steps                                                                                                                            | Reversible?                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Prepare, days ahead     | 1–5: inventory, provision, configure, rehearse, lower the DNS TTL                                                                | Yes; the old provider keeps serving and accepting writes                              |
| Freeze and copy         | 6–9: let the workers settle, fence the old database, back up, copy and verify the database and media                             | Yes; lift the old fence and discard the copy                                          |
| Check and cut over      | 10–12: fence the new database before its application starts, check it while the public cannot reach it, switch DNS, purge caches | Yes, by switching DNS back, because neither database accepts the application's writes |
| Enable writes           | 13: lift the new fence at the recorded write-enable checkpoint, then resume the schedulers                                       | No; this is the point of no return                                                    |
| Accept and decommission | 14: watch, restore the TTL, retire the old provider after approval                                                               | No                                                                                    |

**Point of no return:** the write-enable checkpoint in step 13, when the new database starts accepting the application's writes. Record its time. Until then both databases are fenced, and the new one is fenced before its application starts. Before the checkpoint, the new database takes only the writes of the step 10 sign-in check, made while only the verifying machine can reach the new host: the test owner's session, which the check's sign-out deletes again, a passkey challenge, which sign-in deletes once used, and the passkey's signature counter. Switching DNS back discards those records, which nothing on the old provider needs, and nothing else: every write of the owner, the readers and the scheduled jobs is in the old database. After the checkpoint the new database holds owner edits, scheduled publications, outbox completions and reader subscriptions that the old one lacks. Going back is then a second provider exit in the other direction, run with this runbook.

## Connect to both databases

Run every database command as the migration role, which owns the tables, from the repository root of the reviewed checkout, with PostgreSQL 18 client tools. Connect through libpq service names: `magazine-old` for the old database and `magazine-new` for the new one. Define both in a private libpq service file (mode 0600) with `sslmode=verify-full` and `sslrootcert=system`, and keep the passwords in a mode-0600 pass file. Only service names appear in the commands:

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

Keep the service file, the pass file and every file the move saves in one private directory (mode 0700). In the shell you run the move from:

```sh
export PGSERVICEFILE=/absolute/private/exit/pg_service.conf PGPASSFILE=/absolute/private/exit/pgpass
exit_dir=/absolute/private/exit
```

## The write fence

Steps 6 and 10 fence a database: the application's role can still read, but every insert, update, delete or truncate it tries fails. A setting such as `default_transaction_read_only` is not a fence, because any session can override it. The fence revokes the role's write privileges instead. That holds only for a restricted runtime role, so item 1 checks the role first and refuses any other, before anything changes.

**What holds under item 1.** The role's write privileges are then exactly its own grants from the objects' owners, and item 3 revokes every one of them. The role cannot get them back. Only an object's owner, a superuser or a holder of the grant option can grant a privilege, and item 1 rules out all three, for the role and for every role it can use. No other role it can use, and not `PUBLIC`, holds a write privilege, and no security definer function lets it write with another role's privileges. No setting that a session can change restores a revoked privilege. The migration role can still write and grant: it is the operator's role, not the application's. Item 4 then counts every write privilege that the role can still use, and the count must be 0.

The SQL is in [`write-fence/`](write-fence/) and needs PostgreSQL 14 or later. Set the database and its application role first. `<application-role>` is the role in the application's `DATABASE_URL` on that provider:

```sh
service=magazine-old
app_role=<application-role>
```

For the new database, set `service=magazine-new` and the new provider's application role.

1. **Check that the role is a restricted runtime role.** This changes nothing:

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --file=docs/deployment/runbooks/write-fence/precondition.sql
   ```

   **Pass:** it prints `ok`. Otherwise it prints one line per problem. Stop without fencing, fix every line, and run it again:

   | It prints                                                                                          | Fix                                                                                                                                                   |
   | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `is a superuser`, `has BYPASSRLS`, `has CREATEROLE`, or `writes every table` (`pg_write_all_data`) | Give the application a role without that attribute or membership                                                                                      |
   | `owns` the database, a schema, a table, a view or a sequence                                       | The application runs as an owner, usually the migration role. Give it its own runtime role, as below                                                  |
   | `can use role <role>, which holds <privilege>`, or `PUBLIC holds <privilege>`                      | Grant the privilege to the application's role directly, then revoke it from the other role or from `PUBLIC`, or end the membership                    |
   | `holds <privilege> on <object> from <grantor>`, or `with grant option`                             | Revoke it, then grant it again as the migration role, without grant option                                                                            |
   | `cannot act as <owner>`                                                                            | Run the fence as that owner, or as a member of it                                                                                                     |
   | `can call <function>, a security definer function`                                                 | Revoke `EXECUTE` on it from `PUBLIC` and from the application's role. If the application needs it, stop: the fence cannot hold writes made through it |

   To give the application its own runtime role, start days ahead, because the application has to be redeployed with it. In `psql --dbname=service=magazine-old --no-psqlrc`, as the migration role, with a role name of your choice:

   ```sql
   CREATE ROLE magazine_runtime LOGIN;
   \password magazine_runtime
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO magazine_runtime;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO magazine_runtime;
   ```

   `\password` asks for the new password, so it never appears in a command or the shell history. Keep it in the secret manager, point the application's `DATABASE_URL` at the new role, and redeploy as in the [deployment runbook](deployment.md). The default privileges give the role every table that a later migration creates. If the migration role may not create roles, create the role through the provider instead. Item 1 then shows whether the provider gave it attributes or memberships that it must not have.

2. **Save what the fence changes and how to undo it.** This changes nothing in the database:

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --variable=out="$exit_dir/$service" \
     --file=docs/deployment/runbooks/write-fence/save.sql
   wc -l "$exit_dir/$service-acl.txt" "$exit_dir/$service-fence.sql" \
     "$exit_dir/$service-unfence.sql" "$exit_dir/$service-grants.sql"
   ```

   **Pass:** `psql` prints nothing and exits 0, and `wc` counts four files:
   - `-acl.txt`: every ACL entry of every table, view, sequence and column outside the system schemas, with its grantor and grant option;
   - `-fence.sql`: one `REVOKE` for each write privilege of the role, on a table, a column or a sequence;
   - `-unfence.sql`: one `GRANT` for each of those privileges, so it has as many lines as the fence file;
   - `-grants.sql`: one `GRANT` for every privilege of the role, its reads included.

   The fence file must not be empty: a role without write privileges is not the application's role. The files name the role, the tables and their grants, but no secret. Keep them private.

3. **Revoke the writes, and end the role's sessions from before the fence:**

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --variable=fence_file="$exit_dir/$service-fence.sql" \
     --file=docs/deployment/runbooks/write-fence/fence.sql
   ```

   It runs the saved revokes in one transaction, so a failure revokes nothing. After the commit it prints the fence time. Then it ends every session of the role that started before that time, because a transaction begun before the fence could still commit a write. Sessions that start later are fenced already.

   **Pass:** it prints `fenced at <time>`, then `<n> ended, 0 left from before the fence`. Record the time. Ending another role's sessions needs membership in that role or in `pg_signal_backend`. Without it, the command ends none and reports how many are left. Then restart the application, which closes its sessions, and count again with the recorded time:

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --variable=fenced_at='<recorded fence time>' \
     --file=docs/deployment/runbooks/write-fence/sessions.sql
   ```

   It must print `0 ended, 0 left from before the fence`.

4. **Check the fence:**

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --file=docs/deployment/runbooks/write-fence/check.sql
   ```

   **Pass:** `0`. The count covers inserting into or updating a table, a view or any one of its columns, deleting from or truncating one, and using or updating a sequence, outside the system schemas. It counts them for the role and for every role it can use through membership, inherited or by `SET ROLE`, and privileges granted to `PUBLIC` count for each. Any other number: lift the fence, find the cause with item 1, and start again.

**To lift the fence**, run the saved unfence file in one transaction, then compare every ACL entry with the list that item 2 saved:

```sh
psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
  --variable=app_role="$app_role" --file="$exit_dir/$service-unfence.sql"
psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
  --file=docs/deployment/runbooks/write-fence/acl.sql --output="$exit_dir/$service-acl-after.txt"
diff "$exit_dir/$service-acl.txt" "$exit_dir/$service-acl-after.txt"
```

**Pass:** `diff` prints nothing and exits 0. Every table, column and sequence ACL entry, with its grantor and grant option, is back as it was before the fence. The application's next statements can write again without a restart.

## 1. Inventory the old provider

Record names, versions and settings, never secret values:

- **Database:** PostgreSQL version, database name, extensions (`pg_trgm` in `public`), size, and whether point-in-time recovery is available. The migration dry run shows the applied ledger. Also record the application's role, and run [fence item 1](#the-write-fence) against it now. A role that fails it needs a new runtime role and a redeploy, which you want to know about days ahead.
- **Media:** bucket, endpoint, region, object count and size, versioning. Originals are listed in `media_assets`; renditions in `media_renditions` can be rebuilt.
- **Configuration:** every variable the deployment sets, against the [central environment table](../reader-lab-preview.md#complete-environment-table).
- **Scheduled jobs:** the callers of `POST /api/internal/publication-jobs` and `POST /api/internal/outbox/drain` ([outbox drain runbook](../outbox-drain.md)): where each runs, its schedule and its credential reference.
- **Redirects:** HTTP to HTTPS and `www` to the canonical host at the provider or proxy. The application keeps its own: `/blog/:slug` to `/stories/:slug` in `next.config.ts`, and slug history in the `slug_redirects` table.
- **Cache:** any CDN in front of the origin, its cache rules and how to purge it.
- **DNS:** the records for the canonical host and their current TTLs, the DNS provider, and who can change it.

## 2. Provision the new provider

- PostgreSQL 18 with an empty database, a migration role and a separate runtime role for the application. Create the runtime role as in [fence item 1](#the-write-fence), with `CREATE ROLE` and `\password`; step 10 grants its privileges. The migration role restores and owns the tables. It needs `CREATE` on the database, because the restore creates the trusted `pg_trgm` extension. Use a direct connection, not a transaction pooler.
- A private S3-compatible bucket and a credential scoped to it.
- The application host: the container image or Node, as in the [container guide](../container.md), behind an HTTPS proxy. Keep it closed to the public until step 11: its firewall or proxy admits only the verifying machine's address (provider not chosen). Issue the TLS certificate for the canonical host before cutover with a DNS-validated challenge; HTTP validation needs DNS that already points at the new host.
- The schedulers for both jobs, created **disabled**.

## 3. Recreate the configuration

Build the new deployment's environment from the central table. The operator re-provisions every secret in the new provider's secret store from the secret manager. Never copy a value into a document, ticket, chat or command argument.

- The database URL names the new runtime role, and the media credentials are new.
- Keep `BETTER_AUTH_URL`, `MAGAZINE_RUNTIME_SITE_URL` and `NEXT_PUBLIC_SITE_URL` at the canonical origin. `NEXT_PUBLIC_SITE_URL` is read at build time.
- Decide for each generated secret whether to carry its value or rotate it. Rotating `BETTER_AUTH_SECRET` signs the owner out. Rotating `MAGAZINE_PREVIEW_TOKEN_SECRET` or `MAGAZINE_PREVIEW_COOKIE_SECRET` invalidates open draft previews. Rotating `MAGAZINE_PUBLICATION_WORKER_TOKEN` or `MAGAZINE_OUTBOX_DRAIN_SECRET` means updating the new schedulers' secret stores as well.
- Leave out the seed, setup and test variables that the table marks as Preview-only or omitted in Production.

## 4. Rehearse the move

At least once before the real cutover, run steps 7 to 10 on a copy, without freezing the old provider. Save the old database's fence files with [fence item 2](#the-write-fence), which changes nothing, then copy the latest data with steps 7 to 9. Measure how long the database copy takes; that sets the freeze window. Run step 10 on the copy in full: the grants, the fence, the reader checks and the sign-in window. Then lift the new fence, and check its ACL comparison. Both procedures are then known to work on the new provider. Drop and recreate the new database so cutover starts empty.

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

4. Fence the old database with items 1 to 4 of [The write fence](#the-write-fence), with `service=magazine-old`. Clients with cached DNS still reach the old deployment until the TTL passes, and it now serves reads only.

**Pass:** the old site still serves reads. Fence item 1 printed `ok`, item 3 printed `0 left from before the fence`, and item 4 printed `0`. An owner save or a reader's subscription there now fails instead of being stored.

To reopen the old provider at any point before the write-enable checkpoint, lift its fence and check its ACL comparison, then re-enable its schedulers and tell the owner to resume.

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

Copy the database with the standard PostgreSQL 18 tools, through the service names of [Connect to both databases](#connect-to-both-databases):

```sh
pg_dump --dbname=service=magazine-old --format=custom --no-owner --no-privileges \
  --file=/absolute/private/exit/magazine.dump
pg_restore --dbname=service=magazine-new --no-owner --no-privileges \
  --exit-on-error --single-transaction /absolute/private/exit/magazine.dump
```

**Pass:** both copy commands exit 0. If the restore stops, nothing was restored, because it runs in one transaction. Correct the cause (for example the role's `CREATE` privilege), recreate the empty database, and restore again. The restore copies no grants. Step 10 gives the new runtime role exactly the old role's privileges before the new application starts.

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

Then check every original against the SHA-256 that the application recorded when it stored it. Paste the block as it is, whatever your shell: it runs the check under Bash, because `set -o pipefail` is a Bash option, and `/bin/sh` on Debian and Ubuntu refuses it. The check stops at the first failed command, so a failed `psql` or `rclone` cannot leave an empty list that passes. It also compares the number of listed originals with the database's own count:

```sh
bash -euo pipefail <<'EOF'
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
EOF
```

**Pass:** the block prints `media check passed` with the number of originals. Without that line the check failed: a command failed, the list does not match the database's count, or `missing.sha256` lists originals that are missing from the new bucket or have another checksum there. Lines only in `copied.sha256` are renditions or unreferenced objects. Renditions can be rebuilt, and unreferenced objects need review before deletion. The files contain object keys: keep them private and delete them after acceptance.

## 10. Fence, start and check the new provider

The new database is fenced before its application starts, and the new host stays closed to the public until step 11. Set the new database and its runtime role:

```sh
service=magazine-new
app_role=<new-application-role>
```

1. **Give the new role the old role's privileges.** No application runs against the new database yet:

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
     --variable=app_role="$app_role" --file="$exit_dir/magazine-old-grants.sql"
   ```

   Also recreate the default privileges that the old database gives its application role, which `\ddp` lists there, so that tables from later migrations reach the new role too. For the runtime role of fence item 1, that is one statement, run as the migration role: `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO <new-application-role>`.

2. **Fence the new database** with items 1 to 4 of [The write fence](#the-write-fence). Then compare its saved privileges with the old database's:

   ```sh
   diff "$exit_dir/magazine-old-grants.sql" "$exit_dir/magazine-new-grants.sql"
   diff "$exit_dir/magazine-old-unfence.sql" "$exit_dir/magazine-new-unfence.sql"
   ```

   **Pass:** fence item 1 printed `ok`, item 3 `0 left from before the fence` and item 4 `0`, and both `diff` commands print nothing. The new role holds exactly the old role's privileges, and the new unfence file gives back exactly the old role's writes.

3. **Start the application, fenced and closed to the public.** Deploy the same immutable revision: the retained image by digest, or the same commit built as in steps 2 and 5 of the [deployment runbook](deployment.md). Start it with the new configuration and the schedulers still disabled. Check it through the canonical name before DNS changes. Use `curl --resolve <canonical-host>:443:<new-host-address>` for HTTP checks. On the verifying machine only, map the name to the new address in its hosts file for the browser checks.

   **Pass:** steps 6 and 7 of the deployment runbook pass against the new host, apart from owner sign-in, which item 4 checks: a published story's images, the revision evidence for the new host's platform, and both worker routes refusing calls without their credential. Also check the redirects: an old slug answers `308` to the story's current path, a removed story answers `410`, `/blog/<slug>` answers `308` to `/stories/<slug>`, and HTTP and `www` reach the canonical HTTPS origin. From a machine that the firewall does not admit, the same `curl --resolve` request fails to connect. An owner save or a subscription fails here, as on the old host, and the browser's page-view and Web Vitals reports to `/api/vitals` answer `503`. The owner must not edit during these checks.

4. **Check owner sign-in in a sign-in window.** Owner sign-in writes a session, which the fence refuses. Open the fence on the three owner authentication tables only, with the role's own saved privileges there, while only the verifying machine can reach the new host:

   ```sh
   grep -E ' ON TABLE public\.owner_(sessions|verifications|passkeys) ' \
     "$exit_dir/$service-unfence.sql" > "$exit_dir/$service-sign-in-open.sql"
   grep -E ' ON TABLE public\.owner_(sessions|verifications|passkeys) ' \
     "$exit_dir/$service-fence.sql" > "$exit_dir/$service-sign-in-close.sql"
   wc -l "$exit_dir/$service-sign-in-open.sql" "$exit_dir/$service-sign-in-close.sql"
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
     --variable=app_role="$app_role" --file="$exit_dir/$service-sign-in-open.sql"
   ```

   **Pass:** both files have the same number of lines, more than 0, and `psql` exits 0.

   The owner or a designated test owner signs in at `/owner/sign-in` on the verifying machine, opens a draft and previews it, then signs out. The operator never handles the owner's password. Sign-in writes only to those three tables: the session, which sign-out deletes again, a passkey challenge, which sign-in deletes once used, and the passkey's signature counter. A save still fails.

   **Pass:** the workspace loads. The draft preview renders with `Cache-Control: private, no-store` and `X-Robots-Tag` containing `noindex`. Signing out ends the session.

   Close the window, then check the whole fence again:

   ```sh
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 --single-transaction \
     --variable=app_role="$app_role" --file="$exit_dir/$service-sign-in-close.sql"
   psql --dbname="service=$service" --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --variable=app_role="$app_role" --file=docs/deployment/runbooks/write-fence/check.sql
   ```

   **Pass:** the check prints `0`. Remove the hosts-file entry.

## 11. Cut over DNS

Open the new host to the public, then change the canonical host's records to the new provider, still at TTL 300.

```sh
dig +noall +answer <canonical-host>
curl --silent --show-error --fail "https://<canonical-host>/api/health"
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
```

The last command is for the container only.

**Pass:** resolvers answer with the new provider's records, and requests appear in the new host's logs. The health check passes as in step 6 of the deployment runbook: the top-level `status` is `ok` and `checks.database.status` is `up`. The revision evidence for the new host's platform shows the expected revision: the container's revision file prints it, and on Node or a managed host, use the checkout or the provider's deployment record ([deployment step 5](deployment.md#5-deploy-the-application-with-its-revision)).

**Roll back, only before the write-enable checkpoint:** restore the old records and close the new host to the public again. Lift the old fence as in [The write fence](#the-write-fence), with `service=magazine-old` and the old application role, and check its ACL comparison. Then re-enable the old schedulers and tell the owner to resume. Drop the new database before you try again. Switching back loses nothing only while the new database is fenced: it then holds only the sign-in check's own records. Once step 13 lifts its fence, switching DNS back would discard the writes it has accepted.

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

1. Lift the new database's fence as in [The write fence](#the-write-fence), with `service=magazine-new` and the new role, and check its ACL comparison. Record the time in the move record: it is the point of no return.
2. Enable the new provider's schedulers and leave the old ones disabled. Two schedulers must never call different databases for the same magazine. Start the outbox drain at one call a minute with `?limit=1` and no overlap, as in the [outbox drain runbook](../outbox-drain.md), and the publication worker on its agreed schedule.
3. Tell the owner they can edit again.

**Pass:** the ACL comparison on `magazine-new` prints nothing. The first scheduler runs answer HTTP 200. Scheduled stories that fell due during the freeze are published, and the owner's job view shows no unexpected dead letters. The owner can sign in and save.

## 14. Accept and decommission

1. Watch health, logs, scheduler results and subscriptions for at least one full day.
2. Raise the DNS TTL back to its original value.
3. Keep the old database fenced, and keep its final backup set, until the owner approves decommissioning. Then delete the old resources with operator confirmation, as in the [Preview teardown](../reader-lab-preview.md#rollback-and-teardown). Revoke the old credentials and remove the old schedulers.
4. Record the move: dates, both providers, the revision and image, the backup set name, both fence times, the count comparison result, the media check result, the cutover time and the write-enable checkpoint time. Record no credentials, object keys or personal data.
