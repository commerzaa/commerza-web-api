-- Member portal sign-in and passwords: PostgreSQL ports of the db_affiliate procedures they need.
--   usp_portallogin_m                     <- dbo.USP_PORTALLOGIN_M            (Login_Check in src/lib/DAL_RegistrationOrLogin.js)
--   usp_memberloginlog                    <- dbo.USP_MemberLOGINLOG           (login attempt log + failed-attempt count)
--   usp_pickadminuserrights_memberpanel   <- dbo.Usp_PickAdminUserRights_memberpanel (Member_User_Menu: the sidebar rights)
--   usp_getpassworddetails                <- dbo.USP_GETPASSWORDDETAILS        (forgot / reset / change password)
--   usp_contactpasswordchange             <- dbo.USP_CONTACTPASSWORDCHANGE     (reset / change password)
--   usp_senddynamicemailaction / usp_senddynamicsmsaction  (forgot-password message text only; see the PARTIAL PORT note)
-- Source: d:\old commerza\db\affilate.sql. Call convention: src/db/index.js procSql() => select * from fn("param" => $1, ...).
-- Safe to re-run (create or replace). Apply:  psql -h 127.0.0.1 -U postgres -d db_affiliate -f database/member_login_procs.sql
--
-- PORT-NOTE (passwords): legacy stored MEMBER_LOGIN.PASSWORD as ENCRYPTBYPASSPHRASE(username+loginid+regno, <Encryptword value>)
-- and compared DECRYPTBYPASSPHRASE(...) with the Encryptword value sent by the app. PostgreSQL has no equivalent of SQL Server's
-- passphrase encryption, so here member_login.password holds the Encryptword value as UTF-8 bytes (the format
-- database/seed_member_demo.sql writes). Rows copied as-is from SQL Server will not verify until their passwords are re-encrypted
-- into this format (decrypt them on SQL Server once and store convert_to(<Encryptword value>, 'UTF8')).
-- PORT-NOTE (date): DBO.FUN_GETCURRENTDATE() => now().

begin;

-- Reads member_login.password as text; null when the bytes are not valid UTF-8 (e.g. legacy passphrase-encrypted rows).
create or replace function cmz_member_password_text(p bytea)
returns text language plpgsql immutable as $$
begin
  return convert_from(p, 'UTF8');
exception when others then
  return null;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- The result has a USERNAME column and the input is also named username; PostgreSQL forbids that clash in RETURNS TABLE,
-- so the row shape is a composite type (column names are what Login_Check maps: Plid, Pmid, Smdid, LoginID, UserName, ...).
drop function if exists usp_portallogin_m(varchar, varchar, varchar);
drop type if exists cmz_member_login_row;
create type cmz_member_login_row as (plid bigint, pmid bigint, smdid bigint, loginid varchar, name text, username varchar,
                                     cid bigint, mobile varchar, emailid varchar, playerid varchar, loginas text);

create or replace function usp_portallogin_m(username varchar default '', password varchar default '', ipaddress varchar default '')
returns setof cmz_member_login_row
language plpgsql as $$
#variable_conflict use_column
declare
  v_user     varchar := usp_portallogin_m.username;
  v_plid     bigint  := 0;
  v_loginid  varchar := '';
  v_pass     text;
begin
  -- select @PLID = REGNO, @LOGINID = LOGINID from MEMBER_MASTER where (USERNAME = @USERNAME OR MOBILE = @USERNAME)
  select mm.regno, mm.loginid into v_plid, v_loginid
  from member_master mm
  where lower(mm.username) = lower(btrim(v_user)) or mm.mobile = btrim(v_user)
     or lower(mm.loginid) = lower(btrim(v_user))  -- COMMERZA: the CG affiliate ID also signs in
  order by mm.regno desc limit 1;            -- T-SQL kept the last row assigned
  if v_plid is null then v_plid := 0; end if;

  -- canonical USERNAME / LOGINID of that member (lets a mobile number sign in)
  select coalesce(mm.username, v_user), mm.loginid into v_user, v_loginid
  from member_master mm where mm.regno = v_plid;

  select cmz_member_password_text(ml.password) into v_pass from member_login ml where ml.regno = v_plid limit 1;

  if not exists (select 1 from member_master mm where mm.username = v_user) then return; end if;
  if not exists (select 1 from member_login ml where ml.regno = v_plid and v_pass = usp_portallogin_m.password) then return; end if;

  if exists (select 1 from member_master mm where mm.loginid = v_user and mm.status = true) then
    return query
      select mm.regno::bigint, 0::bigint, 0::bigint, mm.loginid,
             (coalesce(mm.fname, '') || ' ' || coalesce(mm.lname, ''))::text, coalesce(mm.username, mm.loginid), mm.cid::bigint,
             mm.mobile, mm.emailid, mm.username, 'MLMUSER'::text
      from member_master mm
      join member_performance mp on mp.loginid = mm.loginid
      where mm.loginid = v_user and v_pass = usp_portallogin_m.password and mm.status = true;
  elsif exists (select 1 from member_master mm where mm.username = v_user and v_pass = usp_portallogin_m.password and mm.status = true) then
    return query
      select mm.regno::bigint, 0::bigint, 0::bigint, mm.loginid,
             (coalesce(mm.fname, '') || ' ' || coalesce(mm.lname, ''))::text, coalesce(mm.username, mm.loginid), mm.cid::bigint,
             mm.mobile, mm.emailid, mm.username, 'MLMUSER'::text
      from member_master mm
      join member_performance mp on mp.loginid = mm.loginid and mp.regno = mm.regno
      where mm.username = v_user and v_pass = usp_portallogin_m.password and mm.status = true;
  else
    return;                                   -- inactive member: no row, the app reports a failed login
  end if;

  -- login history (legacy: close previous sessions, open a new one)
  update tbl_loginhistory set status = 0 where tbl_loginhistory.plid = v_plid;
  insert into tbl_loginhistory (plid, date, ipaddress, status) values (v_plid, now(), left(coalesce(usp_portallogin_m.ipaddress, ''), 50), 1);
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- OUT params @TOTALCOUNT / @ALLOGID are returned as result columns (read by MemberLOGINLOG in the member modules).
create or replace function usp_memberloginlog(username varchar default '', password varchar default '', ipaddress varchar default '',
                                              status varchar default '')
returns table (totalcount int, allogid bigint)
language plpgsql as $$
#variable_conflict use_column
declare
  v_plid  bigint := 0;
  v_email varchar;
  v_mob   varchar;
  v_total int := 0;
  v_id    bigint;
begin
  select mm.regno, mm.emailid, mm.mobile into v_plid, v_email, v_mob
  from member_master mm where mm.username = usp_memberloginlog.username
  order by mm.regno desc limit 1;
  v_plid := coalesce(v_plid, 0);

  -- PORT-NOTE: legacy wrote the attempted (encrypted) password into PASSWORDATTEMPT; it is not stored here.
  insert into memberloginlog (logindatetime, regno, passwordattempt, otp, email, mobile, ipaddress, issuccess, username)
  values (now(), v_plid::varchar, '', '', v_email, v_mob, usp_memberloginlog.ipaddress, usp_memberloginlog.status, usp_memberloginlog.username)
  returning memberloginlog.allogid into v_id;

  if usp_memberloginlog.status = 'Failed' then
    select count(l.regno)::int into v_total
    from memberloginlog l
    where l.issuccess = 'Failed' and l.regno = v_plid::varchar and l.logindatetime > now() - interval '24 hours';
    if v_total > 5 then
      insert into memberloginlog (logindatetime, regno, passwordattempt, otp, email, mobile, ipaddress, issuccess, username)
      values (now(), v_plid::varchar, '', '', v_email, v_mob, usp_memberloginlog.ipaddress, 'Blocked', usp_memberloginlog.username)
      returning memberloginlog.allogid into v_id;
    end if;
  end if;

  return query select v_total, v_id;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Menu rights for the member panel: roles of employee @EmpID (TOTALROLES, '^'-separated) -> active sub-menu rights.
create or replace function usp_pickadminuserrights_memberpanel(empid int default 1, plid bigint default 1)
returns table (rownumber bigint, mid int, mainmenutitle varchar, mainhref varchar, aiclass varchar, bclass varchar, displayorder int,
               sid int, submenutitle varchar, subhref varchar, siddisplayorder int, isedit int, isdelete int, active int, rid int)
language sql stable as $$
  with roles as (
    select distinct trim(v) as rolename
    from tbl_employee_master e, regexp_split_to_table(coalesce(e.totalroles, ''), '\^') as v
    where e.emp_id = usp_pickadminuserrights_memberpanel.empid and trim(v) <> ''
  ),
  rights as (                                   -- first role row per (mid, sid) wins; isedit is raised by any later role
    select rm.rid, sr.mid, sr.sid, sr.isedit, sr.isdelete, sr.id, rm.rolename
    from roles r2
    join tbl_rolemaster_memberpanel rm on rm.rolename = r2.rolename and rm.status = 1
    join tbl_submenurole_memberpanel sr on sr.rid = rm.rid and sr.active = 1 and sr.status = 1
  ),
  ranked as (
    select rights.*, row_number() over (partition by rights.mid, rights.sid order by rights.rolename, rights.id) as rn,
           max(coalesce(rights.isedit, 0)) over (partition by rights.mid, rights.sid) as maxedit
    from rights
  ),
  t as (
    select row_number() over (order by rolename, id) as rownumber, rid, mid, sid,
           case when coalesce(isedit, 0) = 0 then maxedit else isedit end as isedit, coalesce(isdelete, 0) as isdelete
    from ranked where rn = 1
  )
  select t.rownumber, t.mid, mm.title, mm.herf, mm.aiclass, mm.bclass, mm.displayorder,
         coalesce(t.sid, 0), coalesce(sm.title, ''), coalesce(sm.herf, ''), sm.displayorder,
         coalesce(t.isedit, 0)::int, coalesce(t.isdelete, 0)::int, 1, t.rid
  from t
  left join tbl_mainmenu_memberpanel mm on mm.mid = t.mid
  left join tbl_submenu_memberpanel sm on sm.sid = t.sid
  where mm.status = true and sm.status = true and mm.mid not in (17, 18)
  order by mm.displayorder asc, t.mid asc, sm.displayorder asc;
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Password read-back used by forgot/reset/change password (mode 1 = login password, mode 2 = transaction password).
-- Returns the stored Encryptword value (see the password PORT-NOTE at the top); '' when there is none.
create or replace function usp_getpassworddetails(mode int default 1, regno int default 16)
returns table (password text)
language sql stable as $$
  select coalesce(case when usp_getpassworddetails.mode = 2 then cmz_member_password_text(ml.tpassword)
                       else cmz_member_password_text(ml.password) end, '')
  from member_login ml
  where ml.regno = usp_getpassworddetails.regno
    and usp_getpassworddetails.mode in (1, 2);
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Login password change (mode 1). @INTRESULT OUT is returned as column intresult: 1 = updated, 2 = old password wrong.
-- PORT-NOTE: legacy also copied the new password to Db_Shopping.dbo.TBL_CUSTOMERLOGIN when TBL_E_COMARACE_SETTING.ACTIVE = 1.
--   PostgreSQL functions cannot write to another database; that sync is NOT done here and must be handled by the app
--   (or dblink) if the shopping site shares member passwords.
create or replace function usp_contactpasswordchange(plid bigint default 1, oldpass varchar default '', newpass varchar default '',
                                                     confpass varchar default '', mode int default 1)
returns table (intresult int)
language plpgsql as $$
#variable_conflict use_column
declare
  v_result int := 0;
begin
  if usp_contactpasswordchange.mode = 1 and usp_contactpasswordchange.plid > 0 then
    if exists (select 1 from member_login ml
               where ml.regno = usp_contactpasswordchange.plid
                 and cmz_member_password_text(ml.password) = usp_contactpasswordchange.oldpass) then
      update member_login set password = convert_to(usp_contactpasswordchange.newpass, 'UTF8')
      where member_login.regno = usp_contactpasswordchange.plid;
      v_result := 1;
    else
      v_result := 2;
    end if;
  end if;
  return query select v_result;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Message templating used by the forgot-password request (UtilityClass.FindingEmailContentWithUserIdPassword /
-- FindingSmsContentWithUserIdPassword). @Result OUT is returned as column result.
-- PARTIAL PORT: the legacy procedures are ~600-line switches over @Mode (one branch per message type). Only the
-- forgot-password branches are ported: email mode 4, SMS mode 8. Every other mode raises an error (exactly what callers
-- got before this file existed), so no message is ever sent with placeholders silently left unreplaced.
-- These two bodies use $fn$ quoting because the templates themselves contain $$ / $$$ / $$$$.
create or replace function usp_senddynamicemailaction(mode int default 54, username varchar default '', message text default '',
    emailid text default '', password text default '', sponsorusername varchar default '', plid int default 1, toplid int default 9,
    amount numeric default 0, ifsccode varchar default '', membername varchar default '', debitamount numeric default 0,
    creditamount numeric default 0, passwordtype varchar default '2')
returns table (result text)
language plpgsql as $fn$
#variable_conflict use_column
declare
  v_company text := '';
  v_url     text := '';
begin
  select coalesce(c.name, ''), coalesce(c.software_url, '') into v_company, v_url from tbl_companymaster c limit 1;
  v_company := coalesce(v_company, ''); v_url := coalesce(v_url, '');
  if usp_senddynamicemailaction.mode = 4 then           -- forgot password (template tbl_emailaction EID 12)
    return query select replace(replace(replace(coalesce(usp_senddynamicemailaction.message, ''),
                          '%%', coalesce(usp_senddynamicemailaction.username, '')),
                          '$$$$', '<a href=''' || v_url || '/Reset-Password/$$Encryt$$''>Reset Password</a>'),
                          '$$$', v_company);
    return;
  end if;
  raise exception 'usp_senddynamicemailaction: mode % is not ported to PostgreSQL yet (only mode 4)', usp_senddynamicemailaction.mode;
end $fn$;

create or replace function usp_senddynamicsmsaction(plid int default 1, toplid int default 10, mode int default 52,
    empname varchar default 'ROOT', message text default '', userid text default '', password text default '',
    sponsorusername varchar default '', membername varchar default '', debitamount numeric default 0,
    creditamount numeric default 0, passwordtype varchar default '2')
returns table (result text)
language plpgsql as $fn$
#variable_conflict use_column
declare
  v_company text := '';
  v_url     text := '';
begin
  select coalesce(c.name, ''), coalesce(c.software_url, '') into v_company, v_url from tbl_companymaster c limit 1;
  v_company := coalesce(v_company, ''); v_url := coalesce(v_url, '');
  if usp_senddynamicsmsaction.mode = 8 then             -- forgot password (template tbl_smsaction ID 15)
    return query select replace(replace(replace(replace(coalesce(usp_senddynamicsmsaction.message, ''),
                          '%%', coalesce(usp_senddynamicsmsaction.empname, '')),
                          '$$$$', v_url || '/Reset-Password/$$Encryt$$'),
                          '$$$', v_company),
                          '$%', coalesce(usp_senddynamicsmsaction.membername, ''));
    return;
  end if;
  raise exception 'usp_senddynamicsmsaction: mode % is not ported to PostgreSQL yet (only mode 8)', usp_senddynamicsmsaction.mode;
end $fn$;

commit;
