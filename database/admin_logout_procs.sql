-- dbo.FUN_GETCURRENTDATE (SWITCHOFFSET(SYSDATETIMEOFFSET(), '+05:30')): needed by admin logout. Fails, changing nothing, if it exists.
-- Apply: node scripts/apply-sql.js database/admin_logout_procs.sql
create function fun_getcurrentdate() returns timestamp without time zone
language sql volatile as $$ select clock_timestamp() at time zone interval '+05:30' $$;
