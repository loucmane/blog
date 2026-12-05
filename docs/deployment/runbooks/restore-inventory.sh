#!/usr/bin/env bash
# The inventory of "Restore lost rows" in docs/deployment/runbooks/migration-rollback.md: what the
# frozen source has that the restored copy lacks, compared row by row by primary key. The rows of
# the subscriber tables are privacy records, so it also compares their contents, by a fingerprint
# of each row under its key. It never compares timestamps. The application stamps a change before
# the change commits, so a change stamped before a backup's snapshot can still commit after it.
#
# Run it as the migration role, with PGSERVICEFILE and PGPASSFILE exported as in provider-exit.md,
# "Connect to both databases". The service magazine-old names the frozen source (the damaged
# database), and magazine-new the restored copy. From the repository root:
#
#   bash docs/deployment/runbooks/restore-inventory.sh /absolute/private/exit/inventory
#
# It reads each database in one read-only transaction and changes nothing: the restored copy first,
# and the frozen source last, so that its verdict rests on its newest read of the frozen source. On
# each side it lists the tables first and reads only those, so a table that is missing on one side
# is reported as missing, and the inventory goes on with the others. Each run writes its files into
# a new private directory of its own inside the given one, which it creates when needed. The run's
# directory is named after its start time and process ID, and mkdir fails when it exists, so two
# runs never share a file, and a run's verdict comes from its own files only. The run prints its
# directory, then its report.txt. The report's last line is the verdict:
#
#   STOP, keep both databases closed: a table is missing on one side; no recorded evidence proves its rows
#   RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh
#   STOP, keep both databases closed: a database's rows contradict an erasure that its history records
#   Inventory complete. Rows to account for: <n>
#
# Without one of those lines the inventory did not complete, and no file it left is a result. A STOP
# line names its class. Both of the inventory's stops are source-side: the frozen source may itself
# be unsafe to serve, so neither database opens (migration-rollback.md, step 8).
#
# From the same snapshot it also records, for restore-reconcile.sh, the facts that the plan checks
# for each record of the subscriber tables and each confirmation email of the outbox: its
# subscriber, its status, type or purpose, the consent it names, whether it is erased, withdrawn or
# consumed, whether a token was used between its issue and its expiry, how long a token was issued
# for, the place of an event or of a token's issue in its subscriber's history, fingerprints of the
# columns that the application never changes, a fingerprint of each time that the application sets,
# so that a change can be matched to the event that made it, and a fingerprint of each confirmation
# email. It records the columns of those five tables too. A fingerprint is a SHA-256, like the
# content lines: no address or token is written or printed.
#
# An erasure that a database's history records means that the subscriber's data is gone there. So
# on each side, every subscriber with an "erased" event must have no address, no confirmation time
# and the status unsubscribed, no open consent and no token. The report lists each subscriber that
# contradicts this. When no subscriber record differs, such a subscriber stops the inventory, and it
# never reports completion; otherwise restore-reconcile.sh stops on it.
set -euo pipefail
umask 077

# The subscriber tables of migration 0008. Their rows are privacy records, compared both ways and
# by content. The SQL below names the same four tables.
subscriber_tables='subscribers|subscriber_consents|subscription_events|subscription_tokens'

parent=${1:?usage: bash restore-inventory.sh /absolute/private/directory}
mkdir -p "$parent"
directory="$parent/run-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir "$directory"
cd "$directory"
echo "Run directory: $directory"

# Prints the inventory of the database that libpq service $1 names: a "database|..." line that
# identifies it, "table|<name>" for each table of schema public, "row|<name>|<key>" for each row of
# each table, keyed by its primary key as a JSON array (by all its columns when it has none),
# "content|<name>|<key>", a tab and the SHA-256 of the row's JSON for each row of a subscriber
# table, "erased|<key>" for each subscriber whose address was erased, "column|<table>|<name>|<type>"
# for each column of the subscriber tables and the outbox, "fact|<table>|<key>" and tab-separated
# facts for each of their rows that restore-reconcile.sh checks, and "end" last. psql's \gexec runs
# each column of each generated row, and skips a null one.
#
# The facts, after the key. A time is the SHA-256 of [time], or "-" when it is null, so that two
# equal times have equal facts, whichever table holds them:
#   subscribers           status, "erased" or "address", SHA-256 of [created_at] and of
#                         [created_at, email_canonical], the times confirmed_at, unsubscribed_at and
#                         updated_at, SHA-256 of the row without the five columns that the
#                         application changes (email_canonical, status and those three times)
#   subscriber_consents   subscriber key, "open" or "withdrawn", SHA-256 of the row without
#                         withdrawn_at, the times withdrawn_at and granted_at
#   subscription_events   subscriber key, type, consent key or "-", the time created_at, and the
#                         event's place in its subscriber's history on this side, ordered by
#                         created_at, then by ID
#   subscription_tokens   subscriber key, purpose, "unused" or "consumed", SHA-256 of the row without
#                         consumed_at, the time consumed_at, consent key or "-", "valid" when it
#                         was used no earlier than its created_at and before its expires_at,
#                         "invalid" when it was used otherwise, or "-" when it is unused, then the
#                         place of its issue in its subscriber's history on this side: the number
#                         of events of its subscriber stamped before its created_at, and the number
#                         stamped no later. Issuing a token writes no event, so this is the only
#                         trace of when the application issued it. These two need the events table,
#                         so a side without it records no token facts, and the inventory stops there
#                         on the missing table. Last, how long it was issued for: its expires_at
#                         minus its created_at, in microseconds
#   outbox_events         type, subscriber key (aggregate_id), consent key or "-" and subscriber key
#                         or "-" that its payload names, and the SHA-256 of the row; confirmation
#                         emails only. The inventory never compares outbox rows between the two
#                         sides, so this fingerprint is a fact, not a content line:
#                         restore-reconcile.sh checks with it that a confirmation email that it
#                         carries is still the row that the inventory read
#
# A known limitation of the place (blog-pm6k): a request reads the clock before it takes its
# subscriber's lock, so a request that waited for another change of that subscriber carries an
# earlier time than the change. Its place then comes first. The plan replays the events in this
# order, so it stops on such a history with a named reason; it never plans one in the wrong order.
inventory() {
  psql --dbname="service=$1" --no-psqlrc --variable=ON_ERROR_STOP=1 --quiet --tuples-only \
    --no-align --file=- <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SELECT 'database|' || d.datname || '|' || d.oid || '|' || pg_postmaster_start_time()
  FROM pg_database AS d
 WHERE d.datname = current_database();
SELECT format('SELECT %L UNION ALL SELECT %L || %s FROM public.%I AS t',
         'table|' || c.relname, 'row|' || c.relname || '|', k.row_key, c.relname),
       CASE WHEN c.relname IN ('subscribers', 'subscriber_consents', 'subscription_events',
                               'subscription_tokens')
         THEN format('SELECT %L || %s || chr(9) || %s FROM public.%I AS t',
                     'content|' || c.relname || '|', k.row_key,
                     'encode(sha256(convert_to(to_jsonb(t)::text, ''UTF8'')), ''hex'')', c.relname)
       END
  FROM pg_class AS c
 CROSS JOIN LATERAL (
       SELECT coalesce(
                (SELECT 'json_build_array('
                        || string_agg(format('t.%I', a.attname), ', ' ORDER BY a.attnum)
                        || ')::text'
                   FROM pg_index AS i
                   JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                  WHERE i.indrelid = c.oid AND i.indisprimary),
                'to_json(t)::text') AS row_key) AS k
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
 ORDER BY c.relname
\gexec
SELECT 'SELECT ''erased|'' || json_build_array(id)::text FROM public.subscribers WHERE email_canonical IS NULL'
 WHERE to_regclass('public.subscribers') IS NOT NULL
\gexec
SELECT 'column|' || c.relname || '|' || a.attname || '|' || format_type(a.atttypid, a.atttypmod)
  FROM pg_class AS c
  JOIN pg_attribute AS a ON a.attrelid = c.oid
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
   AND c.relname IN ('outbox_events', 'subscriber_consents', 'subscribers', 'subscription_events',
                     'subscription_tokens')
   AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY 1;
SELECT v.facts
  FROM (VALUES
    ('subscribers', 'subscribers', $facts$
      SELECT 'fact|subscribers|' || json_build_array(t.id)::text || chr(9) || t.status || chr(9)
             || CASE WHEN t.email_canonical IS NULL THEN 'erased' ELSE 'address' END || chr(9)
             || encode(sha256(convert_to(json_build_array(t.created_at)::text, 'UTF8')), 'hex')
             || chr(9) || encode(sha256(convert_to(
                  json_build_array(t.created_at, t.email_canonical)::text, 'UTF8')), 'hex')
             || chr(9) || CASE WHEN t.confirmed_at IS NULL THEN '-' ELSE encode(sha256(convert_to(
                  json_build_array(t.confirmed_at)::text, 'UTF8')), 'hex') END
             || chr(9) || CASE WHEN t.unsubscribed_at IS NULL THEN '-' ELSE encode(sha256(convert_to(
                  json_build_array(t.unsubscribed_at)::text, 'UTF8')), 'hex') END
             || chr(9) || encode(sha256(convert_to(json_build_array(t.updated_at)::text, 'UTF8')), 'hex')
             || chr(9) || encode(sha256(convert_to((to_jsonb(t) - ARRAY['email_canonical', 'status',
                  'confirmed_at', 'unsubscribed_at', 'updated_at'])::text, 'UTF8')), 'hex')
        FROM public.subscribers AS t$facts$),
    ('subscriber_consents', 'subscriber_consents', $facts$
      SELECT 'fact|subscriber_consents|' || json_build_array(t.id)::text || chr(9)
             || json_build_array(t.subscriber_id)::text || chr(9)
             || CASE WHEN t.withdrawn_at IS NULL THEN 'open' ELSE 'withdrawn' END || chr(9)
             || encode(sha256(convert_to((to_jsonb(t) - 'withdrawn_at')::text, 'UTF8')), 'hex')
             || chr(9) || CASE WHEN t.withdrawn_at IS NULL THEN '-' ELSE encode(sha256(convert_to(
                  json_build_array(t.withdrawn_at)::text, 'UTF8')), 'hex') END
             || chr(9) || encode(sha256(convert_to(json_build_array(t.granted_at)::text, 'UTF8')), 'hex')
        FROM public.subscriber_consents AS t$facts$),
    ('subscription_events', 'subscription_events', $facts$
      SELECT 'fact|subscription_events|' || json_build_array(t.id)::text || chr(9)
             || json_build_array(t.subscriber_id)::text || chr(9) || t.type || chr(9)
             || CASE WHEN t.consent_id IS NULL THEN '-'
                     ELSE json_build_array(t.consent_id)::text END
             || chr(9) || encode(sha256(convert_to(json_build_array(t.created_at)::text, 'UTF8')), 'hex')
             || chr(9) || (row_number() OVER (PARTITION BY t.subscriber_id
                                              ORDER BY t.created_at, t.id COLLATE "C"))::text
        FROM public.subscription_events AS t$facts$),
    ('subscription_tokens', 'subscription_events', $facts$
      SELECT 'fact|subscription_tokens|' || json_build_array(t.token_hash)::text || chr(9)
             || json_build_array(t.subscriber_id)::text || chr(9) || t.purpose || chr(9)
             || CASE WHEN t.consumed_at IS NULL THEN 'unused' ELSE 'consumed' END || chr(9)
             || encode(sha256(convert_to((to_jsonb(t) - 'consumed_at')::text, 'UTF8')), 'hex')
             || chr(9) || CASE WHEN t.consumed_at IS NULL THEN '-' ELSE encode(sha256(convert_to(
                  json_build_array(t.consumed_at)::text, 'UTF8')), 'hex') END
             || chr(9) || CASE WHEN t.consent_id IS NULL THEN '-'
                               ELSE json_build_array(t.consent_id)::text END
             || chr(9) || CASE WHEN t.consumed_at IS NULL THEN '-'
                               WHEN t.created_at <= t.consumed_at AND t.consumed_at < t.expires_at
                                 THEN 'valid'
                               ELSE 'invalid' END
             || chr(9) || (SELECT count(*) FROM public.subscription_events AS e
                            WHERE e.subscriber_id = t.subscriber_id
                              AND e.created_at < t.created_at)::text
             || chr(9) || (SELECT count(*) FROM public.subscription_events AS e
                            WHERE e.subscriber_id = t.subscriber_id
                              AND e.created_at <= t.created_at)::text
             || chr(9) || ((extract(epoch FROM t.expires_at) - extract(epoch FROM t.created_at))
                           * 1000000)::bigint::text
        FROM public.subscription_tokens AS t$facts$),
    ('outbox_events', 'outbox_events', $facts$
      SELECT 'fact|outbox_events|' || json_build_array(t.id)::text || chr(9) || t.type || chr(9)
             || json_build_array(t.aggregate_id)::text || chr(9)
             || CASE WHEN t.payload ->> 'consentId' IS NULL THEN '-'
                     ELSE json_build_array(t.payload ->> 'consentId')::text END
             || chr(9) || CASE WHEN t.payload ->> 'subscriberId' IS NULL THEN '-'
                               ELSE json_build_array(t.payload ->> 'subscriberId')::text END
             || chr(9) || encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex')
        FROM public.outbox_events AS t
       WHERE t.type = 'email.subscription-confirm'$facts$)
  ) AS v (name, needs, facts)
 WHERE to_regclass('public.' || v.name) IS NOT NULL AND to_regclass('public.' || v.needs) IS NOT NULL
\gexec
SELECT 'end';
COMMIT;
SQL
}

# The lines of kind $2 in inventory $1, without their kind, in byte order.
lines() { sed -n "s/^$2|//p" "$1" | LC_ALL=C sort; }

# The lines of kind $2 in inventory $1 whose table both sides have, in byte order: "<table> <key>"
# for kind row, and "<table> <key>", a tab and the fingerprint for kind content.
rows() {
  awk -F'|' -v kind="$2" 'FILENAME == ARGV[1] { both[$0] = 1; next }
    $1 == kind && ($2 in both) { print $2 " " substr($0, length(kind) + length($2) + 3) }' \
    both.tables "$1" | LC_ALL=C sort
}

# The key of each subscriber of inventory $1 whose history there records an erasure that its rows
# there contradict, in byte order: the subscriber has no row, or its row has an address, a
# confirmation time or another status than unsubscribed, or one of its consents is open, or a token
# of it is left. It reads the facts, which name the subscriber of each record.
contradicted_erasures() {
  awk -F'\t' '
    /^fact\|/ {
      field = substr($1, 6)
      bar = index(field, "|")
      table = substr(field, 1, bar - 1)
      key = substr(field, bar + 1)
      if (table == "subscription_events" && $3 == "erased") erased[$2] = 1
      else if (table == "subscribers") {
        held[key] = 1
        if ($2 != "unsubscribed" || $3 != "erased" || $6 != "-") kept[key] = 1
      } else if (table == "subscriber_consents" && $3 != "withdrawn") kept[$2] = 1
      else if (table == "subscription_tokens") kept[$2] = 1
    }
    END { for (key in erased) if (!(key in held) || (key in kept)) print key }' "$1" | LC_ALL=C sort
}

# The frozen source last, so that no other read can wait between its read and the verdict that rests
# on it.
inventory magazine-new > restored.inventory
inventory magazine-old > source.inventory
for side in source restored; do
  if [ "$(tail -n 1 "$side.inventory")" != end ]; then
    echo "restore-inventory: the $side inventory did not complete" >&2
    exit 1
  fi
done
if [ "$(lines source.inventory database)" = "$(lines restored.inventory database)" ]; then
  echo 'restore-inventory: magazine-old and magazine-new name the same database' >&2
  exit 1
fi

lines source.inventory table > source.tables
lines restored.inventory table > restored.tables
if [ ! -s restored.tables ]; then
  echo 'restore-inventory: the restored copy has no tables' >&2
  exit 1
fi
LC_ALL=C comm -12 source.tables restored.tables > both.tables
LC_ALL=C comm -23 source.tables restored.tables > missing-in-restored.tables
LC_ALL=C comm -13 source.tables restored.tables > missing-in-source.tables

rows source.inventory row > source.rows
rows restored.inventory row > restored.rows
LC_ALL=C comm -23 source.rows restored.rows > only-in-source.rows
LC_ALL=C comm -13 source.rows restored.rows > only-in-restored.rows
sed -n -E "/^($subscriber_tables) /p" only-in-source.rows > subscribers-only-in-source.rows
sed -n -E "/^($subscriber_tables) /p" only-in-restored.rows > subscribers-only-in-restored.rows

# A privacy record that both sides hold under the same key, with other contents: for example a
# consent whose withdrawal date or consent version changed after the snapshot.
rows source.inventory content > source.content
rows restored.inventory content > restored.content
awk -F'\t' 'FILENAME == ARGV[1] { source[$1] = $2; next }
  ($1 in source) && source[$1] != $2 { print $1 }' source.content restored.content |
  LC_ALL=C sort > changed.rows

# Erasure keeps a subscriber's row and removes its address, so its key alone cannot show it.
if grep -qx subscribers both.tables; then
  lines source.inventory erased > source.erased
  lines restored.inventory erased > restored.erased
else
  : > source.erased
  : > restored.erased
fi
LC_ALL=C comm -23 source.erased restored.erased > erased-only-in-source
LC_ALL=C comm -13 source.erased restored.erased > erased-only-in-restored

# Each side's rows must show every erasure that its history records, even where both sides hold the
# same rows: a damaged database can keep an erasure's event and lose its effect.
contradicted_erasures source.inventory > erasure-contradicted-in-source
contradicted_erasures restored.inventory > erasure-contradicted-in-restored

# A table missing on one side lost what changed in it after the snapshot, and nothing recorded proves
# its rows, so it stops. Subscriber records that differ are planned by restore-reconcile.sh, which
# carries them only when the frozen source's history explains every difference, and which stops on
# a contradicted erasure. Otherwise a contradicted erasure stops here, so that the inventory never
# reports completion while an erased address survives. Every other row that only the frozen source
# has is for the owner to account for.
#
# Both stops are source-side. A missing table stops before restore-reconcile.sh can check the frozen
# source's privacy records, and when the frozen source lost the table, it lost what the table held.
# A contradicted erasure with no subscriber record that differs is on both sides, the frozen source
# included. So neither database may open until the stop is resolved by hand.
if [ -s missing-in-restored.tables ] || [ -s missing-in-source.tables ]; then
  verdict='STOP, keep both databases closed: a table is missing on one side; no recorded evidence proves its rows'
elif [ -s subscribers-only-in-source.rows ] || [ -s subscribers-only-in-restored.rows ] ||
  [ -s changed.rows ] || [ -s erased-only-in-source ] || [ -s erased-only-in-restored ]; then
  verdict='RECONCILE: subscriber records differ between the two sides; plan them with restore-reconcile.sh'
elif [ -s erasure-contradicted-in-source ] || [ -s erasure-contradicted-in-restored ]; then
  verdict="STOP, keep both databases closed: a database's rows contradict an erasure that its history records"
else
  verdict="Inventory complete. Rows to account for: $(($(wc -l < only-in-source.rows)))"
fi

{
  sed 's/^/missing in the restored copy: /' missing-in-restored.tables
  sed 's/^/missing in the frozen source: /' missing-in-source.tables
  sed 's/^/only in the frozen source: /' only-in-source.rows
  sed 's/^/only in the restored copy: /' subscribers-only-in-restored.rows
  sed 's/^/differs between the two sides: /' changed.rows
  sed 's/^/erased only in the frozen source: subscribers /' erased-only-in-source
  sed 's/^/erased only in the restored copy: subscribers /' erased-only-in-restored
  sed 's/^/erasure contradicted in the frozen source: subscribers /' erasure-contradicted-in-source
  sed 's/^/erasure contradicted in the restored copy: subscribers /' erasure-contradicted-in-restored
  echo "$verdict"
} > report.partial
mv report.partial report.txt
cat report.txt
