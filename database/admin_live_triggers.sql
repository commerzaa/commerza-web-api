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

-- Schema holding the real table: public (local layout) or dbo (production layout); views are ignored.
create or replace function public.cmz_admin_live_schema(p_tbl text) returns text
language sql stable as $$
  select n.nspname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'dbo') and c.relname = p_tbl and c.relkind in ('r', 'p')
  order by (n.nspname = 'public') desc limit 1
$$;

create or replace function public.cmz_admin_live_drop() returns void
language plpgsql as $$
declare r record; s text;
begin
  for r in select t.tbl from public.cmz_admin_live_tables() t loop
    s := public.cmz_admin_live_schema(r.tbl);
    if s is not null then
      execute format('drop trigger if exists cmz_admin_live on %I.%I', s, r.tbl);
    end if;
  end loop;
end $$;

do $$
declare r record; s text;
begin
  for r in select t.area, t.tbl from public.cmz_admin_live_tables() t loop
    s := public.cmz_admin_live_schema(r.tbl);
    if s is not null then
      execute format('drop trigger if exists cmz_admin_live on %I.%I', s, r.tbl);
      execute format('create trigger cmz_admin_live after insert or update or delete on %I.%I '
                     'for each statement execute function public.cmz_admin_live_notify(%L)', s, r.tbl, r.area);
    else
      raise notice 'cmz_admin_live: table % not found in public or dbo, skipped', r.tbl;
    end if;
  end loop;
end $$;
