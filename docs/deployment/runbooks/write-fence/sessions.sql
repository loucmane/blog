-- Write fence: end the application's sessions that started before the fence.
--
-- fence.sql includes this file right after the fence commits. Run it on its own, as the
-- migration role, with --variable=app_role=<the application's role> and
-- --variable=fenced_at=<the time fence.sql printed>, after restarting the application when the
-- migration role may not end another role's sessions. Ending them needs membership in that
-- role or in pg_signal_backend; without it, this file ends none and only counts them.
--
-- Waits up to ten seconds for each session to exit. Prints "<n> ended, <m> left from before the
-- fence". Pass: m is 0.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\if :{?app_role}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the application role with --variable=app_role=<role>'; END $$;
\endif
\if :{?fenced_at}
\else
DO $$ BEGIN RAISE EXCEPTION 'Pass the fence time with --variable=fenced_at=<time>'; END $$;
\endif

-- The terminate call sits in the select list, so it runs only for the rows that pass the filter.
SELECT count(*) FILTER (WHERE ended) AS fence_sessions_ended
FROM (
  SELECT CASE
      WHEN pg_has_role(current_user, 'pg_signal_backend', 'USAGE')
        OR pg_has_role(current_user, usesysid, 'USAGE')
      THEN pg_terminate_backend(pid, 10000)
      ELSE false
    END AS ended
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND usename = :'app_role'
    AND pid <> pg_backend_pid()
    AND backend_start < :'fenced_at'::timestamptz
) AS sessions \gset

SELECT format('%s ended, %s left from before the fence', :'fence_sessions_ended', count(*))
FROM pg_stat_activity
WHERE datname = current_database()
  AND usename = :'app_role'
  AND backend_start < :'fenced_at'::timestamptz;
