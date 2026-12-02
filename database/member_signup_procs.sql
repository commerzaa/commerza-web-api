-- Member sign-up / sponsor lookup: PostgreSQL port of dbo.USP_SCALERDATA (d:\old commerza\db\affilate.sql).
-- Callers (all named-notation via src/db/index.js procSql => select * from usp_scalerdata("mode" => $1, ...)):
--   mode 3  sponsor lookup        member/common.js validatePlacementAndWithSponsor, member/visitor-signup.js SignUpNow,
--                                 member/add-new-community.js, visitor-sign-in.js
--   mode 4  new member + sponsor  lib/(member/)DAL_RegistrationOrLogin.js (welcome email after registration)
--   mode 5  side-select switch    member/referral-dash-board.js, refferal-dashboard.js
--   mode 6  KYC types             member/referral-dash-board.js
-- Modes 1, 2 and 7 have no callers in commerza-web-api and are not ported.
--
-- PORT-NOTE (shape): T-SQL returned a different result set per mode. A PostgreSQL function has one row type, so this returns
-- the union of all modes' columns; each mode fills its own and leaves the rest null. Callers read columns by name, except
-- mode 5 which reads the first column, so showactive is first.
-- PORT-NOTE (password, mode 4): see member_login_procs.sql. member_login.password holds the Encryptword value as UTF-8 bytes;
-- cmz_member_password_text() (defined there) reads it. Apply member_login_procs.sql first.
--
-- Safe to re-run. Apply:  psql -h 127.0.0.1 -U postgres -d db_affiliate -f database/member_signup_procs.sql

begin;

drop function if exists usp_scalerdata(integer, varchar, integer);

create or replace function usp_scalerdata(mode integer default 7, identity varchar default 'dummy', uniqueid integer default 9)
returns table (
  showactive integer,
  emailid varchar, fname varchar, lname varchar, kitprice numeric, regno bigint,
  username varchar, mobile varchar, password text,
  sponsorusername varchar, sponsorfname varchar, sponsoremail varchar, sponsormobile varchar,
  ktid bigint, status boolean
)
language plpgsql as $$
#variable_conflict use_column
declare
  v_mode     integer := usp_scalerdata.mode;
  v_identity varchar := usp_scalerdata.identity;
  v_regno    integer := usp_scalerdata.uniqueid;
begin
  if v_mode = 3 then
    -- active member by username or affiliate ID (CG...), case-insensitive (MEMBER_PERFORMANCE join kept: the member must be fully created)
    return query
      select null::integer, mm.emailid::varchar, mm.fname::varchar, mm.lname::varchar, coalesce(mm.kitprice, 0)::numeric, mm.regno::bigint,
             null::varchar, null::varchar, null::text, null::varchar, null::varchar, null::varchar, null::varchar, null::bigint, null::boolean
      from member_master mm
      inner join member_performance mp on mp.regno = mm.regno
      where (lower(mm.username) = lower(btrim(v_identity)) or lower(mm.loginid) = lower(btrim(v_identity))) and mm.status = true
      order by mm.regno
      limit 1;

  elsif v_mode = 4 then
    return query
      select null::integer, mm.emailid::varchar, mm.fname::varchar, mm.lname::varchar, null::numeric, null::bigint,
             mm.username::varchar, mm.mobile::varchar,
             (select cmz_member_password_text(ml.password) from member_login ml where ml.regno = v_regno limit 1),
             mm1.username::varchar, mm1.fname::varchar, mm1.emailid::varchar, mm1.mobile::varchar, null::bigint, null::boolean
      from member_master mm
      inner join member_master mm1 on mm.sponserid = mm1.loginid
      where mm.regno = v_regno;

  elsif v_mode = 5 then
    return query
      select t.showactive::integer, null::varchar, null::varchar, null::varchar, null::numeric, null::bigint,
             null::varchar, null::varchar, null::text, null::varchar, null::varchar, null::varchar, null::varchar, null::bigint, null::boolean
      from tbl_detailspagemasterforregistration t
      where t.tdpmfrid = 3;

  elsif v_mode = 6 then
    return query
      select null::integer, null::varchar, null::varchar, null::varchar, null::numeric, null::bigint,
             null::varchar, null::varchar, null::text, null::varchar, null::varchar, null::varchar, null::varchar,
             coalesce(k.ktid, 0)::bigint, k.status::boolean
      from tbl_kyctype k;
  end if;
end $$;

-- =====================================================================================================================
-- Registration: usp_membermaster and the placement chain it runs.
--   usp_membermaster                              <- dbo.USP_MEMBERMASTER
--   usp_acceptreferralprogram                     <- dbo.USP_ACCEPTREFERRALPROGRAM
--   usp_binarymember / usp_singleleg / usp_matrixmember / usp_multi_board_matrix  <- the dbo procs of the same names
--   fun_all_downline_memberlist_forcematrix_board <- dbo.FUN_ALL_DOWNLINE_MEMBERLIST_FORCEMATRIX_BOARD
-- Only usp_membermaster is called by the app (lib/DAL_RegistrationOrLogin.js, lib/member/DAL_RegistrationOrLogin.js), with
-- the legacy parameter names, and it returns one row (result, returnregno) for the two T-SQL OUTPUT parameters.
--
-- PORT-NOTE (transactions): a PL/pgSQL function runs inside the caller's transaction. T-SQL BEGIN TRAN / ROLLBACK became
-- BEGIN ... EXCEPTION blocks (each block is a savepoint: an error undoes that block's writes). The placement procs kept
-- their own TRY/CATCH in T-SQL (a failure there was logged to TBL_JOINGCALLLOG, not raised), and still do here.
-- PORT-NOTE (bit columns): flag columns may be boolean or integer depending on how the table was migrated, so flags are
-- read as coalesce(col::int, 0) and written as the untyped literal '0' / '1' (PostgreSQL casts it to the column type).
-- PORT-NOTE (password): member_login.password / tpassword store the Encryptword value as UTF-8 bytes, the format
-- usp_portallogin_m and usp_scalerdata(4) read (see member_login_procs.sql). T-SQL used ENCRYPTBYPASSPHRASE.
-- PORT-NOTE (columns): member_master.CTID is ctid_col here (ctid is a PostgreSQL system column). JOININGTYPE, KYCMODE and
-- MASTERREGNO are written only when those columns exist (the seed's copy of member_master does not have them).
-- PORT-NOTE (NOT PORTED): the e-commerce mirror (TBL_E_COMARACE_SETTING active => CHECKREGISTRATION insert and
-- [db_shopping].USP_VISITOR_CHECKOUT_SIGNUP_TEMP_MEMBER / USP_UPDATEVISITOR_MEMBER_RESELLER). It is a cross-database call,
-- which PostgreSQL cannot make without dblink; T-SQL already ignored its failures. A notice is raised when the setting is on.
-- PORT-NOTE (logging): TBL_REGISTRATIONLOG and TBL_JOINGCALLLOG writes are best-effort (skipped with a warning if the
-- table is missing or its shape differs) so an audit table cannot block a sign-up. SP_ERRORLOG calls are dropped.
-- =====================================================================================================================

-- TBL_JOINGCALLLOG "<prefix>CALLSTROUTPUT / CALLSTATUS / CALLDATETIME" columns, one set per placement proc.
create or replace function cmz_joingcalllog(p_regno bigint, p_prefix text, p_output text)
returns void language plpgsql as $$
begin
  if to_regclass('tbl_joingcalllog') is null then return; end if;
  if not exists (select 1 from tbl_joingcalllog j where j.regno = p_regno) then
    insert into tbl_joingcalllog (regno) values (p_regno);
  end if;
  execute format('update tbl_joingcalllog set %I = $1, %I = ''1'', %I = now() where regno = $2',
                 p_prefix || 'callstroutput', p_prefix || 'callstatus', p_prefix || 'calldatetime')
    using p_output, p_regno;
exception when others then
  raise warning 'cmz_joingcalllog(%, %): %', p_regno, p_prefix, sqlerrm;
end $$;

-- One integer setting of the active TBL_ACTIVE_MATRIXSETING row (0 when the table or row is missing).
create or replace function cmz_matrix_setting(p_column text)
returns integer language plpgsql as $$
declare v integer;
begin
  if to_regclass('tbl_active_matrixseting') is null then return 0; end if;
  execute format('select coalesce(%I::int, 0) from tbl_active_matrixseting where coalesce(isactive::int, 0) = 1 limit 1', p_column) into v;
  return coalesce(v, 0);
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
create or replace function fun_all_downline_memberlist_forcematrix_board(p_parentid varchar)
returns table (loginid varchar, regno bigint, sponserid varchar, rootid varchar, emplevel integer)
language plpgsql as $$
begin
  return query
  with recursive employeelist as (
    select boss.loginid::varchar as loginid, boss.plid::bigint as regno, boss.rootid::varchar as rootid, 1 as emplevel
    from tbl_multi_board_matrix_memberstatus boss
    where boss.rootid = p_parentid and coalesce(boss.rootid, '0') <> '0' and boss.rootid <> ''
      and coalesce(boss.matrixfull::int, 0) = 0
    union all
    select emp.loginid::varchar, emp.plid::bigint, emp.rootid::varchar, el.emplevel + 1
    from tbl_multi_board_matrix_memberstatus emp
    inner join employeelist el on emp.rootid = el.loginid
    where coalesce(emp.rootid, '0') <> '0' and emp.rootid <> '' and emp.rootid <> emp.loginid
      and coalesce(emp.matrixfull::int, 0) = 0
  )
  select el.loginid, el.regno, mm.sponserid::varchar, el.rootid, el.emplevel
  from employeelist el
  join tbl_multi_board_matrix_memberstatus mm on mm.loginid = el.loginid
  join member_performance mp on mp.loginid = el.loginid
  where coalesce(mm.matrixfull::int, 0) = 0
  order by el.loginid;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Binary tree placement under the sponsor (INTROREGNO), on the member's chosen SIDE (1 left, 2 right; 0/3 = auto).
create or replace function usp_binarymember(p_plid bigint)
returns varchar language plpgsql as $$
declare
  v_out        varchar := 'success';
  v_loginid    varchar;
  v_mainrootid varchar := '0';
  v_side       integer;
  v_intro      bigint;
  v_mrootid    varchar;
  v_dss        integer;
  v_lastside   integer;
  v_parentid   varchar;
  v_id         varchar;
  v_left       varchar;
  v_right      varchar;
  v_queue      varchar[];
  v_pos        integer := 1;
begin
  begin
    if cmz_matrix_setting('binarystatus') = 0 then
      v_out := 'Binary not active in system.';
      perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
      return v_out;
    end if;
    v_side := cmz_matrix_setting('binarydefaultside');

    select mm.loginid into v_loginid from member_master mm where mm.regno = p_plid;
    if v_loginid is null then
      v_out := 'Member Does Not Exists';
      perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
      return v_out;
    end if;

    select coalesce(mm.introregno, 0), coalesce(mm.rootid, '') into v_intro, v_mrootid from member_master mm where mm.regno = p_plid;

    if v_mrootid = '' then
      if v_intro > 0 then
        select coalesce(mm.side, 0) into v_side from member_master mm where mm.regno = p_plid;
        select mm.loginid into v_mainrootid from member_master mm where mm.regno = v_intro;
        if v_side = 0 then
          select coalesce(mm.defaultsponserside, 3), coalesce(mm.lastside, 2) into v_dss, v_lastside from member_master mm where mm.regno = v_intro;
          if v_dss = 3 then
            if v_lastside = 1 then
              v_side := 2;
              update member_master set lastside = 2 where regno = v_intro;
            elsif v_lastside = 2 then
              v_side := 1;
              update member_master set lastside = 1 where regno = v_intro;
            end if;
          elsif v_dss = 1 then v_side := 1;
          elsif v_dss = 2 then v_side := 2;
          end if;
        else
          select coalesce(mm.lastside, 2) into v_lastside from member_master mm where mm.regno = v_intro;
          if v_side = 3 then
            if v_lastside = 1 then v_side := 2; elsif v_lastside = 2 then v_side := 1; end if;
            update member_master set lastside = v_side where regno = v_intro;
          end if;
        end if;
      else
        v_out := 'Intro plid is 0';
        perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
        return v_out;
      end if;

      if coalesce(v_mainrootid, '0') = '0' then
        v_out := 'Main Rootid is 0';
        perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
        return v_out;
      end if;

      if v_side in (1, 2) then
        -- walk the outer leg (always-left or always-right) down to its last member
        v_parentid := '0';
        if v_side = 1 then
          with recursive employeelist as (
            select boss.loginid::varchar as loginid, boss.leftid::varchar as nextid from member_master boss where boss.loginid = v_mainrootid
            union all
            select emp.loginid::varchar, emp.leftid::varchar from member_master emp
            inner join employeelist el on emp.loginid = el.nextid where emp.rootid is not null
          )
          select el.loginid into v_parentid from employeelist el where coalesce(nullif(el.nextid, ''), '0') = '0' limit 1;
          if coalesce(v_parentid, '0') <> '0' then
            update member_master set rootid = v_parentid where loginid = v_loginid;
            update member_master set leftid = v_loginid where loginid = v_parentid;
          end if;
        else
          with recursive employeelist as (
            select boss.loginid::varchar as loginid, boss.rightid::varchar as nextid from member_master boss where boss.loginid = v_mainrootid
            union all
            select emp.loginid::varchar, emp.rightid::varchar from member_master emp
            inner join employeelist el on emp.loginid = el.nextid where emp.rootid is not null
          )
          select el.loginid into v_parentid from employeelist el where coalesce(nullif(el.nextid, ''), '0') = '0' limit 1;
          if coalesce(v_parentid, '0') <> '0' then
            update member_master set rootid = v_parentid where loginid = v_loginid;
            update member_master set rightid = v_loginid where loginid = v_parentid;
          end if;
        end if;
      else
        -- no side: first free slot, breadth first from the sponsor
        select coalesce(nullif(mm.leftid, ''), '0'), coalesce(nullif(mm.rightid, ''), '0') into v_left, v_right
        from member_master mm where mm.loginid = v_mainrootid;
        if v_left = '0' then
          update member_master set rootid = v_mainrootid where loginid = v_loginid;
          update member_master set leftid = v_loginid where loginid = v_mainrootid;
        elsif v_right = '0' then
          update member_master set rootid = v_mainrootid where loginid = v_loginid;
          update member_master set rightid = v_loginid where loginid = v_mainrootid;
        else
          v_queue := array[v_left, v_right];
          loop
            exit when v_pos > coalesce(array_length(v_queue, 1), 0);
            v_id := v_queue[v_pos];
            v_pos := v_pos + 1;
            select coalesce(nullif(mm.leftid, ''), '0'), coalesce(nullif(mm.rightid, ''), '0') into v_left, v_right
            from member_master mm where mm.loginid = v_id;
            if v_left = '0' then
              update member_master set rootid = v_id where loginid = v_loginid;
              update member_master set leftid = v_loginid where loginid = v_id;
              exit;
            elsif v_right = '0' then
              update member_master set rootid = v_id where loginid = v_loginid;
              update member_master set rightid = v_loginid where loginid = v_id;
              exit;
            else
              v_queue := v_queue || array[v_left, v_right];
            end if;
          end loop;
        end if;
      end if;
    else
      -- placement given explicitly (PARENTID): link under that root on the member's side
      if exists (select 1 from member_master mm where mm.regno = p_plid and mm.side = 1) then
        update member_master set leftid = v_loginid where loginid = v_mrootid;
      end if;
      if exists (select 1 from member_master mm where mm.regno = p_plid and mm.side = 2) then
        update member_master set rightid = v_loginid where loginid = v_mrootid;
      end if;
    end if;

    if to_regclass('tbl_member_pre_details') is not null
       and exists (select 1 from tbl_member_pre_details d where d.loginid = v_loginid) then
      update tbl_member_pre_details set side = v_side,
        rootid = (case when v_side in (1, 2) then v_parentid else v_id end)
      where loginid = v_loginid;
    end if;

    v_out := 'success';
    perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
    return v_out;
  exception when others then
    raise warning 'usp_binarymember(%): %', p_plid, sqlerrm;
    v_out := 'Catch block executed.';
    perform cmz_joingcalllog(p_plid, 'binarymember', v_out);
    return v_out;
  end;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
create or replace function usp_singleleg(p_regno bigint)
returns varchar language plpgsql as $$
declare
  v_out        varchar := 'success';
  v_lastregno  bigint;
  v_lastlogin  varchar;
  v_sponserid  varchar;
  v_loginid    varchar;
begin
  begin
    if cmz_matrix_setting('singlelegstatus') = 1 and cmz_matrix_setting('issinglelegwidthfix') = 1 and cmz_matrix_setting('singlelegwidth') = 1 then
      select coalesce(max(mm.regno), 0) into v_lastregno from member_master mm where mm.regno < p_regno;
      select mm.loginid into v_lastlogin from member_master mm where mm.regno = v_lastregno;
      select mm.sponserid, mm.loginid into v_sponserid, v_loginid from member_master mm where mm.regno = p_regno;
      insert into tbl_singlelegmemberstatus (plid, loginid, rootid, allchildid, noofchild, sponserid)
      values (p_regno, v_loginid, coalesce(v_lastlogin, ''), '', 0, v_sponserid);
      update tbl_singlelegmemberstatus set allchildid = v_loginid, noofchild = coalesce(noofchild, 0) + 1 where loginid = v_lastlogin;
      perform cmz_joingcalllog(p_regno, 'singleleg', 'success');
    end if;
    return v_out;
  exception when others then
    raise warning 'usp_singleleg(%): %', p_regno, sqlerrm;
    perform cmz_joingcalllog(p_regno, 'singleleg', 'error');
    return 'error';
  end;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
create or replace function usp_matrixmember(p_regno bigint)
returns varchar language plpgsql as $$
declare
  v_sponserid varchar;
  v_loginid   varchar;
begin
  begin
    if cmz_matrix_setting('matrixstatus') = 1 then
      select mm.sponserid, mm.loginid into v_sponserid, v_loginid from member_master mm where mm.regno = p_regno;
      insert into tbl_matrixmemberstatus (plid, loginid, rootid, allchildid, noofchild, sponserid)
      values (p_regno, v_loginid, v_sponserid, '', 0, v_sponserid);
      update tbl_matrixmemberstatus set
        allchildid = (case when coalesce(allchildid, '') = '' then v_loginid else allchildid || ',' || v_loginid end),
        noofchild = coalesce(noofchild, 0) + 1
      where loginid = v_sponserid;
      perform cmz_joingcalllog(p_regno, 'matrixmember', 'success');
    end if;
    return 'success';
  exception when others then
    raise warning 'usp_matrixmember(%): %', p_regno, sqlerrm;
    perform cmz_joingcalllog(p_regno, 'matrixmember', 'error');
    return 'error';
  end;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
create or replace function usp_multi_board_matrix(p_regno bigint)
returns varchar language plpgsql as $$
declare
  v_sponser  varchar;
  v_status   integer;
  v_width    integer;
  v_newlogin varchar;
  v_current  varchar;
  v_auto     varchar;
begin
  begin
    select mm.sponserid into v_sponser from member_master mm where mm.regno = p_regno;
    v_status := cmz_matrix_setting('multiboardstatus');
    v_width  := cmz_matrix_setting('multiboardwidth');

    if v_status = 0 then
      perform cmz_joingcalllog(p_regno, 'multi_board_matrix', 'Board plan not active in system.');
      return 'Board plan not active in system.';
    end if;

    if v_status = 1 and v_width > 0 then
      select mm.loginid into v_newlogin from member_master mm where mm.regno = p_regno;
      v_newlogin := coalesce(v_newlogin, '');

      if exists (select 1 from tbl_multi_board_matrix_memberstatus s where coalesce(s.matrixfull::int, 0) = 0 and s.loginid = v_sponser) then
        v_current := v_sponser;
      else
        -- open boards in the sponsor's downline, shallowest level only
        drop table if exists pg_temp.cmz_mb_temp;
        create temp table cmz_mb_temp on commit drop as
          select * from fun_all_downline_memberlist_forcematrix_board(v_sponser);
        delete from cmz_mb_temp t where t.emplevel <> (select min(t2.emplevel) from cmz_mb_temp t2);

        select s.loginid into v_auto from tbl_multi_board_matrix_memberstatus s
        where s.loginid in (select t.loginid from cmz_mb_temp t)
        order by s.noofchild asc, s.plid asc limit 1;

        if not exists (select 1 from tbl_multi_board_matrix_memberstatus s
                       where s.sponserid = v_sponser and coalesce(s.matrixfull::int, 0) = 0
                         and s.rootid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto)) then
          select t.rootid into v_current from cmz_mb_temp t order by t.regno asc limit 1;
        elsif exists (select 1 from tbl_multi_board_matrix_memberstatus s
                      where s.loginid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto)
                        and s.loginid not in (select s2.rootid from tbl_multi_board_matrix_memberstatus s2
                                              where s2.rootid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto))
                        and s.loginid <> v_sponser) then
          select s.loginid into v_current from tbl_multi_board_matrix_memberstatus s
          where s.loginid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto)
            and s.loginid not in (select s2.rootid from tbl_multi_board_matrix_memberstatus s2
                                  where s2.rootid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto))
            and s.loginid <> v_sponser
          group by s.loginid, s.plid order by s.plid asc limit 1;
        else
          select s.rootid into v_current from tbl_multi_board_matrix_memberstatus s
          where s.rootid in (select t.loginid from cmz_mb_temp t where t.loginid = v_auto)
          group by s.rootid having count(s.rootid) < v_width
          order by count(s.rootid) asc, min(s.plid) asc limit 1;
        end if;
      end if;
      v_current := coalesce(v_current, '');

      update tbl_multi_board_matrix_memberstatus set
        allchildid = coalesce(allchildid, '') || (case when coalesce(allchildid, '') = '' then v_newlogin else ',' || v_newlogin end),
        noofchild = coalesce(noofchild, 0) + (case when v_newlogin = '' then 0 else 1 end)
      where loginid = v_current;

      insert into tbl_multi_board_matrix_memberstatus (plid, loginid, rootid, allchildid, noofchild, sponserid)
      values (p_regno, v_newlogin, v_current, '', 0, v_sponser);

      update tbl_multi_board_matrix_memberstatus set matrixfull = '1'
      where coalesce(matrixfull::int, 0) = 0
        and loginid in (select s.loginid from tbl_multi_board_matrix_memberstatus s where coalesce(s.noofchild, 0) >= v_width);
    end if;

    perform cmz_joingcalllog(p_regno, 'multi_board_matrix', 'success');
    return 'success';
  exception when others then
    raise warning 'usp_multi_board_matrix(%): %', p_regno, sqlerrm;
    perform cmz_joingcalllog(p_regno, 'multi_board_matrix', 'error');
    return 'error';
  end;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
create or replace function usp_acceptreferralprogram(p_sponser varchar, p_regno bigint, p_masterregno integer default 0)
returns varchar language plpgsql as $$
begin
  if coalesce(p_sponser, '') <> '' and not exists (select 1 from member_master mm where mm.username = p_sponser) then
    return 'Invalid Referral code !';
  end if;
  perform usp_binarymember(p_regno);
  perform usp_singleleg(p_regno);
  perform usp_matrixmember(p_regno);
  perform usp_multi_board_matrix(p_regno);
  return 'Success';
end $$;

-- ---------------------------------------------------------------------------------------------------------------------
drop function if exists usp_membermaster(varchar, varchar, integer, varchar, varchar, varchar, varchar, varchar, integer, integer,
  integer, varchar, varchar, integer, integer, varchar, varchar, integer, varchar, varchar, varchar, varchar, varchar, integer,
  varchar, integer, integer);

create or replace function usp_membermaster(
  sponsor varchar default '', username varchar default '', side integer default 0,
  fname varchar default '', lname varchar default '', email varchar default '', mobile varchar default '', password varchar default '',
  cid integer default 96, sid integer default 0, ctid integer default 0, statename varchar default '', cityname varchar default '',
  forrederral integer default 1, gender integer default 1, dob varchar default '', parentid varchar default '', noofjoin integer default 1,
  address varchar default '', pincode varchar default '', panno varchar default '', epinnumber varchar default '', ipaddress varchar default '',
  title integer default 0, maritalstaus varchar default '', masterregno integer default 0, type integer default 0
)
returns table (result varchar, returnregno integer)
language plpgsql as $$
#variable_conflict use_column
declare
  v_sponsor   varchar := coalesce(usp_membermaster.sponsor, '');
  v_username  varchar := coalesce(usp_membermaster.username, '');
  v_side      integer := coalesce(usp_membermaster.side, 0);
  v_fname     varchar := coalesce(usp_membermaster.fname, '');
  v_lname     varchar := coalesce(usp_membermaster.lname, '');
  v_email     varchar := coalesce(usp_membermaster.email, '');
  v_mobile    varchar := coalesce(usp_membermaster.mobile, '');
  v_password  varchar := coalesce(usp_membermaster.password, '');
  v_cid       integer := coalesce(usp_membermaster.cid, 96);
  v_sid       integer := coalesce(usp_membermaster.sid, 0);
  v_ctid      integer := coalesce(usp_membermaster.ctid, 0);
  v_statename varchar := coalesce(usp_membermaster.statename, '');
  v_cityname  varchar := coalesce(usp_membermaster.cityname, '');
  v_forref    integer := coalesce(usp_membermaster.forrederral, 1);
  v_gender    integer := coalesce(usp_membermaster.gender, 1);
  v_dobtext   varchar := coalesce(usp_membermaster.dob, '');
  v_parentid  varchar := coalesce(usp_membermaster.parentid, '');
  v_noofjoin  integer := coalesce(usp_membermaster.noofjoin, 1);
  v_address   varchar := coalesce(usp_membermaster.address, '');
  v_pincode   varchar := coalesce(usp_membermaster.pincode, '');
  v_panno     varchar := coalesce(usp_membermaster.panno, '');
  v_epin      varchar := coalesce(usp_membermaster.epinnumber, '');
  v_ip        varchar := coalesce(usp_membermaster.ipaddress, '');
  v_title     integer := coalesce(usp_membermaster.title, 0);
  v_marital   varchar := coalesce(usp_membermaster.maritalstaus, '');
  v_masterreg integer := coalesce(usp_membermaster.masterregno, 0);
  v_type      integer := coalesce(usp_membermaster.type, 0);

  v_result    varchar := '';
  v_regno     integer := 0;
  v_loginid   varchar := '';
  v_dob       date;
  v_ismobver  integer := 0;
  v_isemailver integer := 0;
  v_introregno bigint := 0;
  v_payid     integer;
  v_maxsize   integer := 0;
  v_prefix    varchar := '';
  v_userid    varchar;
  v_mobcount  integer := 0; v_totmob integer := 0;
  v_emailcount integer := 0; v_totemail integer := 0;
  v_pancount  integer := 0; v_totpan integer := 0;
  v_mobedit   integer := 0; v_emailedit integer := 0;
  v_col       text;
  v_kyccols   text;
  v_kycvals   text;
begin
  select coalesce(t.showactive::int, 0) into v_ismobver from tbl_detailspagemasterforregistration t where t.tdpmfrid = 22;
  select coalesce(t.showactive::int, 0) into v_isemailver from tbl_detailspagemasterforregistration t where t.tdpmfrid = 34;
  v_ismobver := coalesce(v_ismobver, 0);
  v_isemailver := coalesce(v_isemailver, 0);
  if v_ismobver = 1 and v_mobile = '' then v_ismobver := 0; end if;
  if v_isemailver = 1 and v_email = '' then v_isemailver := 0; end if;

  -- attempt log (best-effort)
  begin
    insert into tbl_registrationlog (sponser, side, fname, lname, email, mobile, password, cid, sid, ctid, statename,
      cityname, forrederral, gender, dob, parentid, noofjoin, address, pincode, panno, epinnumber, ipaddress, username, "date")
    values (v_sponsor, v_side, v_fname, v_lname, v_email, v_mobile, v_password, v_cid, v_sid, v_ctid, v_statename,
      v_cityname, v_forref, v_gender, v_dobtext, v_parentid, v_noofjoin, v_address, v_pincode, v_panno, v_epin, v_ip, v_username, now());
  exception when others then
    raise warning 'usp_membermaster: tbl_registrationlog not written: %', sqlerrm;
  end;

  if v_dobtext <> '' then v_dob := to_date(v_dobtext, 'DD-MM-YYYY'); end if;

  -- COMMERZA RULE: the affiliate ID (member_master.loginid) is always 'CG' || regno and is generated below, inside the
  -- table lock, once regno is known. (Legacy generated a random 8-digit number.) A chosen username may not look like an
  -- affiliate ID, and must be unique against both usernames and affiliate IDs.
  v_username := btrim(v_username);
  if v_username <> '' then
    if v_username ~* '^CG[0-9]+$' then
      return query select 'User name cannot start with CG followed by digits (reserved for affiliate IDs).'::varchar, 0; return;
    end if;
    if exists (select 1 from member_master mm where lower(mm.username) = lower(v_username) or lower(mm.loginid) = lower(v_username)) then
      return query select 'Username Allready Exists !'::varchar, 0; return;
    end if;
  end if;

  -- sponsor: username or affiliate ID (case-insensitive) -> regno / loginid (blank sponsor = the root member, regno 1)
  v_sponsor := btrim(v_sponsor);
  if v_sponsor <> '' then
    if not exists (select 1 from member_master mm
                   where (lower(mm.username) = lower(v_sponsor) or lower(mm.loginid) = lower(v_sponsor)) and mm.status = true) then
      return query select 'Sponsor does not exists'::varchar, 0;
      return;
    end if;
    select mm.regno, mm.loginid into v_introregno, v_sponsor from member_master mm
    where (lower(mm.username) = lower(v_sponsor) or lower(mm.loginid) = lower(v_sponsor)) and mm.status = true
    order by mm.regno limit 1;
  else
    select mm.regno, mm.loginid into v_introregno, v_sponsor from member_master mm where mm.regno = 1;
  end if;
  v_introregno := coalesce(v_introregno, 0);
  v_sponsor := coalesce(v_sponsor, '');

  -- how many members may share one mobile / email / PAN
  select coalesce(a.counting, 0) into v_mobcount from tbl_memberofuser_allowed a where a.mouaid = 1;
  select coalesce(a.counting, 0) into v_emailcount from tbl_memberofuser_allowed a where a.mouaid = 2;
  select coalesce(a.counting, 0) into v_pancount from tbl_memberofuser_allowed a where a.mouaid = 3;
  select count(1) into v_totmob from member_master mm where mm.mobile = v_mobile;
  select count(1) into v_totemail from member_master mm where mm.emailid = v_email;
  select count(1) into v_totpan from member_master mm where mm.panno = v_panno;

  if v_type = 0 and v_totmob >= coalesce(v_mobcount, 0) then
    return query select 'Mobile No. Allready Exists !'::varchar, 0; return;
  end if;
  if v_totemail >= coalesce(v_emailcount, 0) then
    return query select 'Email ID Allready Exists !'::varchar, 0; return;
  end if;
  if v_panno <> '' and v_totpan >= coalesce(v_pancount, 0) then
    return query select 'Pan No. Allready Exists !'::varchar, 0; return;
  end if;

  begin
    -- serialise concurrent registrations: regno is max+1, as in T-SQL
    lock table member_master in share row exclusive mode;
    select coalesce(max(mm.regno), 0) + 1 into v_regno from member_master mm;
    -- affiliate ID = CG || regno (skip forward only if a seeded row already holds that ID)
    while exists (select 1 from member_master mm where lower(mm.loginid) = lower('CG' || v_regno::text)
                                                   or lower(mm.username) = lower('CG' || v_regno::text)) loop
      v_regno := v_regno + 1;
    end loop;
    v_loginid := 'CG' || v_regno::text;
    if v_username = '' then v_username := v_loginid; end if;
    if to_regclass('payout') is not null then
      select max(p.payid) into v_payid from payout p;
    end if;

    if v_statename = '' then select coalesce(s.statename, '') into v_statename from state s where s.sid = v_sid; end if;
    if v_cityname = '' then select coalesce(c.cityname, '') into v_cityname from city c where c.ctid_col = v_ctid; end if;
    v_statename := coalesce(v_statename, '');
    v_cityname := coalesce(v_cityname, '');
    if v_parentid <> '' then
      select coalesce(mm.loginid, '') into v_parentid from member_master mm where mm.username = v_parentid;
      v_parentid := coalesce(v_parentid, '');
    end if;

    insert into member_master (regno, loginid, fname, lname, username, dob, gender, address, cid, sid, statename, ctid_col, cityname,
      pincode, mobile, emailid, regdate, introregno, payid, ipadd, active, status, side, panno, sponserid, rootid, leftid, rightid,
      isemailselfverified, ismobileselfverified, title, marital_status)
    values (v_regno, v_loginid, v_fname, v_lname, v_username, v_dob, v_gender, v_address, v_cid, v_sid, v_statename, v_ctid, v_cityname,
      v_pincode, v_mobile, v_email, now(), v_introregno, v_payid, v_ip, false, true, v_side, v_panno, v_sponsor, v_parentid, '0', '0',
      v_isemailver, v_ismobver, v_title::text, v_marital);

    -- columns that only some copies of member_master have
    foreach v_col in array array['joiningtype', 'kycmode', 'masterregno'] loop
      if exists (select 1 from information_schema.columns c
                 where c.table_schema = current_schema() and c.table_name = 'member_master' and c.column_name = v_col) then
        execute format('update member_master set %I = $1 where regno = $2', v_col)
          using (case v_col when 'joiningtype' then v_forref when 'kycmode' then 0 else v_masterreg end), v_regno;
      end if;
    end loop;

    insert into member_performance (regno, loginid) values (v_regno, v_loginid);

    insert into member_login (regno, loginid, password, tpassword, status, isverify)
    values (v_regno, v_loginid, convert_to(v_password, 'UTF8'), convert_to(v_password, 'UTF8'), '1', '0');

    -- KYC row + profile self-verification status
    if not exists (select 1 from tbl_member_kyc_details k where k.regno = v_regno) then
      -- T-SQL inserted '' / 0 into every column ('' became 0 in int columns); here each column gets 0 or '' by its real type
      select string_agg(quote_ident(c.column_name), ', '),
             string_agg(case when c.data_type in ('smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision', 'boolean')
                             then '''0''' else '''''' end, ', ')
        into v_kyccols, v_kycvals
      from information_schema.columns c
      where c.table_schema = current_schema() and c.table_name = 'tbl_member_kyc_details'
        and c.column_name = any (array['pid', 'photoimage', 'photostatus', 'idfruntbackimg', 'fruntimg', 'backimg', 'idfruntimgno',
          'idfruntimgtype', 'idfruntimgstatus', 'pcid', 'pcidtype', 'pancardimg', 'pcidno', 'panstatus', 'bid', 'bankimg', 'bankname',
          'accountno', 'accountholdername', 'ifsccode', 'branchname', 'bankstatus', 'photoremark', 'idfruntimgremark', 'panremark',
          'bankremark', 'isprofilestatus', 'allstatus']);
      execute format('insert into tbl_member_kyc_details (regno, createdate%s) values ($1, now()%s)',
                     coalesce(', ' || v_kyccols, ''), coalesce(', ' || v_kycvals, ''))
        using v_regno;

      select count(1) into v_mobedit from tbl_detailspagemasterforprofileupdation t
      where t.tdpmfrid = 9 and coalesce(t.isedit::int, 0) = 1 and coalesce(t.showactive::int, 0) = 1 and coalesce(t.validationactive::int, 0) = 1;
      select count(1) into v_emailedit from tbl_detailspagemasterforprofileupdation t
      where t.tdpmfrid = 10 and coalesce(t.isedit::int, 0) = 1 and coalesce(t.showactive::int, 0) = 1 and coalesce(t.validationactive::int, 0) = 1;

      if (v_mobedit = 1 and v_emailedit = 1 and v_ismobver = 1 and v_isemailver = 1)
         or (v_mobedit = 1 and v_emailedit = 0 and v_ismobver = 1 and v_isemailver = 0)
         or (v_emailedit = 1 and v_mobedit = 0 and v_isemailver = 1 and v_ismobver = 0)
         or (v_emailedit = 0 and v_mobedit = 0 and v_isemailver = 1 and v_ismobver = 1) then
        update tbl_member_kyc_details set isprofilestatus = '2' where regno = v_regno;
      end if;
    end if;

    -- e-commerce mirror: not ported (cross-database), see header
    begin
      if to_regclass('tbl_e_comarace_setting') is not null
         and exists (select 1 from tbl_e_comarace_setting e where coalesce(e.active::int, 0) = 1) then
        raise notice 'usp_membermaster: e-commerce account mirror is active but not ported; member % was not copied to db_shopping', v_username;
      end if;
    exception when others then null;
    end;

    if v_regno = 1 then
      update tbl_active_matrixseting set rootidtobefetchfornextjoiningforautofillmatrixwithcrossleg = v_loginid where coalesce(isactive::int, 0) = 1;
      update tbl_active_matrixseting_newjoining set rootidtobefetchfornextjoiningforautofillmatrixwithcrossleg = v_loginid where coalesce(isactive::int, 0) = 1;
      insert into tbl_auto_fill_matrix_with_cross_legmemberstatus_newjoining values (v_regno, v_loginid, '', '', 0, '', 0, '', '');
      insert into tbl_auto_fill_matrix_with_cross_legmemberstatus values (v_regno, v_loginid, '', '', 0, '');
    end if;

    -- place in the structure now, unless e-mail verification defers it (EID 2 = verification mail switched on)
    if v_type = 0 then
      if exists (select 1 from tbl_emailaction e where e.eid = 2 and coalesce(e.email_send_status::int, 0) = 0) then
        v_result := usp_acceptreferralprogram('', v_regno, v_masterreg);
      end if;
      if v_result is distinct from 'Success' then
        raise exception using errcode = 'P0001', message = 'cmz_not_placed';
      end if;
    end if;

    v_result := 'success';
  exception
    when raise_exception then
      if sqlerrm = 'cmz_not_placed' then
        return query select 'User does not placed in structure'::varchar, 0;
      else
        return query select ('Registration Failed Try Again Reason=>' || sqlerrm)::varchar, 0;
      end if;
      return;
    when others then
      return query select ('Registration Failed Try Again Reason=>' || sqlerrm)::varchar, 0;
      return;
  end;

  return query select v_result, v_regno;
end $$;

commit;
