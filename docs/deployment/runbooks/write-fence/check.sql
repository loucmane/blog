-- Write fence, item 4: count the write privileges that the application's role can still use.
--
-- Run as the migration role from the repository root, as provider-exit.md "The write fence"
-- shows, with --variable=app_role=<the application's role>. It changes nothing.
--
-- Counts, for every table, view and sequence outside the system schemas, each privilege to
-- insert into or update the relation or any one of its columns (has_any_column_privilege), to
-- delete from or truncate it, and to use or update a sequence. It counts them for the role
-- itself and for every role it can use by membership, inherited or by SET ROLE (pg_has_role with
-- MEMBER). Privileges granted to PUBLIC count for every role. Prints the count. Pass: 0.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\if :{?app_role}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the application role with --variable=app_role=<role>'; END $$;
\endif

WITH reach AS (
  SELECT oid
  FROM pg_roles
  WHERE pg_has_role(:'app_role', oid, 'MEMBER')
),
relations AS (
  SELECT c.oid, c.relkind
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND n.nspname <> 'information_schema'
    AND NOT starts_with(n.nspname, 'pg_')
)
SELECT count(*)
FROM reach
CROSS JOIN relations AS rel
CROSS JOIN LATERAL unnest(
  CASE
    WHEN rel.relkind = 'S' THEN ARRAY['USAGE', 'UPDATE']
    ELSE ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
  END) AS p (privilege)
WHERE CASE
  WHEN rel.relkind = 'S' THEN has_sequence_privilege(reach.oid, rel.oid, p.privilege)
  WHEN p.privilege IN ('INSERT', 'UPDATE') THEN has_any_column_privilege(reach.oid, rel.oid, p.privilege)
  ELSE has_table_privilege(reach.oid, rel.oid, p.privilege)
END;
