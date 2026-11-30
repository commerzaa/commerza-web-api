-- Admin panel list/report pages: PostgreSQL ports. Source: affilate_procedures_tsql.sql. Read-only (no function here writes).
-- Needs member_*_procs.sql (cmz_int, cmz_report_date, cmz_binary_downline) and admin_logout_procs.sql (fun_getcurrentdate).
-- Uses `create function`: the whole file fails, changing nothing, if one already exists.
-- Apply: node scripts/apply-sql.js database/admin_report_procs.sql
--
-- PORT-NOTES that apply to all:
--  * OUT parameters are repeated as columns on every row (an empty result has none; the API treats that as 0).
--  * The originals concatenated user input into SQL; here every value is a parameter. LIKE is case-insensitive as on SQL Server.
--  * USP_TBL_ADMINLOG / SP_ERRORLOG calls are not ported.
--  * "only To date" in several originals means BETWEEN to AND today. Kept (p_to_today).

begin;

create function cmz_adm_page(p_page text, p_size text, p_rn bigint) returns boolean language sql immutable as $$
  select p_rn between (greatest(coalesce(cmz_int(p_page), 1), 1)::bigint - 1) * greatest(coalesce(cmz_int(p_size), 100), 1) + 1
              and greatest(coalesce(cmz_int(p_page), 1), 1)::bigint * greatest(coalesce(cmz_int(p_size), 100), 1)
$$;

create function cmz_adm_range(p_d date, p_from text, p_to text, p_to_today boolean default true) returns boolean language sql stable as $$
  select case
    when coalesce(p_from, '') = '' and coalesce(p_to, '') = '' then true
    when coalesce(p_to, '') = '' then p_d >= cmz_report_date(p_from) and (not p_to_today or p_d <= fun_getcurrentdate()::date)
    when coalesce(p_from, '') = '' then case when p_to_today then p_d between cmz_report_date(p_to) and fun_getcurrentdate()::date else p_d <= cmz_report_date(p_to) end
    else p_d between cmz_report_date(p_from) and cmz_report_date(p_to) end
$$;

create function cmz_adm_name(m member_master) returns text language sql immutable as $$
  select coalesce(m.fname, '') || ' ' || coalesce(m.mname, '') || ' ' || coalesce(m.lname, '')
$$;

-- Unknown field = no filter, as in the originals.
create function cmz_adm_search(m member_master, p_field text, p_value text) returns boolean language sql stable as $$
  select case when coalesce(p_field, '') = '' or coalesce(p_value, '') = '' then true else
    case lower(p_field)
      when 'username' then m.username when 'loginid' then m.loginid when 'membername' then cmz_adm_name(m)
      when 'mobileno' then m.mobile when 'mobile' then m.mobile when 'emailid' then m.emailid when 'cityname' then m.cityname
      when 'statename' then m.statename when 'panno' then m.panno when 'address' then m.address else p_value end
    ilike '%' || p_value || '%' end
$$;

-- USP_CHECKMASTERSEARCH: the first field in which any member matches ('' = none, the list is then unfiltered, as in the original).
create function cmz_adm_master_field(v text) returns text language sql stable as $$
  select coalesce((select f from unnest(array['username', 'loginid', 'membername', 'mobileno', 'emailid', 'address', 'cityname', 'statename', 'panno'])
    with ordinality t(f, n) where coalesce(v, '') <> '' and exists (select 1 from member_master m where cmz_adm_search(m, f, v)) order by n limit 1), '')
$$;

-- "Member's Downline" + side. An unknown user name does not filter; neither does side 0 with an empty downline (as in the originals).
create function cmz_adm_in_downline(p_loginid varchar, p_username text, p_side text) returns boolean language sql stable as $$
  with me as (select loginid from member_master where coalesce(p_username, '') <> '' and lower(username) = lower(p_username) limit 1),
       d as (select b.loginid, b.leg from me, cmz_binary_downline(me.loginid) b)
  select not exists (select 1 from me)
      or exists (select 1 from d where d.loginid = p_loginid and (coalesce(cmz_int(p_side), 0) = 0 or d.leg = cmz_int(p_side)))
      or (coalesce(cmz_int(p_side), 0) = 0 and not exists (select 1 from d))
$$;

-- ------------------------------------------------------------------------------------------------ USP_ALL_MEMBERLIST
create function usp_all_memberlist(startrowindex text default '1', maxrows text default '100000', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', usertype text default '', memtype text default '0', joiningtype text default '0',
  varifiedpanstatus text default '', userdownlinemember text default '', side text default '0', emp_id text default '1', page_name text default '',
  sessionid text default '0', activationdate text default '', orderbydate text default '', mainsearch text default '', ddlidstatus text default '', rankid text default '0')
returns table ("rownumber" bigint, "regno" bigint, "loginid" text, "membername" text, "mobile" text, "respounserid" text, "respounseremailid" text,
  "respounsername" text, "regdate" text, "panno" text, "username" text, "pbv" numeric, "cityname" text, "activestatus" text, "pv" numeric, "lid" text,
  "rid" text, "rootid" text, "tlbv" numeric, "trbv" numeric, "paidbv" numeric, "active" boolean, "emailid" text, "statename" text, "kycstatus" boolean,
  "sponsername" text, "doc" text, "joiningtype_" integer, "address" text, "parentid" text, "totalcount" bigint)
language plpgsql stable as $$
#variable_conflict use_column
declare
  v_field text := coalesce($3, ''); v_value text := coalesce($4, ''); v_date text := lower(coalesce($16, '')); v_asc boolean := lower(coalesce($17, '')) = 'asc';
begin
  if v_field = '' and v_value = '' then v_field := cmz_adm_master_field($18); v_value := coalesce($18, ''); end if;
  return query
  with f as (
    select m, p, s.loginid s_login, s.emailid s_email, s.username s_user, case when s.regno is null then '' else cmz_adm_name(s) end s_name,
           row_number() over (order by case when v_asc then m.regdate end asc, case when not v_asc then m.regdate end desc, m.regno desc) rn, count(*) over () cnt
    from member_master m
    join member_performance p on p.loginid = m.loginid
    left join member_master s on s.loginid = m.sponserid
    where coalesce(m.username, '') <> ''
      and (coalesce(cmz_int($8), 0) not in (2, 3) or m.memtype = cmz_int($8))
      and (coalesce($7, '') in ('', 'Manager') or m.active::int = cmz_int($7))
      and (coalesce($19, '') = '' or m.status::int = cmz_int($19))
      and (coalesce(cmz_int($20), 0) <= 0 or m.rankid = cmz_int($20))
      and cmz_adm_search(m, v_field, v_value)
      and (coalesce($10, '') not in ('NotUpdated', 'UnVerified', 'Verified') or ($10 = 'NotUpdated' and m.panno = '')
           or ($10 = 'UnVerified' and m.ispanverified = false) or ($10 = 'Verified' and m.ispanverified = true))
      and case v_date when 'joining date' then cmz_adm_range(m.regdate::date, $5, $6) when 'activation date' then cmz_adm_range(m.doc::date, $5, $6)
               when '' then cmz_adm_range(m.regdate::date, $5, $6, false) else true end
      and (coalesce(cmz_int($9), 0) <> 2 or m.joiningtype = 2)
      and (coalesce($11, '') = '' or cmz_adm_in_downline(m.loginid, $11, $12))
  )
  select f.rn, (f.m).regno, (f.m).loginid::text, cmz_adm_name(f.m), (f.m).mobile::text, f.s_login::text, coalesce(f.s_email, '')::text, f.s_name,
    to_char((f.m).regdate, 'DD Mon YYYY'), coalesce((f.m).panno, '')::text, (f.m).username::text, coalesce((f.p).pbv, 0)::numeric, coalesce((f.m).cityname, '')::text,
    case (f.m).status when false then 'DEACTIVE' when true then 'ACTIVE' end, (f.p).ppv::numeric, (f.m).leftid::text, (f.m).rightid::text, (f.m).rootid::text,
    (f.p).tlbv::numeric, (f.p).trbv::numeric, (f.p).paidbv::numeric, (f.m).active, (f.m).emailid::text, (f.m).statename::text, coalesce((f.m).kycstatus, false),
    coalesce(f.s_user, '')::text, to_char(coalesce((f.m).doc, '1900-01-01'), 'DD Mon YYYY'), (f.m).joiningtype, coalesce((f.m).address, '')::text,
    coalesce((select r.username from member_master r where r.loginid = (f.m).rootid limit 1), 'N/A')::text, f.cnt
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn;
end $$;

-- ------------------------------------------------------------------------------------- paid list and generation list
-- PORT-NOTE: the originals' TOTALCOUNT counted active members without the joins; here it is the number of rows in the list.
create function cmz_adm_paid(p_matrix boolean, p_page text, p_size text, p_field text, p_value text, p_from text, p_to text, p_down text, p_side text,
  p_datetype text, p_order text, p_main text)
returns table (rownumber bigint, regno bigint, loginid text, username text, membername text, packagecount bigint, totalamtbyid numeric, mobile text,
  respounserid text, regdate timestamp, doc timestamp, panno text, cityname text, emailid text, address text, respounsername text, activestatus text,
  parentusername text, kitprice numeric, totalcount bigint, totalallpackagamt numeric)
language plpgsql stable as $$
#variable_conflict use_column
declare
  v_field text := coalesce(p_field, ''); v_value text := coalesce(p_value, ''); v_asc boolean := lower(coalesce(p_order, '')) = 'asc'; v_date text := lower(coalesce(p_datetype, ''));
begin
  if v_field = '' and v_value = '' then v_field := cmz_adm_master_field(p_main); v_value := coalesce(p_main, ''); end if;
  return query
  with base as (
    select m, null::varchar mroot from member_master m where not p_matrix and m.active = true
    union all
    select m, w.rootid from tbl_auto_fill_matrix_without_cross_legmemberstatus w join member_master m on m.loginid = w.loginid where p_matrix
  ), f as (
    select b.m, r.username parent, s.username s_user, case when s.regno is null then '' else cmz_adm_name(s) end s_name, count(*) cnt,
      coalesce(sum(nullif(btrim(sm.allpackageamount), '')::numeric), 0) amt,
      sum(coalesce((select sum(rd.bv) from tbl_repurchasedetails rd where rd.regno = (b.m).regno), 0) + coalesce((b.m).kitprice, 0)) kit
    from base b
    join country c on c.cid = (b.m).cid
    left join member_master s on s.loginid = (b.m).sponserid
    left join member_master r on r.loginid = b.mroot
    left join tbl_allsubscriptionmaster sm on sm.regno = (b.m).regno
    where cmz_adm_search(b.m, v_field, v_value)
      and case when v_date = 'joining date' then cmz_adm_range((b.m).regdate::date, p_from, p_to)
               when v_date in ('', 'activation date') then cmz_adm_range((b.m).doc::date, p_from, p_to) else true end
      and (coalesce(p_down, '') = '' or cmz_adm_in_downline((b.m).loginid, p_down, p_side))
    group by b.m, r.username, s.username, s.regno, s.*
  ), n as (
    select f.*, row_number() over (order by case when v_asc then coalesce((f.m).doc, '1900-01-01') end asc,
      case when not v_asc then coalesce((f.m).doc, '1900-01-01') end desc, (f.m).regno) rn, count(*) over () total, sum(f.amt) over () totalamt from f
  )
  select n.rn, (n.m).regno, (n.m).loginid::text, (n.m).username::text, cmz_adm_name(n.m), n.cnt, n.amt, (n.m).mobile::text,
    coalesce(nullif(n.s_user, ''), 'N/A')::text, (n.m).regdate, coalesce((n.m).doc, '1900-01-01'), coalesce(nullif((n.m).panno, ''), 'N/A')::text,
    (n.m).cityname::text, (n.m).emailid::text, coalesce((n.m).address, '')::text, coalesce(nullif(btrim(n.s_name), ''), 'N/A'),
    case (n.m).status when false then 'DEACTIVE' else 'ACTIVE' end, coalesce(n.parent, '')::text, n.kit, n.total, n.totalamt
  from n where cmz_adm_page(p_page, p_size, n.rn) order by n.rn;
end $$;

-- one named row type for both callers (RETURNS TABLE may not reuse input parameter names)
create type cmz_adm_paid_row as (rownumber bigint, regno bigint, loginid text, username text, membername text, packagecount bigint, totalamtbyid numeric, mobile text,
  respounserid text, regdate timestamp, doc timestamp, panno text, cityname text, emailid text, address text, respounsername text, activestatus text,
  parentusername text, kitprice numeric, totalcount bigint, totalallpackagamt numeric);

create function usp_all_memberlist_paid(startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', usertype text default '', varifiedpanstatus text default '', userdownlinemember text default '',
  side text default '0', emp_id text default '1', page_name text default '', sessionid text default '0', activationdate text default '',
  orderbydate text default 'ASC', mainsearch text default '')
returns setof cmz_adm_paid_row language sql stable as $$ select * from cmz_adm_paid(false, $1, $2, $3, $4, $5, $6, $9, $10, $14, $15, $16) $$;

create function usp_all_gernation_member(startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', usertype text default '', varifiedpanstatus text default '', userdownlinemember text default '',
  side text default '0', emp_id text default '1', page_name text default '', sessionid text default '0', activationdate text default '',
  orderbydate text default 'ASC', mainsearch text default '')
returns setof cmz_adm_paid_row language sql stable as $$ select * from cmz_adm_paid(true, $1, $2, $3, $4, $5, $6, $9, $10, $14, $15, $16) $$;

-- --------------------------------------------------------------------------------------------- USP_BLOCKED_MEMBERLIST
-- PORT-NOTE: 'Downline' used a dated copy of the downline function; here the binary downline of the first member.
create function usp_blocked_memberlist(startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  downline text default '', leftrightmember text default '0', orderbydate text default 'asc', fromdate text default '', todate text default '')
returns table ("rownumber" bigint, "regno" bigint, "loginid" text, "membername" text, "mobile" text, "emailid" text, "regdate" text, "status" text,
  "username" text, "remark" text, "totalcount" bigint)
language sql stable as $$
  with d as materialized (
    select b.loginid, b.leg from member_master r, cmz_binary_downline(r.loginid) b
    where r.regno = 1 and (coalesce(cmz_int($6), 0) in (1, 2) or $5 = 'Downline')
  ), f as (
    select m, c.isdcode, row_number() over (order by case when lower(coalesce($7, '')) = 'asc' then m.regdate end asc,
      case when lower(coalesce($7, '')) <> 'asc' then m.regdate end desc, m.regno) rn, count(*) over () cnt
    from member_master m join country c on c.cid = m.cid
    where m.status = false
      and (coalesce(cmz_int($6), 0) not in (1, 2) or exists (select 1 from d where d.loginid = m.loginid and d.leg = cmz_int($6)))
      and (not (coalesce($5, '') = 'Downline' and lower($3) = 'loginid' and coalesce($4, '') <> '') or exists (select 1 from d where d.loginid = m.loginid))
      and cmz_adm_search(m, case when lower($3) = 'loginid' then 'username' else $3 end, $4)
      and cmz_adm_range(m.regdate::date, $8, $9, false)
  )
  select f.rn, (f.m).regno, (f.m).loginid::text, coalesce((f.m).fname, '') || ' ' || coalesce((f.m).lname, ''), '+' || coalesce(f.isdcode, '') || '-' || coalesce((f.m).mobile, ''),
    (f.m).emailid::text, to_char((f.m).regdate, case when coalesce(cmz_int($6), 0) in (1, 2) then 'DD-MM-YYYY' else 'DD Mon YYYY' end), 'Blocked'::text, (f.m).username::text, ''::text, f.cnt
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

-- ------------------------------------------------------------------------------------ USP_LEVELDOWNLINE, USP_GLOBALUPLINE
create type cmz_adm_level_row as (rownumber bigint, loginid text, sponserid text, rootid text, emplevel integer, name text, mobile text, cityname text, regdate text,
  status text, emailid text, activatedon text, tlbv numeric, clbv numeric, trbv numeric, crbv numeric, paidbv numeric, username text, kitprice numeric, regno bigint,
  side integer, spounser_username text, root_username text, title text, parentid text, rankname text, rankid bigint, totalcount bigint);

create function cmz_adm_level(p_up boolean, p_user text, p_page text, p_size text, p_field text, p_value text, p_from text, p_to text, p_level text, p_lfrom text, p_lto text,
  p_name text, p_username text, p_email text, p_sponsor text, p_active text, p_order text, p_rank text)
returns setof cmz_adm_level_row language sql stable as $$
  with recursive me as (select loginid from member_master where lower(username) = lower(p_user) limit 1),
  down as (
    select t.loginid::text l, 1 lv, array[t.loginid::text] path from me join tbl_matrixmemberstatus t on t.rootid = me.loginid
    where not p_up and coalesce(t.rootid, '') not in ('', '0')
    union all
    select t.loginid::text, d.lv + 1, d.path || t.loginid::text from down d join tbl_matrixmemberstatus t on t.rootid = d.l join member_master pl on pl.regno = t.plid
    where t.rootid <> t.loginid and pl.introregno > 0 and not t.loginid::text = any(d.path)
  ), up as (
    select t.loginid::text l, t.rootid::text r, 0 lv, array[t.loginid::text] path from me join tbl_auto_fill_matrix_with_cross_legmemberstatus t on t.loginid = me.loginid where p_up
    union all
    select t.loginid::text, t.rootid::text, u.lv + 1, u.path || t.loginid::text from up u join tbl_auto_fill_matrix_with_cross_legmemberstatus t on t.loginid = u.r
    where coalesce(t.loginid, '') not in ('', '0') and t.loginid <> t.rootid and not t.loginid::text = any(u.path)
  ), x as (
    select d.l, d.lv, t.rootid::text r from down d join tbl_matrixmemberstatus t on t.loginid = d.l
    union all
    select u.l, u.lv, null from up u where u.lv > 0
  ), f as (
    select m, x.lv, s.username s_user, coalesce(r.username, '') r_user, coalesce(p.pbv, 0) pbv, k.title, coalesce(rm.rankname, '') rankname,
      row_number() over (order by case when lower(coalesce(p_order, '')) = 'asc' then m.regdate end asc, case when lower(coalesce(p_order, '')) = 'desc' then m.regdate end desc,
        x.lv desc, m.regno) rn, count(*) over () cnt
    from x join member_master m on m.loginid = x.l
    join member_performance p on p.loginid = x.l
    left join member_master s on s.loginid = m.sponserid
    left join member_master r on r.loginid = coalesce(x.r, m.rootid)
    left join kit_master k on k.kid = m.kid
    left join tbl_member_rank_master rm on rm.rankid = m.rankid
    where m.loginid <> '' and (p_up or r.regno is not null)
      and (coalesce(cmz_int(p_active), 0) <= 0 or coalesce(m.active, false)::int = case cmz_int(p_active) when 2 then 0 else cmz_int(p_active) end)
      and (coalesce(cmz_int(p_rank), 0) <= 0 or m.rankid = cmz_int(p_rank))
      and (coalesce(p_field, '') = '' or coalesce(p_value, '') = '' or case lower(p_field)
            when 'membername' then coalesce(m.fname, '') || ' ' || coalesce(m.lname, '') when 'loginid' then m.loginid when 'username' then m.username
            when 'sname' then s.username else p_value end ilike '%' || p_value || '%')
      and (coalesce(p_name, '') = '' or coalesce(m.fname, '') || ' ' || coalesce(m.lname, '') ilike '%' || p_name || '%')
      and (coalesce(p_username, '') = '' or m.username ilike '%' || p_username || '%')
      and (coalesce(p_email, '') = '' or m.emailid ilike '%' || p_email || '%')
      and (coalesce(p_sponsor, '') = '' or s.username ilike '%' || p_sponsor || '%')
      and (coalesce(cmz_int(p_level), 0) <= 0 or x.lv = cmz_int(p_level))
      and (not (coalesce(cmz_int(p_lfrom), 0) > 0 and coalesce(cmz_int(p_lto), 0) > 0) or x.lv between cmz_int(p_lfrom) and cmz_int(p_lto))
      -- a single date means that exact day in the original
      and (coalesce(p_from, '') = '' and coalesce(p_to, '') = '' or m.regdate::date between cmz_report_date(coalesce(nullif(p_from, ''), p_to)) and cmz_report_date(coalesce(nullif(p_to, ''), p_from)))
  )
  select f.rn, (f.m).loginid::text, f.s_user::text, f.r_user::text, f.lv, coalesce((f.m).fname, '') || ' ' || coalesce((f.m).lname, ''), (f.m).mobile::text, (f.m).cityname::text,
    regexp_replace(to_char((f.m).regdate, 'Mon FMDD YYYY FMHH12:MIAM'), '\s+', ' ', 'g'), case when (f.m).status then 'Active' else 'Inactive' end, (f.m).emailid::text,
    regexp_replace(to_char(coalesce((f.m).doc, '1900-01-01'), 'Mon FMDD YYYY FMHH12:MIAM'), '\s+', ' ', 'g'), 0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
    (f.m).username::text, f.pbv::numeric, (f.m).regno, 0, coalesce(f.s_user, '')::text, ''::text, f.title::text, f.r_user::text, f.rankname::text, (f.m).rankid, f.cnt
  from f where cmz_adm_page(p_page, p_size, f.rn) order by f.rn
$$;

create function usp_leveldownline(loginid text default '', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', level text default '0', levenumberfrom text default '0', levenumberto text default '0', side text default '0',
  name text default '', username text default '', emailid text default '', sponserid text default '', checkadminside text default '0', activationstatus text default '0',
  orderbydate text default '', rankid text default '0')
returns setof cmz_adm_level_row language sql stable as $$ select * from cmz_adm_level(false, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $15, $17, $18, $19) $$;

create function usp_globalupline(loginid text default '', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', level text default '0', levenumberfrom text default '0', levenumberto text default '0', side text default '0',
  name text default '', username text default '', emailid text default '', sponserid text default '', checkadminside text default '0', activationstatus text default '0',
  orderbydate text default '', rankid text default '0')
returns setof cmz_adm_level_row language sql stable as $$ select * from cmz_adm_level(true, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $15, $17, $18, $19) $$;

-- -------------------------------------------------------------------------------------------- USP_BLOCKUNBLOCKHISTORY
-- PORT-NOTE: with a date the original failed ("Invalid column name Blocked_date"); the intended TRANSDATE filter is applied here.
create type cmz_adm_blockhist_row as (rownumber bigint, username text, mobile text, emailid text, regdate text, doc text, remark text, blocked_date text, totalcount bigint);
create function usp_blockunblockhistory(startrowindex text default '1', maxrows text default '100', username text default '', emailid text default '', searchfield text default '',
  searchvalue text default '', orderbydate text default '', fromdate text default '', todate text default '')
returns setof cmz_adm_blockhist_row language sql stable as $$
  with f as (
    select m, h.remark, h.transdate, row_number() over (order by case when lower(coalesce($7, '')) = 'asc' then h.transdate end asc,
      case when lower(coalesce($7, '')) <> 'asc' then h.transdate end desc, h.tbuhid) rn, count(*) over () cnt
    from tbl_blockunblock_history h join member_master m on m.regno = h.teamhead
    where m.regno <> 0 and cmz_adm_range(h.transdate::date, $8, $9) and cmz_adm_search(m, $5, $6)
      and (coalesce($3, '') = '' or m.username ilike '%' || $3 || '%') and (coalesce($4, '') = '' or m.emailid ilike '%' || $4 || '%')
  )
  select f.rn, coalesce((f.m).username, '')::text, coalesce((f.m).mobile, '')::text, coalesce((f.m).emailid, '')::text,
    coalesce(to_char((f.m).regdate, 'DD-Mon-YYYY HH12:MI AM'), 'Not Available'), coalesce(to_char((f.m).doc, 'DD-Mon-YYYY HH12:MI AM'), 'Not Available'),
    coalesce(f.remark, '')::text, coalesce(to_char(f.transdate, 'DD-Mon-YYYY HH12:MI AM'), 'Not Available'), f.cnt
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

-- ------------------------------------------------------------------------------------------------ USP_SHOPPINGSTATEMENT
create type cmz_adm_shop_row as (rownumber bigint, processdate timestamp, crdrtype text, cr_amount numeric, dr_amount numeric, remark text, old_bal numeric, balance numeric,
  username text, name text, particular text, totalcount bigint, cramount numeric, dramount numeric, avalibalefund numeric, grosscoinwallet numeric, usedcoinwallet numeric,
  grosscommissionwallet numeric, usedcommissionwallet numeric, availablecommissionwallet numeric, strresult text);
create function usp_shoppingstatement(plid text default '0', fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100',
  crdrtype text default '', trtype text default '0', mode text default '', particular text default '', searchfield text default '', searchvalue text default '')
returns setof cmz_adm_shop_row language sql stable as $$
  with me as (select coalesce((select m.regno from member_master m where m.regno = cmz_int($1)), 0) regno),
  f as (
    select s, m.username, m.fname, row_number() over (order by s.processid desc) rn, count(*) over () cnt, sum(s.cr_amount) over () cr, sum(s.dr_amount) over () dr
    from sopping_statements s join member_master m on m.regno = s.regno cross join me
    where (me.regno = 0 or s.regno = me.regno) and (coalesce($8, '') = '' or s.type = $8) and (coalesce($9, '') = '' or s.type ilike '%' || $9 || '%')
      and (coalesce($10, '') not in ('USERNAME', 'Membername') or coalesce($11, '') = '' or case $10 when 'USERNAME' then m.username else m.fname end ilike '%' || $11 || '%')
      and cmz_adm_range(s.processdate::date, $2, $3, false)
      and (coalesce($6, '') = '' or lower(s.crdrtype) = lower($6)) and (coalesce(cmz_int($7), 0) <= 0 or s.transactiontype = cmz_int($7))
  ), w as (
    select coalesce(sum(p.availablecoinwallet), 0) a, coalesce(sum(p.grosscoinwallet), 0) b, coalesce(sum(p.used_coin_wallet), 0) c, coalesce(sum(p.netcommissionwallet), 0) d,
      coalesce(sum(p.usedcommissionwallet), 0) e, coalesce(sum(p.availablecommissionwallet), 0) g from member_performance p, me where p.regno = me.regno
  )
  select f.rn, (f.s).processdate, (f.s).crdrtype::text, (f.s).cr_amount, (f.s).dr_amount, (f.s).remarks, (f.s).old_bal, (f.s).balance, f.username::text, f.fname::text, (f.s).type::text,
    f.cnt, coalesce(f.cr, 0), coalesce(f.dr, 0), w.a, w.b, w.c, w.d, w.e, w.g, 'success'::text
  from f cross join w where cmz_adm_page($4, $5, f.rn) order by f.rn
$$;

-- --------------------------------------------------------------------------------------------- USP_DIRECTINCOME_REPORT
-- The OUT parameter @TOTALAmount and the column TOTALAMOUNT differ only by case, so the OUT value is the quoted column "TOTALAmount".
create type cmz_adm_direct_row as (rownumber bigint, fromid text, toid text, income numeric, level integer, type text, date timestamp, comm_per numeric, amount numeric,
  tds_per numeric, admin_amt numeric, admin_per numeric, incometype integer, fromusername text, tousername text, tds_amt numeric, "TOTALAmount" numeric, totalamount numeric,
  isskip boolean, systemprocessper numeric, systemprocessamount numeric, net numeric, totalcount bigint, totaladminc numeric, totaltds numeric, totalincome numeric, totalamounts numeric);
create function usp_directincome_report(startrowindex text default '1', maxrows text default '100', fromdate text default '', todate text default '', searchfiel text default '',
  searchvalue text default '', incometype text default '1', ishold text default '0', orderbydate text default '')
returns setof cmz_adm_direct_row language sql stable as $$
  with f as (
    select d, a.username au, a.fname af, b.username bu, b.fname bf, coalesce(d.income + d.tds_amt + d.admin_amt + coalesce(d.repurchase_amount, 0), 0) gross,
      row_number() over (order by d.diid desc) rn, count(*) over () cnt, sum(d.admin_amt) over () t_admin, sum(d.tds_amt) over () t_tds, sum(d.income) over () t_inc,
      sum(d.income + d.tds_amt + d.admin_amt) over () t_gross, sum(d.amount) over () t_amt
    from directincomes d join member_master a on a.loginid = d.fromid join member_master b on b.loginid = d.toid
    where coalesce(d.income, 0) > 0 and d.incometype = coalesce(cmz_int($7), 1) and d.isskip = false -- the original forces @ISHOLD = 0
      and (coalesce($5, '') <> 'FROMUSERNAME' or lower(a.username) = lower($6)) and (coalesce($5, '') <> 'TOUSERNAME' or lower(b.username) = lower($6))
      and cmz_adm_range(d.date::date, $3, $4)
  ), p as (select f.* from f where cmz_adm_page($1, $2, f.rn))
  select row_number() over (order by case when lower(coalesce($9, '')) = 'asc' then (p.d).date end asc, case when lower(coalesce($9, '')) <> 'asc' then (p.d).date end desc, p.rn),
    coalesce((p.d).fromid, '')::text, coalesce((p.d).toid, '')::text, coalesce((p.d).income, 0), (p.d).level, coalesce((p.d).type, '')::text, coalesce((p.d).date, '1900-01-01'),
    coalesce((p.d).comm_per, 0), coalesce((p.d).amount, 0), coalesce((p.d).tds_per, 0), coalesce((p.d).admin_amt, 0), coalesce((p.d).admin_per, 0), (p.d).incometype,
    coalesce(p.au, '') || '(' || coalesce(p.af, '') || ')', coalesce(p.bu, '') || '(' || coalesce(p.bf, '') || ')', coalesce((p.d).tds_amt, 0), coalesce(p.t_gross, 0), p.gross,
    coalesce((p.d).isskip, false), coalesce((p.d).repurchase_per, 0), coalesce((p.d).repurchase_amount, 0), coalesce((p.d).income + (p.d).tds_amt, 0),
    p.cnt, coalesce(p.t_admin, 0), coalesce(p.t_tds, 0), coalesce(p.t_inc, 0), coalesce(p.t_amt, 0)
  from p order by 1
$$;

-- -------------------------------------------------------------------------------------------- USP_LEVELINCOME_REPORTS
create type cmz_adm_levelinc_row as (rownumber bigint, fromid text, toid text, income numeric, level integer, type text, date timestamp, comm_per numeric, amount numeric, tds_per numeric,
  admin_amt numeric, admin_per numeric, levelincometype integer, fromusername text, tousername text, active boolean, status boolean, kit_price numeric, ishold integer,
  totalamount numeric, net numeric, repurchase_amount numeric, repurchase_per numeric, tds_amt numeric, totalcount bigint, totalincome numeric);
create function usp_levelincome_reports(startrowindex text default '1', maxrows text default '100', fromdate text default '', todate text default '', searchfiel text default '',
  searchvalue text default '', levelincometype text default '8', ishold text default '-1')
returns setof cmz_adm_levelinc_row language sql stable as $$
  with f as (
    select l, a.username au, a.fname af, b.username bu, b.fname bf, row_number() over (order by l.liid desc) rn, count(*) over () cnt,
      -- PORT-NOTE: the original's total ignores the search and date filters. Kept.
      (select coalesce(sum(t.income), 0) from level_income t where coalesce(t.income, 0) > 0 and t.levelincometype = cmz_int($7) and t.ishold = 0) t_inc
    from level_income l left join member_master a on a.loginid = l.fromid left join member_master b on b.loginid = l.toid
    where coalesce(l.income, 0) > 0 and l.levelincometype = cmz_int($7) and l.ishold = 0 -- the original forces @ISHOLD = 0
      and (coalesce($5, '') <> 'FROMUSERNAME' or lower(a.username) = lower($6)) and (coalesce($5, '') <> 'TOUSERNAME' or lower(b.username) = lower($6))
      and cmz_adm_range(l.date::date, $3, $4)
  )
  select f.rn, coalesce((f.l).fromid, '')::text, coalesce((f.l).toid, '')::text, (f.l).income, (f.l).level, coalesce((f.l).type, ''), coalesce((f.l).date, '1900-01-01'),
    coalesce((f.l).comm_per, 0), coalesce((f.l).amount, 0), coalesce((f.l).tds_per, 0), coalesce((f.l).admin_amt, 0), coalesce((f.l).admin_per, 0), (f.l).levelincometype,
    coalesce(f.au, '') || '(' || coalesce(f.af, '') || ')', coalesce(f.bu, '') || '(' || coalesce(f.bf, '') || ')', coalesce((f.l).active, true), coalesce((f.l).status, true),
    coalesce((f.l).kit_price, 0), (f.l).ishold, coalesce((f.l).income + (f.l).tds_amt + (f.l).admin_amt + coalesce((f.l).repurchase_amount, 0), 0),
    coalesce((f.l).income + (f.l).tds_amt - coalesce((f.l).repurchase_amount, 0), 0), coalesce((f.l).repurchase_amount, 0), coalesce((f.l).repurchase_per, 0),
    coalesce((f.l).tds_amt, 0), f.cnt, f.t_inc
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

-- --------------------------------------------------------------------------------------------------------- payout history
create function usp_getdatepayoutbeforedownload() returns table ("date" text) language sql stable as $$ select distinct to_char(w.date, 'YYYY-MM-DD') from tbl_withdrawals w $$;

-- PORT-NOTE: the original compared dd-mm-yyyy strings (BETWEEN on text gave wrong ranges); real dates here. One date alone = that exact day, as before.
create type cmz_adm_wd_row as (rownumber bigint, username text, name text, crdrtype text, withdrawalamt numeric, withdrawlpoints numeric, admincharge numeric, tds numeric, tds_per numeric,
  status text, emailid text, mobile text, panno text, date timestamp, rejectamt numeric, accountholdername text, accountno text, bankname text, branchname text, ifsc text, paid_mode integer,
  totalcount bigint, totalwithdrawal numeric, totaltds numeric, totaladmincharges numeric);
create function usp_withdrawalhistory_report(startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '', fromdate text default '',
  todate text default '', transactiontype text default '', status text default '', orderbydate text default '')
returns setof cmz_adm_wd_row language sql stable as $$
  with f as (
    select t, h.accountholdername ah, h.accountno an, h.bankname bn, h.branchname br, h.ifsc, m.username, coalesce(m.fname, '') || coalesce(m.lname, '') nm, m.emailid, m.mobile, m.panno,
      row_number() over (order by case when lower(coalesce($9, '')) = 'asc' then t.date end asc, case when lower(coalesce($9, '')) <> 'asc' then t.date end desc, t.wdid desc) rn,
      count(*) over () cnt, sum(t.withdrawamount) over () tw, sum(t.tds) over () tt, sum(t.admincharge) over () ta
    from tbl_withdrawals t join withdrawal_history h on h.wdid = t.wdid join member_master m on m.regno = t.plid
    where upper(t.status) in ('PAID', 'PROCESSED')
      and (coalesce($3, '') <> 'USERNAME' or lower(m.username) = lower($4)) and (coalesce($3, '') <> 'NAME' or lower(coalesce(m.fname, '') || coalesce(m.lname, '')) = lower($4))
      and (coalesce($7, '') = '' or t.crdrtype = $7) and (coalesce($8, '') = '' or lower(t.status) = lower($8))
      and (coalesce($5, '') = '' and coalesce($6, '') = '' or t.date::date between cmz_report_date(coalesce(nullif($5, ''), $6)) and cmz_report_date(coalesce(nullif($6, ''), $5)))
  )
  select f.rn, coalesce(f.username, '')::text, f.nm, coalesce((f.t).crdrtype, '')::text, coalesce((f.t).withdrawamount, 0), coalesce((f.t).withdrawlpoints, 0), coalesce((f.t).admincharge, 0),
    coalesce((f.t).tds, 0), coalesce((f.t).tds_per, 0), coalesce((f.t).status, '')::text, coalesce(f.emailid, '')::text, coalesce(f.mobile, '')::text, coalesce(f.panno, '')::text,
    coalesce((f.t).date, '1900-01-01'), coalesce((f.t).rejectamt, 0), coalesce(f.ah, '')::text, coalesce(f.an, '')::text, coalesce(f.bn, '')::text, coalesce(f.br, '')::text, coalesce(f.ifsc, '')::text,
    (f.t).paid_mode, f.cnt, coalesce(f.tw, 0), coalesce(f.tt, 0), coalesce(f.ta, 0)
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

-- ------------------------------------------------------------------------------------------------- employees and roles
-- PORT-NOTE: the original's loop updates WHERE BRCODE = NULL, so EMPCOUNT is always 0. Kept.
create function usp_getbranch() returns table (brcode text, brname text, empcount integer) language sql stable as $$ select b.brcode::text, b.brname::text, 0 from tbl_branch_master b $$;

create type cmz_adm_emp_row as (rownumber bigint, emp_code text, emp_id integer, emp_loginid text, emp_name text, emp_email text, emp_mobile text, emp_panno text, emp_image text, status text,
  current_balance numeric, totalroles text, dashboard_role text, qrcodeisactive boolean, totalcount bigint);
create function usp_all_employeelist(startrowindex text default '1', maxrows text default '1000', searchfield text default '', searchvalue text default '', fromdate text default '',
  todate text default '', status text default '', brtid text default '', rolename text default '', empid text default '1')
returns setof cmz_adm_emp_row language sql stable as $$
  with f as (
    select e, row_number() over (order by e.emp_id desc) rn, count(*) over () cnt from tbl_employee_master e
    where (cmz_int($10) = 1 or e.creadtedby_id = cmz_int($10))
      and (coalesce($3, '') = '' or coalesce($4, '') = '' or case lower($3) when 'emp_id' then e.emp_id = cmz_int($4) when 'emp_loginid' then e.emp_loginid ilike '%' || $4 || '%'
        when 'emp_name' then e.emp_name ilike '%' || $4 || '%' when 'emp_email' then e.emp_email ilike '%' || $4 || '%' when 'emp_mobile' then e.emp_mobile ilike '%' || $4 || '%' else true end)
      and (coalesce($7, '') = '' or e.active::int = cmz_int($7)) and cmz_adm_range(e.createdate::date, $5, $6)
      and (coalesce($9, '') = '' or e.totalroles ilike '%' || $9 || '%')
  )
  select f.rn, (f.e).emp_code::text, (f.e).emp_id, (f.e).emp_loginid::text, (f.e).emp_name::text, (f.e).emp_email::text, (f.e).emp_mobile::text, (f.e).emp_panno::text,
    case when coalesce((f.e).emp_image, '') <> '' then '..\EmployeeImage\' || (f.e).emp_image else '' end, case when (f.e).active then 'Active' else 'Deactive' end,
    (f.e).current_balance, (f.e).totalroles, (f.e).dashboard_role::text, (f.e).qrcodeisactive, f.cnt
  from f where cmz_adm_page($1, $2, f.rn) order by f.rn
$$;

-- empid 1 sees every role; others see their own roles and the ones they created.
create function usp_get_empidandroledetail(empid integer default 3)
returns table (id bigint, rid integer, rolename text, description text, "date" timestamp, updatedate timestamp, status integer, emp_loginid text, createdby text, modifiedby text)
language sql stable as $$
  select row_number() over (order by r.rid), r.rid, r.rolename::text, r.description, r.date, coalesce(r.updateddate, '1900-01-01'), r.status,
    coalesce((select string_agg(e.emp_loginid, ',' order by e.emp_id) from tbl_employee_master e where e.totalroles ilike '%' || r.rolename || '%' and ($1 = 1 or e.creadtedby_id = $1)), ''),
    coalesce((select c.emp_code from tbl_employee_master c where c.emp_id = r.createdby_employee limit 1), r.createdby_employee::text),
    coalesce((select c.emp_code from tbl_employee_master c where c.emp_id = r.updatedby_employee limit 1), r.updatedby_employee::text)
  from tbl_rolemaster r
  where $1 = 1 or r.createdby_employee = $1 or exists (select 1 from tbl_employee_master e where e.emp_id = $1 and r.rolename = any(string_to_array(e.totalroles, '^')))
$$;

create function usp_get_dashboardrollroledetail(empid integer default 4)
returns table (id bigint, dbrid integer, rolename text, description text, createddate timestamp, updatedate timestamp, status integer, emp_loginid text, createdby text, updatedby text)
language sql stable as $$
  select row_number() over (order by r.dbrid), r.dbrid, r.rolename::text, r.description::text, r.createddate, coalesce(r.updateddate, '1900-01-01'), r.status,
    coalesce((select string_agg(e.emp_loginid, ',' order by e.emp_id) from tbl_employee_master e where e.dashboard_role ilike '%' || r.rolename || '%' and ($1 = 1 or e.creadtedby_id = $1)), ''),
    coalesce((select c.emp_code from tbl_employee_master c where c.emp_id = r.createdby_employee limit 1), r.createdby_employee::text),
    coalesce((select c.emp_code from tbl_employee_master c where c.emp_id = r.updatedby_employee limit 1), r.updatedby_employee::text)
  from tbl_dashboardrole r
  where $1 = 1 or r.createdby_employee = $1 or exists (select 1 from tbl_employee_master e where e.emp_id = $1 and r.rolename = any(string_to_array(e.dashboard_role, '^')))
$$;

commit;
