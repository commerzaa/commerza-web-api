-- Admin panel: page permissions and dashboard. PostgreSQL ports of USP_EXCEL_LINK, USP_GETEXCELPERMISIONSTATUS, USPALLMEMBERDETAILS.
-- Source: affilate_procedures_tsql.sql. Uses `create function`: fails, changing nothing, if one already exists.
-- Apply: node scripts/apply-sql.js database/admin_dashboard_procs.sql

begin;

-- PORT-NOTE: the original reads ISEXCELVISIBLE but ignores it: 1 for every non-empty URL. Kept.
create function usp_excel_link(url varchar default '~/AdminPanel/All-Member-List')
returns table (isactive integer) language sql immutable as $$ select case when $1 <> '' then 1 else 0 end $$;

-- PORT-NOTE: ISEDIT is hard-coded to 1 in the original. lower() = SQL Server's case-insensitive comparison.
create function usp_getexcelpermisionstatus(empid integer default 1, herf varchar default '~/AdminPanel/List-Member-Role')
returns table (excelstatus integer, isedit integer) language sql stable as $$
  select case when exists (
    select 1 from tbl_employee_master e
    cross join lateral unnest(string_to_array(e.totalroles, '^')) n(x)
    join tbl_rolemaster rm on rm.rolename = n.x
    join tbl_submenurole sr on sr.rid = rm.rid and sr.isdowanload = 1
    join tbl_submenu sm on sm.sid = sr.sid and sm.mid = sr.mid and lower(sm.herf) = lower($2)
    where e.emp_id = $1) then 1 else 0 end, 1
$$;

-- One result shape for all modes: single values are in `val` (first column), lists and the wallet row in the named columns.
-- PORT-NOTE: modes 10-12 and 26 divided by the member count (error 8134 with no members); 0 here.
-- PORT-NOTE: modes 32-34: T-SQL `SELECT TOP 4 @T = SUM(x) ... GROUP BY x ORDER BY x DESC` leaves the LAST of the four groups in @T. Kept.
create function uspallmemberdetails(mode integer default 21)
returns table (val text, username text, ewallet numeric, growthwallet numeric, shoppingwallet numeric, commissionwallet numeric,
  perewallet numeric, pergrowthwallet numeric, pershoppingwallet numeric, percommissionwallet numeric,
  available_fund numeric, availablecoinwallet numeric, totalavailableshoppingpoints numeric, availablecommissionwallet numeric,
  directincome numeric, roi numeric, levelincome numeric, percentage numeric)
language plpgsql stable as $$
#variable_conflict use_column
declare
  v_members bigint;
  v_sales numeric;
  v_kyc integer := case $1 when 7 then 1 when 8 then 2 when 9 then 0 when 10 then 1 when 11 then 2 when 12 then 0 when 25 then 3 when 26 then 3 end;
  v_col text := case $1 when 28 then 'available_fund' when 29 then 'availablecoinwallet' when 30 then 'totalavailableshoppingpoints'
    when 31 then 'availablecommissionwallet' when 32 then 'directincome' when 33 then 'roi' when 34 then 'levelincome' end;
  v_total numeric;
  r record;
begin
  if v_kyc is not null then
    select count(*) into v_members from member_master;
    return query select (case when $1 in (7, 8, 9, 25) then count(*)::numeric
      else coalesce(round(count(*) * 100.0 / nullif(v_members, 0), 2), 0) end)::text, null::text,
      null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric,
      null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric, null::numeric
      from tbl_member_kyc_details k where k.allstatus::integer = v_kyc;
    return;
  end if;

  if v_col is not null then
    if $1 >= 32 then
      execute format('select s from (select %1$I x, sum(coalesce(%1$I, 0)) s from member_performance group by %1$I order by %1$I desc nulls last limit 4) g '
        'order by x asc nulls first limit 1', v_col) into v_total;
    end if;
    for r in execute format('select mm.username::text u, coalesce(mp.%1$I, 0)::numeric a from member_performance mp join member_master mm on mm.regno = mp.regno '
      'order by mp.%1$I desc nulls last limit %2$s', v_col, case when $1 >= 32 then 4 else 5 end) loop
      val := null; username := r.u;
      available_fund := case when $1 = 28 then r.a end;
      availablecoinwallet := case when $1 = 29 then r.a end;
      totalavailableshoppingpoints := case when $1 = 30 then r.a end;
      availablecommissionwallet := case when $1 = 31 then r.a end;
      directincome := case when $1 = 32 then r.a end;
      roi := case when $1 = 33 then r.a end;
      levelincome := case when $1 = 34 then r.a end;
      percentage := case when $1 >= 32 then case when v_total > 0 then r.a * 100 / v_total else 0 end end;
      return next;
    end loop;
    return;
  end if;

  if $1 = 27 then
    select coalesce(round(sum(p.available_fund), 2), 0), coalesce(round(sum(p.availablecoinwallet), 2), 0),
           coalesce(round(sum(p.totalavailableshoppingpoints), 2), 0), coalesce(round(sum(p.availablecommissionwallet), 2), 0)
      into ewallet, growthwallet, shoppingwallet, commissionwallet from member_performance p;
    v_total := ewallet + growthwallet + shoppingwallet + commissionwallet;
    perewallet := case when v_total > 0 then round(ewallet * 100 / v_total, 2) else 0 end;
    pergrowthwallet := case when v_total > 0 then round(growthwallet * 100 / v_total, 2) else 0 end;
    pershoppingwallet := case when v_total > 0 then round(shoppingwallet * 100 / v_total, 2) else 0 end;
    percommissionwallet := case when v_total > 0 then round(commissionwallet * 100 / v_total, 2) else 0 end;
    return next;
    return;
  end if;

  if $1 = 1 then select count(*)::text into val from member_master;
  elsif $1 = 2 then select count(*)::text into val from member_master m where m.active = false and m.status = true;
  elsif $1 = 3 then select count(*)::text into val from member_master m where m.active = true and m.status = true;
  elsif $1 = 4 then select count(*)::text into val from member_master m where m.status = false;
  elsif $1 = 5 then select count(*)::text into val from tbl_fund_request f where f.status::integer = 1 and f.isverifiedbyadmin::integer = 0;
  elsif $1 = 6 then select coalesce(sum(d.package_amt), 0)::text into val from tbl_tempdirectincomedistribution d where d.status::integer = 1;
  elsif $1 in (13, 14, 15, 16) then
    select case when $1 in (13, 15) then g.n::text else g.d::text end into val
    from (select h.date::date d, count(*) n from tbl_loginhistory h group by h.date::date) g
    order by case when $1 in (13, 14) then -g.n else g.n end limit 1;
    if not found then return; end if;
  elsif $1 in (17, 21) then
    select coalesce(sum(i.income), 0) into v_total from directincomes i where i.incometype::integer = 1 and i.isskip::integer = 0;
  elsif $1 in (18, 22) then
    select coalesce(sum(p.binaryincome), 0) into v_total from member_payout p where p.binaryincome > 0;
  elsif $1 in (19, 23) then
    select coalesce(sum(g.current_amount), 0) into v_total from tbl_growthmaster g where g.current_amount > 0;
  elsif $1 in (20, 24) then
    select coalesce(sum(l.income), 0) into v_total from level_income l where l.isskip::integer = 0 and l.ishold::integer = 0 and l.levelincometype::integer = 1;
  elsif $1 = 35 then
    select to_char(p.paydate, 'DD-Mon-YYYY') into val from payout p order by p.paydate desc nulls last limit 1;
    if not found then return; end if;
  else
    return;
  end if;

  if $1 between 17 and 20 then
    val := round(v_total, 2)::text;
  elsif $1 between 21 and 24 then
    select coalesce(sum(d.package_amt), 0) into v_sales from tbl_tempdirectincomedistribution d where d.status::integer = 1;
    val := (case when v_sales > 0 then round(v_total * 100 / v_sales, 2) else 0 end)::text;
  end if;
  return next;
end $$;

commit;
