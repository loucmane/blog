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
# It reads the inventory's files, then magazine-new (the restored copy) and, last, magazine-old (the
# frozen source), each in one read-only transaction, and changes nothing. It reads the restored copy
# for exactly the rows it plans, and the frozen source for those rows and the fingerprint of every
# other row of its subscriber tables. The frozen source comes last, so that no other read can wait
# between its read and the verdict that rests on it. Each run writes into a new private directory of
# its own inside the second argument, named after its start time and process ID, as the inventory
# does:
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
#   STOP, keep both databases closed: <reasons>
#   STOP, the frozen source may reopen: <reasons>
#
# Without one of those lines the plan did not complete, and no file it left is a result. A STOP
# line names its class. "keep both databases closed" is a source-side stop: its reasons show, or
# cannot rule out, that the frozen source's own privacy records are unsafe, so the frozen source
# must not reopen either. Only reason 4 below says nothing against the frozen source: the plan
# reaches it only after its replay has explained every subscriber record that differs, and after
# its second read, the run's last, has found every privacy record of the frozen source still as the
# inventory read it. Even so, no verdict reopens the frozen source by itself: a read is stale once
# time has passed, so the runbook reopens it only after the reopen check below passes, right before
# the reopen. It prints keys and counts only, never an address or a token. A token row's key is the
# SHA-256 that the database keeps in place of the token, which no link can use.
#
# With --reopen-check before its two arguments, it checks instead whether the frozen source may
# reopen now. migration-rollback.md, step 8, runs it right before any reopen, while the lockout of
# the freeze is still in force:
#
#   bash docs/deployment/runbooks/restore-reconcile.sh --reopen-check \
#     /absolute/private/inventory/run-... /absolute/private/reconcile
#
# Its inventory run is the one that the last plan read, or the last one when no plan ran; its
# verdict must be RECONCILE or complete. The check decides as the plan does, from that run's files.
# Then it reads the frozen source alone: the fingerprint of every row of its subscriber tables, and
# of each confirmation email that a plan on that run would carry, never a row itself. It reads
# nothing of the restored copy, which a plan's apply or the checks of step 9 may have changed since,
# and it plans nothing. Its summary.txt ends with
#
#   Reopen check passed: the frozen source holds the privacy records that the replay cleared
#
# when the replay explained every subscriber record of that run and the frozen source still holds
# exactly the privacy records that the run read, and each of those emails as the run read it, or
# with a STOP line, as above.
#
# The rules follow what the application does (docs/worklog/blog-0046.9.md, Design). A "new" event
# is one that the frozen source has and the restored copy lacks, by its ID. For each subscriber the
# plan starts from the restored copy's state of it, its row, consents and tokens, and replays its
# new events in the order of the frozen source's history (created_at, then ID), each as the
# application applies it, at the time of the event:
#   confirmation-requested  needs no subscriber yet, which it creates pending, or a pending or
#                           unsubscribed one with an address; it makes an unsubscribed one pending
#                           and clears its confirmed_at and unsubscribed_at. It opens the consent it
#                           names, a new one of the same subscriber.
#   confirmed               needs a pending subscriber and names one of its consents, and the
#                           confirmation token that the application used for it. It sets
#                           confirmed_at and uses every unused confirmation token.
#   unsubscribed            needs a pending or confirmed subscriber, and the unsubscribe token that
#                           the application used for it. It sets unsubscribed_at, withdraws every
#                           open consent and uses every unused token.
#   exported                needs an address, and changes nothing.
#   erased                  needs an address. It clears the address and confirmed_at, makes the
#                           subscriber unsubscribed, sets unsubscribed_at when it has none,
#                           withdraws every open consent and deletes every token.
# The token that a confirmation or an unsubscribe used must be in the frozen source: of its purpose,
# for the event's consent (an unsubscribe token names none), held by the replay unused right before
# the event, and used at the event's time, no earlier than it was issued and before it expired. A
# later erasure deletes every token, so a missing one passes only when the replay of its subscriber
# ends erased, as it then does whatever the event did.
#
# Every transition also sets updated_at. The replayed row, consents and tokens must be the frozen
# source's, and the columns that the application never changes must not change. So a subscriber
# without new events is the same on both sides. The one exception is a token that only the frozen
# source holds: issuing one writes no event, and the email that carries its link is already sent.
# The replay issues it where its issue time places it among its subscriber's events: after every
# event stamped before it, before every event stamped after it, and after every event that the
# restored copy holds, where the replay starts. The application must be able to issue it there: a
# confirmation token to a pending subscriber with that consent open, an unsubscribe token to a
# confirmed one. It must also expire when the application's lifetime for its purpose ends: the
# application sets the expiry from the issue time, so expires_at minus created_at is
# confirm_lifetime_ms or unsubscribe_lifetime_ms below, exactly. Its expiry is then the true one,
# and a use before it is a use within that lifetime. Otherwise the replay never issues it, so it
# authorizes nothing, and it stops. From there on, the replay holds it as it holds every token: the
# events after it use it or delete it.
#   subscription_events   new events are inserted. An event only in the restored copy, or one whose
#                         contents differ, stops: the history is append-only.
#   erasures              on each side, every subscriber that the history there records as erased
#                         has no address, no confirmation time and the status unsubscribed, no open
#                         consent and no token there, whether or not its rows differ.
#   outbox_events         a new confirmation email whose consent the plan inserts travels with it,
#                         when its aggregate_id and the subscriber that its payload names are that
#                         consent's subscriber. It travels only as the inventory read it: its
#                         fingerprint must still be the inventory's when the plan reads it again,
#                         and when the reopen check does.
# Anything else stops, and one stop stops the whole plan, so that no privacy record is left behind.
set -euo pipefail
umask 077

subscriber_tables='subscribers|subscriber_consents|subscription_events|subscription_tokens'
# How long a token works after the application issues it, in milliseconds, by purpose:
# subscriptionTokenLifetimesMs in packages/web/src/server/subscriptions/tokens.ts, three days and
# 365 days. packages/web/tests/docs/migration-runbook.test.ts fails when these differ from it.
confirm_lifetime_ms=259200000
unsubscribe_lifetime_ms=31536000000
usage='usage: bash restore-reconcile.sh [--reopen-check] /absolute/private/inventory/run-directory /absolute/private/directory'
mode=plan
if [ "${1-}" = --reopen-check ]; then
  mode=check
  shift
fi
inventory=${1:?$usage}
parent=${2:?$usage}

refuse() {
  echo "restore-reconcile: $1" >&2
  exit 1
}

# The inventory run must be complete, end with RECONCILE (for the reopen check, with RECONCILE or
# completion), cover the five tables on both sides, and come from a release of restore-inventory.sh
# that records the facts that this release reads.
for file in report.txt source.inventory restored.inventory both.tables only-in-source.rows; do
  [ -f "$inventory/$file" ] || refuse "the inventory run directory has no $file"
done
inventory=$(CDPATH='' cd -- "$inventory" && pwd)
case "$mode:$(tail -n 1 "$inventory/report.txt")" in
  *:'RECONCILE: '*) ;;
  'check:Inventory complete. Rows to account for: '*) ;;
  check:*) refuse 'the inventory ended with neither RECONCILE nor completion, so it cleared nothing that a reopen could rest on' ;;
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
      fields["subscribers"] = 9; fields["subscriber_consents"] = 6
      fields["subscription_events"] = 6; fields["subscription_tokens"] = 11
      fields["outbox_events"] = 6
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
    4) echo 'the restored copy changed after the inventory' ;;
    5) echo "the two sides' subscriber or outbox tables differ in their columns" ;;
    6) echo "the frozen source's rows contradict an erasure that its history records" ;;
    7) echo "the restored copy's rows contradict an erasure that its history records" ;;
    8) echo 'the frozen source changed after the inventory' ;;
  esac
}

# Writes summary.txt from the stop lines of file $1, "<reason number>\t<text>", prints it and ends
# the run. No plan.sql is written. The verdict names its class. Every reason but 4 is source-side:
# 1 and 6 show that the frozen source lacks privacy records or contradicts an erasure; 2 and 3 show
# a privacy record that one side holds against the application's rules, and nothing tells which
# side; 5 stops before the replay, and 7 skips the replay of its subscribers, so neither can clear
# the frozen source; 8 shows that the frozen source no longer holds the records that the replay
# cleared, or a confirmation email that a plan selects by its facts, so only a new inventory and its
# replay can clear it. Reason 4 comes only after the replay has explained every difference, and
# after the second read, the run's last, has found every privacy record of the frozen source as
# the inventory read it. The reopen check never reads the restored copy, so it never gives reason 4.
stopped() {
  reasons=''
  class='the frozen source may reopen'
  for number in 1 2 3 4 5 6 7 8; do
    if awk -F'\t' -v number="$number" '$1 == number { found = 1 } END { exit !found }' "$1"; then
      reasons="${reasons:+$reasons; }$(reason "$number")"
      [ "$number" = 4 ] || class='keep both databases closed'
    fi
  done
  {
    awk -F'\t' '{ print "stop: " $2 }' "$1" | LC_ALL=C sort -u
    echo "STOP, $class: $reasons"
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
# the row: from its content line, or, for a confirmation email of the outbox, which has none, from
# its last fact.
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
      last = NF
      if (table == "outbox_events") {
        fingerprint[table, key] = $NF
        last = NF - 1
      }
      facts = ""
      for (field = 2; field <= last; field++) facts = facts OFS $field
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
# frozen source erased is free again, and a row is inserted after the rows it references. It also
# prints "read\t<table>\t<key>\t<subscriber>\t<fingerprint>" for each row that the replay read in
# the restored copy for a subscriber whose records the plan changes: its row ("-" when the restored
# copy lacks it) and each of its consents, events and tokens there. The apply checks them all.
#
# The facts after the fingerprint, as restore-inventory.sh records them. A time is the SHA-256 of
# [time], equal for equal times in any table, or "-" for none:
#   subscribers          a status, b erased|address, c created_at, d created_at+address hash,
#                        e confirmed_at, f unsubscribed_at, g updated_at, h hash of the columns that
#                        the application never changes
#   subscriber_consents  a subscriber, b open|withdrawn, c hash of the row without withdrawn_at,
#                        d withdrawn_at, e granted_at
#   subscription_events  a subscriber, b type, c consent or "-", d created_at, e place in the
#                        history of its subscriber on that side
#   subscription_tokens  a subscriber, b purpose, c unused|consumed, d hash without consumed_at,
#                        e consumed_at, f consent or "-", g valid|invalid|- (used between its issue
#                        and its expiry, used otherwise, unused), h the number of events of its
#                        subscriber on that side stamped before its issue, i those stamped no later,
#                        j its expiry minus its issue time, in microseconds
#   outbox_events        a type, b subscriber (its aggregate_id), c consent or "-" and d subscriber
#                        or "-" that its payload names; its fingerprint is the row's, from the facts
#
# The replayed state of the subscriber in hand: exists, status, address ("address" or "erased"),
# created, confirmed, unsubscribed and updated, which are times as above; made when its first new
# event created it; and set_<field> when a new event set that field, which tells a change that no
# event explains (reason 3) from an event whose effect the frozen source lacks (reason 2). For each
# of its consents: consent_held, consent_subscriber, withdrawn and withdrew (set by a new event), and
# granted. For each of its tokens: token_held, token_used, token_touched and token_gone (an erasure
# deleted it). For a token that only the frozen source holds: issue_from and issue_until, the steps
# between which its issue time places its issue; issue_early when an event that the restored copy
# holds was stamped after it; and issued_at, the step at which the replay issued it, or -1. Step p is
# the state after p new events. unauthorized counts its confirmations and unsubscribes whose token
# the replay does not hold, each in unauthorized_event and unauthorized_why. old_last gives, for each
# subscriber, the place of its last event that both sides hold. confirm_lifetime and
# unsubscribe_lifetime are the application's lifetimes of tokens, in microseconds, as j gives them.
awk -F'\t' -v OFS='\t' \
  -v confirm_lifetime="$((confirm_lifetime_ms * 1000))" \
  -v unsubscribe_lifetime="$((unsubscribe_lifetime_ms * 1000))" '
  function say(number, name, row, why) { print "stop", number, name, row, why }
  # A row to carry, of subscriber s ("" for an outbox row, which the replay does not read).
  function plan(phase, action, name, row, s) {
    print "plan", phase, action, name, row
    if (s != "") planned_subject[s] = 1
  }
  function has(side, name, row) { return (side, name, row) in held }
  # Whether the consent `row` belongs to subscriber s in the replayed state.
  function consent_of(s, row) { return consent_held[row] && consent_subscriber[row] == s }
  # Withdraws every open consent of subscriber s at time `at`.
  function withdraw_consents(s, at,   n, row) {
    for (n = members["subscriber_consents", s]; n > 0; n--) {
      row = member["subscriber_consents", s, n]
      if (consent_of(s, row) && withdrawn[row] == "-") {
        withdrawn[row] = at
        withdrew[row] = 1
      }
    }
  }
  # Uses every unused token of subscriber s, or only those of `purpose`, at time `at`. A token that
  # the restored copy holds has its purpose there, and one that only the frozen source holds there.
  function use_tokens(s, at, purpose,   n, row, side) {
    for (n = members["subscription_tokens", s]; n > 0; n--) {
      row = member["subscription_tokens", s, n]
      side = has("R", "subscription_tokens", row) ? "R" : "F"
      if (token_held[row] && !token_gone[row] && token_used[row] == "-" &&
          (purpose == "" || b[side, "subscription_tokens", row] == purpose)) {
        token_used[row] = at
        token_touched[row] = 1
      }
    }
  }
  # Whether the replay holds, unused right before the new event at time `at` of subscriber s, the
  # token that the application used for that event, as the frozen source shows it: a token of
  # `purpose` for the consent `consent` ("-" for none), used at the time of the event, no earlier
  # than it was issued and before it expired. The replay holds a token of the restored copy from its
  # start, and one that only the frozen source holds from the step where issue_tokens issued it.
  function authorized(s, purpose, consent, at,   n, row) {
    for (n = members["subscription_tokens", s]; n > 0; n--) {
      row = member["subscription_tokens", s, n]
      if (token_held[row] && !token_gone[row] && token_used[row] == "-" &&
          has("F", "subscription_tokens", row) && b["F", "subscription_tokens", row] == purpose &&
          f["F", "subscription_tokens", row] == consent && e["F", "subscription_tokens", row] == at &&
          g["F", "subscription_tokens", row] == "valid")
        return 1
    }
    return 0
  }
  # Records the new event `ev` as one without the token that it used. The replay ends with the
  # check: only a later erasure, which deletes every token, explains that.
  function unauthorized_by(ev, why) {
    unauthorized_event[++unauthorized] = ev
    unauthorized_why[unauthorized] = why
  }
  # The steps of the replay of subscriber s between which the issue time of the token `row`, which
  # only the frozen source holds, places its issue: after every new event stamped before it, and
  # before every new event stamped after it. A new event stamped at the same time may come on either
  # side. The inventory gives, in h, the number of events of the subscriber stamped before the
  # token, and in i the number stamped no later. The replay starts after every event that the
  # restored copy holds, so one of those that was stamped after the token leaves it no step.
  function place_issue(s, row, events,   p, place) {
    issue_from[row] = issue_until[row] = 0
    for (p = 1; p <= events; p++) {
      place = e["F", "subscription_events", order[p]] + 0
      if (place <= h["F", "subscription_tokens", row] + 0) issue_from[row] = p
      if (place <= i["F", "subscription_tokens", row] + 0) issue_until[row] = p
    }
    issue_early[row] = (old_last[s] + 0 > i["F", "subscription_tokens", row] + 0)
  }
  # Whether the token `row`, which only the frozen source holds, expires when the application lets a
  # token of its purpose expire: the application sets expires_at from created_at and the lifetime of
  # the purpose, with one clock reading, so j, the one minus the other, is that lifetime exactly.
  # Its expires_at is then its true expiry, and the "valid" of g, used before expires_at, means used
  # within that lifetime. The values are compared as text, which both sides give as whole numbers.
  function lasts(row,   lifetime) {
    if (b["F", "subscription_tokens", row] == "confirm") lifetime = confirm_lifetime
    else if (b["F", "subscription_tokens", row] == "unsubscribe") lifetime = unsubscribe_lifetime
    else return 0
    return (j["F", "subscription_tokens", row] "") == (lifetime "")
  }
  # Issues, at step p of the replay of subscriber s, each token that only the frozen source holds,
  # that the replay has not issued yet, whose issue time allows step p, and that the application
  # issues in the state there: a confirmation token for an open consent of a pending subscriber, an
  # unsubscribe token to a confirmed one, each with an address. It takes the first such step, which
  # the application could take at that time, so a plan that follows from it describes a history
  # that the application can make. Another step that allows the token comes before the same event
  # that uses or deletes it, except when the issue time ties with a whole unsubscribe and new
  # confirmation of the subscriber; the plan then at most stops on a valid history. A token whose
  # expiry is not the one that the application gives it is never issued, so it authorizes nothing.
  function issue_tokens(s, p,   n, row, consent) {
    if (!exists || address != "address") return
    for (n = members["subscription_tokens", s]; n > 0; n--) {
      row = member["subscription_tokens", s, n]
      if (has("R", "subscription_tokens", row) || !has("F", "subscription_tokens", row) ||
          issued_at[row] >= 0 || issue_early[row] || p < issue_from[row] || p > issue_until[row] ||
          !lasts(row))
        continue
      consent = f["F", "subscription_tokens", row]
      if (b["F", "subscription_tokens", row] == "confirm") {
        if (status != "pending" || !consent_of(s, consent) || withdrawn[consent] != "-") continue
      } else if (b["F", "subscription_tokens", row] != "unsubscribe" || status != "confirmed" ||
                 consent != "-")
        continue
      issued_at[row] = p
      token_held[row] = 1
      token_used[row] = "-"
    }
  }
  # Applies the new event `ev` of subscriber s to the replayed state as the application applies it,
  # or returns why the application never records that event in that state.
  function apply_event(s, ev,   type, at, consent, n) {
    type = b["F", "subscription_events", ev]
    at = d["F", "subscription_events", ev]
    consent = c["F", "subscription_events", ev]
    if (type == "confirmation-requested") {
      if (consent == "-") return "this request names no consent"
      if (exists && address == "erased") return "this request names an erased subscriber"
      if (exists && status == "confirmed")
        return "this request names a confirmed subscriber, for whom the application records no request"
      if (!has("F", "subscriber_consents", consent))
        return "this request names a consent that the frozen source lacks"
      if (a["F", "subscriber_consents", consent] != s)
        return "this request names a consent of another subscriber"
      if (has("R", "subscriber_consents", consent) || (consent in opened))
        return "this request names a consent that existed before it"
      if (!exists) {
        exists = made = 1
        status = "pending"
        address = "address"
        created = at
        confirmed = unsubscribed = "-"
        updated = at
        set_status = set_confirmed = set_unsubscribed = set_updated = 1
      } else if (status == "unsubscribed") {
        status = "pending"
        confirmed = unsubscribed = "-"
        updated = at
        set_status = set_confirmed = set_unsubscribed = set_updated = 1
      }
      opened[consent] = consent_held[consent] = 1
      consent_subscriber[consent] = s
      granted[consent] = at
      return ""
    }
    if (!exists) return "this event comes before the request that creates its subscriber"
    if (address == "erased") return "this event follows the erasure of its subscriber"
    if (type == "confirmed") {
      if (status != "pending") return "this confirmation names a subscriber that is not pending"
      if (!consent_of(s, consent)) return "this confirmation names no consent of its subscriber"
      if (!authorized(s, "confirm", consent, at))
        unauthorized_by(ev, "the frozen source holds no confirmation token of its consent that this confirmation used")
      status = "confirmed"
      confirmed = updated = at
      set_status = set_confirmed = set_updated = 1
      use_tokens(s, at, "confirm")
      return ""
    }
    if (consent != "-") return "this event names a consent, which the application records only for a request or a confirmation"
    if (type == "unsubscribed") {
      if (status == "unsubscribed") return "this unsubscribe names a subscriber that is already unsubscribed"
      if (!authorized(s, "unsubscribe", "-", at))
        unauthorized_by(ev, "the frozen source holds no unsubscribe token that this unsubscribe used")
      status = "unsubscribed"
      unsubscribed = updated = at
      set_status = set_unsubscribed = set_updated = 1
      withdraw_consents(s, at)
      use_tokens(s, at, "")
      return ""
    }
    if (type == "exported") return ""
    if (type == "erased") {
      for (n = members["subscription_tokens", s]; n > 0; n--) token_gone[member["subscription_tokens", s, n]] = 1
      withdraw_consents(s, at)
      address = "erased"
      confirmed = "-"
      status = "unsubscribed"
      if (unsubscribed == "-") unsubscribed = at
      updated = at
      set_status = set_confirmed = set_unsubscribed = set_updated = 1
      return ""
    }
    return "the application never records an event of this type"
  }
  # Why the field `name` of a subscriber differs from the frozen source: its new events set it to
  # something else (reason 2), or none set it and it changed (reason 3). Sets the reason in number.
  function unexplained(name, set) {
    if (set) {
      number = 2
      return "its " name " is not what its new events make it"
    }
    number = 3
    return "its " name " changed in a way that no new event explains"
  }
  # The erasure rule of one side: every subscriber that the history there records as erased has
  # there no address, no confirmation time and the status unsubscribed, no open consent and no
  # token. The reason is 6 for the frozen source and 7 for the restored copy.
  function erasure_rule(side, number,   joined, parts, s, n, row, history, holder, there) {
    history = side == "F" ? "the history" : "the history of the restored copy"
    holder = side == "F" ? "the frozen source" : "the restored copy"
    there = side == "F" ? "" : " there"
    for (joined in erased) {
      split(joined, parts, SUBSEP)
      if (parts[1] != side) continue
      s = parts[2]
      if (!has(side, "subscribers", s)) {
        say(number, "subscribers", s, "an erasure of this subscriber is in " history ", but " holder " has no row for it")
        contradicted[s] = 1
      } else if (a[side, "subscribers", s] != "unsubscribed" || b[side, "subscribers", s] != "erased" ||
                 e[side, "subscribers", s] != "-") {
        say(number, "subscribers", s, "an erasure of this subscriber is in " history ", but its row" there " is not anonymized")
        contradicted[s] = 1
      }
      for (n = members["subscriber_consents", s]; n > 0; n--) {
        row = member["subscriber_consents", s, n]
        if (has(side, "subscriber_consents", row) && b[side, "subscriber_consents", row] != "withdrawn") {
          say(number, "subscriber_consents", row, "an erasure of its subscriber is in " history ", but this consent is open" there)
          contradicted[s] = 1
        }
      }
      for (n = members["subscription_tokens", s]; n > 0; n--) {
        row = member["subscription_tokens", s, n]
        if (has(side, "subscription_tokens", row)) {
          say(number, "subscription_tokens", row, "an erasure of its subscriber is in " history ", but " holder " holds this token")
          contradicted[s] = 1
        }
      }
    }
  }
  # The replay of subscriber s: its state in the restored copy, then its new events in the order of
  # the history of the frozen source, each as the application applies it. The result must be its
  # state in the frozen source, exactly. Prints the stops and the planned rows of s.
  function replay(s,   events, p, q, row, n, why, inF, inR, same) {
    events = new_events[s] + 0
    for (p = 1; p <= events; p++) order[p] = new_event[s, p]
    for (p = 2; p <= events; p++) {
      row = order[p]
      for (q = p - 1; q >= 1 && e["F", "subscription_events", order[q]] + 0 > e["F", "subscription_events", row] + 0; q--)
        order[q + 1] = order[q]
      order[q + 1] = row
    }
    exists = has("R", "subscribers", s)
    status = a["R", "subscribers", s]
    address = b["R", "subscribers", s]
    created = c["R", "subscribers", s]
    confirmed = e["R", "subscribers", s]
    unsubscribed = f["R", "subscribers", s]
    updated = g["R", "subscribers", s]
    made = set_status = set_confirmed = set_unsubscribed = set_updated = unauthorized = 0
    for (n = members["subscriber_consents", s]; n > 0; n--) {
      row = member["subscriber_consents", s, n]
      consent_held[row] = has("R", "subscriber_consents", row)
      consent_subscriber[row] = s
      withdrawn[row] = consent_held[row] ? d["R", "subscriber_consents", row] : "-"
      withdrew[row] = 0
    }
    # A token of the restored copy is held from the start. One that only the frozen source holds is
    # held from the step where issue_tokens issues it, within the steps that its issue time allows.
    for (n = members["subscription_tokens", s]; n > 0; n--) {
      row = member["subscription_tokens", s, n]
      token_held[row] = has("R", "subscription_tokens", row)
      token_used[row] = token_held[row] ? e["R", "subscription_tokens", row] : "-"
      token_touched[row] = token_gone[row] = 0
      issued_at[row] = -1
      if (!token_held[row] && has("F", "subscription_tokens", row)) place_issue(s, row, events)
    }
    issue_tokens(s, 0)
    for (p = 1; p <= events; p++) {
      why = apply_event(s, order[p])
      if (why != "") {
        say(2, "subscription_events", order[p], why)
        return
      }
      issue_tokens(s, p)
    }
    # The application records a confirmation or an unsubscribe only with its token. A later erasure
    # deletes every token, and then the subscriber ends erased whatever the event did: only then
    # may the token be missing. So a confirmation without its token never puts a reader on the list.
    if (address != "erased")
      for (n = 1; n <= unauthorized; n++) say(2, "subscription_events", unauthorized_event[n], unauthorized_why[n])

    # The row.
    inF = has("F", "subscribers", s)
    inR = has("R", "subscribers", s)
    same = inF && inR && hash["F", "subscribers", s] == hash["R", "subscribers", s]
    number = 2
    why = ""
    if (!exists) {
      if (inF) {
        number = 3
        why = "no new confirmation request explains this subscriber"
      }
    } else if (!inF) {
      if (inR) {
        number = 1
        why = "only the restored copy holds this subscriber"
      } else why = "a new request creates this subscriber, but the frozen source has no row for it"
    } else if (inR && c["F", "subscribers", s] != c["R", "subscribers", s])
      why = "the creation time of this subscriber changed"
    else if (made && c["F", "subscribers", s] != created)
      why = "no new confirmation request was made at the creation time of this subscriber"
    else if (inR && h["F", "subscribers", s] != h["R", "subscribers", s])
      why = "this subscriber changed in a column that the application never changes"
    else if (address == "erased" && b["F", "subscribers", s] != "erased") {
      if (inR && b["R", "subscribers", s] == "erased") why = "this subscriber has an address again after an erasure"
      else why = "its new events erase this subscriber, but the frozen source keeps its address"
    } else if (address != "erased" && b["F", "subscribers", s] == "erased") {
      number = 3
      why = "no erasure in the history explains this erasure"
    } else if (inR && address != "erased" && d["F", "subscribers", s] != d["R", "subscribers", s])
      why = "the address of this subscriber changed"
    else if (status != a["F", "subscribers", s]) {
      if (set_status) why = "its status is not the one that its new events lead to"
      else {
        number = 3
        why = "no new event explains the status of this subscriber"
      }
    } else if (confirmed != e["F", "subscribers", s]) why = unexplained("confirmed_at", set_confirmed)
    else if (unsubscribed != f["F", "subscribers", s]) why = unexplained("unsubscribed_at", set_unsubscribed)
    else if (updated != g["F", "subscribers", s]) why = unexplained("updated_at", set_updated)
    if (why != "") say(number, "subscribers", s, why)
    else if (exists && !same) plan(inR ? 1 : 2, inR ? "update" : "insert", "subscribers", s, s)

    # The consents. One that the restored copy holds keeps every column but withdrawn_at, and a
    # withdrawn one never changes again.
    for (n = members["subscriber_consents", s]; n > 0; n--) {
      row = member["subscriber_consents", s, n]
      inF = has("F", "subscriber_consents", row)
      inR = has("R", "subscriber_consents", row)
      same = inF && inR && hash["F", "subscriber_consents", row] == hash["R", "subscriber_consents", row]
      number = 2
      why = ""
      if (!inF) {
        number = 1
        why = "only the restored copy holds this consent"
      } else if (!inR && !(row in opened)) {
        number = 3
        why = "no new confirmation request names this consent"
      } else if (inR && (c["F", "subscriber_consents", row] != c["R", "subscriber_consents", row] ||
                         (d["R", "subscriber_consents", row] != "-" &&
                          d["F", "subscriber_consents", row] != d["R", "subscriber_consents", row])))
        why = "this consent changed in more than its withdrawal"
      else if (!inR && e["F", "subscriber_consents", row] != granted[row])
        why = "this consent was not granted at the time of the request that names it"
      else if (withdrawn[row] != d["F", "subscriber_consents", row]) {
        if (!withdrew[row]) {
          number = 3
          why = "no new unsubscribe or erasure explains this withdrawal"
        } else if (d["F", "subscriber_consents", row] == "-")
          why = "its new events withdraw this consent, but the frozen source holds it open"
        else why = "this consent was withdrawn at another time than its new events withdraw it"
      }
      if (why != "") say(number, "subscriber_consents", row, why)
      else if (!same) {
        plan(inR ? 3 : 4, inR ? "update" : "insert", "subscriber_consents", row, s)
        if (!inR) inserted_consent[row] = 1
      }
    }

    # The tokens. One that the restored copy holds keeps every column but consumed_at, and a used
    # one never changes again. One that only the frozen source holds expires as the application
    # lets a token of its purpose expire, and was issued where its issue time places it, or the
    # application could not issue it. From there on, each is used as the replay uses it.
    for (n = members["subscription_tokens", s]; n > 0; n--) {
      row = member["subscription_tokens", s, n]
      inF = has("F", "subscription_tokens", row)
      inR = has("R", "subscription_tokens", row)
      same = inF && inR && hash["F", "subscription_tokens", row] == hash["R", "subscription_tokens", row]
      number = 2
      why = ""
      if (!inF) {
        if (token_gone[row]) {
          plan(6, "delete", "subscription_tokens", row, s)
          continue
        }
        number = 1
        why = "only the restored copy holds this token, and no erasure explains that"
      } else if (inR && (d["F", "subscription_tokens", row] != d["R", "subscription_tokens", row] ||
                         (e["R", "subscription_tokens", row] != "-" &&
                          e["F", "subscription_tokens", row] != e["R", "subscription_tokens", row])))
        why = "this token changed in more than its use"
      else if (!inR && !lasts(row))
        why = "the expiry of this token is not its issue time plus the lifetime that the application gives a token of its purpose"
      else if (!inR && issue_early[row])
        why = "this token was issued before an event that the restored copy already holds"
      else if (!inR && issued_at[row] < 0)
        why = "the application cannot issue this token in the state of its subscriber at the time of its issue"
      else if (token_gone[row]) why = "its new events erase its subscriber, but the frozen source holds this token"
      else if (token_used[row] != e["F", "subscription_tokens", row]) {
        if (!token_touched[row]) {
          number = 3
          why = "no new confirmation or unsubscribe explains the use of this token"
        } else if (e["F", "subscription_tokens", row] == "-")
          why = "its new events use this token, but the frozen source holds it unused"
        else why = "this token was used at another time than its new events use it"
      }
      if (why != "") say(number, "subscription_tokens", row, why)
      else if (!same) plan(inR ? 7 : 8, inR ? "update" : "insert", "subscription_tokens", row, s)
    }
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
    i[side, $1, $2] = $12
    j[side, $1, $2] = $13
    rows[$1, $2] = 1
    next
  }
  { space = index($0, " "); owner[substr($0, 1, space - 1), substr($0, space + 1)] = 1 }
  END {
    # Whose each record is, every erasure in the history of each side, the new events of each
    # subscriber, and the place of its last event that both sides hold. A consent or token that
    # names another subscriber on each side stops. Each row of the restored copy is also listed
    # under its subscriber there, in r_member.
    for (joined in rows) {
      split(joined, parts, SUBSEP)
      name = parts[1]
      row = parts[2]
      inF = has("F", name, row)
      inR = has("R", name, row)
      if (name == "subscribers") {
        subject[row] = 1
        if (inR) r_member[row, ++r_members[row]] = joined
        continue
      }
      if (name != "subscriber_consents" && name != "subscription_events" && name != "subscription_tokens")
        continue
      if (inF) subject[a["F", name, row]] = 1
      if (inR) {
        subject[a["R", name, row]] = 1
        r_member[a["R", name, row], ++r_members[a["R", name, row]]] = joined
      }
      s = inF ? a["F", name, row] : a["R", name, row]
      if (name == "subscription_events") {
        if (inF && b["F", name, row] == "erased") erased["F", a["F", name, row]] = 1
        if (inR && b["R", name, row] == "erased") erased["R", a["R", name, row]] = 1
        if (inF && inR && hash["F", name, row] == hash["R", name, row]) {
          if (e["F", name, row] + 0 > old_last[s] + 0) old_last[s] = e["F", name, row] + 0
          continue
        }
        if (!inF) say(1, name, row, "only the restored copy holds this event")
        else if (inR) say(2, name, row, "this event differs between the two sides")
        else {
          new_event[s, ++new_events[s]] = row
          plan(5, "insert", name, row, s)
        }
      } else if (inF && inR && a["F", name, row] != a["R", name, row])
        say(2, name, row, (name == "subscriber_consents" ? "this consent" : "this token") " names another subscriber on each side")
      else member[name, s, ++members[name, s]] = row
    }
    # Each side must show every erasure that its history records, even where both sides hold the
    # same rows: a damaged database can keep the event of an erasure and lose its effect.
    erasure_rule("F", 6)
    erasure_rule("R", 7)
    for (s in subject) if (!(s in contradicted)) replay(s)
    # A new confirmation email travels with the consent it was queued for. The application queues it
    # in the request that grants the consent, for the subscriber of that consent: its aggregate_id
    # and the subscriber that its payload names are that subscriber, and its email handler checks
    # both.
    for (joined in owner) {
      split(joined, parts, SUBSEP)
      row = parts[2]
      if (parts[1] != "outbox_events" || !has("F", "outbox_events", row) ||
          a["F", "outbox_events", row] != "email.subscription-confirm" ||
          !(c["F", "outbox_events", row] in inserted_consent))
        continue
      if (b["F", "outbox_events", row] != a["F", "subscriber_consents", c["F", "outbox_events", row]] ||
          d["F", "outbox_events", row] != b["F", "outbox_events", row])
        say(2, "outbox_events", row, "this confirmation email names another subscriber than the consent that it was queued for")
      else plan(9, "insert", "outbox_events", row, "")
    }
    # What the replay read in the restored copy for each subscriber whose records the plan changes:
    # its row, or "-" when the restored copy has none, and each of its consents, events and tokens
    # there, with the fingerprints that the inventory read. The plan holds only for these rows.
    for (s in planned_subject) {
      print "read", "subscribers", s, s, (has("R", "subscribers", s) ? hash["R", "subscribers", s] : "-")
      for (n = r_members[s]; n > 0; n--) {
        split(r_member[s, n], parts, SUBSEP)
        if (parts[1] != "subscribers") print "read", parts[1], parts[2], s, hash["R", parts[1], parts[2]]
      }
    }
  }' source.records restored.records "$inventory/only-in-source.rows" > decisions

awk -F'\t' -v OFS='\t' '$1 == "stop" { print $2, $3 " " $4 ": " $5 }' decisions > stops
if [ -s stops ]; then
  stopped stops
fi
if [ "$mode" = check ]; then
  # The reopen check carries nothing. So it reads no row that a plan would carry: of the frozen
  # source only fingerprints, of each privacy record and of each confirmation email that a plan
  # would carry, and nothing of the restored copy. A plan selects such an email by the inventory's
  # facts, so the check watches it, "<table>\t<key>": the frozen source must still hold it as the
  # inventory read it, as the plan's own read requires.
  : > planned
  awk -F'\t' -v OFS='\t' '$1 == "plan" && $4 == "outbox_events" { print $4, $5 }' decisions |
    LC_ALL=C sort > watched
else
  awk -F'\t' -v OFS='\t' '$1 == "plan" { print $2, $3, $4, $5 }' decisions | LC_ALL=C sort > planned
  if [ ! -s planned ]; then
    refuse 'the inventory lists no subscriber record to plan'
  fi
  # The plan reads the confirmation emails that it carries in full, with its planned rows, so it
  # watches none.
  : > watched
  # What the replay read in the restored copy for the subscribers whose records the plan changes,
  # "<table>\t<key>\t<subscriber>\t<fingerprint>", which the apply checks under its lock.
  awk -F'\t' -v OFS='\t' '$1 == "read" { print $2, $3, $4, $5 }' decisions | LC_ALL=C sort -u > reads

  # After the apply the subscriber tables match, and the inventory lists only what the owner
  # accounts for: every other row that only the frozen source has.
  awk -F'\t' '$2 == "insert" { print $3 " " $4 }' planned | LC_ALL=C sort > carried.rows
  LC_ALL=C comm -23 "$inventory/only-in-source.rows" carried.rows > owner.rows
  if [ -n "$(sed -n -E "/^($subscriber_tables) /p" owner.rows)" ]; then
    refuse 'a subscriber record would be left for the owner'
  fi
fi

# Reads the planned rows from both sides, in one read-only transaction each: each found row's table,
# key and fingerprint. On the frozen source it also reads the row itself, in hexadecimal, and the
# statement that writes it into the restored copy. The statement reads the row from the plan's own
# table, so its text holds no row. On the frozen source it also reads the table, key and
# fingerprint of every other row of the subscriber tables: the replay cleared the privacy records
# that the inventory read there, so the frozen source must still hold exactly those. It reads the
# same of each watched row, which only the reopen check has. The wanted and watched rows are SQL
# literals: a key's single quotes are doubled. Without a planned row, as in the reopen check, no row
# is wanted, and the read gives fingerprints alone: of the frozen source's privacy records, and of
# the confirmation emails that a plan would carry.
awk -F'\t' -v q="'" '
  { key = $4; gsub(q, q q, key); values = values separator "    (" q $3 q ", " q key q ", " q $2 q ")"; separator = ",\n" }
  END { print (values == "" ? "  SELECT NULL::text, NULL::text, NULL::text WHERE false" : "  VALUES\n" values) }' planned > wanted.values
awk -F'\t' -v q="'" '
  { key = $2; gsub(q, q q, key); values = values separator "    (" q $1 q ", " q key q ")"; separator = ",\n" }
  END { print (values == "" ? "  SELECT NULL::text, NULL::text WHERE false" : "  VALUES\n" values) }' watched > watched.values
{
  cat <<'SQL'
-- restore-reconcile: current rows
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
WITH wanted (table_name, row_key, action) AS (
SQL
  cat wanted.values
  echo '), watched (table_name, row_key) AS ('
  cat watched.values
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
), held AS (
  -- Every row of the subscriber tables, keyed as the inventory keys it, and each watched row that
  -- the frozen source holds, under the inventory's key.
  SELECT 'subscribers' AS table_name, json_build_array(t.id)::text AS row_key, to_jsonb(t) AS content
    FROM public.subscribers AS t
  UNION ALL
  SELECT 'subscriber_consents', json_build_array(t.id)::text, to_jsonb(t)
    FROM public.subscriber_consents AS t
  UNION ALL
  SELECT 'subscription_events', json_build_array(t.id)::text, to_jsonb(t)
    FROM public.subscription_events AS t
  UNION ALL
  SELECT 'subscription_tokens', json_build_array(t.token_hash)::text, to_jsonb(t)
    FROM public.subscription_tokens AS t
  UNION ALL
  SELECT w.table_name, w.row_key, to_jsonb(t)
    FROM watched AS w JOIN public.outbox_events AS t ON t.id = (w.row_key::json ->> 0)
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
UNION ALL
-- On the frozen source, every other row of the subscriber tables, and each watched row, with its
-- fingerprint only.
SELECT h.table_name || chr(9) || h.row_key || chr(9)
       || encode(sha256(convert_to(h.content::text, 'UTF8')), 'hex')
  FROM held AS h
 WHERE :'side' = 'source'
   AND NOT EXISTS (SELECT 1 FROM found AS f WHERE f.table_name = h.table_name AND f.row_key = h.row_key)
 ORDER BY 1;
SELECT 'end';
COMMIT;
SQL
} > current.sql

current() {
  psql --dbname="service=$1" --no-psqlrc --variable=ON_ERROR_STOP=1 --variable=VERBOSITY=terse \
    --variable="side=$2" --quiet --tuples-only --no-align --file=- < current.sql
}
# The frozen source's rows, addresses included, are in source.current, then in contents.sql and in
# plan.partial while the plan is written. plan.sql is the only file that keeps them: these working
# files go when the run ends, however it ends. A hangup, an interrupt or a termination signal ends
# the run through the EXIT trap, once the command that the run waits for has returned. Nothing can
# trap SIGKILL: after it, these files stay in this run's private directory, which has no verdict,
# and the runbook says to delete that directory.
trap 'rm -f "$directory/source.current" "$directory/contents.sql" "$directory/statements.sql" "$directory/plan.partial"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# The restored copy first, and the frozen source last. Reason 4 alone lets the frozen source reopen,
# so it rests on a read of the frozen source after which the run reads nothing else: a change of
# the frozen source while the read of the restored copy waits is in that read. The reopen check
# reads the frozen source alone, and its restored side is empty.
restored_current=/dev/null
if [ "$mode" = plan ]; then
  current magazine-new restored > restored.current
  restored_current=restored.current
fi
current magazine-old source > source.current
for side in source restored; do
  if [ "$side" = restored ] && [ "$mode" = check ]; then
    continue
  fi
  if [ "$(tail -n 1 "$side.current")" != end ]; then
    echo "restore-reconcile: the $side read did not complete" >&2
    exit 1
  fi
done

# Checks each planned row against what the inventory read: present on the frozen source unless it
# is deleted, absent from the restored copy when it is inserted, and on each side with the
# fingerprint that the inventory read there, a confirmation email's from its facts. It checks every
# privacy record of the frozen source as well: each that the inventory read must still be there
# with the same fingerprint, and no other. Each watched confirmation email must still be there with
# the fingerprint of its facts, as a planned one must. A difference on the frozen source stops with
# reason 8, which keeps both databases closed: the replay cleared the records that the inventory
# read, and a confirmation email selected by its facts, not the ones that the frozen source now
# holds. A difference on the restored copy alone stops with reason 4. Then writes the plan's
# expected fingerprints, the rows it carries as \bind parameters, and its statements, in the
# planned order.
: > contents.sql
awk -F'\t' -v OFS='\t' -v q="'" -v tables="$subscriber_tables" '
  function quoted(text) { gsub(q, q q, text); return q text q }
  function drifted(number, t, k) {
    print number, t " " k ": not as the inventory read it in " (number == 8 ? "the frozen source" : "the restored copy")
    failed = 1
  }
  BEGIN { split(tables, list, "|"); for (n in list) privacy[list[n]] = 1 }
  FILENAME == ARGV[1] { count++; action[count] = $2; table[count] = $3; key[count] = $4; next }
  FILENAME == ARGV[2] { inventoried["F", $1, $2] = $3; next }
  FILENAME == ARGV[3] { inventoried["R", $1, $2] = $3; next }
  $0 == "end" { next }
  FILENAME == ARGV[4] {
    now["F", $1, $2] = $3
    if (NF >= 5) { content[$1, $2] = $4; statement[$1, $2] = $5 }
    next
  }
  FILENAME == ARGV[5] { now["R", $1, $2] = $3; next }
  FILENAME == ARGV[6] { watched[$1, $2] = 1; next }
  END {
    # Every privacy record of the frozen source, as the inventory read it, and no other.
    for (joined in inventoried) {
      split(joined, parts, SUBSEP)
      if (parts[1] == "F" && (parts[2] in privacy) &&
          (!(joined in now) || now[joined] != inventoried[joined]))
        drifted(8, parts[2], parts[3])
    }
    for (joined in now) {
      split(joined, parts, SUBSEP)
      if (parts[1] == "F" && (parts[2] in privacy) && !(joined in inventoried)) drifted(8, parts[2], parts[3])
    }
    # Each watched confirmation email, on the frozen source as the inventory read it.
    for (joined in watched) {
      split(joined, parts, SUBSEP)
      t = parts[1]; k = parts[2]
      if (!(("F", t, k) in now) || now["F", t, k] != inventoried["F", t, k]) drifted(8, t, k)
    }
    for (n = 1; n <= count; n++) {
      t = table[n]; k = key[n]
      inF = ("F", t, k) in now
      inR = ("R", t, k) in now
      keptR = inR && now["R", t, k] == inventoried["R", t, k]
      keptF = inF && now["F", t, k] == inventoried["F", t, k]
      readF = statement[t, k] != "" && content[t, k] != ""
      if (action[n] == "delete") { source_kept = !inF; copy_kept = keptR }
      else if (action[n] == "update") { source_kept = keptF && readF; copy_kept = keptR }
      else { source_kept = keptF && readF; copy_kept = !inR }
      if (!source_kept) drifted(8, t, k)
      if (!copy_kept) drifted(4, t, k)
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
  }' planned source.records restored.records source.current "$restored_current" watched > stops
if [ -s stops ]; then
  stopped stops
fi
# The reopen check passes: the replay cleared the privacy records that the inventory read on the
# frozen source, and its read, the run's last, found exactly those there, and each confirmation
# email that a plan would carry as the inventory read it.
if [ "$mode" = check ]; then
  echo 'Reopen check passed: the frozen source holds the privacy records that the replay cleared' > summary.partial
  mv summary.partial summary.txt
  cat summary.txt
  exit 0
fi

# The rows that the replay read, as SQL values for the apply's check: each with its table, key
# column, key, subscriber and the fingerprint that the inventory read, NULL when the restored copy
# lacked the row. Keys and fingerprints are SQL literals, their single quotes doubled.
awk -F'\t' -v q="'" '
  function quoted(text) { gsub(q, q q, text); return q text q }
  {
    column = $1 == "subscription_tokens" ? "token_hash" : "id"
    fingerprint = $4 == "-" ? "NULL" : quoted($4)
    values = values separator "  (" NR ", " quoted($1) ", " quoted(column) ", " quoted($2) ", " quoted($3) ", " fingerprint ")"
    separator = ",\n"
  }
  END { print values ";" }' reads > reads.values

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
--
-- Each statement of the plan sees every change committed before it starts. The checks read the
-- rows after the lock below, and a default isolation level that the database sets could otherwise
-- give them a snapshot from before the lock. So this is the transaction's first statement.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SAVEPOINT restore_reconcile;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
-- The plan's checks. Each first makes sure that the plan runs on the database that the inventory
-- read as the restored copy: its name, OID and server start time.
-- Before the apply, each planned row must hold the fingerprint that the inventory read on the
-- restored copy, or be absent when the plan inserts it, and each row that the plan writes must be
-- the frozen source's row as the plan read it. After the plan, no address may be held by two
-- subscribers, and each row that it inserts must name a subscriber, and a consent of that same
-- subscriber, that the restored copy then holds: so no statement fails on a constraint, whose error
-- could show a row, and no event or token names the consent of another subscriber. Last, for each
-- subscriber whose records the plan changes, every row that the replay read in the restored copy,
-- unchanged ones included, must hold the fingerprint that the inventory read, and the subscriber
-- may have no other row there: the plan holds only for the state that it replayed.
-- After the apply, each planned row must hold the frozen source's fingerprint, or be absent when
-- the plan deletes it. A failed check names a table and a key at most.
CREATE FUNCTION pg_temp.restore_reconcile_check(phase text, expected_identity text) RETURNS bigint
LANGUAGE plpgsql AS $restore_reconcile$
DECLARE
  planned record;
  seen record;
  actual text;
  changed text;
BEGIN
  IF (SELECT d.datname || '|' || d.oid || '|' || pg_postmaster_start_time()
        FROM pg_database AS d
       WHERE d.datname = current_database()) IS DISTINCT FROM expected_identity THEN
    RAISE EXCEPTION 'restore-reconcile: this plan applies only to the restored copy that the inventory read';
  END IF;
  IF phase = 'target' THEN
    RETURN 0;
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
    -- held: the subscribers and consents that the restored copy holds after the plan, each with its
    -- subscriber: the rows that the plan leaves, and those that it writes.
    IF EXISTS (WITH written AS (
                 SELECT p.table_name, p.row_key::json ->> 0 AS id, p.planned_action,
                        convert_from(decode(p.content, 'hex'), 'UTF8')::jsonb AS fields
                   FROM pg_temp.restore_reconcile_rows AS p
                  WHERE p.planned_action <> 'delete'
               ), held (table_name, id, subscriber_id) AS (
                 SELECT 'subscribers', s.id, s.id
                   FROM public.subscribers AS s
                  WHERE NOT EXISTS (SELECT 1 FROM written AS w
                                     WHERE w.table_name = 'subscribers' AND w.id = s.id)
                 UNION ALL
                 SELECT 'subscriber_consents', c.id, c.subscriber_id
                   FROM public.subscriber_consents AS c
                  WHERE NOT EXISTS (SELECT 1 FROM written AS w
                                     WHERE w.table_name = 'subscriber_consents' AND w.id = c.id)
                 UNION ALL
                 SELECT w.table_name, w.id, coalesce(w.fields ->> 'subscriber_id', w.id)
                   FROM written AS w
                  WHERE w.table_name IN ('subscribers', 'subscriber_consents'))
               SELECT 1
                 FROM written AS w
                WHERE w.planned_action = 'insert'
                  AND w.table_name IN ('subscriber_consents', 'subscription_events', 'subscription_tokens')
                  AND (NOT EXISTS (SELECT 1
                                     FROM held AS h
                                    WHERE h.table_name = 'subscribers'
                                      AND h.id = (w.fields ->> 'subscriber_id'))
                       OR (w.fields ->> 'consent_id') IS NOT NULL
                          AND NOT EXISTS (SELECT 1
                                            FROM held AS h
                                           WHERE h.table_name = 'subscriber_consents'
                                             AND h.id = (w.fields ->> 'consent_id')
                                             AND h.subscriber_id = (w.fields ->> 'subscriber_id')))) THEN
      RAISE EXCEPTION 'restore-reconcile: a row that the plan inserts names a subscriber, or a consent of its subscriber, that the restored copy would lack';
    END IF;
    -- The replay's whole read set: every row that it read for a subscriber whose records the plan
    -- changes, unchanged ones included, and no row of that subscriber that it did not read, such
    -- as a consent or an event added after the plan.
    FOR seen IN SELECT * FROM pg_temp.restore_reconcile_reads ORDER BY ordinal LOOP
      EXECUTE format('SELECT encode(sha256(convert_to(to_jsonb(t)::text, %L)), %L) FROM public.%I AS t WHERE t.%I = $1',
                     'UTF8', 'hex', seen.table_name, seen.key_column)
        INTO actual
        USING seen.row_key::json ->> 0;
      IF actual IS DISTINCT FROM seen.fingerprint THEN
        RAISE EXCEPTION 'restore-reconcile: the rows of subscribers % changed after the plan read them',
          seen.subscriber_key;
      END IF;
    END LOOP;
    SELECT s.subscriber_key INTO changed
      FROM (SELECT 'subscriber_consents' AS table_name, c.id, c.subscriber_id
              FROM public.subscriber_consents AS c
            UNION ALL
            SELECT 'subscription_events', e.id, e.subscriber_id
              FROM public.subscription_events AS e
            UNION ALL
            SELECT 'subscription_tokens', t.token_hash, t.subscriber_id
              FROM public.subscription_tokens AS t) AS held
      JOIN pg_temp.restore_reconcile_reads AS s
        ON s.table_name = 'subscribers' AND (s.row_key::json ->> 0) = held.subscriber_id
     WHERE NOT EXISTS (SELECT 1
                         FROM pg_temp.restore_reconcile_reads AS r
                        WHERE r.table_name = held.table_name AND (r.row_key::json ->> 0) = held.id)
     ORDER BY s.ordinal
     LIMIT 1;
    IF changed IS NOT NULL THEN
      RAISE EXCEPTION 'restore-reconcile: the rows of subscribers % changed after the plan read them',
        changed;
    END IF;
  END IF;
  RETURN (SELECT count(*) FROM pg_temp.restore_reconcile_rows);
END
$restore_reconcile$;
-- Before it sends anything else, the plan makes sure that it runs on the restored copy that the
-- inventory read. A plan pointed at another database stops here, and that database receives no row.
SQL
  echo "SELECT pg_temp.restore_reconcile_check('target', '$identity') AS restore_reconcile_target \\gset"
  cat <<'SQL'
-- Before it loads any row, the plan makes sure that the server would log none. Statement logging
-- writes each statement's parameters, and the rows travel as parameters; auto_explain, pgaudit and
-- the debug_print settings write statements or plans. It reads the settings that apply to this
-- session, and changes nothing. A setting that this role cannot read counts as logging, except the
-- preload lists, which only a privileged role can read: a module that they load also defines its
-- own settings, which every role can read. Otherwise it stops with a fixed message that names the
-- settings, never their values.
DO $restore_reconcile_log$
DECLARE
  logging text;
BEGIN
  WITH setting (name, value) AS (
    SELECT s.name, s.setting FROM pg_settings AS s
  ), statements (name) AS (
    -- pg_settings gives each value as text in its base unit, a rate of zero as 0.
    SELECT r.name
      FROM (VALUES ('log_statement', ARRAY['none', 'ddl']),
                   ('log_min_duration_statement', ARRAY['-1']),
                   ('log_transaction_sample_rate', ARRAY['0'])) AS r (name, quiet)
     WHERE NOT EXISTS (SELECT 1 FROM setting AS s WHERE s.name = r.name AND s.value = ANY (r.quiet))
    UNION ALL
    SELECT 'log_min_duration_sample'
     WHERE NOT EXISTS (SELECT 1 FROM setting WHERE name = 'log_min_duration_sample' AND value = '-1')
       AND NOT EXISTS (SELECT 1 FROM setting WHERE name = 'log_statement_sample_rate' AND value = '0')
  ), flagged (name) AS (
    SELECT name FROM statements
    UNION ALL
    -- Parameters reach the log only through statement logging: this adds to the names above.
    SELECT 'log_parameter_max_length'
     WHERE EXISTS (SELECT 1 FROM statements)
       AND NOT EXISTS (SELECT 1 FROM setting WHERE name = 'log_parameter_max_length' AND value = '0')
    UNION ALL
    SELECT r.name
      FROM (VALUES ('debug_print_parse'), ('debug_print_rewritten'), ('debug_print_plan')) AS r (name)
     WHERE NOT EXISTS (SELECT 1 FROM setting AS s WHERE s.name = r.name AND s.value = 'off')
    UNION ALL
    SELECT m.name
      FROM (VALUES ('auto_explain'), ('pgaudit')) AS m (name)
     WHERE EXISTS (SELECT 1
                     FROM setting AS s
                    WHERE s.name LIKE m.name || '.%'
                       OR (s.name IN ('shared_preload_libraries', 'session_preload_libraries',
                                      'local_preload_libraries')
                           AND position(m.name IN s.value) > 0))
  )
  SELECT string_agg(name, ', ' ORDER BY name) INTO logging FROM flagged;
  IF logging IS NOT NULL THEN
    RAISE EXCEPTION 'restore-reconcile: the restored copy would log the rows of the plan (%); turn that logging off and apply the plan again', logging;
  END IF;
END
$restore_reconcile_log$;
-- Until the transaction ends, no other session can change the subscriber tables or the outbox, so
-- the rows that the checks read are the rows that the statements change. Every check reads the rows
-- after the lock, each in a statement of its own, so it sees every change committed before the
-- lock. It waits a minute at most for a session that is writing to these tables.
SET LOCAL lock_timeout = '1min';
LOCK TABLE public.subscribers, public.subscriber_consents, public.subscription_events,
  public.subscription_tokens, public.outbox_events IN SHARE ROW EXCLUSIVE MODE;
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
  cat <<'SQL'
-- What the replay read in the restored copy for each subscriber whose records the plan changes: its
-- row, and each of its consents, events and tokens there, with the fingerprints that the inventory
-- read, NULL for a row that the restored copy lacked.
CREATE TEMP TABLE restore_reconcile_reads (
  ordinal integer PRIMARY KEY,
  table_name text NOT NULL,
  key_column text NOT NULL,
  row_key text NOT NULL,
  subscriber_key text NOT NULL,
  fingerprint text,
  UNIQUE (table_name, row_key)
) ON COMMIT DROP;
INSERT INTO restore_reconcile_reads VALUES
SQL
  cat reads.values
  cat contents.sql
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
