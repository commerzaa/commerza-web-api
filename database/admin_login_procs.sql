-- Admin panel sign-in: PostgreSQL ports of the db_affiliate procedures used by src/modules/admin/login.js.
--   usp_empipaddress_checked, usp_pickadminuserrights, usp_apicms_menu_rights, usp_saveadminloginhistory
-- Source: d:\old commerza\db\affilate.sql. Uses `create function` (not `or replace`): it fails, changing nothing, if one already exists.
-- Apply: node scripts/apply-sql.js database/admin_login_procs.sql

begin;

-- Returns RETOUTPUT: 'success', 'failed', or '' (mode 1 without a matching IP; the API rejects '' as well).
create function usp_empipaddress_checked(mode integer default 0, empid integer default 0, ipaddress varchar default '::1', logintime varchar default '')
returns text language plpgsql as $$
declare
  v_ip text;
begin
  if $1 = 1 then
    select e.whitelist_ip into v_ip from tbl_employee_master e where e.emp_id = $2;
    if v_ip = '' then return 'success'; end if;
    if $3 = any(string_to_array(v_ip, '^')) then return 'success'; end if;
    return '';
  elsif $1 = 2 then
    if exists (select 1 from tbl_blacklistwhitelist_ip b where b.ip_address = $3 and b.status = 1) then return 'failed'; end if;
    return 'success';
  elsif $1 = 3 and $2 > 0 then
    if exists (select 1 from tbl_employee_master e where e.emp_id = $2 and e.loginavaliable_allways = 1) then return 'success'; end if;
    -- PORT-NOTE: the original reads the hours of Emp_ID = 1 for every employee. Kept.
    if exists (select 1 from tbl_employee_master e where e.emp_id = 1 and e.loginavaliable_allways = 0
               and $4::time between e.loginavaliable_fromtime::time and e.loginavaliable_totime::time) then return 'success'; end if;
    return 'failed';
  end if;
  return '';
end $$;

-- PORT-NOTE: as in the original, isedit is raised by later roles but isdowanload stays that of the first role (T-SQL tested the wrong variable).
create function usp_pickadminuserrights(empid integer default 1)
returns table (rownumber bigint, mcid integer, mid integer, catgoryname text, mainmenutitle text, mainhref text, aiclass text, bclass text,
               displayorder integer, sid integer, submenutitle text, subhref text, siddisplayorder integer, isedit integer, isdowanload integer,
               isexcelvisible integer, active integer, rid integer, mainactualtitle text, subactualtitle text)
language sql stable as $$
  with r as (
    select sr.mid, sr.sid, sr.isedit, sr.isdowanload, sr.rid, sr.id, rm.rolename
    from tbl_employee_master e
    cross join lateral (select distinct x from unnest(string_to_array(e.totalroles, '^')) x) n
    join tbl_rolemaster rm on rm.rolename = n.x and rm.status = 1
    join tbl_submenurole sr on sr.rid = rm.rid and sr.active = 1 and sr.status = 1
    where e.emp_id = $1
  ), t as (
    select r.mid, r.sid, max(coalesce(r.isedit, 0))::integer isedit, (array_agg(r.isdowanload order by r.rolename, r.id))[1] isdowanload,
           (array_agg(r.rid order by r.rolename, r.id))[1] rid, row_number() over (order by min(r.rolename), min(r.id)) rn
    from r group by r.mid, r.sid
  )
  select t.rn, coalesce(mc.mcid, -1), t.mid, coalesce(mc.catgoryname, '')::text, mm.title::text, mm.herf::text, mm.aiclass::text, mm.bclass::text,
         mm.displayorder, coalesce(t.sid, 0), coalesce(sm.title, '')::text, coalesce(sm.herf, '')::text, sm.displayorder, t.isedit,
         coalesce(t.isdowanload, 0)::integer, sm.isexcelvisible, 1, t.rid, mm.actualtitle::text, sm.actualtitle::text
  from t
  join tbl_mainmenu mm on mm.mid = t.mid and mm.status = true
  join tbl_submenu sm on sm.sid = t.sid and sm.status = true
  left join tbl_menucategory mc on mc.mcid = mm.mcid
  order by mm.displayorder, coalesce(mc.mcid, -1), t.mid, sm.displayorder
$$;

create function usp_apicms_menu_rights(empid integer default 1)
returns table (rownumber bigint, mid integer, mainmenutitle text, mainhref text, aiclass text, bclass text, displayorder integer, sid integer,
               submenutitle text, subhref text, siddisplayorder integer, isedit integer, isdelete integer, active integer, rid integer,
               mainactualtitle text, subactualtitle text)
language sql stable as $$
  with r as (
    select sr.mid, sr.sid, sr.isedit, sr.isdelete, sr.rid, sr.id, rm.rolename
    from tbl_employee_master e
    cross join lateral (select distinct x from unnest(string_to_array(e.totalroles, '^')) x) n
    join tbl_rolemaster rm on rm.rolename = n.x and rm.status = 1
    join tbl_submenurole_apicms sr on sr.rid = rm.rid and sr.active = 1 and sr.status = 1
    where e.emp_id = $1
  ), t as (
    select r.mid, r.sid, max(coalesce(r.isedit, 0))::integer isedit, (array_agg(r.isdelete order by r.rolename, r.id))[1] isdelete,
           (array_agg(r.rid order by r.rolename, r.id))[1] rid, row_number() over (order by min(r.rolename), min(r.id)) rn
    from r group by r.mid, r.sid
  )
  select t.rn, t.mid, mm.title::text, mm.herf::text, mm.aiclass::text, mm.bclass::text, mm.displayorder, coalesce(t.sid, 0),
         coalesce(sm.title, '')::text, coalesce(sm.herf, '')::text, sm.displayorder, t.isedit, coalesce(t.isdelete, 0)::integer, 1, t.rid,
         mm.actualtitle::text, sm.actualtitle::text
  from t
  join tbl_mainmenu_apicms mm on mm.mid = t.mid and mm.status::int = 1
  join tbl_submenu_apicms sm on sm.sid = t.sid and sm.status::int = 1
  order by mm.displayorder, sm.displayorder
$$;

create function usp_saveadminloginhistory(loginid varchar default '', password varchar default '', verificationcode varchar default '',
  employeeemail varchar default '', employeemobile varchar default '', ipaddress varchar default '', status varchar default '')
returns void language sql as $$
  -- PORT-NOTE: the original's leading `select * from adminloginlog` returned the whole log to a caller that ignores it; dropped.
  insert into adminloginlog (logindatetime, empid, passwordattempt, otp, email, mobile, ipaddress, issuccess, loginoutdatetime)
  values (now()::timestamp, $1, $2, $3, $4, $5, $6, $7, '')
$$;

commit;
