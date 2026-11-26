-- Write fence, item 2: save, before the fence, what the fence changes and how to undo it.
--
-- Run as the migration role from the repository root, as provider-exit.md "The write fence"
-- shows, with --variable=app_role=<the application's role> and --variable=out=<private path
-- prefix>. It changes nothing in the database and writes four files:
--   <out>-acl.txt      every ACL entry, from acl.sql, to compare with once the fence is lifted;
--   <out>-fence.sql    one REVOKE for each write privilege of the role (statements.sql);
--   <out>-unfence.sql  one GRANT for each of those privileges, which lifts the fence exactly;
--   <out>-grants.sql   one GRANT for every privilege of the role, reads included.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\if :{?app_role}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the application role with --variable=app_role=<role>'; END $$;
\endif
\if :{?out}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the private path prefix with --variable=out=<prefix>'; END $$;
\endif

\o :out-acl.txt
\ir acl.sql
\set kind fence
\o :out-fence.sql
\ir statements.sql
\set kind unfence
\o :out-unfence.sql
\ir statements.sql
\set kind grants
\o :out-grants.sql
\ir statements.sql
\o
