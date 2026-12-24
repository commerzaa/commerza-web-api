-- Live updates for the admin panel (commerza-admin-panel): after a write to a table the panel lists, Postgres sends
-- NOTIFY cmz_admin_live '<area>'. src/lib/live.js LISTENs on the affiliate database and pushes
-- { type:'event', event:'panel.changed', data:{ area } } to every admin panel browser over the WebSocket (/ws),
-- and the open page reloads its list.
--
-- Triggers catch every writer (member site, app, procedures, other admins, jobs), which matching API URLs would not.
-- They are FOR EACH STATEMENT: one notify per statement, not per row. NOTIFY is sent only on COMMIT (nothing on
-- rollback) and identical notifications in one transaction are sent once.
--
-- Re-runnable. Apply to the affiliate database:  node scripts/apply-sql.js database/admin_live_triggers.sql
-- Remove:  select cmz_admin_live_drop();

create or replace function public.cmz_admin_live_notify() returns trigger
language plpgsql as $$
begin
  perform pg_notify('cmz_admin_live', tg_argv[0]);
  return null;
end $$;

-- area -> tables. Areas are the names the admin panel pages subscribe to (src/lib/live.ts there).
create or replace function public.cmz_admin_live_tables() returns table(area text, tbl text)
language sql immutable as $$
  values
    ('members',       'member_master'),
    ('members',       'tbl_blockunblock_history'),
    ('kyc',           'tbl_member_kyc_details'),
    ('kyc',           'tbl_member_kyc_history'),
    ('fund-requests', 'tbl_fund_request'),
    ('wallet',        'tbl_fund_history'),
    ('withdrawals',   'tbl_withdrawals'),
    ('withdrawals',   'withdrawal_history'),
    ('cp-requests',   'tbl_mdwithdrawalrequest'),
    ('subscriptions', 'tbl_allsubscriptionmaster'),
    ('subscriptions', 'tbl_subscriptionmaster'),
    ('tickets',       'tbl_ticketmaster'),
    ('tickets',       'tbl_ticketreply')
$$;

create or replace function public.cmz_admin_live_drop() returns void
language plpgsql as $$
declare r record;
begin
  for r in select t.tbl from public.cmz_admin_live_tables() t loop
    if to_regclass('public.' || r.tbl) is not null then
      execute format('drop trigger if exists cmz_admin_live on public.%I', r.tbl);
    end if;
  end loop;
end $$;

do $$
declare r record;
begin
  for r in select t.area, t.tbl from public.cmz_admin_live_tables() t loop
    -- Only real tables in public (dbo has compatibility views with the same names).
    if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relname = r.tbl and c.relkind in ('r', 'p')) then
      execute format('drop trigger if exists cmz_admin_live on public.%I', r.tbl);
      execute format('create trigger cmz_admin_live after insert or update or delete on public.%I '
                     'for each statement execute function public.cmz_admin_live_notify(%L)', r.tbl, r.area);
    else
      raise notice 'cmz_admin_live: table public.% not found, skipped', r.tbl;
    end if;
  end loop;
end $$;
