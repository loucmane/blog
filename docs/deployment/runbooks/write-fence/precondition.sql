-- Write fence, item 1: can the fence hold the application's role?
--
-- Run as the migration role from the repository root, as provider-exit.md "The write fence"
-- shows, with --variable=app_role=<the role in the application's DATABASE_URL>.
--
-- Prints `ok` when the role is a restricted runtime role, and otherwise one line per problem.
-- It changes nothing. The roles the application's role can use are the role itself and every
-- role it is a member of, directly or through other roles, whether it inherits that role's
-- privileges or can only SET ROLE to it: pg_has_role with MEMBER covers both.
--
-- A write privilege is INSERT, UPDATE, DELETE or TRUNCATE on a table or view, INSERT or UPDATE
-- on a column, and USAGE or UPDATE on a sequence, outside the system schemas.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\if :{?app_role}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the application role with --variable=app_role=<role>'; END $$;
\endif

WITH app AS (
  SELECT oid, rolsuper
  FROM pg_roles
  WHERE rolname = :'app_role'
),
reach AS (
  SELECT r.oid, r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
    CASE
      WHEN r.rolname = :'app_role' THEN quote_ident(r.rolname)
      ELSE format('%I can use role %I, which', :'app_role', r.rolname)
    END AS who
  FROM pg_roles AS r
  WHERE pg_has_role(:'app_role', r.oid, 'MEMBER')
),
relations AS (
  SELECT c.oid, c.relkind, c.relowner, c.relacl,
    format('%I.%I', n.nspname, c.relname) AS label,
    CASE c.relkind
      WHEN 'S' THEN 'sequence'
      WHEN 'v' THEN 'view'
      WHEN 'm' THEN 'materialized view'
      WHEN 'f' THEN 'foreign table'
      ELSE 'table'
    END AS kind
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND n.nspname <> 'information_schema'
    AND NOT starts_with(n.nspname, 'pg_')
),
writes AS (
  SELECT rel.label AS target, rel.relowner, acl.grantor, acl.grantee, acl.privilege_type,
    acl.is_grantable
  FROM relations AS rel
  CROSS JOIN LATERAL aclexplode(rel.relacl) AS acl
  WHERE acl.privilege_type = ANY (
    CASE
      WHEN rel.relkind = 'S' THEN ARRAY['USAGE', 'UPDATE']
      ELSE ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
    END)
  UNION ALL
  SELECT format('%s (%I)', rel.label, att.attname), rel.relowner, acl.grantor, acl.grantee,
    acl.privilege_type, acl.is_grantable
  FROM relations AS rel
  JOIN pg_attribute AS att ON att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
  CROSS JOIN LATERAL aclexplode(att.attacl) AS acl
  WHERE acl.privilege_type IN ('INSERT', 'UPDATE')
),
problems AS (
  -- Attributes and memberships that bypass or outlast a revoke.
  SELECT reach.who || ' is a superuser' AS problem FROM reach WHERE reach.rolsuper
  UNION ALL
  SELECT reach.who || ' has BYPASSRLS' FROM reach WHERE reach.rolbypassrls
  UNION ALL
  SELECT reach.who || ' has CREATEROLE' FROM reach WHERE reach.rolcreaterole
  UNION ALL
  SELECT reach.who || ' writes every table' FROM reach WHERE reach.rolname = 'pg_write_all_data'
  UNION ALL
  -- An owner can grant its privileges back to itself, and can drop or alter what it owns.
  SELECT format('%s owns database %I', reach.who, d.datname)
  FROM pg_database AS d
  JOIN reach ON reach.oid = d.datdba
  WHERE d.datname = current_database()
  UNION ALL
  SELECT format('%s owns schema %I', reach.who, n.nspname)
  FROM pg_namespace AS n
  JOIN reach ON reach.oid = n.nspowner
  WHERE n.nspname <> 'information_schema' AND NOT starts_with(n.nspname, 'pg_')
  UNION ALL
  SELECT format('%s owns %s %s', reach.who, rel.kind, rel.label)
  FROM relations AS rel
  JOIN reach ON reach.oid = rel.relowner
  UNION ALL
  -- The fence revokes only the role's own grants, so no other role it can use, and not PUBLIC,
  -- may hold a write privilege.
  SELECT format('%s holds %s on %s', reach.who, w.privilege_type, w.target)
  FROM writes AS w
  JOIN reach ON reach.oid = w.grantee
  WHERE reach.rolname <> :'app_role'
  UNION ALL
  SELECT format('PUBLIC holds %s on %s', w.privilege_type, w.target)
  FROM writes AS w
  WHERE w.grantee = 0
  UNION ALL
  -- The fence runs as the migration role, which revokes and grants as the owner. A grant from
  -- anyone else would survive the revoke, and a grant option would let the role grant again.
  SELECT format('%I holds %s on %s from %s, not from its owner %s', :'app_role',
    w.privilege_type, w.target, w.grantor::regrole, w.relowner::regrole)
  FROM writes AS w
  JOIN app ON app.oid = w.grantee
  WHERE w.grantor <> w.relowner
  UNION ALL
  SELECT format('%I holds %s on %s with grant option', :'app_role', w.privilege_type, w.target)
  FROM writes AS w
  JOIN app ON app.oid = w.grantee
  WHERE w.is_grantable
  UNION ALL
  SELECT format('%I cannot act as %s, the owner of %s: run the fence as that owner',
    current_user, w.relowner::regrole, w.target)
  FROM writes AS w
  JOIN app ON app.oid = w.grantee
  WHERE NOT pg_has_role(current_user, w.relowner, 'USAGE')
  UNION ALL
  -- A security definer function runs with its owner's privileges, which the fence leaves alone.
  SELECT format('%I can call %s, a security definer function that runs as %s', :'app_role',
    p.oid::regprocedure, p.proowner::regrole)
  FROM pg_proc AS p
  JOIN pg_namespace AS n ON n.oid = p.pronamespace
  WHERE p.prosecdef
    AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
    AND n.nspname <> 'information_schema'
    AND NOT starts_with(n.nspname, 'pg_')
    AND has_function_privilege(:'app_role', p.oid, 'EXECUTE')
)
SELECT CASE
  -- Every privilege check passes for a superuser, which would list every object as a problem.
  WHEN (SELECT rolsuper FROM app) THEN format('%I is a superuser', :'app_role')
  ELSE coalesce(
    (SELECT string_agg(problem, E'\n' ORDER BY problem COLLATE "C") FROM problems), 'ok')
END;
