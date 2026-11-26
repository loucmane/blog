-- Write fence: the access control lists that the fence and its lift must leave as they found them.
--
-- Prints every ACL entry of every table, view, sequence and column outside the system schemas,
-- one entry per line and sorted, as
--   <relation> <column, or -> <grantor> <grantee> <privilege> <grantable, or ->
-- A relation without an explicit ACL is listed with its default, in which its owner holds every
-- privilege. save.sql writes this listing to <out>-acl.txt before the fence. After the fence is
-- lifted, the same listing must match that file exactly. It changes nothing.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on

WITH relations AS (
  SELECT c.oid, c.relkind, c.relowner, c.relacl, format('%I.%I', n.nspname, c.relname) AS label
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND n.nspname <> 'information_schema'
    AND NOT starts_with(n.nspname, 'pg_')
),
entries AS (
  SELECT rel.label, '-' AS col, acl.grantor, acl.grantee, acl.privilege_type, acl.is_grantable
  FROM relations AS rel
  CROSS JOIN LATERAL aclexplode(coalesce(rel.relacl,
    acldefault(CASE WHEN rel.relkind = 'S' THEN 's' ELSE 'r' END::"char", rel.relowner))) AS acl
  UNION ALL
  SELECT rel.label, quote_ident(att.attname), acl.grantor, acl.grantee, acl.privilege_type,
    acl.is_grantable
  FROM relations AS rel
  JOIN pg_attribute AS att ON att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
  CROSS JOIN LATERAL aclexplode(att.attacl) AS acl
)
SELECT concat_ws(' ', label, col, grantor::regrole,
    CASE WHEN grantee = 0 THEN 'PUBLIC' ELSE grantee::regrole::text END,
    privilege_type, CASE WHEN is_grantable THEN 'grantable' ELSE '-' END) COLLATE "C" AS entry
FROM entries
ORDER BY entry;
