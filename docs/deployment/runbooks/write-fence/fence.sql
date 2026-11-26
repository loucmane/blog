-- Write fence, item 3: revoke the role's writes, then end its sessions from before the fence.
--
-- Run as the migration role from the repository root, as provider-exit.md "The write fence"
-- shows, with --variable=app_role=<the application's role> and --variable=fence_file=<the
-- -fence.sql file that save.sql wrote>. The revokes run in one transaction: if any fails,
-- nothing is revoked. After the commit it prints the fence time, then ends every session of
-- the role that started before it (sessions.sql), because a transaction begun before the fence
-- could still commit a write. Sessions that start later are fenced already.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\if :{?app_role}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the application role with --variable=app_role=<role>'; END $$;
\endif
\if :{?fence_file}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the saved fence file with --variable=fence_file=<path>'; END $$;
\endif

BEGIN;
\i :fence_file
COMMIT;
SELECT clock_timestamp() AS fenced_at \gset
\echo fenced at :fenced_at
\ir sessions.sql
