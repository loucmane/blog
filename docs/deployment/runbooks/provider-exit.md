# Move the magazine to another provider

**Status:** Procedure; no provider exit has been performed, and the target providers are not chosen

**Updated:** 2026-12-01

This is for the maintainer who moves the magazine off its hosting providers. Examples are the managed Vercel, Neon and R2 candidates moving to the [portable container](../container.md), or one database or bucket provider moving to another. It applies the [restore contract](../backup-restore.md#provider-exit): standard PostgreSQL data, S3-compatible originals with checksums, configuration recreated for the new provider, and the same immutable revision. The owner and reader smoke paths pass before DNS changes. The old provider stays in maintenance, with the application locked out of the old database, until verification and approved decommissioning.

Keep the canonical origin. Owner authentication (`BETTER_AUTH_URL`), passkeys, feeds and every published link are bound to it. Changing the domain is a separate project.

## Order of steps

| Phase                       | Steps                                                                                                                             | Reversible?                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Prepare, days ahead         | 1–5: inventory, provision, configure, rehearse, lower the DNS TTL                                                                 | Yes; the old provider keeps serving and accepting writes                                        |
| Freeze and copy             | 6–9: put the site into maintenance, lock the application out of the old database, back up, copy and verify the database and media | Yes; reopen the old provider and discard the copy                                               |
| Check, closed to the public | 10: grant, start and check the new provider from the verifying machine only, and point the paused backup at it                    | Yes; reopen the old provider and drop the new database, which loses only the checks' own writes |
| Write-enable checkpoint     | 11–12: open the new host to the public or switch DNS to it, enable its schedulers, purge caches                                   | No; step 11 is the point of no return                                                           |
| Accept and decommission     | 13: watch, restore the TTL, back up the new provider, match a scheduled backup to its row, retire the old one after approval      | No                                                                                              |

**Point of no return:** the write-enable checkpoint in step 11, when public traffic reaches the new host and its schedulers start. Record its time. Until then the old provider serves only a maintenance page, no application connection role can connect to the old database through any endpoint, and none of them has a session left there. The new host is reachable only from the verifying machine. The only writes its database takes are those of the operator's step 10 checks: the session and passkey records of the owner sign-in check, the `exported` event that the export check adds to one subscriber's history, and the page-view and Web Vitals aggregates that the browser checks report. Going back before the checkpoint loses those check writes, and only those: nothing on the old provider needs them, the private directory notes the export check, and every write of the owner, the readers and the scheduled jobs is in the old database. After the checkpoint the new database holds owner edits, scheduled publications, outbox completions and reader subscriptions that the old one lacks. Going back is then a reverse provider exit: this runbook, run in the other direction.

## Connect to both databases

Run every database command as the migration role, which owns the tables, from the repository root of the reviewed checkout, with PostgreSQL 18 client tools. The only exceptions are the checks that connect as an application role, through the `-app` services below. Connect through libpq service names: `magazine-old` for the old database and `magazine-new` for the new one. Define them in a private libpq service file (mode 0600) with `sslmode=verify-full` and `sslrootcert=system`, and keep the passwords in a mode-0600 pass file. Only service names appear in the commands:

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

[magazine-old-app]
host=<old-database-host>
dbname=<database>
user=<application-role>
sslmode=verify-full
sslrootcert=system

[magazine-old-app-pooled]
host=<old-pooled-host>
dbname=<database>
user=<application-role>
sslmode=verify-full
sslrootcert=system

[magazine-new-app]
host=<new-database-host>
dbname=<database>
user=<new-application-role>
sslmode=verify-full
sslrootcert=system
```

The `-app` services sign in as an application role with its real credentials, so put the passwords of both application roles in the pass file as well, from the secret manager. `magazine-old-app` reaches the old database through its direct host, and `magazine-old-app-pooled` through the provider's pooled host, such as Neon's host name with `-pooler`. Leave the pooled service out when the provider has no pooler. Steps 1 and 6 use both, and step 10 uses `magazine-new-app`. A [whole-database restore](migration-rollback.md#restore-lost-rows) uses the same services, with the damaged database in place of the old one.

Keep the service file, the pass file and every file the move saves in one private directory (mode 0700). In the shell you run the move from:

```sh
export PGSERVICEFILE=/absolute/private/exit/pg_service.conf PGPASSFILE=/absolute/private/exit/pgpass
```

## 1. Inventory the old provider

Record names, versions and settings, never secret values:

- **Database:** PostgreSQL version, database name, extensions (`pg_trgm` in `public`), size, and whether point-in-time recovery is available. The migration dry run shows the applied ledger.
- **Database roles:** every role that connects to the old database. Step 6 locks the application connection roles out (below), then requires that no other session is open there, apart from the provider and monitoring roles recorded here. Run this a few times while the site is in normal use:

  ```sh
  psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
    --command="SELECT usename, count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename IS NOT NULL AND pid <> pg_backend_pid() GROUP BY 1 ORDER BY 1"
  ```

  It prints one line for each role with open sessions, apart from this one. Expect the application connection roles, and the backup role while a backup runs. For every other role, record the provider or monitoring service it belongs to and why it does not write the magazine's data, for example a monitoring role without write privileges. Find out what any role you cannot place is before the freeze.

- **Application role:** the application needs a role of its own, because step 6 locks it out. It must not be the migration role or the backup role. If it is, give the application its own role now, days ahead, because the application has to be redeployed with it. In `psql --dbname=service=magazine-old --no-psqlrc`, as the migration role, with a role name of your choice:

  ```sql
  CREATE ROLE magazine_runtime LOGIN;
  \password magazine_runtime
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO magazine_runtime;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO magazine_runtime;
  ```

  `\password` asks for the new password, so it never appears in a command or the shell history. Keep it in the secret manager, point the application's `DATABASE_URL` at the new role, and redeploy as in the [deployment runbook](deployment.md). The default privileges give the role every table that a later migration creates. If the migration role may not create roles, create the role through the provider instead.

- **Application connection roles:** every role that holds or opens the application's connections to the old database. That is the application's role, and each role that a pooler signs in with on its behalf: PgBouncer's forced user (`user=` in its `[databases]` entry) and its `auth_user`, or a role of the provider's own pooler. Through a forced user, the application's queries and transactions run in sessions of the pooler's role, not the application's. Read the roles from the pooler's configuration or the provider's documentation, and confirm each with the query of the database roles above, where a pooler's role holds sessions while the site is in use. None of them may be the migration role or the backup role. Record them in the inventory, the application's role first. Step 6 drains, locks out and checks all of them from the start, and its freeze record has a line for each. In the commands below and in step 6, name them all where `'<application-role>', '<pooler-role>'` stands. Without a pooler role, leave out `, '<pooler-role>'`.
- **Lockout privileges:** check now that the migration role can lock every application connection role out and end its sessions in step 6:

  ```sh
  psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
    --command="SELECT app.rolname, me.rolsuper OR (me.rolcreaterole AND pg_has_role(me.oid, app.oid, 'MEMBER WITH ADMIN OPTION') AND NOT app.rolsuper AND NOT app.rolreplication), me.rolsuper OR (NOT app.rolsuper AND (pg_has_role(me.oid, 'pg_signal_backend', 'USAGE') OR pg_has_role(me.oid, app.oid, 'USAGE'))) FROM pg_roles AS me, pg_roles AS app WHERE me.rolname = current_user AND app.rolname IN ('<application-role>', '<pooler-role>') ORDER BY 1"
  ```

  **Pass:** one line for each application connection role, and each ends with `|t|t`. The first value after the role says whether the migration role may take that role's login away. That needs superuser, or `CREATEROLE` with `ADMIN OPTION` on the role. The second says whether it may end the role's sessions. That needs membership in the role or the privileges of `pg_signal_backend`. With an `f`, or a missing line because a role name is wrong, settle it with the provider now. Either it grants those privileges, or it agrees to the block that step 6 item 5 then asks for, and to how that block is lifted again.

- **Application endpoints:** check that the application's role reaches the old database through every endpoint where its credentials work, with the `-app` services of [Connect to both databases](#connect-to-both-databases):

  ```sh
  psql --dbname=service=magazine-old-app --no-psqlrc --tuples-only --no-align --command='SELECT 1'
  psql --dbname=service=magazine-old-app-pooled --no-psqlrc --tuples-only --no-align --command='SELECT 1'
  ```

  **Pass:** each prints `1`. Leave out the second command when the provider has no pooler. Step 6 item 7 runs the same commands, and then each must fail.

- **Media:** bucket, endpoint, region, object count and size, versioning. Originals are listed in `media_assets`; renditions in `media_renditions` can be rebuilt.
- **Configuration:** every variable the deployment sets, against the [central environment table](../reader-lab-preview.md#complete-environment-table).
- **Scheduled jobs:** the callers of `POST /api/internal/publication-jobs` and `POST /api/internal/outbox/drain` ([outbox drain runbook](../outbox-drain.md)): where each runs, its schedule and its credential reference. Also the scheduled independent backup, if one runs: its schedule, how to pause it, and the private source file that it runs with ([backup runbook](../backup-restore.md#run-the-independent-backup)).
- **Export check:** agree with the owner which subscriber they export in step 10, by an address that the owner holds, preferably their own subscription. Record only that the owner holds one, never the address. When subscribers exist but the owner holds none of their addresses, the owner subscribes their own address with the public form now and confirms it, so that the copy holds it.
- **Redirects:** HTTP to HTTPS and `www` to the canonical host at the provider or proxy. The application keeps its own: `/blog/:slug` to `/stories/:slug` in `next.config.ts`, and slug history in the `slug_redirects` table.
- **Cache:** any CDN in front of the origin, its cache rules and how to purge it.
- **DNS:** the records for the canonical host and their current TTLs, the DNS provider, and who can change it.

## 2. Provision the new provider

- PostgreSQL 18 with an empty database, a migration role and a separate role for the application. Create the application's role as in step 1, with `CREATE ROLE` and `\password`, or through the provider; step 10 grants its privileges after the restore. The migration role restores and owns the tables. It needs `CREATE` on the database, because the restore creates the trusted `pg_trgm` extension. Give it the lockout privileges of step 1 as well, for each application connection role there, so that a later move can lock the application out here. Use a direct connection, not a transaction pooler.
- A private S3-compatible bucket and a credential scoped to it. For the scheduled backup, a second credential that may only list and get its objects.
- The application host: the container image or Node, as in the [container guide](../container.md), behind an HTTPS proxy. Keep it closed to the public until the write-enable checkpoint in step 11: its firewall or proxy admits only the verifying machine's address (provider not chosen). Issue the TLS certificate for the canonical host before cutover with a DNS-validated challenge; HTTP validation needs DNS that already points at the new host.
- The schedulers for both jobs, created **disabled**.

## 3. Recreate the configuration

Build the new deployment's environment from the central table. The operator re-provisions every secret in the new provider's secret store from the secret manager. Never copy a value into a document, ticket, chat or command argument.

- The database URL names the new application role, and the media credentials are new.
- Keep `BETTER_AUTH_URL`, `MAGAZINE_RUNTIME_SITE_URL` and `NEXT_PUBLIC_SITE_URL` at the canonical origin. `NEXT_PUBLIC_SITE_URL` is read at build time.
- Decide for each generated secret whether to carry its value or rotate it. Rotating `BETTER_AUTH_SECRET` signs the owner out. Rotating `MAGAZINE_PREVIEW_TOKEN_SECRET` or `MAGAZINE_PREVIEW_COOKIE_SECRET` invalidates open draft previews. Rotating `MAGAZINE_PUBLICATION_WORKER_TOKEN` or `MAGAZINE_OUTBOX_DRAIN_SECRET` means updating the new schedulers' secret stores as well.
- Leave out the seed, setup and test variables that the table marks as Preview-only or omitted in Production.

## 4. Rehearse the move

**First, the release that will move.** Step 10 and the reopen check the paused backup job with `backup:check`, which needs the job's checkout at the release that adds it (blog-0046.6) or later. When the deployed application predates blog-0046.6, its revision has no `backup:check` either, so copying it cannot provide the command: deploy a release at or after blog-0046.6 with the [deployment runbook](deployment.md) now, before the rehearsal. If the job runs from an older checkout, update the checkout to the deployed application's revision, as an ordinary change to the live job with its own check of the next scheduled run, not as part of the rehearsal. The rehearsal below then copies and checks the same revision and schema that the cutover moves. If the deployed revision or the schema changes after a rehearsal, rehearse again before the freeze.

At least once before the real cutover, run steps 7 to 10 on a copy, without freezing the old provider. Copy the latest data with steps 7 to 9, and measure how long the database copy takes; that sets the freeze window. Run step 10 on the copy with the new host closed to the public, in full apart from the two items below. Then rehearse the lockout on the new database: run items 5 to 7 of step 6 with `magazine-new`, the new provider's application connection roles (as in step 1) and `magazine-new-app` in place of the old names, plus a pooled service when the new provider has a pooler. Record any provider or monitoring role that the check lists there, as in step 1. Undo the rehearsal's freeze record as in the reopen at the end of step 6, and check that `magazine-new-app` connects again. Both procedures are then known to work on the new provider. Drop and recreate the new database so cutover starts empty.

The old provider stays live during the rehearsal, and its scheduled independent backup keeps protecting it. Leave that job as it is: never pause it, never point it at another source file, and never change its source file. Two items of step 10 act on what the live site uses, so they differ in a rehearsal:

- **Item 3**, when the move keeps the application host: start the rehearsal's instance under a new name, with a configuration of its own. Change none of the live service's settings, add no settings line, and leave its running container as it is.
- **Item 5**, the scheduled backup: `rehearsal: skip, live job untouched`. Note that line in the move record. The job is not paused, and the rehearsal keeps no freeze record of the old provider for its settings line. The item runs only at cutover, on the job that step 6 paused.

The old database also keeps taking writes during the rehearsal, so a count of it taken after the dump can differ from a valid copy. In the rehearsal, take the old side of each comparison from the snapshot that the dump copies: the row counts of step 8, and the content kinds and the audit line of step 10 item 3. First set `counts` as in step 8, and `kinds` and `audit` as in step 10 item 3, in the shell you run the move from: paste only their assignments, not the `psql` commands after them. Then open a session on the old database, and keep it open until the dump has finished:

```sh
psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
  --variable=counts="${counts:?set counts as in step 8}" \
  --variable=kinds="${kinds:?set kinds as in step 10}" \
  --variable=audit="${audit:?set audit as in step 10}"
```

In that session, start a read-only transaction that keeps one snapshot for all its statements, export the snapshot, and print the three lines from it:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SELECT pg_export_snapshot();
:counts;
:kinds;
:audit;
```

`psql` prints `BEGIN`, then the snapshot's name, such as `00000003-0000001B-1`, then the `counts`, `kinds` and `audit` lines. Record those three lines in the move record. While the transaction is still open, dump from its snapshot in a second shell, with the same `PGSERVICEFILE` and `PGPASSFILE`, in place of the `pg_dump` of step 7:

```sh
pg_dump --dbname=service=magazine-old --snapshot='<snapshot-name>' \
  --format=custom --no-owner --no-privileges --file=/absolute/private/exit/magazine.dump
```

When `pg_dump` has exited 0, end the transaction with `ROLLBACK;` and leave the session with `\q`. A snapshot can be used only while the transaction that exported it is open, so a `pg_dump` that starts later fails rather than dumping another state. Restore the dump as in step 7. Steps 8 and 10 then compare each line of the new database with the line that the snapshot printed for it, not with a new count of the live old database. A difference means that the copy is incomplete: find out why before you continue. At cutover the old database is frozen, so steps 7, 8 and 10 run as written and compare with it directly.

Also rehearse the fallback: restore the latest verified independent backup set with the [local restore drill](../backup-restore.md#repeatable-local-drill), using the encrypted-set source. That proves the set is usable before you depend on it.

Last, check that the live backup job is still as step 1 recorded it. The scheduler shows it enabled, not paused, with the schedule and the source file of step 1 (scheduler not chosen). That file still names the old database and the old bucket. This compares the file's database host, port and name, and its bucket's endpoint and name, with those of step 1's inventory, which you give it after the file. It prints only whether they match, or which of them differ, never a value from the file:

```sh
node --input-type=module -e 'import { readFileSync } from "node:fs"; const [file, database, endpoint, bucket] = process.argv.slice(1); const target = (value) => { const url = new URL(value); if (["postgres:", "postgresql:"].includes(url.protocol) && url.hostname && /^\/[^/]+$/.test(url.pathname)) return [url.hostname.toLowerCase(), url.port || "5432", url.pathname].join(" "); throw new Error() }; try { const source = JSON.parse(readFileSync(file, "utf8")); const differs = []; target(source.databaseUrl) === target("postgresql://" + database) || differs.push("database"); new URL(source.objects.endpoint).origin === new URL(endpoint).origin || differs.push("endpoint"); source.objects.bucket === bucket || differs.push("bucket"); if (differs.length) { console.error("the file names a different " + differs.join(", ")); process.exitCode = 1 } else console.log("the file names the expected database and bucket") } catch { console.error("no database and bucket to compare in this file"); process.exitCode = 1 }' /absolute/private/backup-source.json '<old-host>:<port>/<old-database>' '<old-endpoint-origin>' '<old-bucket>'
```

**Pass:** the job is enabled, not paused, with the schedule and the source file of step 1, and the command prints `the file names the expected database and bucket`. Otherwise, set the job back as step 1 recorded it, and check again.

## 5. Lower the DNS TTL

At least one full current TTL before cutover, lower the TTL of the canonical host's records to 300 seconds. Record the original value. Check what resolvers see:

```sh
dig +noall +answer '<canonical-host>'
```

**Pass:** the answer shows a TTL of 300 or less. Wait out the old TTL before you freeze.

## 6. Freeze the old provider

The freeze does not rest on revoked privileges. The site goes into maintenance, every application connection role of step 1 loses its login, and their sessions are ended. A check that every role can run shows that no session is left, and connection attempts with the application's own credentials show that every endpoint refuses them. Every probe and check of the freeze reads only `pg_stat_activity`, `pg_roles` and the maintenance page, never an application table. It therefore also works on a database where a down file dropped tables, which the [whole-database restore](migration-rollback.md#restore-lost-rows) needs.

Keep a **freeze record** in the exit record while you freeze: one line for each lockout action, in the order you take it. That is a `NOLOGIN` line for each application connection role, and a line for each block that the provider sets, with what it covers and how it is lifted. A later step that points the service the reopen starts at another database or bucket adds a **settings line** before it changes anything: the secret-manager entries of the service's `DATABASE_URL` and media settings before the change (`MAGAZINE_MEDIA_ENDPOINT`, `MAGAZINE_MEDIA_BUCKET`, `MAGAZINE_MEDIA_REGION` and the credential pair), never their values. A whole-database restore does this in [its step 9](migration-rollback.md#restore-lost-rows), and so does step 10 when the move keeps the application host. Step 10 item 5 adds one for the scheduled backup before it points the paused job at the new provider: the job's source file and the secret-manager entries of its `databaseUrl` and `objects` settings, never their values. The reopen at the end of this step undoes exactly these lines, newest first.

1. Ask the owner to stop editing and to leave the workspace.
2. Disable both schedulers on the old provider, and pause the scheduled independent backup: step 7 takes the final one. Scheduled stories that fall due during the freeze publish on the first worker run after the write-enable checkpoint. Pending outbox events stay in the database and move with it.
3. **Close the site to the public.** Serve a static maintenance page at the canonical name, with what the platform provides; the application has no maintenance mode of its own. Keep the application running behind the page until item 4, so that a worker run still in progress can finish:
   - **Container or Node:** point the HTTPS proxy at a static maintenance page (proxy not chosen).
   - **Managed host (not provisioned):** serve a static page at the canonical name with the host's own features, for example a rule that answers every path with it.

   The page answers every path with `503 Service Unavailable`, a `Retry-After` header and `Cache-Control: no-store`, so that no cache keeps it after the freeze:

   ```sh
   curl --silent --output /dev/null --write-out '%{http_code}\n' "https://<canonical-host>/"
   curl --silent --output /dev/null --write-out '%{http_code}\n' "https://<canonical-host>/api/health"
   ```

   **Pass:** both print `503`, and the body is the maintenance page, not the application's health report. From now on no reader request and no subscription reaches the application.

4. **Let worker runs finish, then stop the application.** A scheduler's client timeout does not prove that a run has stopped, because the server can keep working after the client gives up. A drain run keeps its claimed event locked, in one transaction, until it records the event's outcome. A publication run claims and publishes each job in short transactions, and holds a 30-second lease on each job it claims. Check on the database that no session of an application connection role is in a transaction that has written or locked a row. Through a pooler's forced user, a run's transaction is a session of the pooler's role, so the check names every role of step 1:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
     --command="SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename IN ('<application-role>', '<pooler-role>') AND backend_xid IS NOT NULL"
   ```

   **Pass:** it prints `0` each time you run it over two minutes, which is longer than a job lease or one event's 30-second handler timeout. Only a run still in progress can show here, because the public reaches only the maintenance page and the schedulers are disabled. Between its claim and its completion, a publication run holds only its lease, which the check cannot see. But a run cannot complete a job after the lease has ended, so the two minutes cover that gap too. Every role can see the database, the role and the transaction ID of every session. PostgreSQL hides a session's state, query, times and backend type from a role without that role's privileges, so the check filters on none of those.

   Then stop the application: stop the running release with `docker stop "magazine-<running-revision>"` or through the service manager, or scale the managed host's application to zero or pause it. A run that is cut short anyway loses nothing: its job or event stays due and runs again, so an email can be sent twice at most.

5. **Lock the application connection roles out.** As the migration role, take the login of every role of step 1 away, one `--command` for each, then end every session they still have:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --command='ALTER ROLE "<application-role>" NOLOGIN' \
     --command='ALTER ROLE "<pooler-role>" NOLOGIN'
   psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
     --command="SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE usename IN ('<application-role>', '<pooler-role>') AND pid <> pg_backend_pid()"
   ```

   `NOLOGIN` refuses a role's new connections, but sessions that are already open keep running, with any transaction in them. A pooler's open server connections are such sessions. Ending a session rolls its open transaction back. `ALTER ROLE` needs superuser, or `CREATEROLE` with `ADMIN OPTION` on the role, which step 1 checked. Every role can see the process ID and the role of every session in `pg_stat_activity`, so the second command finds them all. Ending another role's sessions needs membership in that role or the privileges of `pg_signal_backend`.

   **Pass:** the first command prints `ALTER ROLE` once for each role. The second prints one `t` for each session it ended, or nothing when none was open. An `f` means a session did not exit within 10 seconds: run the second command again. Add a `NOLOGIN` line to the freeze record for each `ALTER ROLE` printed, in order.

   **Without those privileges, stop here.** `ALTER ROLE` then stops with `permission denied to alter role`, and `pg_terminate_backend` with `permission denied to terminate process`. Put nothing weaker in their place, such as a new password: the role would keep its login, and another way to authenticate could still let it in. Ask the provider for a block that the provider enforces and that does what both commands do. It refuses every new connection of the application connection roles at every endpoint, the pooled one included, and it ends their open sessions. That can be the provider's own way to disable or suspend the role, or a connection block for the role on the endpoints. A block by address alone is not enough: the role's credentials would still work from every address the block admits, yours included, so item 7 could not show the block. The migration role must still connect, because steps 7 and 8 need it. Add the provider's block to the freeze record, with how it is lifted. Continue only when items 6 and 7 pass.

   **When only one of the two commands succeeds,** keep what it did, record it, and ask the provider only for what is missing. For example, `ALTER ROLE` printed `ALTER ROLE`, but `pg_terminate_backend` stopped with `permission denied to terminate process`. No new session of the role can start, but the open ones keep running. Ask the provider to end them, with a block that it enforces, such as a connection block for the role. The freeze record then has two lines, the `NOLOGIN` and the block, and the reopen undoes both.

6. **Prove that the roles are locked out and no session is left.** As the migration role, with no other session of yours open:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align \
     --command="SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('<application-role>', '<pooler-role>') ORDER BY 1" \
     --command="SELECT usename, count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename IS NOT NULL AND pid <> pg_backend_pid() GROUP BY 1 ORDER BY 1"
   ```

   **Pass:** first one line for each application connection role, each ending with `|f`, so none of them can log in. No line follows, apart from one for each provider or monitoring role that step 1 recorded as not writing: no session other than this one is open in the old database. Wait two minutes and run it again. It must pass again, so that a worker that reconnected or was still running shows up. Record the time of the second pass as the freeze time. When the provider blocks a role's connections instead of `NOLOGIN`, that role's line can stay `t`. The second part must still pass twice, and item 7 then shows that the role cannot connect.

   The check needs no view of other sessions' statistics, no privilege accounting and no saved ACL. Every role can read `rolcanlogin`, and the database, process ID and role of every session; the query filters on those alone. Without membership in a role or the privileges of `pg_read_all_stats`, PostgreSQL hides that role's backend type, state and times. A filter such as `backend_type = 'client backend'` would therefore drop exactly the sessions that the check looks for. `usename IS NOT NULL` leaves out the server's own processes, such as autovacuum, which have no role.

7. **Prove that the application's credentials are refused.** Run the commands of step 1's application endpoints again, as the application's role with its real credentials:

   ```sh
   psql --dbname=service=magazine-old-app --no-psqlrc --tuples-only --no-align --command='SELECT 1'
   psql --dbname=service=magazine-old-app-pooled --no-psqlrc --tuples-only --no-align --command='SELECT 1'
   ```

   **Pass:** neither prints `1`; each ends with an error. After `NOLOGIN` the database answers `role "<application-role>" is not permitted to log in`. After a provider's block, the provider refuses the connection. Through a pooler, the error can come from the pooler, for example as a failed server login. The error `password authentication failed` proves nothing, because then the attempt did not use the role's real credentials: correct the pass file and run the commands again. They printed `1` in step 1, so they reach each endpoint as the application does.

   If an attempt prints `1`, the endpoint reaches the database through a role that step 1 did not record, and the freeze is not complete. Correct the inventory of step 1, with its lockout privileges check, then run items 4 to 7 again with that role in every list, so that the drain, the lockout and the session check cover it as well.

8. **Change no schema during the freeze.** From the lockout until the write-enable checkpoint, or until you reopen the old provider, run no migration and no other schema change (DDL) on the old database. On the new database, run only the restore of step 7 and the grants of step 10.

**Pass:** the site answers with the maintenance page, the lockout check passed twice, and every endpoint refused the application's credentials. Clients with cached DNS reach the old provider's maintenance page as well, and no session of an application connection role can write to the old database.

**Reopen the old provider** at any point before the write-enable checkpoint, to roll back. Undo exactly what the freeze record lists, newest line first. Before maintenance ends, prove both endpoints, and prove that the service reads the old database and the old bucket:

1. **Undo each line of the freeze record, newest first.** For a settings line, give the service back the settings that the line names, from their secret-manager entries, and stop every instance that runs with the other database or bucket. Start nothing yet. A container keeps the environment it was created with, so the container that the freeze stopped in its item 4 still has the old settings. Item 3 below starts that one, never one created with the new settings. For the scheduled backup's settings line, point the paused job back at the source file that the line names. From the release that records backup runs (blog-0046.3), also set the job's `DATABASE_URL` back to the entry that the line names, so that it records its runs in the old database again. Item 5 resumes the job. For a `NOLOGIN` line, give that line's role its login back:

   ```sh
   psql --dbname=service=magazine-old --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --command='ALTER ROLE "<role-of-the-line>" LOGIN'
   ```

   For a provider's block, ask the provider to lift it. Go on to the next line only after the settings are back, `psql` prints `ALTER ROLE` or the provider confirms. In the combined case of item 5, the provider lifts its block first, and then the role gets its login back.

2. **Prove both endpoints.** Run the commands of item 7 again, which are the positive controls of step 1: `magazine-old-app` and `magazine-old-app-pooled` must each print `1` (the second only when the provider has a pooler). A refusal means that an action is still in place, recorded or not: find it, undo it, and run both again. Maintenance stays on until both print `1`.
3. **Start the application again:** `docker start "magazine-<running-revision>"`, the service manager, or the managed host's scaling. Check its health on its own address as in [step 6 of the deployment runbook](deployment.md#6-check-health-and-the-reader-against-the-deployed-revision).
4. **Prove, as the service, that it reads the old database and the old bucket.** The positive controls of item 2 connect with the pass file, not with the service's settings. With the container, run the read-only migration dry run inside the service, with its own `DATABASE_URL`, and print its two media settings that are not secret:

   ```sh
   docker exec "magazine-<running-revision>" node scripts/migrate.mjs
   docker exec "magazine-<running-revision>" printenv MAGAZINE_MEDIA_ENDPOINT MAGAZINE_MEDIA_BUCKET
   ```

   On Node, run `node packages/web/scripts/migrate.mjs` in a shell with the service's environment, and read the two settings there. On a managed host (not provisioned), read the deployment's settings in the provider's console.

   **Pass:** the dry run's `Target:` line names the old database, with the host, port and database of the deployment record, and the dry run then prints its pending list. The two settings name the endpoint and bucket that the service used before the freeze. Then the reader check of deployment step 6 passes on the service's own address, with a published story's images, which the service reads from that bucket. When the old database has no published story or no original, which the content kinds of step 10 item 3 show on `magazine-old`, that part of the check is in its empty state. Any other database or bucket: stop, correct the settings as in item 1, and check again. Maintenance stays on until this passes.

5. **Check the paused backup job, then end maintenance.** While the job is still paused, check its effective configuration with `backup:check`, as in [step 10](#10-start-and-check-the-new-provider-closed-to-the-public) item 5, with the job's old source file that the settings line names, and with the old targets of step 1's inventory: the old database's host, port and name for `--source` and `--records-in`, and the old bucket's endpoint origin and name. It must print `{"status":"matched"}`. If the job's checkout has no `backup:check`, update it as that item says, with the job still paused; there is no other check. A different field, or a failure: correct the job as in item 1 and check again. Then end maintenance by pointing the proxy or the host back at the application. Re-enable both schedulers and the scheduled backup, and tell the owner to resume. When the first scheduled backup has run, check that it exited 0. From the release that records backup runs, also match that run to its row in the old database, as in [step 13](#13-accept-and-decommission) item 4, with `service=magazine-old` in place of `service=magazine-new` and the reopen in place of the step 11 checkpoint: from the reopen until the match passes, run no backup from a shell, and let no other person or pipeline run one. Step 7's final backup is recorded in the old database too, but it ran before the freeze, outside the scheduled run's logged times, so it cannot match. `0 of 0` means that the run recorded itself somewhere else, or nowhere: an exit 3 says so in the job's output. Pause the job, correct its `DATABASE_URL` as in item 1, check its configuration again, resume it, and match the next scheduled run.

**Pass:** every line of the freeze record is undone, newest first: the settings are back (the backup job's source file and, from the release that records backup runs, its `DATABASE_URL` included), `psql` printed `ALTER ROLE` for each `NOLOGIN` line, and the provider confirmed each lifted block. Before maintenance ends, both positive controls print `1`, the service reads the old database and bucket, and the paused backup job's effective configuration names the old database and bucket. Then the canonical origin's health check passes, and the first scheduler runs answer HTTP 200. From the release that records backup runs, the first scheduled backup exits 0, no other backup ran during it, and the match prints `1 of 1` on the old database.

## 7. Back up and copy the database

Take the final independent backup of the old database ([backup runbook](../backup-restore.md#run-the-independent-backup)), after the lockout. It is the fallback if the copy goes wrong. Run it as the backup role or the migration role, never as an application connection role, which can no longer log in: the backup source's `databaseUrl` names one of them. From the release that records backup runs (blog-0046.3), the `DATABASE_URL` of the shell you run it from must name the old database too, as the migration role or as a backup role that may record its runs:

```sh
corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source.json
corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
```

The lockout shuts out only the application connection roles, so the old database is not read-only for these roles, and `backup:create` exits `0` in every release:

- Before the release that records backup runs in the application database (blog-0046.3), it exits `0` once the set is created.
- From that release on, it also records its run in the database that `DATABASE_URL` names, here the old one, and then exits `0`. The run row is written after the backup's snapshot, so the backup set does not contain it. The database copy below is made after the backup, so the copy does.

`backup:verify` must exit `0`. Take the backup after the freeze, as above, so that it holds the frozen state rather than an earlier one.

Copy the database with the standard PostgreSQL 18 tools, through the service names of [Connect to both databases](#connect-to-both-databases):

```sh
pg_dump --dbname=service=magazine-old --format=custom --no-owner --no-privileges \
  --file=/absolute/private/exit/magazine.dump
pg_restore --dbname=service=magazine-new --no-owner --no-privileges \
  --exit-on-error --single-transaction /absolute/private/exit/magazine.dump
```

**Pass:** both copy commands exit 0. If the restore stops, nothing was restored, because it runs in one transaction. Correct the cause (for example the role's `CREATE` privilege), recreate the empty database, and restore again. The restore copies no grants; step 10 grants the new application role its privileges before the application starts.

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

In the rehearsal of step 4, the old database is not frozen, so a valid copy can differ from a count of it taken now. There, compare the new database's line with the `counts` line that the dump's snapshot printed, as step 4 describes. At cutover, compare with the frozen old database as above.

## 9. Copy and check media originals

Copy with an S3-compatible client that can read the old bucket and write the new one. rclone is one example, with both remotes in a private configuration file. First set three variables in the shell you run the move from: the private directory of [Connect to both databases](#connect-to-both-databases), and both buckets as rclone `remote:bucket` names. The commands below read them, so nothing in the commands needs editing:

```sh
private_dir='/absolute/private/exit'
old_bucket='old:<old-bucket>'
new_bucket='new:<new-bucket>'
```

Originals are immutable: a key never receives new bytes. You can therefore copy most of them during the rehearsal and copy only the new ones now:

```sh
rclone copy --immutable --checksum "$old_bucket" "$new_bucket"
```

Then check every original against the SHA-256 that the application recorded when it stored it. Paste the block as it is, whatever your shell. It takes the directory and the bucket from the variables above as its two arguments, and stops at once when either is empty. It runs the check under Bash, because `set -o pipefail` is a Bash option, and `/bin/sh` on Debian and Ubuntu refuses it. The check stops at the first failed command, so a failed `psql` or `rclone` cannot leave an empty list that passes. It also compares the number of listed originals with the database's own count. Each run writes its files into a new directory of its own under the private directory, created with `mkdir` that fails if the directory exists, so a second check running at the same time cannot replace this run's files:

```sh
bash -euo pipefail -s -- "$private_dir" "$new_bucket" <<'EOF'
run="${1:?set private_dir first}/media-check-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -- "$run"
cd "$run"
echo "media check files: $run"
psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
  --field-separator='  ' --command='SELECT original_sha256, original_key FROM media_assets' \
  | LC_ALL=C sort > expected.sha256
rclone hashsum sha256 --download "${2:?set new_bucket first}" | LC_ALL=C sort > copied.sha256
originals=$(psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 \
  --tuples-only --no-align --command='SELECT count(*) FROM media_assets')
test "$(wc -l < expected.sha256)" -eq "$originals"
LC_ALL=C comm -23 expected.sha256 copied.sha256 > missing.sha256
test ! -s missing.sha256
echo "media check passed: $originals originals"
EOF
```

**Pass:** the block prints `media check passed` with the number of originals. Without that line the check failed: a command failed, the list does not match the database's count, or `missing.sha256`, in the directory the block printed first, lists originals that are missing from the new bucket or have another checksum there. Lines only in `copied.sha256` are renditions or unreferenced objects. Renditions can be rebuilt, and unreferenced objects need review before deletion. The files contain object keys: keep them private and delete them after acceptance.

## 10. Start and check the new provider, closed to the public

The public cannot reach the new host until the write-enable checkpoint in step 11. Its firewall or proxy admits only the verifying machine (step 2), and public traffic still reaches the old provider's maintenance page. The application starts with its normal role, and the operator runs every check below from the verifying machine only.

1. **Grant the new application role its privileges.** The restore copied none. As the migration role, with the statements of step 1, which are all the privileges the role needs:

   ```sh
   psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 \
     --command='GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "<new-application-role>"' \
     --command='ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "<new-application-role>"'
   ```

   **Pass:** `psql` prints `GRANT` and `ALTER DEFAULT PRIVILEGES`. The role can read and write every table now, and every table that a later migration creates as the migration role.

2. **Check the role's access before the application uses it.** As the new application role, through `magazine-new-app`, count the stories of a core table, then read the publication version, which is the health check's database read. A count prints a row even when the magazine has no story yet:

   ```sh
   psql --dbname=service=magazine-new-app --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
     --command='SELECT count(*) FROM articles' \
     --command='SELECT version FROM content_publication_state WHERE id = 1'
   ```

   **Pass:** it prints two numbers: the number of stories, `0` for an empty magazine, then the publication version. An error such as `permission denied for table articles` means that the role lacks a grant: correct item 1 and run the check again. Start nothing until it passes.

3. **Start the application, closed to the public.** Deploy the same immutable revision: the retained image by digest, or the same commit built as in steps 2 and 5 of the [deployment runbook](deployment.md). Start it with the new configuration, its normal role and the schedulers still disabled. When the move keeps the application host and changes only the database or the bucket, this changes the settings of the service that a reopen starts. In that case, first add a settings line to the freeze record (step 6), and start the container under a new name, leaving the one that step 6 stopped as it is. Check it through the canonical name. Use `curl --resolve '<canonical-host>:443:<new-host-address>'` for HTTP checks. On the verifying machine only, map the name to the new address in its hosts file for the browser checks.

   Some checks need content: a published story, a story's draft to open, images, old slugs and removed stories. A magazine can lack any of these, and an empty one lacks them all. A check passes when the new host matches the old database, not only when content exists. So first count each kind on both sides, the new side as the new application role:

   ```sh
   kinds="SELECT json_build_object(
     'published_stories', (SELECT count(*) FROM articles WHERE status = 'published' AND deleted_at IS NULL),
     'workspace_stories', (SELECT count(*) FROM articles WHERE deleted_at IS NULL),
     'gone_stories', (SELECT count(*) FROM articles WHERE published_at IS NOT NULL AND (status = 'unpublished' OR deleted_at IS NOT NULL)),
     'slug_redirects', (SELECT count(*) FROM slug_redirects),
     'media_assets', (SELECT count(*) FROM media_assets))"
   psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align --command="$kinds"
   psql --dbname=service=magazine-new-app --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
     --command="$kinds"
   ```

   **Pass:** both print the same line. Record it in the move record. Different lines mean that the copy differs from the old database: find out why, as in step 8. Each kind that counts `0` on both sides has an empty state, in which its check passes, and the move record says so, for example `gone_stories: 0 on both sides`:
   - `published_stories`: no story page to request, and no title for the search queries. `/`, the feed, both sitemap documents and robots still answer as in deployment step 6.
   - `workspace_stories`: no draft to open. The owner still signs in, sees the workspace without a story, and signs out.
   - `media_assets`: no image to load. The media check of step 9 printed `media check passed: 0 originals`.
   - `slug_redirects`: no old slug to request.
   - `gone_stories`: no removed story to request.

   A kind that counts more than `0` keeps its check.

   **Pass:** steps 6 and 7 of the deployment runbook pass against the new host, owner sign-in included, each content check in its empty state where its kind counts `0`: a published story with its images, the revision evidence for the new host's platform, both worker routes refusing calls without their credential, and the owner or a designated test owner signing in at `/owner/sign-in`, opening and previewing a story's draft, and signing out. The operator never handles the owner's password. In the health report, `checks.search.status` is `up` as well. Also check the redirects: an old slug answers `308` to the story's current path, a removed story answers `410`, `/blog/<slug>` answers `308` to `/stories/<slug>` for any slug, and HTTP and `www` reach the canonical HTTPS origin. From a machine that the firewall does not admit, the same `curl --resolve` request fails to connect, or a shared proxy keeps it off the new host, as below. Remove the hosts-file entry afterwards.

   **Behind a shared proxy.** Where the canonical name reaches a proxy or CDN that stays in place (step 11 item 1), that proxy may correctly keep answering a machine it does not admit from the old provider, while only the verifying machine reaches the new application. At cutover the old provider serves the maintenance page; in the rehearsal of step 4 it is still the live application. That answer passes only when the proxy confirms that the request stayed off the new upstream. The answer alone does not show it: a proxy can pass a request to the new application and answer from the old provider in its place. From a machine that the proxy does not admit, send a request to the proxy's own listener, with a marker of your own, such as a random word, so that you can find it again:

   ```sh
   curl --silent --output /dev/null --write-out '%{http_code}\n' \
     --resolve '<canonical-host>:443:<shared-proxy-address>' 'https://<canonical-host>/api/health?exit-check=<random-word>'
   ```

   **Pass:** it prints the old provider's answer for the phase: `503`, the maintenance page, at cutover, and in the rehearsal of step 4 the status that the live old application's health check gives at that moment, normally `200`. In both phases, the proxy's own record of the marked request lists **every** upstream it tried for that request, including retries, failovers to another upstream and internal redirects, and none of them is the new host. NGINX's `$upstream_addr`, for example, lists each address tried, separated by commas and colons. A record that names only the upstream that finally answered is not enough, and neither is a response header that names only that one: a proxy can try the new host, fail over to the old provider's upstream, and still answer from it. Use the proxy's access log line or upstream trace for the marked request, in whichever form the proxy offers (proxy not chosen). When the proxy cannot show every attempt, or any attempt names the new host, the check fails: admit only the verifying machine to the new upstream, so that no other request can be routed there, and check again. If the new host also has a public address of its own, the same request with `--resolve '<canonical-host>:443:<new-host-address>'` must still fail to connect from that machine, in both phases.

   Then check the rest of the [restore contract](../backup-restore.md#restore-drill), from the verifying machine and still closed to the public:
   - **Schedule records:** the owner's job view lists the scheduled stories that the copy holds, at their times.
   - **Search:** the site has no public search page yet. The health report's search check runs the application's search on the new database. These two queries run the same searches that the application makes, as the new application role. Take a word from a published story's title, and the same word with one letter changed:

     ```sh
     psql --dbname=service=magazine-new-app --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
       --command="SELECT slug FROM article_search_documents WHERE document @@ websearch_to_tsquery('english', '<title-word>')" \
       --command="SELECT slug FROM article_search_documents WHERE public.strict_word_similarity('<mistyped-title-word>', title) > 0.3"
     ```

     **Pass:** both list the story's slug. The second is the typo fallback, which needs `pg_trgm` in schema `public` ([0006 entry](migration-rollback.md#0006_search_query_support)). In the empty state of `published_stories`, skip the two queries: the health report's search check is the whole check.

   - **Export generation:** no command generates the portable export from a hosted database yet. Run the [restore drill](../backup-restore.md#repeatable-local-drill) on the final backup set of step 7, with the encrypted-set source and a fresh loopback target. It restores the frozen state that the new database holds, then generates and validates the portable export, subscribers and consent included. **Pass:** the drill exits 0, and its evidence records the export digest.

     Then generate a real export on the new host, as the new application role, before writes are enabled. An address without a subscriber proves nothing, because the lookup returns before it reads any consent or history. Count the subscribers who still have an address, as the new application role:

     ```sh
     psql --dbname=service=magazine-new-app --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
       --command='SELECT count(*) FROM subscribers WHERE email_canonical IS NOT NULL'
     ```

     - **With `0`:** record the check in the move record as `not applicable: no subscribers`, with the count. Create no subscriber for it: the subscription history is append-only, so a subscriber made for a check could later be erased, but never removed.
     - **Otherwise** the owner exports the subscriber of step 1's export check in `/owner/subscribers`. **Pass:** the page downloads the subscriber's JSON export. It lists that subscriber, their consents and their history, and the history includes the `exported` event of this check. That event stays in the subscriber's history on the new database. Note the subscriber's ID from the export and the time in the private directory of [Connect to both databases](#connect-to-both-databases), never the address. The move record says only that the export check passed. Keep the export file private too, and delete it once checked.

   - **Audit readability:** read the audit trail as the new application role, and compare it with the old database's:

     ```sh
     audit="SELECT count(*), max(created_at) AT TIME ZONE 'UTC' FROM audit_events"
     psql --dbname=service=magazine-old --no-psqlrc --tuples-only --no-align --command="$audit"
     psql --dbname=service=magazine-new-app --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
       --command="$audit"
     ```

     **Pass:** both print the same line: the number of audit events and the time of the newest. A permission error means that the role lacks a grant. Opening a story in the owner check above also reads its audit events through the application.

4. **Keep to the checks' own writes.** Save nothing, publish nothing and subscribe to nothing on the new host, and export no subscriber but the export check's; the owner must not edit. The new database then takes only the checks' own writes:
   - the owner sign-in's session, which sign-out deletes again;
   - with a passkey, its challenge, which sign-in deletes once used, and the passkey's signature counter;
   - the `exported` event of the export check, which the private directory notes;
   - the page-view and Web Vitals aggregates that the browser checks report to `/api/vitals`.

   The schedulers are disabled and only the verifying machine reaches the host, so nothing else writes.

5. **Point the paused backup at the new provider.** The scheduled independent backup has been paused since step 6 item 2, and step 11 resumes it. From then on it must back up the new database and bucket, never the old ones. Before you change anything, add its settings line to the freeze record: the job's source file, and the secret-manager entries of that file's `databaseUrl` and `objects` settings, never their values. From the release that records backup runs (blog-0046.3), the line also names the entry of the job's `DATABASE_URL`, which then points at the new database as well.

   Then write a new private source file (mode 0600), as in the [backup runbook](../backup-restore.md#run-the-independent-backup), for example `/absolute/private/backup-source-new.json`. Its `databaseUrl` names the new database, as the new provider's migration role or a role that may read every table, never as an application connection role. Its `objects` name the new bucket, with the list-and-get credential of step 2. Point the paused job at the new file, and leave the old file as it is, so that a reopen can point the job back at it.

   Then check the job's **effective configuration**: what the scheduler will run, not what the shell you work in holds. Run the job's own command with `backup:check` in place of `backup:create`: on the job's host, as the job's user, from the job's checkout, with the environment that the job's definition gives it, its staging directory and the source file it names. Where the scheduler can run a one-off command with a job's definition, run it there; otherwise run it in a shell that loads exactly the environment file of the job's definition (scheduler not chosen). `backup:check` applies the rules of `backup:create` and of its run recorder to the key file, the staging directory, the source file and `DATABASE_URL`, without connecting to anything and without recording a run. It then compares what the job would act on with the targets you give it from the move record: the new database's host, port and name (step 2) as the source and as where the job records its runs, which is `DATABASE_URL`, and the new bucket's endpoint origin and name (step 2). It prints only `{"status":"matched"}`, `Backup check found a different <fields>.` naming the fields that differ, or `Backup check failed (<code>).`, never a value from the source file or the environment:

   ```sh
   corepack pnpm --filter web backup:check --directory /absolute/private/backup-staging \
     --source '<new-host>:<port>/<new-database>' --endpoint '<new-endpoint-origin>' \
     --bucket '<new-bucket>' --records-in '<new-host>:<port>/<new-database>' \
     < /absolute/private/backup-source-new.json
   ```

   **Pass:** the freeze record has the backup's settings line, the job's configuration names the new file, the job is still paused, and the check exits 0 with `{"status":"matched"}`. A different field, or a failure, means the job would back up or record against something else, or could not back up at all: correct the job's definition and check again. There is no fallback: a checkout from before the release that adds `backup:check` (blog-0046.6) has no such command, and a check of names alone would miss a source that `backup:create` refuses. If the job's checkout has no `backup:check`, stop: keep the job paused, update its checkout to this release or later, the same revision as the deployed application, and run the check again. When the deployed application itself predates blog-0046.6, copying its revision cannot provide the command: step 4 first deploys a release at or after blog-0046.6 with the [deployment runbook](deployment.md), before the rehearsal and the freeze, and then updates the job's checkout to that revision. Never resume the job without a `{"status":"matched"}` from it, even when that keeps the site in maintenance.

**To go back instead**, reopen the old provider as at the end of [step 6](#6-freeze-the-old-provider), and drop the new database before you try again. That loses the checks' writes above, and only those; nothing on the old provider needs them, and the private directory still notes the export check.

## 11. Open the new provider: the write-enable checkpoint

This is the point of no return. Pass it only after step 10 passes and you accept the move.

1. Open the new host to the public: admit everyone in its firewall or proxy, and change the canonical host's DNS records to the new provider, still at TTL 300. Where the canonical name reaches a proxy or CDN that stays in place, switch its upstream to the new host instead of the records. Record the time in the move record: it is the write-enable checkpoint.
2. Enable the new provider's schedulers and leave the old ones disabled. Two schedulers must never call different databases for the same magazine. Start the outbox drain at one call a minute with `?limit=1` and no overlap, as in the [outbox drain runbook](../outbox-drain.md), and the publication worker on its agreed schedule. Resume the scheduled independent backup, which step 10 item 5 pointed at the new database and bucket.
3. Tell the owner they can edit again.

```sh
dig +noall +answer '<canonical-host>'
curl --silent --show-error --fail "https://<canonical-host>/api/health"
curl --silent --show-error --fail "https://<canonical-host>/build-revision.txt"
```

The last command is for the container only.

**Pass:** resolvers answer with the new provider's records, or the proxy names the new upstream, and requests appear in the new host's logs. The health check passes as in step 6 of the deployment runbook: the top-level `status` is `ok` and `checks.database.status` is `up`. The revision evidence for the new host's platform shows the expected revision: the container's revision file prints it, and on Node or a managed host, use the checkout or the provider's deployment record ([deployment step 5](deployment.md#5-deploy-the-application-with-its-revision)). The first scheduler runs answer HTTP 200. Scheduled stories that fell due during the freeze are published, and the owner's job view shows no unexpected dead letters. The owner can sign in and save.

From the checkpoint on, going back is a reverse provider exit, run with this runbook from step 1 in the other direction. Switching DNS back would leave behind the writes that the new database has accepted. Clients whose resolvers still hold the old records reach the old provider's maintenance page until the TTL passes, so they cannot write there.

## 12. Purge caches

- **Application cache:** the new host starts with empty reader caches. Cache keys belong to a process and a publication version, so nothing from the old host can be served by the new one. Nothing needs purging there.
- **CDN or proxy cache:** purge the canonical host's cache at cutover with the CDN's purge action (provider not chosen). Feeds and sitemaps allow shared caches to keep them (`s-maxage=300` with a day of `stale-while-revalidate`). Media responses must revalidate on every use (`public, no-cache` with an entity tag). Story redirects and gone pages are `no-store`.
- **One story:** to expire a story's cached views on the new host after a correction, call the authenticated revalidation route with a mode-0600 header file from the secret store. Expect `{"revalidated":true,"slug":"<slug>"}`:

  ```sh
  curl --silent --show-error --fail-with-body --request POST \
    --header @/etc/magazine/revalidate.headers --header 'content-type: application/json' \
    --data '{"slug":"<slug>"}' 'https://<canonical-host>/api/revalidate'
  ```

## 13. Accept and decommission

1. Watch health, logs, scheduler results and subscriptions for at least one full day.
2. Raise the DNS TTL back to its original value.
3. **Take the first independent backup of the new provider**, with the job's new source file of step 10 item 5, which names the new database and the new bucket:

   ```sh
   date -u +%Y-%m-%dT%H:%M:%SZ
   corepack pnpm --filter web backup:create --directory /absolute/private/backup-staging < /absolute/private/backup-source-new.json
   date -u +%Y-%m-%dT%H:%M:%SZ
   corepack pnpm --filter web backup:verify --directory '/absolute/private/backup-staging/backup-<id>'
   ```

   From the release that records backup runs (blog-0046.3), the `DATABASE_URL` of the shell you run it from names the new database, as in step 7. Copy the set to independent storage as the [backup runbook](../backup-restore.md#run-the-independent-backup) says, outside the accounts of the new database and object-storage providers. **Pass:** both backup commands exit `0`. Record the set name in the move record as the first backup of the new provider, with the two times that `date` printed before and after `backup:create`: item 4 needs them.

4. **Match a scheduled backup to its row in the new database.** Item 3 ran from your shell, so it proves your shell's settings, not the job's. From the release that records backup runs (blog-0046.3), match one scheduled run of the job to the row it recorded. A row names no job, so the match rests on two things:
   - **The scheduler is the only writer in the window.** From the step 11 checkpoint until this item passes, run every backup from a shell between two `date -u +%Y-%m-%dT%H:%M:%SZ` lines, as item 3 does, and record both times in the move record. Those times are cut to the second, so a backup can end up to a second after its second line says. Let no other person or pipeline run a backup against the new database. Choose a scheduled run that exited `0` and is clear of every backup in the move record: it started at least one minute after that backup's second time, or ended at least one minute before its first. The minute covers the cut seconds and a small difference between the clocks of your shell's host and the scheduler's host, which must both keep NTP time. A run less than a minute from a shell backup does not count: wait for the next one.
   - **The row falls inside the scheduler's window.** Read the run's start and end in the scheduler's own log, on the host that ran it, with their UTC offset, for example `2026-11-28T03:00:00+01:00`. Round the end up to the next whole second. The backup command reads both times that it records from that host's clock while the run is in progress, so its row starts at or after the logged start and finishes at or before the logged end.

   As the migration role, count the successful backups that lie inside the window, and every backup row that overlaps it at all, whatever its outcome:

   ```sh
   psql --dbname=service=magazine-new --no-psqlrc --variable=ON_ERROR_STOP=1 --tuples-only --no-align \
     --command="SELECT count(*) FILTER (WHERE outcome = 'succeeded' AND started_at >= '<logged-start>' AND finished_at <= '<logged-end>') || ' of ' || count(*) FROM operation_runs WHERE kind = 'backup' AND started_at <= '<logged-end>' AND finished_at >= '<logged-start>'"
   ```

   **Pass:** it prints `1 of 1`: the only backup recorded during the window is a successful one inside it, and with no other writer that is the scheduler's run, recorded in the new database. `0 of 0` means that the run recorded itself somewhere else, or nowhere: an exit `3` says so in the job's output. Pause the job, check its effective configuration as in [step 10](#10-start-and-check-the-new-provider-closed-to-the-public) item 5, correct it, resume it, and match the next scheduled run. Any other count means that another backup ran during the window: choose another scheduled run, and find who ran the other backup. Record the matched run's logged start and end in the move record.

5. **Decommission the old provider** only once the move record holds the set name of item 3 and, from the release that records backup runs, the run that item 4 matched. Without them, stop: delete nothing of the old provider. Keep the old provider in maintenance, with its application connection roles locked out, and keep its final backup set, until the owner approves decommissioning. Then delete the old resources with operator confirmation, as in the [Preview teardown](../reader-lab-preview.md#rollback-and-teardown). Revoke the old credentials and remove the old schedulers.
6. Record the move: dates, both providers, the revision and image, the final backup set name of step 7, the freeze time, the count comparison result, the media check result, the content kinds and the export check of step 10, the set name of the first backup of the new provider, the scheduled run that item 4 matched, and the write-enable checkpoint time. Record no credentials, object keys or personal data.
