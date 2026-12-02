-- Member "My Community" pages: PostgreSQL versions of the db_affiliate procedures they call.
-- Callers: src/modules/my-community.js (DirectRefferalList, AutoPurchaseNode, MyDownlineList, GenSystem*/AGlobal* trees),
--          src/modules/smart-work.js (TreeView).
--   usp_direct_tree_list                             <- dbo.USP_DIRECT_TREE_LIST
--   usp_new_member_get_member_downlinelist_side_wise <- dbo.USP_NEW_MEMBER_GET_MEMBER_DOWNLINELIST_SIDE_WISE
--   usp_createtreeview                               <- dbo.USP_CREATETREEVIEW
--   usp_creategernationtree_level                    <- dbo.USP_CREATEGernationTree_LEVEL   (modes 1, 2, 4, 5)
--   usp_createleveltreematrix_level                  <- dbo.USP_CREATELEVELTREEMATRIX_LEVEL (modes 1, 2, 3, 4, 5)
--
-- These T-SQL procedures built their SQL as strings (EXEC(@QUERY)) over the tree functions FUN_ALL_DOWNLINE_MEMBERLIST*
-- (sponsor tree) and FUN_ALL_DOWNLINE_MEMBERLIST_*_SIDE* (binary placement tree). Here the same filters are static SQL
-- over two helpers, cmz_sponsor_downline and cmz_binary_downline, with optional filters ("'' = not set").
-- Differences from T-SQL (deliberate):
--   * search: T-SQL USP_DIRECT_TREE_LIST ignored @SEARCHFIELD and always matched @SEARCHVALUE against e-mail; here the
--     field chosen on the page (UserName / Name / Mobile / Emailid / LoginId / City / State) is used.
--   * USP_CREATETREEVIEW: PARENTREGNO / CHILDREGNO carry registration numbers (T-SQL put login ids there), so the tree page
--     can link a child (PARENTREGNO) to its parent (regNo). Empty slots are not returned as placeholder rows.
--   * dates accept YYYY-MM-DD (the page's date inputs) as well as the legacy DD-MM-YYYY.
-- Paging: startrowindex = page number (1-based), maxrows = page size, as in T-SQL. Total-count OUTPUT params are a
-- totalcount column on every row.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_community_procs.sql

begin;

-- ===== Helpers ==========================================================================================================
-- Date from a report filter: 'YYYY-MM-DD' or legacy 'DD-MM-YYYY' / 'DD/MM/YYYY'. '' -> NULL.
create or replace function cmz_report_date(v text) returns date language plpgsql immutable as $$
begin
  if v is null or btrim(v) = '' then return null; end if;
  if btrim(v) ~ '^\d{4}-\d{1,2}-\d{1,2}' then return left(btrim(v), 10)::date; end if;
  if btrim(v) ~ '^\d{1,2}[-/]\d{1,2}[-/]\d{4}' then return to_date(replace(left(btrim(v), 10), '/', '-'), 'DD-MM-YYYY'); end if;
  return null;
exception when others then return null;
end $$;

-- Sponsor tree below a member (T-SQL Fun_All_Downline_MemberList): level 1 = members they sponsored.
create or replace function cmz_sponsor_downline(p_loginid varchar, p_maxlevel integer default 100)
returns table (loginid varchar, emplevel integer) language sql stable as $$
  with recursive d as (
    select m.loginid::varchar as loginid, 1 as emplevel
    from member_master m
    where m.sponserid = p_loginid and coalesce(m.sponserid, '0') <> '0' and m.sponserid <> '' and m.loginid <> p_loginid
    union
    select e.loginid::varchar, d.emplevel + 1
    from member_master e join d on e.sponserid = d.loginid
    where e.loginid <> e.sponserid and d.emplevel < p_maxlevel
  )
  select d.loginid, min(d.emplevel) from d group by d.loginid
$$;

-- Binary placement tree below a member: leg 1 = under their left child, 2 = under their right child; level 1 = that child.
create or replace function cmz_binary_downline(p_loginid varchar)
returns table (loginid varchar, leg integer, emplevel integer) language sql stable as $$
  with recursive d as (
    select c.loginid::varchar as loginid, 1 as leg, 1 as emplevel
    from member_master me join member_master c on c.loginid = me.leftid where me.loginid = p_loginid
    union
    select c.loginid::varchar, 2, 1
    from member_master me join member_master c on c.loginid = me.rightid where me.loginid = p_loginid
    union
    select e.loginid::varchar, d.leg, d.emplevel + 1
    from member_master e join d on e.rootid = d.loginid
    where e.loginid <> e.rootid and e.loginid <> p_loginid
  )
  select d.loginid, min(d.leg), min(d.emplevel) from d group by d.loginid
$$;

-- Left/right team sizes of a member (binary tree): total and active per leg.
create or replace function cmz_leg_counts(p_loginid varchar, out ltotal integer, out lactive integer, out rtotal integer, out ractive integer)
language sql stable as $$
  select count(*) filter (where b.leg = 1)::int,
         count(*) filter (where b.leg = 1 and coalesce(m.active, false))::int,
         count(*) filter (where b.leg = 2)::int,
         count(*) filter (where b.leg = 2 and coalesce(m.active, false))::int
  from cmz_binary_downline(p_loginid) b join member_master m on m.loginid = b.loginid
$$;

-- Does a member match a report search (field as sent by the page or by legacy callers)?
create or replace function cmz_member_search(p_field text, p_value text, p_username text, p_name text, p_mobile text, p_email text,
                                             p_loginid text, p_city text, p_state text)
returns boolean language sql immutable as $$
  select case
    when coalesce(btrim(p_value), '') = '' then true
    when lower(coalesce(p_field, '')) in ('username', 'pname') then coalesce(p_username, '') ilike '%' || btrim(p_value) || '%'
    when lower(coalesce(p_field, '')) in ('name', 'membername') then coalesce(p_name, '') ilike '%' || btrim(p_value) || '%'
    when lower(coalesce(p_field, '')) in ('mobile', 'mobileno') then coalesce(p_mobile, '') ilike '%' || btrim(p_value) || '%'
    when lower(coalesce(p_field, '')) in ('loginid') then coalesce(p_loginid, '') ilike '%' || btrim(p_value) || '%'
    when lower(coalesce(p_field, '')) in ('cityname') then coalesce(p_city, '') ilike '%' || btrim(p_value) || '%'
    when lower(coalesce(p_field, '')) in ('statename') then coalesce(p_state, '') ilike '%' || btrim(p_value) || '%'
    else coalesce(p_email, '') ilike '%' || btrim(p_value) || '%'   -- emailid, and T-SQL's default
  end
$$;

-- ===== Direct referrals / auto purchase nodes ===========================================================================
-- Result rows use composite types: several result columns (loginid, emailid, username, side, status, regno, ...) share a name
-- with a parameter, which RETURNS TABLE does not allow, and the API maps the columns by those names.
drop function if exists usp_direct_tree_list(text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text);
drop type if exists cmz_directtree_row;
create type cmz_directtree_row as (
  rownumber bigint, emplevel integer, title varchar, loginid varchar, name text, status boolean, emailid varchar, mobile text,
  cityname varchar, regdate text, doc timestamp, active boolean, username varchar, imagename varchar, sploginid varchar, spname text,
  spemailid varchar, spmobile text, spregdate text, spusername varchar, isdcode varchar, countryname varchar, kitprice numeric,
  joiningtype integer, side integer, statename varchar, packageamt numeric, paystatus text, totalcount bigint);
create or replace function usp_direct_tree_list(
  loginid text default '', startrowindex text default '1', maxrows text default '50', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', levenumber text default '0', username text default '', emailid text default '',
  sponserid text default '', referraltype text default '1', status text default '0', side text default '0', checkadminside text default '0',
  mobile text default '', orderbydate text default '')
returns setof cmz_directtree_row
language plpgsql stable as $$
#variable_conflict use_column
declare
  v_me      varchar;
  v_regno   bigint;
  v_page    integer := greatest(coalesce(cmz_int(usp_direct_tree_list.startrowindex), 1), 1);
  v_size    integer := greatest(coalesce(cmz_int(usp_direct_tree_list.maxrows), 50), 1);
  v_level   integer := coalesce(cmz_int(usp_direct_tree_list.levenumber), 0);
  v_side    integer := coalesce(cmz_int(usp_direct_tree_list.side), 0);
  v_status  integer := coalesce(cmz_int(usp_direct_tree_list.status), 0);
  v_reftype integer := coalesce(cmz_int(usp_direct_tree_list.referraltype), 0);
  v_from    date := cmz_report_date(usp_direct_tree_list.fromdate);
  v_to      date := cmz_report_date(usp_direct_tree_list.todate);
begin
  -- @LOGINID arrives as a user name (T-SQL: SELECT @LOGINID=LOGINID FROM MEMBER_MASTER WHERE USERNAME=@LOGINID)
  select m.loginid, m.regno into v_me, v_regno from member_master m where m.username = usp_direct_tree_list.loginid limit 1;
  if v_me is null then return; end if;

  return query
  with rows as (
    select m1.*, d.emplevel as lvl, m2.loginid as sp_loginid, m2.fname as sp_fname, m2.lname as sp_lname, m2.username as sp_username,
           m2.mobile as sp_mobile, m2.regdate as sp_regdate, c.isdcode as c_isd, c.countryname as c_name,
           coalesce((select sum(t.totalpayableamount) from tbl_allsubscriptionmaster t where t.regno = m1.regno), 0) as pkg
    from cmz_sponsor_downline(v_me, 100) d
    join member_master m1 on m1.loginid = d.loginid
    left join member_master m2 on m1.sponserid = m2.loginid
    left join country c on c.cid = m1.cid
    where m1.sponserid = v_me
      and (coalesce(usp_direct_tree_list.username, '') = '' or m1.username ilike '%' || usp_direct_tree_list.username || '%')
      and (coalesce(usp_direct_tree_list.emailid, '') = '' or m1.emailid ilike '%' || usp_direct_tree_list.emailid || '%')
      and (coalesce(usp_direct_tree_list.sponserid, '') = '' or m1.username ilike '%' || usp_direct_tree_list.sponserid || '%')
      and (v_side not in (1, 2) or m1.side = v_side)
      and cmz_member_search(usp_direct_tree_list.searchfield, usp_direct_tree_list.searchvalue, m1.username,
                            coalesce(m1.fname, '') || ' ' || coalesce(m1.lname, ''), m1.mobile, m1.emailid, m1.loginid, m1.cityname, m1.statename)
      and (v_level <= 0 or d.emplevel = v_level)
      and (v_from is null or m1.regdate::date >= v_from)
      and (v_to is null or m1.regdate::date <= v_to)
      and (v_status not in (1, 2) or (v_status = 1 and not coalesce(m1.active, false)) or (v_status = 2 and coalesce(m1.active, false)))
      and (v_reftype = 0
           or (v_reftype = 1 and coalesce(m1.masterregno, 0) = v_regno)
           or (v_reftype = 2 and coalesce(m2.ismerchantpanelaccepted, 0) = 1)
           or (v_reftype = 3 and coalesce(m2.iscustomerpanelaccepted, 0) = 1))
  ),
  numbered as (
    select r.*, row_number() over (order by case when usp_direct_tree_list.orderbydate = 'asc' then r.regdate end asc,
                                            r.regdate desc) as rn,
           count(*) over () as total
    from rows r
  )
  select n.rn, n.lvl, coalesce(km.title, '')::varchar, n.loginid::varchar,
         (coalesce(n.fname, '') || ' ' || coalesce(n.lname, ''))::text, n.status, n.emailid::varchar,
         ('+' || replace(coalesce(n.c_isd, ''), '+', '') || '- ' || coalesce(n.mobile, ''))::text, coalesce(n.cityname, '')::varchar,
         to_char(n.regdate, 'DD Mon YYYY'), n.doc, n.active, n.username::varchar, coalesce(n.imagename, '')::varchar,
         n.sp_loginid::varchar, (coalesce(n.sp_fname, '') || ' ' || coalesce(n.sp_lname, ''))::text, n.sp_username::varchar,
         ('+' || replace(coalesce(n.c_isd, ''), '+', '') || '- ' || coalesce(n.sp_mobile, ''))::text, to_char(n.sp_regdate, 'DD Mon YYYY'),
         n.sp_username::varchar, n.c_isd::varchar, n.c_name::varchar, coalesce(n.kitprice, 0)::numeric, coalesce(n.joiningtype, 0)::integer,
         coalesce(n.side, 0)::integer, coalesce(n.statename, '')::varchar, n.pkg::numeric,
         (case when coalesce(n.active, false) then 'Paid' else 'Free' end)::text, n.total
  from numbered n
  left join kit_master km on km.kid = n.kid
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== My downline (binary placement tree, by leg) ======================================================================
drop function if exists usp_new_member_get_member_downlinelist_side_wise(text, text, text, text, text, text, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text);
drop type if exists cmz_downline_row;
create type cmz_downline_row as (
  rownumber bigint, loginid varchar, sponserid varchar, rootid varchar, emplevel integer, name text, mobile text, cityname varchar,
  regdate text, status text, emailid varchar, doc timestamp, tlbv numeric, clbv numeric, trbv numeric, crbv numeric, paidbv numeric,
  username varchar, side integer, sidename text, sponser_username varchar, spounser_username varchar, root_username varchar,
  active integer, kitprice numeric, kitname varchar, title varchar, statename varchar, parentid varchar, packageamt numeric,
  regno bigint, totalcount bigint,
  totalinvesment numeric);  -- T-SQL OUT @totalInvesment = SUM(KITPRICE) of all matching rows (admin all-downline-member-list footer)
create or replace function usp_new_member_get_member_downlinelist_side_wise(
  loginid text default '', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', levenumber text default '0', side text default '0', name text default '',
  username text default '', emailid text default '', sponserid text default '', checkadminside text default '0',
  activationstatus text default '0', userdownlinemember text default '', orderbydate text default '', fromlevel text default '0',
  tolevel text default '0', orderbylevel text default '0', mainsearch text default '')
returns setof cmz_downline_row
language plpgsql stable as $$
#variable_conflict use_column
declare
  v_me     varchar;
  v_page   integer := greatest(coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.startrowindex), 1), 1);
  v_size   integer := greatest(coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.maxrows), 100), 1);
  v_side   integer := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.side), 0);
  v_level  integer := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.levenumber), 0);
  v_flevel integer := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.fromlevel), 0);
  v_tlevel integer := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.tolevel), 0);
  v_act    integer := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.activationstatus), 0);
  v_asc    boolean := coalesce(cmz_int(usp_new_member_get_member_downlinelist_side_wise.orderbylevel), 0) = 1;
  v_from   date := cmz_report_date(usp_new_member_get_member_downlinelist_side_wise.fromdate);
  v_to     date := cmz_report_date(usp_new_member_get_member_downlinelist_side_wise.todate);
  v_field  text := coalesce(usp_new_member_get_member_downlinelist_side_wise.searchfield, '');
  v_value  text := coalesce(usp_new_member_get_member_downlinelist_side_wise.searchvalue, '');
  v_within varchar;
begin
  select m.loginid into v_me from member_master m where m.username = usp_new_member_get_member_downlinelist_side_wise.loginid limit 1;
  -- T-SQL: SEARCHFIELD 'Pname' re-roots the list at that user name
  if lower(v_field) = 'pname' and v_value <> '' then
    select m.loginid into v_me from member_master m where m.username = v_value limit 1;
    v_value := '';
  end if;
  if v_me is null then return; end if;
  -- only members in the sponsor downline of this user (T-SQL @Userdownlinemember)
  if coalesce(usp_new_member_get_member_downlinelist_side_wise.userdownlinemember, '') <> '' then
    select m.loginid into v_within from member_master m where m.username = usp_new_member_get_member_downlinelist_side_wise.userdownlinemember limit 1;
  end if;

  return query
  with rows as (
    select m.*, b.leg, b.emplevel as lvl, sp.username as sp_username, rt.username as rt_username, km.title as kit_title,
           coalesce((select sum(case when btrim(t.allpackageamount::text) ~ '^-?[0-9]+(\.[0-9]+)?$' then btrim(t.allpackageamount::text)::numeric end) from tbl_allsubscriptionmaster t where t.regno = m.regno), 0) as pkg
    from cmz_binary_downline(v_me) b
    join member_master m on m.loginid = b.loginid
    left join member_master sp on sp.loginid = m.sponserid
    left join member_master rt on rt.loginid = m.rootid
    left join kit_master km on km.kid = m.kid
    where (v_side not in (1, 2) or b.leg = v_side)
      and (v_within is null or m.loginid in (select s.loginid from cmz_sponsor_downline(v_within, 100) s))
      and (v_act not in (1, 2) or (v_act = 1 and coalesce(m.active, false)) or (v_act = 2 and not coalesce(m.active, false)))
      and cmz_member_search(v_field, v_value, m.username, coalesce(m.fname, '') || ' ' || coalesce(m.lname, ''), m.mobile, m.emailid,
                            m.loginid, m.cityname, m.statename)
      and (v_level <= 0 or b.emplevel = v_level)
      and (v_from is null or m.regdate::date >= v_from)
      and (v_to is null or m.regdate::date <= v_to)
      and (v_flevel <= 0 or v_tlevel > 0 or b.emplevel = v_flevel)
      and (v_tlevel <= 0 or v_flevel > 0 or b.emplevel = v_tlevel)
      and (v_flevel <= 0 or v_tlevel <= 0 or b.emplevel between v_flevel and v_tlevel)
  ),
  numbered as (
    select r.*, row_number() over (order by case when v_asc then r.lvl end asc, case when not v_asc then r.lvl end desc, r.regno) as rn,
           count(*) over () as total, sum(coalesce(r.kitprice, 0)) over () as invest
    from rows r
  )
  select n.rn, n.loginid::varchar, n.sponserid::varchar, n.rootid::varchar, n.lvl,
         (coalesce(n.fname, '') || ' ' || coalesce(n.lname, ''))::text, n.mobile::text, coalesce(n.cityname, '')::varchar,
         to_char(n.regdate, 'DD-MM-YYYY'), (case when coalesce(n.active, false) then 'Paid' else 'Free' end)::text, n.emailid::varchar,
         n.doc,  -- T-SQL: 'N/A' or DD-MM-YYYY text; the API formats DOC as a date (null = not activated)
         coalesce(mp.tlbv, 0)::numeric, coalesce(mp.clbv, 0)::numeric, coalesce(mp.trbv, 0)::numeric, coalesce(mp.crbv, 0)::numeric,
         coalesce(mp.paidbv, 0)::numeric, n.username::varchar, n.leg, (case n.leg when 1 then 'Left' else 'Right' end)::text,
         n.sp_username::varchar, n.sp_username::varchar, n.rt_username::varchar, (case when coalesce(n.active, false) then 1 else 0 end),
         coalesce(n.kitprice, 0)::numeric, coalesce(n.kit_title, '')::varchar, coalesce(n.kit_title, '')::varchar,
         coalesce(n.statename, '')::varchar, coalesce(n.rt_username, 'N/A')::varchar, n.pkg::numeric, n.regno::bigint, n.total,
         n.invest::numeric
  from numbered n
  left join member_performance mp on mp.regno = n.regno
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== Binary tree view (3 levels below a member) =======================================================================
drop function if exists usp_createtreeview(bigint, integer);
drop type if exists cmz_treeview_row;
create type cmz_treeview_row as (
  ident bigint, parentid varchar, childid varchar, parentregno bigint, childregno bigint, side integer, regno bigint,
  loginid varchar, name text, spid varchar, spname text, ppv numeric, active integer, imagename varchar, total_lpv numeric,
  total_rpv numeric, current_lpv numeric, current_rpv numeric, paidpv numeric, username varchar, package varchar,
  spusername varchar, regdate text, doc text, pbv numeric, dlbv numeric, drbv numeric, gender text, totalleftcount integer,
  totalrightcount integer, totalleftdeactivecount integer, totalrightactivecount integer, totalrightmember integer,
  totalleftmember integer, leftmembers integer, rightmembers integer, directmembers integer, totalmember integer,
  memstatus boolean, kid integer);
create or replace function usp_createtreeview(regno bigint default 900, maxlevel integer default 3)
returns setof cmz_treeview_row
language plpgsql stable as $$
#variable_conflict use_column
begin
  return query
  with recursive nodes as (
    select m.regno::bigint as rno, m.loginid::varchar as lid, null::bigint as prno, null::varchar as plid_, 0 as sd, 0 as lvl
    from member_master m where m.regno = usp_createtreeview.regno
    union all
    select c.regno::bigint, c.loginid::varchar, n.rno, n.lid, v.sd, n.lvl + 1
    from nodes n
    join member_master p on p.loginid = n.lid
    cross join lateral (values (p.leftid, 1), (p.rightid, 2)) v(cid, sd)
    join member_master c on c.loginid = v.cid
    where n.lvl < 3
  )
  select row_number() over (order by n.lvl, n.prno nulls first, n.sd), n.plid_, n.lid, n.prno, n.rno, n.sd, m.regno::bigint, m.loginid::varchar,
         (coalesce(m.fname, '') || ' ' || coalesce(m.mname, '') || ' ' || coalesce(m.lname, ''))::text, coalesce(m2.loginid, '0')::varchar,
         (coalesce(m2.fname, '') || ' ' || coalesce(m2.mname, '') || ' ' || coalesce(m2.lname, ''))::text, coalesce(mp.ppv, 0)::numeric,
         (case when coalesce(m.active, false) then 1 else 0 end), coalesce(m.imagename, '')::varchar,
         coalesce(mp.tlbv, 0)::numeric, coalesce(mp.trbv, 0)::numeric, coalesce(mp.clbv, 0)::numeric, coalesce(mp.crbv, 0)::numeric,
         coalesce(mp.paidbv, 0)::numeric, m.username::varchar, coalesce(km.title, '')::varchar, coalesce(m2.username, '')::varchar,
         to_char(m.regdate, 'DD Mon YYYY'), coalesce(to_char(m.doc, 'DD Mon YYYY'), 'N/A'),
         coalesce(mp.pbv, 0)::numeric, coalesce(mp.dlbv, 0)::numeric, coalesce(mp.drbv, 0)::numeric,
         (case m.gender when 1 then 'Male' when 2 then 'Female' when 0 then 'Female' end)::text,
         lc.ltotal, lc.rtotal, lc.ltotal - lc.lactive, lc.ractive, lc.rtotal, lc.ltotal, lc.ltotal, lc.rtotal,
         (select count(*)::int from member_master d where d.sponserid = m.loginid), lc.ltotal + lc.rtotal,
         m.status, coalesce(m.kid, 0)::integer
  from nodes n
  join member_master m on m.regno = n.rno
  left join member_performance mp on mp.regno = m.regno
  left join member_master m2 on m2.loginid = m.sponserid
  left join kit_master km on km.kid = m.kid
  cross join lateral cmz_leg_counts(m.loginid) lc
  order by 1;
end $$;

-- ===== Level trees (auto-fill matrix plans) =============================================================================
-- Sponsor-downline size (T-SQL FUN_ALL_DOWNLINE_LEVEL_COUNT)
create or replace function cmz_downline_count(p_loginid varchar) returns integer language sql stable as $$
  select count(*)::int from cmz_sponsor_downline(p_loginid, 100)
$$;

-- One result shape for both level-tree procedures (all modes); each mode fills its own columns.
drop type if exists cmz_leveltree_row cascade;
create type cmz_leveltree_row as (
  regno bigint, loginid varchar, name text, fname varchar, username varchar, imagename varchar, status integer, active integer,
  regdate text, ppv numeric, pbv numeric, pdap numeric, totaldirectcount integer, totalreferralcount integer, intro_refid bigint,
  sponsor varchar, sponsername varchar, sponserfname varchar, membername text, activationdate text, mobile varchar, emailid varchar,
  parentusername varchar, noofchild integer, downlinecount integer, plid bigint);

-- p_table: the matrix status table of the plan
create or replace function cmz_leveltree(p_table text, p_plid bigint, p_username varchar, p_mode integer)
returns setof cmz_leveltree_row language plpgsql stable as $$
begin
  if p_mode = 1 then
    return query select m.regno::bigint, null::varchar, null::text, null::varchar, null::varchar, null::varchar, null::int, null::int, null::text,
      null::numeric, null::numeric, null::numeric, null::int, null::int, null::bigint, null::varchar, null::varchar, null::varchar, null::text,
      null::text, null::varchar, null::varchar, null::varchar, null::int, null::int, null::bigint
    from member_master m where m.username = p_username;
    return;
  end if;
  if to_regclass(p_table) is null then return; end if;

  if p_mode in (2, 4) then
    return query execute format($q$
      select m.regno::bigint, m.loginid::varchar, coalesce(m.fname, '')::text, m.fname::varchar, m.username::varchar,
             coalesce(m.imagename, '')::varchar, (case when coalesce(m.status, false) then 1 else 0 end),
             (case when coalesce(m.active, false) then 1 else 0 end), to_char(m.regdate, 'DD-MM-YYYY'),
             mp.ppv::numeric, mp.pbv::numeric, coalesce(mp.pdap, 0)::numeric,
             (case when $3 = 2 then 0 else s.noofchild end)::int, cmz_downline_count(m.loginid), m.introregno::bigint,
             m2.username::varchar, null::varchar, null::varchar, (coalesce(m.fname, '') || ' ' || coalesce(m.lname, ''))::text,
             coalesce(to_char(m.doc, 'DD-MM-YYYY'), ''), m.mobile::varchar, m.emailid::varchar, m1.username::varchar,
             s.noofchild::int, null::int, m.regno::bigint
      from member_master m
      join %I s on s.plid = m.regno
      join member_performance mp on mp.regno = m.regno
      left join member_master m2 on m2.loginid = m.sponserid
      left join member_master m1 on m1.loginid = s.rootid
      where (($3 = 2 and m.regno = $1) or ($3 = 4 and m.username = $2)) and coalesce(m.isreferralaccepted, 0) = 1$q$, p_table)
    using p_plid, p_username, p_mode;
  elsif p_mode = 5 then
    return query execute format($q$
      select m.regno::bigint, m.loginid::varchar, m.username::text, m.fname::varchar, m.username::varchar, coalesce(m.imagename, '')::varchar,
             (case when coalesce(m.status, false) then 1 else 0 end), (case when coalesce(m.active, false) then 1 else 0 end),
             to_char(m.regdate, 'DD-MM-YYYY'), null::numeric, null::numeric, null::numeric, null::int, null::int, m.introregno::bigint,
             m2.username::varchar, m2.username::varchar, m2.fname::varchar, (coalesce(m.fname, '') || ' ' || coalesce(m.lname, ''))::text,
             null::text, m.mobile::varchar, m.emailid::varchar, m1.username::varchar, coalesce(s.noofchild, 0)::int, null::int, m.regno::bigint
      from member_master m
      join member_master m2 on m.sponserid = m2.loginid
      join %I s on s.plid = m.regno
      left join member_master m1 on m1.loginid = s.rootid
      where s.rootid = (select x.loginid from member_master x where x.regno = $1)$q$, p_table)
    using p_plid;
  end if;
end $$;

drop function if exists usp_creategernationtree_level(text, text, text, text);
create or replace function usp_creategernationtree_level(plid text default '0', username text default '', mode text default '4', loginid text default '')
returns setof cmz_leveltree_row language sql stable as $$
  select * from cmz_leveltree('tbl_auto_fill_matrix_without_cross_legmemberstatus', coalesce(cmz_int(plid), 0), username, coalesce(cmz_int(mode), 4))
$$;

drop function if exists usp_createleveltreematrix_level(text, text, text, text);
create or replace function usp_createleveltreematrix_level(plid text default '768', username text default '', mode text default '5', loginid text default '')
returns setof cmz_leveltree_row language plpgsql stable as $$
begin
  if coalesce(cmz_int(mode), 5) = 3 then
    -- direct referrals with their TBL_MATRIXMEMBERSTATUS child count
    return query
    select m.regno::bigint, m.loginid::varchar, m.fname::text, m.fname::varchar, m.username::varchar, coalesce(m.imagename, '')::varchar,
           (case when coalesce(m.status, false) then 1 else 0 end), (case when coalesce(m.active, false) then 1 else 0 end), null::text,
           null::numeric, null::numeric, null::numeric, null::int, null::int, null::bigint, null::varchar, m2.username::varchar, m2.fname::varchar,
           null::text, null::text, null::varchar, null::varchar, null::varchar, null::int, s.noofchild::int, m.regno::bigint
    from member_master m join member_master m2 on m.sponserid = m2.loginid join tbl_matrixmemberstatus s on s.plid = m.regno
    where m.sponserid = (select x.loginid from member_master x where x.regno = coalesce(cmz_int(usp_createleveltreematrix_level.plid), 0));
    return;
  end if;
  return query select * from cmz_leveltree('tbl_auto_fill_matrix_with_cross_legmemberstatus',
                                           coalesce(cmz_int(usp_createleveltreematrix_level.plid), 0), usp_createleveltreematrix_level.username,
                                           coalesce(cmz_int(usp_createleveltreematrix_level.mode), 5));
end $$;

commit;
