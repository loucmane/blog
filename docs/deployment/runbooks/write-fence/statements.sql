-- Write fence: statements for the application's role. save.sql includes this file three times,
-- with the kind variable set to
--   fence    one REVOKE for each write privilege the role holds;
--   unfence  one GRANT for each of those privileges, which lifts the fence exactly;
--   grants   one GRANT for every privilege the role holds, reads included, which gives a role on
--            another database the same privileges.
-- A write privilege is INSERT, UPDATE, DELETE or TRUNCATE on a table or view, INSERT or UPDATE
-- on a column, and USAGE or UPDATE on a sequence, outside the system schemas. The statements
-- name the role as :"app_role", so that psql fills in the role given with
-- --variable=app_role when a saved file runs.

WITH relations AS (
  SELECT c.oid, c.relkind, c.relacl, format('%I.%I', n.nspname, c.relname) AS label
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND n.nspname <> 'information_schema'
    AND NOT starts_with(n.nspname, 'pg_')
),
entries AS (
  SELECT rel.label, rel.relkind, '' AS column_list, acl.grantee, acl.privilege_type,
    acl.is_grantable,
    acl.privilege_type = ANY (
      CASE
        WHEN rel.relkind = 'S' THEN ARRAY['USAGE', 'UPDATE']
        ELSE ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
      END) AS writes
  FROM relations AS rel
  CROSS JOIN LATERAL aclexplode(rel.relacl) AS acl
  UNION ALL
  SELECT rel.label, rel.relkind, format(' (%I)', att.attname), acl.grantee, acl.privilege_type,
    acl.is_grantable, acl.privilege_type IN ('INSERT', 'UPDATE')
  FROM relations AS rel
  JOIN pg_attribute AS att ON att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
  CROSS JOIN LATERAL aclexplode(att.attacl) AS acl
)
SELECT format('%s %s%s ON %s %s %s :"app_role"%s;',
    CASE WHEN :'kind' = 'fence' THEN 'REVOKE' ELSE 'GRANT' END,
    privilege_type,
    column_list,
    CASE WHEN relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
    label,
    CASE WHEN :'kind' = 'fence' THEN 'FROM' ELSE 'TO' END,
    CASE WHEN is_grantable AND :'kind' = 'grants' THEN ' WITH GRANT OPTION' ELSE '' END)
FROM entries
WHERE grantee = quote_ident(:'app_role')::regrole
  AND (writes OR :'kind' = 'grants')
ORDER BY label COLLATE "C", column_list COLLATE "C", privilege_type COLLATE "C";
