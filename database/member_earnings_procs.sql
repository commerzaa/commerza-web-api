-- Member "My Earnings" pages: PostgreSQL versions of the db_affiliate procedures they call.
-- Callers: src/modules/my-earnings.js (DirectIncome, ReferralIncome, GenerationIncome, cashBackGenerationDistribution,
--          AutoGlobalIncome, AutoPurchaseIncome) and src/modules/smart-work.js (SmartWorkIncome).
--   usp_member_earning_history         <- dbo.USP_MEMBER_EARNING_HISTORY        (mode 1: day-by-day earnings summary)
--   usp_refferalincome                 <- dbo.USP_REFFERALINCOME
--   usp_level_incomehistory            <- dbo.USP_Level_IncomeHistory           (mode 1)
--   usp_distibute_level_incomehistory  <- dbo.USP_DISTIBUTE_Level_IncomeHistory
--   usp_level_incomes                  <- dbo.USP_Level_Incomes                 (mode 1)
--   usp_auto_purchaseincome            <- dbo.USP_AUTO_PURCHASEINCOME
--   usp_smartworkincome                <- dbo.USP_SMARTWORKINCOME
--
-- The T-SQL procedures built SQL strings; here they are static queries with optional filters ('' = not set).
-- Differences from T-SQL (deliberate):
--   * paging: T-SQL returned "ROWNUMBER BETWEEN @STARTROWINDEX AND @MAXROWS" (page number used as the first row) in several
--     procedures; here page p returns rows (p-1)*maxrows+1 .. p*maxrows.
--   * dates: "to date" alone means "up to that date" (T-SQL used "from that date to today"); USP_MEMBER_EARNING_HISTORY built a
--     date filter it never applied, here it is applied. Dates accept YYYY-MM-DD and DD-MM-YYYY.
--   * search: the level-income lists ignored @SEARCHFIELD/@SEARCHVALUE; a search value now matches the from-user name.
--   * USP_REFFERALINCOME joined Db_Shopping.dbo.PORTAL_MASTER for the merchant; the db_affiliate copy of PORTAL_MASTER is used.
-- Total-count OUTPUT params are a totalcount column.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_earnings_procs.sql

begin;

-- ===== Day-by-day earnings (Direct Income page) =========================================================================
drop function if exists usp_member_earning_history(text, text, text, text, text, text, text, text, text);
drop type if exists cmz_earning_row;
create type cmz_earning_row as (
  rownumber bigint, earneddate date, earnedmatchingpoints numeric, earneddirectpoints numeric, earnedlevelpoints numeric,
  earnedtasklevelpoints numeric, earnedgrowthlevelpoints numeric, totalearnedpoints numeric, earnedbinarylevelpoints numeric,
  status text, payid integer, username varchar, membername text, amount numeric, tds numeric, isskip integer, totalcount bigint);

create or replace function usp_member_earning_history(
  plid text default '56', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', mode text default '2', incometype text default '1')
returns setof cmz_earning_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(usp_member_earning_history.plid), 0);
  v_it    integer := coalesce(cmz_int(usp_member_earning_history.incometype), 1);
  v_page  integer := greatest(coalesce(cmz_int(usp_member_earning_history.startrowindex), 1), 1);
  v_size  integer := 1000;   -- T-SQL: SET @MAXROWS=1000
  v_from  date := cmz_report_date(usp_member_earning_history.fromdate);
  v_to    date := cmz_report_date(usp_member_earning_history.todate);
  v_login varchar;
  v_user  varchar;
  v_name  text;
begin
  if coalesce(cmz_int(usp_member_earning_history.mode), 2) <> 1 then
    -- modes 2-8 (one day's detail by income type) have no callers in commerza-web-api and are not ported
    return;
  end if;
  select m.loginid, coalesce(m.username, ''), coalesce(m.fname, '') || coalesce(m.lname, '') into v_login, v_user, v_name
  from member_master m where m.regno = v_regno;
  if v_login is null then return; end if;

  return query
  with di as (
    select d.date::date as day, sum(coalesce(d.income, 0)) as income, max(case when d.isskip then 1 else 0 end) as skip
    from directincomes d
    where d.status is true and d.active is true and coalesce(d.incometype, v_it) = v_it and d.toid = v_login
    group by d.date::date
  ),
  pay as (   -- the day's payout (highest PAYID paid to that date) and this member's row in it
    select p.payto::date as day, max(p.payid) as payid from payout p group by p.payto::date
  ),
  days as (
    select di.day from di
    union
    select pay.day from pay join member_payout mp on mp.payid = pay.payid and mp.loginid = v_login
  ),
  rows as (
    select x.day, coalesce(mp.binaryincome, 0) as matching, coalesce(di.income, 0) as direct, coalesce(mp.levelincome, 0) as lvl,
           coalesce(mp.roi_growthlevel, 0) as task, coalesce(mp.binarylevelincome, 0) as binlvl, coalesce(pay.payid, 0) as payid,
           coalesce(di.skip, 0) as skip
    from days x
    left join di on di.day = x.day
    left join pay on pay.day = x.day
    left join member_payout mp on mp.payid = pay.payid and mp.loginid = v_login
    where (v_from is null or x.day >= v_from) and (v_to is null or x.day <= v_to)
  ),
  numbered as (
    select r.*, r.direct + r.lvl + r.task as total, row_number() over (order by r.day desc) as rn, count(*) over () as cnt
    from rows r
    where r.matching > 0 or r.direct > 0 or r.direct + r.lvl + r.task > 0 or r.binlvl > 0
  )
  select n.rn, n.day, n.matching, n.direct, n.lvl, n.task, 0::numeric, n.total, n.binlvl, 'Credited In Wallet'::text, n.payid::int,
         v_user, v_name, 0::numeric, 0::numeric, n.skip, n.cnt
  from numbered n
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== Referral income (commission on referrals' orders) ================================================================
drop function if exists usp_refferalincome(text, text, text, text, text, text, text, text);
drop type if exists cmz_referralincome_row;
create type cmz_referralincome_row as (
  rownumber bigint, rdid integer, opid varchar, tousername varchar, toname varchar, tomobile varchar, fromusername varchar, fromname varchar,
  frommobile varchar, orderdate timestamp, orderno varchar, orderamount numeric, date timestamp, amount numeric, admin_amt numeric,
  tds_amt numeric, income numeric, merchantname varchar, merchantmobile varchar, merchantaddress varchar, comm_per numeric, totalcount bigint);

create or replace function usp_refferalincome(
  plid text default '0', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', incometype text default '2')
returns setof cmz_referralincome_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(usp_refferalincome.plid), 0);
  v_it    integer := coalesce(cmz_int(usp_refferalincome.incometype), 2);
  v_page  integer := greatest(coalesce(cmz_int(usp_refferalincome.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(usp_refferalincome.maxrows), 100), 1);
  v_from  date := cmz_report_date(usp_refferalincome.fromdate);
  v_to    date := cmz_report_date(usp_refferalincome.todate);
  v_sv    text := btrim(coalesce(usp_refferalincome.searchvalue, ''));
begin
  return query
  with rows as (
    select d.*, mm.username as to_user, mm.fname as to_name, mm.mobile as to_mobile, mm1.username as fr_user, mm1.fname as fr_name,
           mm1.mobile as fr_mobile, rd.rdid as rd_id, rd.orderdate as rd_date, rd.orderno as rd_no, rd.orderamount as rd_amount,
           pm.companyname as pm_name, pm.mobileno as pm_mobile, coalesce(pm.address, '') as pm_address
    from directincomes d
    join member_master mm on mm.loginid = d.toid
    left join member_master mm1 on mm1.loginid = d.fromid
    left join tbl_repurchasedetails rd on rd.rdid::text = d.opid
    left join portal_master pm on pm.plid = rd.merchantid
    where coalesce(d.isskip, false) = false
      and (v_regno <= 0 or mm.regno = v_regno)
      and (v_it <= 0 or d.incometype = v_it)
      and (v_from is null or d.date::date >= v_from) and (v_to is null or d.date::date <= v_to)
      and (v_sv = '' or mm1.username ilike '%' || v_sv || '%' or mm1.fname ilike '%' || v_sv || '%')
  ),
  numbered as (select r.*, row_number() over (order by r.date desc, r.diid desc) as rn, count(*) over () as cnt from rows r)
  select n.rn, n.rd_id, n.opid::varchar, n.to_user::varchar, n.to_name::varchar, n.to_mobile::varchar, n.fr_user::varchar, n.fr_name::varchar,
         n.fr_mobile::varchar, n.rd_date, n.rd_no::varchar, n.rd_amount, n.date, n.amount, n.admin_amt, n.tds_amt, n.income,
         n.pm_name::varchar, n.pm_mobile::varchar, n.pm_address::varchar, n.comm_per, n.cnt
  from numbered n
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== Level income lists (generation / cashback distribution / auto global) ============================================
drop type if exists cmz_levelincome_row cascade;
create type cmz_levelincome_row as (
  rownumber bigint, fromusername varchar, packageamt numeric, commissionpercentage numeric, commissionamount numeric, adminch numeric,
  tds numeric, netcommission numeric, particular text, tousername varchar, ishold integer, level integer, date timestamp,
  fromname varchar, toname varchar, cityname varchar, totalcount bigint);

-- p_side: 'to' = income received by the member (TOID), 'from' = income the member's activity distributed (FROMID)
-- p_kid: null = any, 0 = KID = 0, 1 = KID > 0
create or replace function cmz_level_income_list(p_regno bigint, p_side text, p_type integer, p_kid integer, p_page integer, p_size integer,
                                                 p_from date, p_to date, p_search text, p_newest_first boolean)
returns setof cmz_levelincome_row language sql stable as $$
  with rows as (
    select li.*, mt.username as t_user, mt.fname as t_name, mt.cityname as t_city, mf.username as f_user, mf.fname as f_name
    from level_income li
    left join member_master mt on mt.loginid = li.toid
    left join member_master mf on mf.loginid = li.fromid
    where coalesce(li.ishold, 0) = 0 and li.levelincometype = p_type
      and ((p_side = 'to' and mt.regno = p_regno) or (p_side = 'from' and mf.regno = p_regno))
      and (p_kid is null or (p_kid = 0 and coalesce(li.kid, 0) = 0) or (p_kid = 1 and li.kid > 0))
      and (p_from is null or li.date::date >= p_from) and (p_to is null or li.date::date <= p_to)
      and (coalesce(p_search, '') = '' or mf.username ilike '%' || p_search || '%' or mf.fname ilike '%' || p_search || '%')
  ),
  numbered as (
    select r.*, row_number() over (order by case when p_newest_first then r.date end desc, case when not p_newest_first then r.date end asc, r.liid)
           as rn, count(*) over () as cnt
    from rows r
  )
  select n.rn,
         -- T-SQL: the distribution list ('from') labels the receiving member as FROMUSERNAME / FROMNAME
         (case when p_side = 'from' then n.t_user else n.f_user end)::varchar,
         coalesce(n.amount, 0), coalesce(n.comm_per, 0), coalesce(n.admin_amt, 0) + coalesce(n.tds_amt, 0) + coalesce(n.income, 0),
         coalesce(n.admin_amt, 0), coalesce(n.tds_amt, 0), coalesce(n.income, 0), coalesce(n.remark, ''),
         (case when p_side = 'from' then n.f_user else n.t_user end)::varchar, coalesce(n.ishold, 0), n.level, n.date,
         coalesce(case when p_side = 'from' then n.t_name else n.f_name end, '')::varchar, coalesce(n.t_name, '')::varchar,
         (case when n.t_city = '0' or n.t_city is null then 'N/A' else n.t_city end)::varchar, n.cnt
  from numbered n
  where n.rn between (p_page - 1) * p_size + 1 and p_page * p_size
  order by n.rn
$$;

drop function if exists usp_level_incomehistory(text, text, text, text, text, text, text, text, text);
create or replace function usp_level_incomehistory(
  loginid text default '', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', mode text default '1', levelincometype text default '1')
returns setof cmz_levelincome_row language plpgsql stable as $$
#variable_conflict use_column
begin
  if coalesce(cmz_int(usp_level_incomehistory.mode), 1) <> 1 then return; end if;
  return query select * from cmz_level_income_list(
    (select m.regno from member_master m where m.loginid = usp_level_incomehistory.loginid limit 1), 'to',
    coalesce(cmz_int(usp_level_incomehistory.levelincometype), 1), null,
    greatest(coalesce(cmz_int(usp_level_incomehistory.startrowindex), 1), 1), 1000,
    cmz_report_date(usp_level_incomehistory.fromdate), cmz_report_date(usp_level_incomehistory.todate),
    btrim(coalesce(usp_level_incomehistory.searchvalue, '')), true);
end $$;

drop function if exists usp_distibute_level_incomehistory(text, text, text, text, text, text, text, text, text);
create or replace function usp_distibute_level_incomehistory(
  loginid text default '', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', mode text default '0', levelincometype text default '1')
returns setof cmz_levelincome_row language plpgsql stable as $$
#variable_conflict use_column
begin
  return query select * from cmz_level_income_list(
    (select m.regno from member_master m where m.loginid = usp_distibute_level_incomehistory.loginid limit 1), 'from',
    coalesce(cmz_int(usp_distibute_level_incomehistory.levelincometype), 1),
    case when coalesce(cmz_int(usp_distibute_level_incomehistory.mode), 0) = 1 then 1 else 0 end,
    greatest(coalesce(cmz_int(usp_distibute_level_incomehistory.startrowindex), 1), 1), 1000,
    cmz_report_date(usp_distibute_level_incomehistory.fromdate), cmz_report_date(usp_distibute_level_incomehistory.todate),
    btrim(coalesce(usp_distibute_level_incomehistory.searchvalue, '')), false);
end $$;

drop function if exists usp_level_incomes(text, text, text, text, text, text, text, text);
create or replace function usp_level_incomes(
  plid text default '0', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', mode text default '1')
returns setof cmz_levelincome_row language plpgsql stable as $$
#variable_conflict use_column
begin
  if coalesce(cmz_int(usp_level_incomes.mode), 1) <> 1 then return; end if;
  -- auto global income = LEVEL_INCOME type 10 received by the member
  return query select * from cmz_level_income_list(
    coalesce(cmz_int(usp_level_incomes.plid), 0), 'to', 10, null,
    greatest(coalesce(cmz_int(usp_level_incomes.startrowindex), 1), 1), 1000,
    cmz_report_date(usp_level_incomes.fromdate), cmz_report_date(usp_level_incomes.todate),
    btrim(coalesce(usp_level_incomes.searchvalue, '')), true);
end $$;

-- ===== Matching-count incomes (auto purchase / smart work) ==============================================================
drop type if exists cmz_matchincome_row cascade;
create type cmz_matchincome_row as (
  rownumber bigint, username varchar, name text, mobile varchar, date timestamp, matchcount integer, totalincome numeric, tds numeric,
  netincome numeric, admincharge numeric, totalcount bigint, totalincome_sum numeric, totalnetincome numeric);

create or replace function cmz_match_income_list(p_table text, p_regno bigint, p_page integer, p_size integer, p_field text, p_value text,
                                                 p_from date, p_to date)
returns setof cmz_matchincome_row language plpgsql stable as $$
begin
  if to_regclass(p_table) is null then return; end if;
  return query execute format($q$
    with rows as (
      select ap.*, mm.username as u, coalesce(mm.fname, '') || coalesce(mm.lname, '') as nm, mm.mobile as mob, mm.loginid as lid
      from %I ap join member_master mm on ap.regno = mm.regno
      where ap.active = 1
        and ($1 <= 0 or ap.regno = $1)
        and ($5 = '' or (lower($4) = 'membername' and coalesce(mm.fname, '') || coalesce(mm.lname, '') ilike '%%' || $5 || '%%')
             or (lower($4) in ('username', 'fromusername') and mm.username ilike '%%' || $5 || '%%')
             or (lower($4) = 'loginid' and mm.loginid ilike '%%' || $5 || '%%')
             or (lower($4) in ('mobileno', 'mobile') and mm.mobile ilike '%%' || $5 || '%%')
             or lower($4) not in ('membername', 'username', 'fromusername', 'loginid', 'mobileno', 'mobile'))
        and ($6::date is null or ap.date::date >= $6) and ($7::date is null or ap.date::date <= $7)
    ),
    numbered as (
      select r.*, row_number() over (order by r.apiid desc) as rn, count(*) over () as cnt,
             sum(coalesce(r.totalincme, 0)) over () as s_total, sum(coalesce(r.netincome, 0)) over () as s_net
      from rows r
    )
    select n.rn, coalesce(n.u, '')::varchar, n.nm::text, n.mob::varchar, coalesce(n.date, timestamp '1900-01-01'), coalesce(n.matchcount, 0),
           coalesce(n.totalincme, 0), coalesce(n.tds, 0), coalesce(n.netincome, 0), coalesce(n.admincharge, 0), n.cnt, n.s_total, n.s_net
    from numbered n
    where n.rn between ($2 - 1) * $3 + 1 and $2 * $3
    order by n.rn$q$, p_table)
  using p_regno, p_page, p_size, coalesce(p_field, ''), btrim(coalesce(p_value, '')), p_from, p_to;
end $$;

drop function if exists usp_auto_purchaseincome(text, text, text, text, text, text, text);
create or replace function usp_auto_purchaseincome(
  startrowindex text default '1', maxrows text default '100', regno text default '65', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '')
returns setof cmz_matchincome_row language sql stable as $$
  select * from cmz_match_income_list('tbl_autopurchaseincome', coalesce(cmz_int(regno), 0), greatest(coalesce(cmz_int(startrowindex), 1), 1),
                                      greatest(coalesce(cmz_int(maxrows), 100), 1), searchfield, searchvalue,
                                      cmz_report_date(fromdate), cmz_report_date(todate))
$$;

drop function if exists usp_smartworkincome(text, text, text, text, text, text, text);
create or replace function usp_smartworkincome(
  startrowindex text default '1', maxrows text default '100', regno text default '65', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '')
returns setof cmz_matchincome_row language sql stable as $$
  select * from cmz_match_income_list('tbl_smartworkingincome', coalesce(cmz_int(regno), 0), greatest(coalesce(cmz_int(startrowindex), 1), 1),
                                      greatest(coalesce(cmz_int(maxrows), 100), 1), searchfield, searchvalue,
                                      cmz_report_date(fromdate), cmz_report_date(todate))
$$;

commit;
