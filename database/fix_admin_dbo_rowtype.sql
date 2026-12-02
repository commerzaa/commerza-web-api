-- compat_affiliate_dbo_views.sql adds dbo.member_master (a view over public.member_master) and the
-- API connects with search_path=dbo,public, so "from member_master m" now yields dbo.member_master rows.
-- The admin helpers below only took public.member_master, which broke every admin search
-- ("function cmz_adm_search(member_master, text, text) does not exist"). These overloads take the view's row type.
-- Apply: node scripts/apply-sql.js database/fix_admin_dbo_rowtype.sql

create or replace function public.cmz_adm_name(m dbo.member_master) returns text language sql immutable as $$
  select coalesce(m.fname, '') || ' ' || coalesce(m.mname, '') || ' ' || coalesce(m.lname, '')
$$;

create or replace function public.cmz_adm_search(m dbo.member_master, p_field text, p_value text) returns boolean language sql stable as $$
  select case when coalesce(p_field, '') = '' or coalesce(p_value, '') = '' then true else
    case lower(p_field)
      when 'username' then m.username when 'loginid' then m.loginid when 'membername' then public.cmz_adm_name(m)
      when 'mobileno' then m.mobile when 'mobile' then m.mobile when 'emailid' then m.emailid when 'cityname' then m.cityname
      when 'statename' then m.statename when 'panno' then m.panno when 'address' then m.address else p_value end
    ilike '%' || p_value || '%' end
$$;

-- usp_binarytree mode 3 (member details popup): `me` is a CTE row, an anonymous record, so cmz_adm_name(me) matched both
-- overloads ("function cmz_adm_name(record) is not unique"). Cast it to the row type it was read as.
CREATE OR REPLACE FUNCTION public.usp_binarytree(regno text DEFAULT '0'::text, username text DEFAULT ''::text, mode text DEFAULT '2'::text)
 RETURNS SETOF cmz_adm_binary_row
 LANGUAGE plpgsql
 STABLE
AS $function$
declare
  v_regno bigint := coalesce(cmz_int($1), 0);
  v_mode integer := coalesce(cmz_int($3), 2);
  v_login varchar;
  r cmz_adm_binary_row;
  n integer := 0;
begin
  if v_mode = 0 then
    for r.regno in select m.regno from member_master m where lower(m.username) = lower($2) loop return next r; end loop;
  elsif v_mode in (1, 2) then
    select m.loginid into v_login from member_master m where m.regno = v_regno;
    for r.regno, r.loginid, r.username, r.name, r.spusername, r.imagename, r.memstatus, r.active, r.total_lpv, r.total_rpv, r.leftid, r.rightid, r.side in
      select m.regno, m.loginid, m.username, m.fname, coalesce(s.username, ''), coalesce(m.imagename, ''), m.status, m.active, coalesce(p.tlbv, 0), coalesce(p.trbv, 0),
             coalesce(m.leftid, '0'), coalesce(m.rightid, '0'), m.side
      from member_master m join member_performance p on p.regno = m.regno left join member_master s on s.loginid = m.sponserid
      where (v_mode = 1 and m.regno = v_regno) or (v_mode = 2 and m.rootid = v_login and v_login <> '' and m.regno <> v_regno) order by m.side, m.regno
    loop
      n := n + 1;
      if v_mode = 2 and n = 1 and r.side = 2 and (select count(*) from member_master c join member_performance cp on cp.regno = c.regno where c.rootid = v_login and c.regno <> v_regno) = 1 then
        return next row(0, '', null, '', null, null, null, true, '/images/grey-user.png', 0, 0, null, 'VACANT', '', null, null, null, null, null, null, null, null, null, null, null, null,
                        true, null, null, null, null, '0', '0', 1)::cmz_adm_binary_row;
        n := n + 1;
      end if;
      return next r;
    end loop;
    if v_mode = 2 and n = 1 then
      return next row(0, '', null, '', null, null, null, true, '/images/grey-user.png', 0, 0, null, 'VACANT', '', null, null, null, null, null, null, null, null, null, null, null, null,
                      true, null, null, null, null, '0', '0', 2)::cmz_adm_binary_row;
    end if;
  elsif v_mode = 3 then
    return query
    with me as (select * from member_master m where lower(m.username) = lower($2) limit 1),
    d as (select b.leg, coalesce(x.active, false) act, x.regno from me, cmz_binary_downline(me.loginid) b join member_master x on x.loginid = b.loginid),
    cur as (select d.leg, sum(t.package_salesvolume_without_tax) v from d join tbl_tempdirectincomedistribution t on t.regno = d.regno where t.isactive::integer = 1 group by d.leg)
    select me.regno, me.loginid::text, coalesce(me.emailid, '')::text, cmz_adm_name(me::member_master), coalesce(s.loginid, '')::text,
      case when s.regno is null then '' else cmz_adm_name(s) end, p.ppv::numeric, me.active, me.imagename::text, coalesce(p.tlbv, 0)::numeric, coalesce(p.trbv, 0)::numeric,
      coalesce(p.paidbv, 0)::numeric, me.username::text, coalesce(s.username, '')::text, to_char(me.regdate, 'DD-MM-YYYY'), to_char(me.doc, 'DD-MM-YYYY'), p.pbv::numeric, p.dlbv::numeric,
      p.drbv::numeric, case me.gender when 1 then 'MALE' when 0 then 'FEMALE' end,
      (select count(*) from d where d.leg = 1 and not d.act), (select count(*) from d where d.leg = 2 and not d.act), (select count(*) from d where d.leg = 1 and d.act),
      (select count(*) from d where d.leg = 2 and d.act), (select count(*) from d where d.leg = 2), (select count(*) from d where d.leg = 1), me.status, p.paidbv::numeric, p.flushbv::numeric,
      coalesce((select v from cur where leg = 1), 0)::numeric, coalesce((select v from cur where leg = 2), 0)::numeric, me.leftid::text, me.rightid::text, me.side
    from me left join member_performance p on p.loginid = me.loginid left join member_master s on s.loginid = me.sponserid;
  end if;
end $function$

