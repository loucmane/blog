#!/usr/bin/env bash
# The reconciliation of "Restore lost rows" in docs/deployment/runbooks/migration-rollback.md, step
# 8. It plans to make the restored copy's subscriber records equal to the frozen source's, and does
# so only when the frozen source's own history shows that every difference is a change the
# application made after the snapshot. It compares by row identity, never by time: the application
# stamps a change before the change commits, so a change stamped before the snapshot can still
# commit after it, and it is carried like any other.
#
# Run it as the migration role, with PGSERVICEFILE and PGPASSFILE exported as in provider-exit.md,
# "Connect to both databases". The first argument is a run directory of restore-inventory.sh whose
# verdict is RECONCILE. From the repository root:
#
#   bash docs/deployment/runbooks/restore-reconcile.sh /absolute/private/inventory/run-... \
#     /absolute/private/reconcile
#
# It reads the inventory's files, then magazine-old (the frozen source) and magazine-new (the
# restored copy), each in one read-only transaction, for exactly the rows it plans, and changes
# nothing. Each run writes into a new private directory of its own inside the second argument, named
# after its start time and process ID, as the inventory does:
#
#   plan.sql             the SQL that the runbook's psql --single-transaction command applies to
#                        magazine-new. It holds the rows it carries, addresses included, so it never
#                        leaves the private directory. The rows travel only as psql \bind
#                        parameters, in hexadecimal: no statement holds one in its text.
#   expected-report.txt  the report.txt that the inventory must print after the apply: only the rows
#                        left for the owner, then "Inventory complete. Rows to account for: <m>".
#   summary.txt          what the run prints after "Run directory: <path>": one line per planned row,
#                        "insert:", "update:" or "delete:" with its table and key, in the order the
#                        plan applies them, or a "stop:" line for each record it cannot carry. The
#                        last line is the verdict:
#
#   Plan ready. Rows to apply: <k>; rows left for the owner: <m>
#   STOP: <reasons>
#
# Without one of those lines the plan did not complete, and no file it left is a result. It prints
# keys and counts only, never an address or a token. A token row's key is the SHA-256 that the
# database keeps in place of the token, which no link can use.
#
# The rules follow what the application does to each table (docs/worklog/blog-0046.9.md, Design).
# A "new" event is one that the frozen source has and the restored copy lacks, by its ID. A changed
# field must match a new event that sets it, at that event's time: the application writes the field
# and the event in one transaction, with one clock reading. An erasure that the frozen source's
# history records counts whether its event is new or not, because it means the data is gone.
#   subscription_events   new events are inserted. An event only in the restored copy, or one whose
#                         contents differ, stops: the history is append-only.
#   subscribers           the frozen source's row replaces a changed one, and a new one is inserted.
#                         The columns that the application never changes must not change, and the
#                         address may only be erased. A new status needs the event that leads to it.
#                         confirmed_at may become the time of a new "confirmed"; unsubscribed_at the
#                         time of a new "unsubscribed" or of an erasure; updated_at the time of any
#                         of those, or of a new request to subscribe again after an unsubscribe,
#                         which also clears confirmed_at and unsubscribed_at. An erasure clears
#                         confirmed_at. A new subscriber needs the "confirmation-requested" event that
#                         created it, at its creation time. An export changes no field.
#   subscriber_consents   a new consent needs a new "confirmation-requested" event that names it. A
#                         consent may change only from open to withdrawn, at the time of a new
#                         "unsubscribed" event or of an erasure of its subscriber.
#   subscription_tokens   a new token is inserted: issuing one writes no event, and the email that
#                         carries its link is already sent. A token may change only from unused to
#                         consumed, at the time of a new "unsubscribed" event, or of a new
#                         "confirmed" event for a confirmation token. A token only in the restored
#                         copy is deleted when an erasure removed its subscriber's tokens.
#   erasures              a subscriber that the frozen source's history records as erased has, in
#                         the frozen source, no address, no confirmation time and the status
#                         unsubscribed, no open consent and no token, whether or not its rows differ
#                         from the restored copy.
#   outbox_events         a new confirmation email whose consent the plan inserts travels with it.
# Anything else stops, and one stop stops the whole plan, so that no privacy record is left behind.
set -euo pipefail
umask 077

subscriber_tables='subscribers|subscriber_consents|subscription_events|subscription_tokens'
usage='usage: bash restore-reconcile.sh /absolute/private/inventory/run-directory /absolute/private/directory'
inventory=${1:?$usage}
parent=${2:?$usage}

refuse() {
  echo "restore-reconcile: $1" >&2
  exit 1
}

# The inventory run must be complete, end with RECONCILE, cover the five tables on both sides, and
# come from a release of restore-inventory.sh that records the facts that this release reads.
for file in report.txt source.inventory restored.inventory both.tables only-in-source.rows; do
  [ -f "$inventory/$file" ] || refuse "the inventory run directory has no $file"
done
inventory=$(CDPATH='' cd -- "$inventory" && pwd)
case "$(tail -n 1 "$inventory/report.txt")" in
  'RECONCILE: '*) ;;
  *) refuse 'the inventory verdict is not RECONCILE, so there is nothing to plan' ;;
esac
for table in outbox_events subscriber_consents subscribers subscription_events subscription_tokens; do
  grep -qx "$table" "$inventory/both.tables" || refuse "the table $table is not on both sides"
done
for side in source restored; do
  grep -q '^column|subscribers|' "$inventory/$side.inventory" ||
    refuse "the $side inventory records no facts; run this release of restore-inventory.sh again"
  # Every row of a subscriber table has one content line and one fact line, and every fact line has
  # the fields that this release reads: its kind and key, then the facts.
  awk -F'\t' -v tables="$subscriber_tables" '
    BEGIN {
      split(tables, list, "|"); for (n in list) subscriber[list[n]] = 1
      fields["subscribers"] = 9; fields["subscriber_consents"] = 5
      fields["subscription_events"] = 5; fields["subscription_tokens"] = 6
      fields["outbox_events"] = 4
    }
    /^content\|/ { contents++ }
    /^fact\|/ {
      split($1, parts, "|")
      if (parts[2] in subscriber) facts++
      if (!(parts[2] in fields) || NF != fields[parts[2]]) other = 1
    }
    END { exit contents != facts || other }' "$inventory/$side.inventory" ||
    refuse "the $side inventory lacks the facts of this release; run this release of restore-inventory.sh again"
done

mkdir -p "$parent"
directory="$parent/run-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir "$directory"
CDPATH='' cd -- "$directory"
echo "Run directory: $directory"

reason() {
  case "$1" in
    1) echo 'the frozen source lacks privacy records that the restored copy holds' ;;
    2) echo 'a privacy record changed in a way the application never makes' ;;
    3) echo "a privacy change has no matching event in the frozen source's history" ;;
    4) echo 'a database changed after the inventory' ;;
    5) echo "the two sides' subscriber or outbox tables differ in their columns" ;;
    6) echo "the frozen source's rows contradict an erasure that its history records" ;;
  esac
}

# Writes summary.txt from the stop lines of file $1, "<reason number>\t<text>", prints it and ends
# the run. No plan.sql is written.
stopped() {
  reasons=''
  for number in 1 2 3 4 5 6; do
    if awk -F'\t' -v number="$number" '$1 == number { found = 1 } END { exit !found }' "$1"; then
      reasons="${reasons:+$reasons; }$(reason "$number")"
    fi
  done
  {
    awk -F'\t' '{ print "stop: " $2 }' "$1" | LC_ALL=C sort -u
    echo "STOP: $reasons"
  } > summary.partial
  mv summary.partial summary.txt
  cat summary.txt
  exit 0
}

# The plan copies rows by column name, so both sides' tables must have the same columns.
sed -n 's/^column|//p' "$inventory/source.inventory" | LC_ALL=C sort > source.columns
sed -n 's/^column|//p' "$inventory/restored.inventory" | LC_ALL=C sort > restored.columns
if ! cmp -s source.columns restored.columns; then
  LC_ALL=C comm -3 source.columns restored.columns |
    awk -F'|' -v OFS='\t' '{ sub(/^\t/, ""); print 5, $1 ": its columns differ between the two sides" }' |
    LC_ALL=C sort -u > stops
  stopped stops
fi

# "<table>\t<key>\t<fingerprint>\t<facts...>" for each fact line of inventory $1, with the SHA-256 of
# the row from its content line ("-" for the outbox, which the inventory does not fingerprint).
records() {
  awk -F'\t' -v OFS='\t' '
    function locate(field, kind,   bar) {
      field = substr(field, length(kind) + 2)
      bar = index(field, "|")
      table = substr(field, 1, bar - 1)
      key = substr(field, bar + 1)
    }
    /^content\|/ { locate($1, "content"); fingerprint[table, key] = $2; next }
    /^fact\|/ {
      locate($1, "fact")
      facts = ""
      for (field = 2; field <= NF; field++) facts = facts OFS $field
      count++
      row[count] = table SUBSEP key
      line[count] = table OFS key
      rest[count] = facts
    }
    END {
      for (n = 1; n <= count; n++) {
        print line[n], (row[n] in fingerprint ? fingerprint[row[n]] : "-") rest[n]
      }
    }' "$1" | LC_ALL=C sort
}
records "$inventory/source.inventory" > source.records
records "$inventory/restored.inventory" > restored.records

# Decides each difference. Prints "plan\t<phase>\t<action>\t<table>\t<key>" for each row to carry,
# and "stop\t<reason number>\t<table>\t<key>\t<why>" for each it cannot carry. The phase orders the
# statements: subscribers are updated before new ones are inserted, so that an address that the
# frozen source erased is free again, and a row is inserted after the rows it references.
#
# The facts after the fingerprint, as restore-inventory.sh records them. A time is the SHA-256 of
# [time], equal for equal times in any table, or "-" for none:
#   subscribers          a status, b erased|address, c created_at, d created_at+address hash,
#                        e confirmed_at, f unsubscribed_at, g updated_at, h hash of the columns that
#                        the application never changes
#   subscriber_consents  a subscriber, b open|withdrawn, c hash of the row without withdrawn_at,
#                        d withdrawn_at
#   subscription_events  a subscriber, b type, c consent or "-", d created_at
#   subscription_tokens  a subscriber, b purpose, c unused|consumed, d hash without consumed_at,
#                        e consumed_at
#   outbox_events        a type, b subscriber, c consent or "-"
awk -F'\t' -v OFS='\t' '
  function stop(number, why) { print "stop", number, table, key, why }
  function plan(phase, action) { print "plan", phase, action, table, key }
  # Whether the frozen source has a new event of this type for this subscriber, or one at time `at`.
  # An erasure counts whether or not the restored copy holds its event: the history of the frozen
  # source then says that the data of the subscriber is gone.
  function fresh(subscriber, type) {
    return ((subscriber, type) in new_event) || (type == "erased" && (subscriber in erased))
  }
  function fresh_at(subscriber, type, at) {
    return ((subscriber, type, at) in new_event_at) ||
      (type == "erased" && ((subscriber, at) in erased_at))
  }
  # Whether a new event of one of the space-separated types happened at time `at`.
  function set_at(subscriber, types, at,   list, n) {
    for (n = split(types, list, " "); n > 0; n--) if (fresh_at(subscriber, list[n], at)) return 1
    return 0
  }
  # Whether the subscriber asked to subscribe again after an unsubscribe: a new request, when it was
  # unsubscribed with an address before the snapshot, or unsubscribed after it.
  function asked_again(subscriber, status, address) {
    return fresh(subscriber, "confirmation-requested") &&
      ((status == "unsubscribed" && address == "address") || ((subscriber, "unsubscribed") in new_event))
  }
  # Whether new events lead a subscriber from status `from` to status `to`.
  function status_explained(subscriber, to, from, address) {
    if (to == "confirmed") return fresh(subscriber, "confirmed")
    if (to == "unsubscribed") return fresh(subscriber, "unsubscribed") || fresh(subscriber, "erased")
    if (to == "pending") return asked_again(subscriber, from, address)
    return 0
  }
  # Whether new events of the subscriber `key` explain the time `at` that the frozen source holds
  # in a field: the time of a new event of one of the types `setters`, or none when `cleared` holds.
  function time_explained(at, setters, cleared) {
    if (at == "-") return cleared
    return set_at(key, setters, at)
  }
  # Why the times of the frozen source row of the subscriber `key` cannot follow, by the transitions
  # of the application, from a row with this status, address and times, or "" when they can.
  function unexplained_time(status, address, confirmed, unsubscribed, updated,   again) {
    again = asked_again(key, status, address)
    if (e["F", table, key] != confirmed &&
        !time_explained(e["F", table, key], "confirmed", again || fresh(key, "erased")))
      return "its confirmed_at changed in a way that no new event explains"
    if (f["F", table, key] != unsubscribed &&
        !time_explained(f["F", table, key], "unsubscribed erased", again))
      return "its unsubscribed_at changed in a way that no new event explains"
    if (g["F", table, key] != updated &&
        !time_explained(g["F", table, key], "confirmed unsubscribed erased" (again ? " confirmation-requested" : ""), 0))
      return "its updated_at changed in a way that no new event explains"
    return ""
  }
  # A confirmation uses the confirmation tokens of its subscriber, and an unsubscribe every token,
  # at the time of its event.
  function used(subscriber, purpose, at) {
    return set_at(subscriber, (purpose == "confirm" ? "confirmed unsubscribed" : "unsubscribed"), at)
  }
  FILENAME == ARGV[1] || FILENAME == ARGV[2] {
    side = FILENAME == ARGV[1] ? "F" : "R"
    held[side, $1, $2] = 1
    hash[side, $1, $2] = $3
    a[side, $1, $2] = $4
    b[side, $1, $2] = $5
    c[side, $1, $2] = $6
    d[side, $1, $2] = $7
    e[side, $1, $2] = $8
    f[side, $1, $2] = $9
    g[side, $1, $2] = $10
    h[side, $1, $2] = $11
    rows[$1, $2] = 1
    next
  }
  { space = index($0, " "); owner[substr($0, 1, space - 1), substr($0, space + 1)] = 1 }
  # Passes over the rows of one table, setting table, key, inF, inR and same.
  function pass_rows(name,   joined, parts) {
    count = 0
    for (joined in rows) {
      split(joined, parts, SUBSEP)
      if (parts[1] != name) continue
      count++
      pass_key[count] = parts[2]
    }
    table = name
    return count
  }
  function select_row(n) {
    key = pass_key[n]
    inF = ("F", table, key) in held
    inR = ("R", table, key) in held
    same = inF && inR && hash["F", table, key] == hash["R", table, key]
  }
  END {
    # Events first: the new ones are the evidence for every other rule. Every erasure in the history
    # of the frozen source counts as well, new or not.
    for (n = pass_rows("subscription_events"); n > 0; n--) {
      select_row(n)
      if (inF && b["F", table, key] == "erased") {
        erased[a["F", table, key]] = 1
        erased_at[a["F", table, key], d["F", table, key]] = 1
      }
      if (same) continue
      if (!inF) stop(1, "only the restored copy holds this event")
      else if (inR) stop(2, "this event differs between the two sides")
      else {
        subscriber = a["F", table, key]
        new_event[subscriber, b["F", table, key]] = 1
        new_event_at[subscriber, b["F", table, key], d["F", table, key]] = 1
        any_new_event[subscriber] = 1
        if (b["F", table, key] == "confirmation-requested") requested[c["F", table, key]] = 1
        plan(5, "insert")
      }
    }
    # An erasure leaves no personal data in the frozen source: the row of the subscriber has no
    # address, no confirmation time and the status unsubscribed. A row that contradicts it stops,
    # whether or not it differs from the restored copy, so that no plan records an erasure while
    # the address survives.
    table = "subscribers"
    for (key in erased) {
      if (!(("F", table, key) in held))
        stop(6, "an erasure of this subscriber is in the history, but the frozen source has no row for it")
      else if (a["F", table, key] != "unsubscribed" || b["F", table, key] != "erased" ||
               e["F", table, key] != "-")
        stop(6, "an erasure of this subscriber is in the history, but its row is not anonymized")
    }
    for (n = pass_rows("subscriber_consents"); n > 0; n--) {
      select_row(n)
      subscriber = a["F", table, key]
      if (inF && (subscriber in erased) && b["F", table, key] != "withdrawn") {
        stop(6, "an erasure of its subscriber is in the history, but this consent is open")
        continue
      }
      if (same) continue
      if (!inF) stop(1, "only the restored copy holds this consent")
      else if (inR) {
        if (c["F", table, key] != c["R", table, key] || b["R", table, key] != "open" ||
            b["F", table, key] != "withdrawn") stop(2, "this consent changed in more than its withdrawal")
        else if (!set_at(subscriber, "unsubscribed erased", d["F", table, key]))
          stop(3, "no new unsubscribe or erasure explains this withdrawal")
        else plan(3, "update")
      } else if (!(key in requested)) stop(3, "no new confirmation request names this consent")
      else if (b["F", table, key] == "withdrawn" &&
               !set_at(subscriber, "unsubscribed erased", d["F", table, key]))
        stop(3, "no new unsubscribe or erasure explains this withdrawal")
      else {
        inserted_consent[key] = 1
        plan(4, "insert")
      }
    }
    for (n = pass_rows("subscribers"); n > 0; n--) {
      select_row(n)
      if (same) continue
      status = a["F", table, key]
      erasure = b["F", table, key] == "erased"
      if (!inF) stop(1, "only the restored copy holds this subscriber")
      else if (inR) {
        if (c["F", table, key] != c["R", table, key]) stop(2, "the creation time of this subscriber changed")
        else if (h["F", table, key] != h["R", table, key])
          stop(2, "this subscriber changed in a column that the application never changes")
        else if (b["R", table, key] == "erased" && !erasure)
          stop(2, "this subscriber has an address again after an erasure")
        else if (b["R", table, key] != "erased" && !erasure && d["F", table, key] != d["R", table, key])
          stop(2, "the address of this subscriber changed")
        else if (erasure && b["R", table, key] != "erased" && !fresh(key, "erased"))
          stop(3, "no erasure in the history explains this erasure")
        else if (status != a["R", table, key] &&
                 !status_explained(key, status, a["R", table, key], b["R", table, key]))
          stop(3, "no new event explains the status of this subscriber")
        else if ((why = unexplained_time(a["R", table, key], b["R", table, key], e["R", table, key],
                                         f["R", table, key], g["R", table, key])) != "")
          stop(2, why)
        else if (!(key in any_new_event) && !(key in erased)) stop(3, "no new event explains this change")
        else plan(1, "update")
      } else if (!fresh(key, "confirmation-requested"))
        stop(3, "no new confirmation request explains this subscriber")
      else if (!set_at(key, "confirmation-requested", c["F", table, key]))
        stop(2, "no new confirmation request was made at the creation time of this subscriber")
      else if (erasure && !fresh(key, "erased")) stop(3, "no erasure in the history explains this erasure")
      else if (status != "pending" && !status_explained(key, status, "pending", "address"))
        stop(3, "no new event explains the status of this subscriber")
      else if ((why = unexplained_time("pending", "address", "-", "-", c["F", table, key])) != "")
        stop(2, why)
      else plan(2, "insert")
    }
    for (n = pass_rows("subscription_tokens"); n > 0; n--) {
      select_row(n)
      subscriber = a["F", table, key]
      if (inF && (subscriber in erased)) {
        stop(6, "an erasure of its subscriber is in the history, but the frozen source holds this token")
        continue
      }
      if (same) continue
      if (!inF) {
        subscriber = a["R", table, key]
        if ((subscriber in erased) && b["F", "subscribers", subscriber] == "erased") plan(6, "delete")
        else stop(1, "only the restored copy holds this token, and no erasure explains that")
        continue
      }
      if (inR) {
        if (d["F", table, key] != d["R", table, key] || c["R", table, key] != "unused" ||
            c["F", table, key] != "consumed") stop(2, "this token changed in more than its use")
        else if (!used(subscriber, b["F", table, key], e["F", table, key]))
          stop(3, "no new confirmation or unsubscribe explains the use of this token")
        else plan(7, "update")
      } else if (c["F", table, key] == "consumed" && !used(subscriber, b["F", table, key], e["F", table, key]))
        stop(3, "no new confirmation or unsubscribe explains the use of this token")
      else plan(8, "insert")
    }
    # A new confirmation email travels with the consent it was queued for.
    table = "outbox_events"
    for (joined in owner) {
      split(joined, parts, SUBSEP)
      key = parts[2]
      if (parts[1] == table && (("F", table, key) in held) &&
          a["F", table, key] == "email.subscription-confirm" && (c["F", table, key] in inserted_consent))
        plan(9, "insert")
    }
  }' source.records restored.records "$inventory/only-in-source.rows" > decisions

awk -F'\t' -v OFS='\t' '$1 == "stop" { print $2, $3 " " $4 ": " $5 }' decisions > stops
if [ -s stops ]; then
  stopped stops
fi
awk -F'\t' -v OFS='\t' '$1 == "plan" { print $2, $3, $4, $5 }' decisions | LC_ALL=C sort > planned
if [ ! -s planned ]; then
  refuse 'the inventory lists no subscriber record to plan'
fi

# After the apply the subscriber tables match, and the inventory lists only what the owner accounts
# for: every other row that only the frozen source has.
awk -F'\t' '$2 == "insert" { print $3 " " $4 }' planned | LC_ALL=C sort > carried.rows
LC_ALL=C comm -23 "$inventory/only-in-source.rows" carried.rows > owner.rows
if [ -n "$(sed -n -E "/^($subscriber_tables) /p" owner.rows)" ]; then
  refuse 'a subscriber record would be left for the owner'
fi

# Reads the planned rows from both sides, in one read-only transaction each: each found row's table,
# key and fingerprint. On the frozen source it also reads the row itself, in hexadecimal, and the
# statement that writes it into the restored copy. The statement reads the row from the plan's own
# table, so its text holds no row. The wanted rows are SQL literals: a key's single quotes are
# doubled.
awk -F'\t' -v q="'" '
  { key = $4; gsub(q, q q, key); values = values separator "    (" q $3 q ", " q key q ", " q $2 q ")"; separator = ",\n" }
  END { print values }' planned > wanted.values
{
  cat <<'SQL'
-- restore-reconcile: current rows
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
WITH wanted (table_name, row_key, action) AS (
  VALUES
SQL
  cat wanted.values
  cat <<'SQL'
), found AS (
  SELECT w.table_name, w.row_key, w.action, 'id' AS key_column, to_jsonb(t) AS content
    FROM wanted AS w JOIN public.subscribers AS t ON t.id = (w.row_key::json ->> 0)
   WHERE w.table_name = 'subscribers'
  UNION ALL
  SELECT w.table_name, w.row_key, w.action, 'id', to_jsonb(t)
    FROM wanted AS w JOIN public.subscriber_consents AS t ON t.id = (w.row_key::json ->> 0)
   WHERE w.table_name = 'subscriber_consents'
  UNION ALL
  SELECT w.table_name, w.row_key, w.action, 'id', to_jsonb(t)
    FROM wanted AS w JOIN public.subscription_events AS t ON t.id = (w.row_key::json ->> 0)
   WHERE w.table_name = 'subscription_events'
  UNION ALL
  SELECT w.table_name, w.row_key, w.action, 'token_hash', to_jsonb(t)
    FROM wanted AS w JOIN public.subscription_tokens AS t ON t.token_hash = (w.row_key::json ->> 0)
   WHERE w.table_name = 'subscription_tokens'
  UNION ALL
  SELECT w.table_name, w.row_key, w.action, 'id', to_jsonb(t)
    FROM wanted AS w JOIN public.outbox_events AS t ON t.id = (w.row_key::json ->> 0)
   WHERE w.table_name = 'outbox_events'
)
SELECT f.table_name || chr(9) || f.row_key || chr(9)
       || encode(sha256(convert_to(f.content::text, 'UTF8')), 'hex')
       || CASE WHEN :'side' <> 'source' THEN ''
               ELSE chr(9) || encode(convert_to(f.content::text, 'UTF8'), 'hex') || chr(9)
                    || CASE WHEN f.action = 'insert' THEN format(
                         'INSERT INTO public.%I SELECT r.* FROM pg_temp.restore_reconcile_rows AS p CROSS JOIN LATERAL jsonb_populate_record(NULL::public.%I, convert_from(decode(p.content, %L), %L)::jsonb) AS r WHERE p.table_name = %L AND p.row_key = %L;',
                         f.table_name, f.table_name, 'hex', 'UTF8', f.table_name, f.row_key)
                       ELSE format(
                         'UPDATE public.%I AS t SET (%s) = ROW(%s) FROM pg_temp.restore_reconcile_rows AS p CROSS JOIN LATERAL jsonb_populate_record(NULL::public.%I, convert_from(decode(p.content, %L), %L)::jsonb) AS r WHERE p.table_name = %L AND p.row_key = %L AND t.%I = r.%I;',
                         f.table_name, listed.targets, listed.sources, f.table_name, 'hex', 'UTF8',
                         f.table_name, f.row_key, f.key_column, f.key_column)
                  END
          END
  FROM found AS f
 CROSS JOIN LATERAL (
       SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum) AS targets,
              string_agg(format('r.%I', a.attname), ', ' ORDER BY a.attnum) AS sources
         FROM pg_attribute AS a
        WHERE a.attrelid = to_regclass('public.' || f.table_name) AND a.attnum > 0
          AND NOT a.attisdropped AND a.attname <> f.key_column) AS listed
 ORDER BY 1;
SELECT 'end';
COMMIT;
SQL
} > current.sql

current() {
  psql --dbname="service=$1" --no-psqlrc --variable=ON_ERROR_STOP=1 --variable=VERBOSITY=terse \
    --variable="side=$2" --quiet --tuples-only --no-align --file=- < current.sql
}
# The frozen source's rows, addresses included, are in source.current and then in contents.sql.
# plan.sql is the only file that keeps them: these working files go when the run ends, however it
# ends.
trap 'rm -f "$directory/source.current" "$directory/contents.sql" "$directory/statements.sql"' EXIT
current magazine-old source > source.current
current magazine-new restored > restored.current
for side in source restored; do
  if [ "$(tail -n 1 "$side.current")" != end ]; then
    echo "restore-reconcile: the $side read did not complete" >&2
    exit 1
  fi
done

# Checks each planned row against what the inventory read: present on the frozen source unless it
# is deleted, absent from the restored copy when it is inserted, and with the same fingerprint on
# each side where the inventory has one. Then writes the plan's expected fingerprints, the rows it
# carries as \bind parameters, and its statements, in the planned order.
: > contents.sql
awk -F'\t' -v OFS='\t' -v q="'" '
  function quoted(text) { gsub(q, q q, text); return q text q }
  FILENAME == ARGV[1] { count++; action[count] = $2; table[count] = $3; key[count] = $4; next }
  FILENAME == ARGV[2] { inventoried["F", $1, $2] = $3; next }
  FILENAME == ARGV[3] { inventoried["R", $1, $2] = $3; next }
  $0 == "end" { next }
  FILENAME == ARGV[4] { now["F", $1, $2] = $3; content[$1, $2] = $4; statement[$1, $2] = $5; next }
  FILENAME == ARGV[5] { now["R", $1, $2] = $3; next }
  END {
    for (n = 1; n <= count; n++) {
      t = table[n]; k = key[n]
      inF = ("F", t, k) in now
      inR = ("R", t, k) in now
      keptR = inR && now["R", t, k] == inventoried["R", t, k]
      keptF = inF && (t == "outbox_events" || now["F", t, k] == inventoried["F", t, k])
      readF = statement[t, k] != "" && content[t, k] != ""
      if (action[n] == "delete") good = !inF && keptR
      else if (action[n] == "update") good = keptF && keptR && readF
      else good = keptF && !inR && readF
      if (!good) { print 4, t " " k ": not as the inventory read it"; failed = 1 }
    }
    if (failed) exit
    for (n = 1; n <= count; n++) {
      t = table[n]; k = key[n]
      column = t == "subscription_tokens" ? "token_hash" : "id"
      before = action[n] == "insert" ? "NULL" : quoted(now["R", t, k])
      after = action[n] == "delete" ? "NULL" : quoted(now["F", t, k])
      terminator = n == count ? ";" : ","
      line = "  (" n ", " quoted(t) ", " quoted(column) ", " quoted(k) ", " quoted(action[n]) ", " before ", " after ")" terminator
      print line > "expectations.values"
      if (action[n] == "delete")
        line = "DELETE FROM public." t " AS t WHERE t." column " = (" quoted(k) "::json ->> 0);"
      else {
        # The row travels as a bind parameter, which no statement text and no error report holds.
        print "UPDATE restore_reconcile_rows SET content = $1 WHERE ordinal = " n " \\bind " quoted(content[t, k]) " \\g" > "contents.sql"
        line = statement[t, k]
      }
      print line > "statements.sql"
    }
  }' planned source.records restored.records source.current restored.current > stops
if [ -s stops ]; then
  stopped stops
fi

# The plan never prints a row. Its checks fail with fixed messages, and terse errors leave out a
# failing row's details, which can hold an address.
identity=$(sed -n 's/^database|//p' "$inventory/restored.inventory" | sed "s/'/''/g")
{
  cat <<'SQL'
\set ON_ERROR_STOP 1
\set VERBOSITY terse
\set SHOW_CONTEXT never
SQL
  echo "-- restore-reconcile plan $(basename "$directory"), for the restored copy (magazine-new) only."
  cat <<'SQL'
-- It holds the rows it carries, addresses included, in hexadecimal: keep it in the private
-- directory. Apply it while the restored copy is closed to the public, with the psql
-- --single-transaction command of migration-rollback.md, step 8. Outside a transaction block the
-- SAVEPOINT fails, and nothing runs.
SAVEPOINT restore_reconcile;
-- Until the transaction ends, no other session can change the subscriber tables or the outbox, so
-- the rows that the checks read are the rows that the statements change. The lock comes before any
-- statement reads a row, so that at any isolation level the checks see every change committed
-- before it. It waits a minute at most for a session that is writing to these tables.
SET LOCAL lock_timeout = '1min';
LOCK TABLE public.subscribers, public.subscriber_consents, public.subscription_events,
  public.subscription_tokens, public.outbox_events IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
-- The rows travel only as bind parameters, and an error report then leaves them out.
SET LOCAL log_parameter_max_length_on_error = 0;
CREATE TEMP TABLE restore_reconcile_rows (
  ordinal integer PRIMARY KEY,
  table_name text NOT NULL,
  key_column text NOT NULL,
  row_key text NOT NULL,
  planned_action text NOT NULL,
  before_fingerprint text,
  after_fingerprint text,
  content text,
  UNIQUE (table_name, row_key)
) ON COMMIT DROP;
INSERT INTO restore_reconcile_rows VALUES
SQL
  cat expectations.values
  cat contents.sql
  cat <<'SQL'
-- Before the apply, each planned row must hold the fingerprint that the inventory read on the
-- restored copy, or be absent when the plan inserts it, and each row that the plan writes must be
-- the frozen source's row as the plan read it. After the plan, no address may be held by two
-- subscribers, and each row that it inserts must name a subscriber, and a consent, that the
-- restored copy then holds: so no statement fails on a constraint, whose error could show a row.
-- After the apply, each planned row must hold the frozen source's fingerprint, or be absent when
-- the plan deletes it. Both checks also make sure that the plan runs on the database that the
-- inventory read as the restored copy. A failed check names a table and a key at most.
CREATE FUNCTION pg_temp.restore_reconcile_check(phase text, expected_identity text) RETURNS bigint
LANGUAGE plpgsql AS $restore_reconcile$
DECLARE
  planned record;
  actual text;
BEGIN
  IF (SELECT d.datname || '|' || d.oid || '|' || pg_postmaster_start_time()
        FROM pg_database AS d
       WHERE d.datname = current_database()) IS DISTINCT FROM expected_identity THEN
    RAISE EXCEPTION 'restore-reconcile: this plan applies only to the restored copy that the inventory read';
  END IF;
  FOR planned IN SELECT * FROM pg_temp.restore_reconcile_rows ORDER BY ordinal LOOP
    EXECUTE format('SELECT encode(sha256(convert_to(to_jsonb(t)::text, %L)), %L) FROM public.%I AS t WHERE t.%I = $1',
                   'UTF8', 'hex', planned.table_name, planned.key_column)
      INTO actual
      USING planned.row_key::json ->> 0;
    -- PL/pgSQL reads an IF condition up to the first THEN outside parentheses, so the CASE needs them.
    IF actual IS DISTINCT FROM (CASE phase WHEN 'before' THEN planned.before_fingerprint
                                           ELSE planned.after_fingerprint END) THEN
      RAISE EXCEPTION 'restore-reconcile: % % is not as planned % the apply',
        planned.table_name, planned.row_key, phase;
    END IF;
  END LOOP;
  IF phase = 'before' THEN
    IF EXISTS (SELECT 1
                 FROM pg_temp.restore_reconcile_rows AS p
                WHERE p.planned_action <> 'delete'
                  AND encode(sha256(decode(p.content, 'hex')), 'hex') IS DISTINCT FROM p.after_fingerprint) THEN
      RAISE EXCEPTION 'restore-reconcile: the plan does not hold the rows that it read from the frozen source';
    END IF;
    IF EXISTS (SELECT 1
                 FROM (SELECT s.email_canonical AS address
                         FROM public.subscribers AS s
                        WHERE NOT EXISTS (SELECT 1
                                            FROM pg_temp.restore_reconcile_rows AS p
                                           WHERE p.table_name = 'subscribers'
                                             AND (p.row_key::json ->> 0) = s.id)
                       UNION ALL
                       SELECT convert_from(decode(p.content, 'hex'), 'UTF8')::jsonb ->> 'email_canonical'
                         FROM pg_temp.restore_reconcile_rows AS p
                        WHERE p.table_name = 'subscribers') AS written
                WHERE written.address IS NOT NULL
                GROUP BY written.address
               HAVING count(*) > 1) THEN
      RAISE EXCEPTION 'restore-reconcile: after the plan, two subscribers would hold the same address';
    END IF;
    IF EXISTS (WITH held (table_name, id) AS (
                 SELECT 'subscribers', s.id FROM public.subscribers AS s
                 UNION ALL
                 SELECT 'subscriber_consents', c.id FROM public.subscriber_consents AS c
                 UNION ALL
                 SELECT p.table_name, p.row_key::json ->> 0
                   FROM pg_temp.restore_reconcile_rows AS p
                  WHERE p.planned_action = 'insert')
               SELECT 1
                 FROM pg_temp.restore_reconcile_rows AS p
                CROSS JOIN LATERAL (
                      SELECT convert_from(decode(p.content, 'hex'), 'UTF8')::jsonb AS fields) AS written
                WHERE p.planned_action = 'insert'
                  AND p.table_name IN ('subscriber_consents', 'subscription_events', 'subscription_tokens')
                  AND (NOT EXISTS (SELECT 1
                                     FROM held AS h
                                    WHERE h.table_name = 'subscribers'
                                      AND h.id = (written.fields ->> 'subscriber_id'))
                       OR (written.fields ->> 'consent_id') IS NOT NULL
                          AND NOT EXISTS (SELECT 1
                                            FROM held AS h
                                           WHERE h.table_name = 'subscriber_consents'
                                             AND h.id = (written.fields ->> 'consent_id')))) THEN
      RAISE EXCEPTION 'restore-reconcile: a row that the plan inserts names a subscriber or consent that the restored copy would lack';
    END IF;
  END IF;
  RETURN (SELECT count(*) FROM pg_temp.restore_reconcile_rows);
END
$restore_reconcile$;
SQL
  echo "SELECT pg_temp.restore_reconcile_check('before', '$identity') AS restore_reconcile_before \\gset"
  cat statements.sql
  echo "SELECT format('Plan applied: %s rows as planned', pg_temp.restore_reconcile_check('after', '$identity'));"
  echo 'RELEASE SAVEPOINT restore_reconcile;'
} > plan.partial
mv plan.partial plan.sql

{
  sed 's/^/only in the frozen source: /' owner.rows
  echo "Inventory complete. Rows to account for: $(($(wc -l < owner.rows)))"
} > expected-report.txt

{
  awk -F'\t' '{ print $2 ": " $3 " " $4 }' planned
  echo "Plan ready. Rows to apply: $(($(wc -l < planned))); rows left for the owner: $(($(wc -l < owner.rows)))"
} > summary.partial
mv summary.partial summary.txt
cat summary.txt
