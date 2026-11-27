#!/usr/bin/env bash
# The inventory of "Restore lost rows" in docs/deployment/runbooks/migration-rollback.md: what the
# frozen source has that the restored copy lacks, compared row by row by primary key. It never
# compares timestamps. The application stamps a change before the change commits, so a change
# stamped before a backup's snapshot can still commit after it.
#
# Run it as the migration role, with PGSERVICEFILE and PGPASSFILE exported as in provider-exit.md,
# "Connect to both databases". The service magazine-old names the frozen source (the damaged
# database), and magazine-new the restored copy. From the repository root:
#
#   bash docs/deployment/runbooks/restore-inventory.sh /absolute/private/exit/inventory
#
# It reads each database in one read-only transaction and changes nothing. On each side it lists
# the tables first and reads only those, so a table that is missing on one side is reported as
# missing, and the inventory goes on with the others. It writes its files into the given private
# directory, which it creates when needed, and prints report.txt. The report's last line is the
# verdict: "STOP: ...; escalate: see blog-0046.9", or "Inventory complete. ...". Without one of
# those lines the inventory did not complete, and no file it left is a result.
set -euo pipefail
umask 077

# The subscriber tables of migration 0008. Their rows are privacy records, compared both ways.
subscriber_tables='subscribers|subscriber_consents|subscription_events|subscription_tokens'

directory=${1:?usage: bash restore-inventory.sh /absolute/private/directory}
mkdir -p "$directory"
cd "$directory"
rm -f report.txt

# Prints the inventory of the database that libpq service $1 names: a "database|..." line that
# identifies it, "table|<name>" for each table of schema public, "row|<name>|<key>" for each row of
# each table, keyed by its primary key as a JSON array (by all its columns when it has none),
# "erased|<key>" for each subscriber whose address was erased, and "end" last.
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
         'table|' || c.relname,
         'row|' || c.relname || '|',
         coalesce(
           (SELECT 'json_build_array('
                   || string_agg(format('t.%I', a.attname), ', ' ORDER BY a.attnum)
                   || ')::text'
              FROM pg_index AS i
              JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
             WHERE i.indrelid = c.oid AND i.indisprimary),
           'to_json(t)::text'),
         c.relname)
  FROM pg_class AS c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
 ORDER BY c.relname
\gexec
SELECT 'SELECT ''erased|'' || json_build_array(id)::text FROM public.subscribers WHERE email_canonical IS NULL'
 WHERE to_regclass('public.subscribers') IS NOT NULL
\gexec
SELECT 'end';
COMMIT;
SQL
}

# The lines of kind $2 in inventory $1, without their kind, in byte order.
lines() { sed -n "s/^$2|//p" "$1" | LC_ALL=C sort; }

# The rows of inventory $1 whose table both sides have, as "<table> <key>", in byte order.
rows() {
  awk -F'|' 'FILENAME == ARGV[1] { both[$0] = 1; next }
    $1 == "row" && ($2 in both) { print $2 " " substr($0, length($2) + 6) }' both.tables "$1" |
    LC_ALL=C sort
}

inventory magazine-old > source.inventory
inventory magazine-new > restored.inventory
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

rows source.inventory > source.rows
rows restored.inventory > restored.rows
LC_ALL=C comm -23 source.rows restored.rows > only-in-source.rows
LC_ALL=C comm -13 source.rows restored.rows > only-in-restored.rows
sed -n -E "/^($subscriber_tables) /p" only-in-source.rows > subscribers-only-in-source.rows
sed -n -E "/^($subscriber_tables) /p" only-in-restored.rows > subscribers-only-in-restored.rows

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

reasons=''
add_reason() { reasons="${reasons:+$reasons; }$1"; }
if [ -s missing-in-restored.tables ] || [ -s missing-in-source.tables ]; then
  add_reason 'a table is missing on one side'
fi
if [ -s subscribers-only-in-source.rows ]; then
  add_reason 'the frozen source has subscriber rows that the restored copy lacks'
fi
if [ -s subscribers-only-in-restored.rows ] || [ -s erased-only-in-source ] ||
  [ -s erased-only-in-restored ]; then
  add_reason 'a privacy or erasure record differs between the two sides'
fi

{
  sed 's/^/missing in the restored copy: /' missing-in-restored.tables
  sed 's/^/missing in the frozen source: /' missing-in-source.tables
  sed 's/^/only in the frozen source: /' only-in-source.rows
  sed 's/^/only in the restored copy: /' subscribers-only-in-restored.rows
  sed 's/^/erased only in the frozen source: subscribers /' erased-only-in-source
  sed 's/^/erased only in the restored copy: subscribers /' erased-only-in-restored
  if [ -n "$reasons" ]; then
    echo "STOP: $reasons; escalate: see blog-0046.9"
  else
    echo "Inventory complete. Rows to account for: $(($(wc -l < only-in-source.rows)))"
  fi
} > report.partial
mv report.partial report.txt
cat report.txt
