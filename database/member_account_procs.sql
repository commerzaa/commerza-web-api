-- Member "My Account" (profile + KYC): PostgreSQL ports of the db_affiliate procedures it needs.
-- Source: d:\old commerza\db\affilate.sql (same as Downloads\affilate_procedures_tsql.sql). Callers: src/modules/my-account.js,
-- src/modules/profile.js, src/modules/member/kyc-check.js, src/modules/refferal-dashboard.js.
--   usp_check_kyc                            <- dbo.USP_CHECK_KYC
--   usp_getcontactdetails                    <- dbo.USP_GETCONTACTDETAILS
--   usp_memberkyc_statusimg                  <- dbo.USP_MEMBERKYC_STATUSIMG          (modes 0, 6, 8, 10: the ones the API calls)
--   usp_master_onlinekyc                     <- dbo.USP_MASTER_ONLINEKYC
--   usp_generateaccesstoken                  <- dbo.USP_GENERATEACCESSTOKEN
--   usp_editimageprofile                     <- dbo.USP_EDITimageprofile
--   usp_check_existsusernameforprofileupdate <- dbo.USP_CHECK_EXISTSUSERNAMEFORPROFILEUPDATE
--   usp_editcontactdetails                   <- dbo.USP_EDITCONTACTDETAILS
--   usp_changemobileandemailid               <- dbo.USP_CHANGEMOBILEANDEMAILID
--   usp_member_kyc_details                   <- dbo.USP_MEMBER_KYC_DETAILS
-- T-SQL OUTPUT parameters are columns of the returned row (the API reads them by name: intresult, result, retrunout, ...).
--
-- PORT-NOTE (parameters): form values arrive as strings ('' for "not given"). Parameters T-SQL declared INT / DATETIME are
-- text here and converted with cmz_int / cmz_date, which treat '' like SQL Server did ('' -> 0 for ints) except dates:
-- '' -> NULL ("keep the current value") instead of SQL Server's 1900-01-01.
-- PORT-NOTE (flags): member_master.kycstatus is boolean here (legacy int: 1 submitted, 2 approved): approved -> true.
-- Cross-database writes to Db_Shopping (TBL_CUSTOMERLOGIN mirror of mobile/e-mail) are not ported (no dblink).
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_account_procs.sql

begin;

-- ===== 0. Schema repair (additive) and lookup rows =====================================================================
-- member_master columns the legacy procedures read/write (definitions as in Downloads\affilate_postgresql.sql)
alter table member_master add column if not exists kycmode integer default 1;
alter table member_master add column if not exists marriageanniversary timestamp;
alter table member_master add column if not exists joiningtype integer default 1;
alter table member_master add column if not exists masterregno integer default 0;
alter table member_master add column if not exists kycidnumber varchar(100);
alter table member_master add column if not exists kycidtype integer;
alter table member_master add column if not exists town_post varchar(100);
alter table member_master add column if not exists qualification varchar(100);
alter table member_master add column if not exists occupation varchar(100);

-- KYC steps (TBL_KYCTYPE). ktid is fixed by the code: 1 photo, 2 ID/residential proof, 3 taxation (PAN), 4 bank, 5 profile.
insert into tbl_kyctype (ktid, title, description, status)
overriding system value
select v.ktid, v.title, v.title, true from (values
  (1, 'Photo'), (2, 'Residential Proof'), (3, 'Taxation Document'), (4, 'Bank Details'), (5, 'Profile Verification')
) v(ktid, title)
where not exists (select 1 from tbl_kyctype k where k.ktid = v.ktid);
select setval(pg_get_serial_sequence('tbl_kyctype', 'ktid'), greatest((select max(ktid) from tbl_kyctype), 1));

-- ID / residential proof types (TBL_IDTYPE) and taxation documents (TBL_PANCARDMASTER), for the KYC dropdowns
insert into tbl_idtype (title, image_type, status)
select v.title, 2, true from (values ('Aadhaar Card'), ('Passport'), ('Voter ID'), ('Driving Licence')) v(title)
where not exists (select 1 from tbl_idtype);
insert into tbl_pancardmaster (title, status, active, creadteon)
select 'PAN Card', true, true, now() where not exists (select 1 from tbl_pancardmaster);
-- offline (document upload) KYC switched on
insert into tbl_master_offlinekyc (kycname, status) select 'Offline KYC', 1 where not exists (select 1 from tbl_master_offlinekyc);

-- ===== 1. Helpers ======================================================================================================
-- T-SQL int conversion of a form value: '' / null -> 0, '12' -> 12, '12.0' -> 12
create or replace function cmz_int(v text) returns integer language sql immutable as $$
  select case when v is null or btrim(v) = '' then 0
              when btrim(v) ~ '^[+-]?\d+(\.0+)?$' then split_part(btrim(v), '.', 1)::integer
              else null end
$$;

-- Date from a form value: 'YYYY-MM-DD[...]' or 'MM-DD-YYYY' / 'MM/DD/YYYY' (SQL Server us_english). '' -> NULL.
create or replace function cmz_date(v text) returns timestamp language plpgsql immutable as $$
begin
  if v is null or btrim(v) = '' then return null; end if;
  if btrim(v) ~ '^\d{4}-\d{1,2}-\d{1,2}' then return left(btrim(v), 10)::date; end if;
  if btrim(v) ~ '^\d{1,2}[-/]\d{1,2}[-/]\d{4}' then return to_date(replace(left(btrim(v), 10), '/', '-'), 'MM-DD-YYYY'); end if;
  return btrim(v)::timestamp;
exception when others then
  return null;
end $$;

-- ===== 2. Reads ========================================================================================================
create or replace function usp_check_kyc(plid bigint default 0)
returns table (strresult varchar) language plpgsql as $$
#variable_conflict use_column
declare
  v_regno  bigint;
  v_status varchar;
begin
  select mm.regno into v_regno from member_master mm where mm.regno = usp_check_kyc.plid;
  v_status := case
    when (select count(k.regno) from kyc k where k.regno = v_regno) < 4 then 'Pendding'
    when (select count(k.regno) from kyc k where k.regno = v_regno and k.isaprove = 2) > 0 then 'Rejected'
    when (select count(k.regno) from kyc k where k.regno = v_regno and k.isaprove = 0) > 0 then 'InProcess'
    else 'Aproved' end;
  if v_status <> 'Aproved' then
    return query select ('Your kyc in ' || coalesce(v_status, 'Pending'))::varchar;
  else
    return query select 'success'::varchar;
  end if;
end $$;

-- The row has a PLID column and the parameter is also named plid; PostgreSQL forbids that clash in RETURNS TABLE, so the row
-- shape is a composite type (as usp_portallogin_m in member_login_procs.sql).
drop function if exists usp_getcontactdetails(bigint);
drop type if exists cmz_contactdetails_row;
create type cmz_contactdetails_row as (
  username varchar, plid bigint, title varchar, fname varchar, lname varchar, phonewithcode text, maritalstatus varchar,
  phone varchar, cper_emailid varchar, loginid varchar, imagename varchar, cid integer, sid integer, ctid integer,
  cityname varchar, countryname varchar, intro_plid bigint, dob text, fatherormothername varchar, gender integer,
  marriageanniversary text, sponsername text, active boolean, pincode varchar, nomineemname varchar, nomineemrel varchar,
  nomineedob text, address text, sponsorusername varchar, statename varchar);

create or replace function usp_getcontactdetails(plid bigint default 2)
returns setof cmz_contactdetails_row
language plpgsql as $$
#variable_conflict use_column
begin
  return query
  select mm.username::varchar, mm.regno::bigint, mm.title::varchar, mm.fname::varchar, mm.lname::varchar,
         (case when coalesce(mm.mobile, '') = '' then '' else ('+' || replace(coalesce(c.isdcode, ''), '+', '') || ' ' || mm.mobile) end)::text,
         coalesce(mm.marital_status, '')::varchar, mm.mobile::varchar, mm.emailid::varchar, mm.loginid::varchar, mm.imagename::varchar,
         coalesce(c.cid, 0)::integer, coalesce(mm.sid, 0)::integer, coalesce(mm.ctid_col, 0)::integer, coalesce(mm.cityname, '')::varchar,
         c.countryname::varchar, coalesce(mm.introregno, 0)::bigint,
         (case when mm.dob is null or mm.dob = date '1900-01-01' then '' else to_char(mm.dob, 'MM-DD-YYYY') end)::text,
         coalesce(mm.fath_hus_name, '')::varchar, coalesce(mm.gender, 0)::integer,
         (case when mm.marriageanniversary is null or mm.marriageanniversary::date = date '1900-01-01' then '' else to_char(mm.marriageanniversary, 'MM-DD-YYYY') end)::text,
         (coalesce(mm1.fname, '') || ' ' || coalesce(mm1.mname, '') || ' ' || coalesce(mm1.lname, ''))::text,
         mm.active, coalesce(mm.pincode, '')::varchar, coalesce(mm.nomname, '')::varchar, coalesce(mm.nomrel, '')::varchar,
         (case when mm.nomdob is null or mm.nomdob::date = date '1900-01-01' then '' else to_char(mm.nomdob, 'MM-DD-YYYY') end)::text,
         coalesce(mm.address, '')::text, mm1.username::varchar, coalesce(mm.statename, '')::varchar
  from member_master mm
  inner join country c on c.cid = mm.cid
  left join member_master mm1 on mm1.loginid = mm.sponserid
  where mm.regno = usp_getcontactdetails.plid;
end $$;

-- Online-KYC auto approval that ran before every mode of USP_MEMBERKYC_STATUSIMG.
create or replace function cmz_onlinekyc_autoapprove(p_regno bigint) returns void language plpgsql as $$
#variable_conflict use_column
declare
  v_mmfname text; v_panname text; v_aadhaar int := 0; v_bank int := 0;
begin
  if to_regclass('tbl_onlinekycdetails') is null then return; end if;
  select replace(upper(btrim(o.fullname)), ' ', '') into v_panname from tbl_onlinekycdetails o
   where o.plid = p_regno and o.fullname <> '' and o.panno <> '' limit 1;
  select 1 into v_aadhaar from tbl_onlinekycdetails o
   where o.plid = p_regno and o.aadhaarnumber <> '' and o.agebetween <> '' and o.gender <> '' limit 1;
  select 1 into v_bank from tbl_onlinekycdetails o
   where o.plid = p_regno and o.message = 'Bank Account details verified successfully.' and o.accountnumber <> '' and o.ifsccode <> ''
     and o.accountholdername <> '' and o.bankname <> '' and o.branchname <> '' limit 1;
  v_aadhaar := coalesce(v_aadhaar, 0); v_bank := coalesce(v_bank, 0);
  select replace(upper(btrim(mm.fname)), ' ', '') into v_mmfname from member_master mm where mm.regno = p_regno;

  if not exists (select 1 from tbl_member_kyc_details k where k.regno = p_regno and k.idfruntimgstatus = 2) and v_aadhaar = 1 then
    update tbl_member_kyc_details set idfruntimgstatus = 2, idfruntimgapproveddate = now() where regno = p_regno;
  end if;
  if not exists (select 1 from tbl_member_kyc_details k where k.regno = p_regno and k.panstatus = 2)
     and exists (select 1 from tbl_onlinekycdetails o where o.plid = p_regno and o.panno <> '' and o.status = 'VALID') and v_mmfname = v_panname then
    update tbl_member_kyc_details set panstatus = 2, panapproveddate = now() where regno = p_regno;
  end if;
  if not exists (select 1 from tbl_member_kyc_details k where k.regno = p_regno and k.bankstatus = 2)
     and exists (select 1 from tbl_onlinekycdetails o where o.plid = p_regno and o.message = 'Bank Account details verified successfully.')
     and v_panname = v_mmfname then
    update tbl_member_kyc_details set bankstatus = 2, bankapproveddate = now() where regno = p_regno;
  end if;
  if not exists (select 1 from member_master mm where mm.regno = p_regno and mm.kycstatus is true) then
    if exists (select 1 from tbl_kyctype t where t.ktid = 4 and t.status is true) then
      if v_panname = v_mmfname and v_aadhaar = 1 and v_bank = 1 then
        update member_master set kycstatus = true where regno = p_regno;
        update tbl_member_kyc_details set allapproveddate = now(), idfruntimgstatus = 2, panstatus = 2, allstatus = 2 where regno = p_regno;
      end if;
    elsif v_panname = v_mmfname and v_aadhaar = 1 then
      update member_master set kycstatus = true where regno = p_regno;
      update tbl_member_kyc_details set allapproveddate = now(), idfruntimgstatus = 2, panstatus = 2, allstatus = 2 where regno = p_regno;
    end if;
  end if;
end $$;

create or replace function usp_memberkyc_statusimg(mode integer default 0, regno bigint default 0)
returns table (photoimage varchar, idfruntimgtype integer, idfruntimgno varchar, fruntimg varchar, backimg varchar, pcidtype integer,
               pcidno varchar, dob timestamp, pancardimg varchar, accountholdername varchar, accountno varchar, ifsccode varchar,
               bankname varchar, branchname varchar, bankimg varchar, photostatus text, idfruntimgstatus text, panstatus text,
               bankstatus text, allstatus text, isprofilestatus text, photoremark varchar, idfruntimgremark varchar, panremark varchar,
               bankremark varchar, kycmode integer, status integer)
language plpgsql as $$
#variable_conflict use_column
declare
  v_mode  integer := usp_memberkyc_statusimg.mode;
  v_regno bigint := usp_memberkyc_statusimg.regno;
begin
  perform cmz_onlinekyc_autoapprove(v_regno);

  if v_mode = 6 then
    return query
    select t.photoimage::varchar, t.idfruntimgtype::integer, t.idfruntimgno::varchar, t.fruntimg::varchar, t.backimg::varchar,
           t.pcidtype::integer, t.pcidno::varchar, t.dob::timestamp, t.pancardimg::varchar,  -- T-SQL: ISNULL(DOB,'1900-01-01'); null here (no date)
           t.accountholdername::varchar, t.accountno::varchar, t.ifsccode::varchar, t.bankname::varchar, t.branchname::varchar,
           t.bankimg::varchar,
           cmz_kyc_word(t.photostatus), cmz_kyc_word(t.idfruntimgstatus), cmz_kyc_word(t.panstatus), cmz_kyc_word(t.bankstatus),
           cmz_kyc_word(t.allstatus), cmz_kyc_word(t.isprofilestatus),
           t.photoremark::varchar, t.idfruntimgremark::varchar, t.panremark::varchar, t.bankremark::varchar, mm.kycmode::integer, null::integer
    from tbl_member_kyc_details t inner join member_master mm on t.regno = mm.regno
    where t.regno = v_regno;
  elsif v_mode = 8 then
    if v_regno <> 0 and exists (select 1 from tbl_member_kyc_details k where k.regno = v_regno) then
      update tbl_member_kyc_details set isprofilestatus = 2 where tbl_member_kyc_details.regno = v_regno;
    end if;
  elsif v_mode = 10 then
    if exists (select 1 from tbl_master_offlinekyc) then
      return query select null::varchar, null::integer, null::varchar, null::varchar, null::varchar, null::integer, null::varchar, null::timestamp,
        null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::text, null::text, null::text,
        null::text, null::text, null::text, null::varchar, null::varchar, null::varchar, null::varchar, null::integer, o.status::integer
      from tbl_master_offlinekyc o;
    else
      return query select null::varchar, null::integer, null::varchar, null::varchar, null::varchar, null::integer, null::varchar, null::timestamp,
        null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::varchar, null::text, null::text, null::text,
        null::text, null::text, null::text, null::varchar, null::varchar, null::varchar, null::varchar, null::integer, 0;
    end if;
  end if;
  -- modes 1-5, 7, 9, 11 (image paths, admin views) have no callers in commerza-web-api and are not ported
end $$;

create or replace function cmz_kyc_word(s integer) returns text language sql immutable as $$
  select case s when 0 then 'PENDING' when 1 then 'INPROCESS' when 2 then 'APPROVED' when 3 then 'REJECTED' end
$$;

create or replace function usp_master_onlinekyc(mode integer default 0, mokid integer default 0, apikey text default '', secretkey text default '',
                                                verificationtype varchar default '', status integer default 0)
returns table (srno bigint, mokid_out integer, apikey_out text, secretkey_out text, verificationtype_out varchar, status_out integer,
               createddate timestamp, outstrresult varchar)
language plpgsql as $$
#variable_conflict use_column
declare
  v_mode integer := usp_master_onlinekyc.mode;
  v_mokid integer := coalesce(usp_master_onlinekyc.mokid, 0);
begin
  if v_mode = 1 then
    return query select row_number() over (order by o.mokid), o.mokid, o.apikey::text, o.secretkey::text, o.verificationtype::varchar,
                        o.status::integer, o.createddate, '1'::varchar
                 from tbl_master_onlinekyc o order by o.mokid;
  elsif v_mode = 2 then
    insert into tbl_master_onlinekyc (apikey, secretkey, verificationtype, status, createddate)
    values (usp_master_onlinekyc.apikey, usp_master_onlinekyc.secretkey, usp_master_onlinekyc.verificationtype, usp_master_onlinekyc.status, now());
    return query select null::bigint, null::integer, null::text, null::text, null::varchar, null::integer, null::timestamp, 'Success'::varchar;
  elsif v_mode = 3 then
    if v_mokid <> 0 then
      update tbl_master_onlinekyc o set apikey = usp_master_onlinekyc.apikey, secretkey = usp_master_onlinekyc.secretkey,
             verificationtype = usp_master_onlinekyc.verificationtype, status = usp_master_onlinekyc.status, updateddate = now()
      where o.mokid = v_mokid;
      return query select null::bigint, null::integer, null::text, null::text, null::varchar, null::integer, null::timestamp, 'Success'::varchar;
    else
      return query select null::bigint, null::integer, null::text, null::text, null::varchar, null::integer, null::timestamp, 'some error occurred'::varchar;
    end if;
  elsif v_mode = 4 then
    return query select null::bigint, null::integer, null::text, null::text, null::varchar, null::integer, null::timestamp,
      (case when exists (select 1 from tbl_master_onlinekyc o where o.status = 1) then '1' else '0' end)::varchar;
  end if;
end $$;

create or replace function usp_generateaccesstoken(access_token text, apiresponse text default '')
returns table (strresult varchar) language plpgsql as $$
#variable_conflict use_column
begin
  update tbl_getaccesstoken set active = 0;
  insert into tbl_getaccesstoken (access_token, apiresponse, fetcheddatetime, expireon, status, active)
  values (usp_generateaccesstoken.access_token, usp_generateaccesstoken.apiresponse, now(), now() + interval '1 day', 1, 1);
  return query select 'success'::varchar;
end $$;

-- ===== 3. Profile writes ===============================================================================================
create or replace function usp_editimageprofile(plid bigint, imagename varchar default '')
returns table (intresult integer) language plpgsql as $$
#variable_conflict use_column
begin
  update member_master set imagename = usp_editimageprofile.imagename where regno = usp_editimageprofile.plid;
  return query select 1;
exception when others then
  return query select 0;
end $$;

create or replace function usp_check_existsusernameforprofileupdate(regno bigint default 0, username varchar default '')
returns table (retrunout integer) language plpgsql as $$
#variable_conflict use_column
begin
  if usp_check_existsusernameforprofileupdate.regno > 0 then
    return query select case when (select count(1) from member_master mm
                                   where mm.regno <> usp_check_existsusernameforprofileupdate.regno
                                     and mm.username = usp_check_existsusernameforprofileupdate.username) = 1 then 1 else 2 end;
  else
    return query select 0;
  end if;
end $$;

create or replace function usp_editcontactdetails(
  plid text default '0', cpertitle text default '', cpermobileno text default '', cperemailid text default '', firstname text default '',
  lastname text default '', username text default '', dob text default '', fatherormothername text default '', gender text default '0',
  highestqualification text default '0', mode text default '2', isverified text default '1', idtype text default '', idrefno text default '',
  panno text default '', cid text default '96', ctid text default '0', sid text default '0', cityname text default '',
  marriageanniversary text default '', remark text default '', eid text default '0', pincode text default '', nominnename text default '',
  nomineerelation text default '', nomineedob text default '', address text default '', maritalstatus text default '',
  townpost text default '', qualificationid text default '', occupation text default '')
returns table (intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_plid     bigint := cmz_int(usp_editcontactdetails.plid);
  v_first    text := coalesce(usp_editcontactdetails.firstname, '');
  v_user     text := coalesce(usp_editcontactdetails.username, '');
  v_idtype   text := coalesce(usp_editcontactdetails.idtype, '');
  v_idref    text := coalesce(usp_editcontactdetails.idrefno, '');
  v_pan      text := coalesce(usp_editcontactdetails.panno, '');
  v_dobtext  text := coalesce(usp_editcontactdetails.dob, '');
  v_gender   integer := cmz_int(usp_editcontactdetails.gender);
  v_cid      integer := cmz_int(usp_editcontactdetails.cid);
  v_ctid     integer := cmz_int(usp_editcontactdetails.ctid);
  v_sid      integer := cmz_int(usp_editcontactdetails.sid);
  v_res      integer;
begin
  -- name / username required when no identity fields are sent
  if v_idtype = '' and v_idref = '' and v_pan = '' and v_dobtext = '' then
    v_res := case when v_first = '' then 2 when v_user = '' then 8 else 0 end;
    if v_res > 1 then return query select v_res; return; end if;
  end if;
  -- (T-SQL counted duplicate usernames here but never used the count; the API checks with usp_check_existsusernameforprofileupdate first.)

  -- history row (PORTAL_LOGIN_HISTORY) is written only where that table exists
  if to_regclass('portal_login_history') is not null then
    begin
      insert into portal_login_history
      select mm.title, mm.fname, mm.lname, mm.mobile, '', mm.emailid, mm.username, mm.loginid, mm.dob, mm.fath_hus_name, mm.gender, '', 0, '',
             mm.panno, mm.regno, now(), mm.sid, mm.ctid_col, '', mm.cityname, mm.cid, usp_editcontactdetails.remark, cmz_int(usp_editcontactdetails.eid), mm.ipadd
      from member_master mm where mm.regno = v_plid;
    exception when others then
      raise warning 'usp_editcontactdetails: portal_login_history not written: %', sqlerrm;
    end;
  end if;

  if v_pan <> '' then
    update bank_accounts set pancardno = v_pan where active is true and regno = v_plid;
  end if;

  -- a first name verified against the PAN (online KYC) cannot be changed
  if to_regclass('tbl_onlinekycdetails') is not null and exists (
       select 1 from tbl_onlinekycdetails o where o.plid = v_plid and o.fullname <> '' and o.panno <> ''
         and replace(upper(btrim(o.fullname)), ' ', '') in (select replace(upper(btrim(mm.fname)), ' ', '') from member_master mm where mm.regno = v_plid)) then
    select coalesce(mm.fname, '') into v_first from member_master mm where mm.regno = v_plid;
  end if;

  update member_master mm set
    username            = v_user,
    title               = case when coalesce(usp_editcontactdetails.cpertitle, '') = '' then mm.title else usp_editcontactdetails.cpertitle end,
    fname               = case when v_first = '' then mm.fname else v_first end,
    lname               = case when coalesce(usp_editcontactdetails.lastname, '') = '' then mm.lname else usp_editcontactdetails.lastname end,
    fath_hus_name       = case when coalesce(usp_editcontactdetails.fatherormothername, '') = '' then mm.fath_hus_name else usp_editcontactdetails.fatherormothername end,
    panno               = case when v_pan = '' then mm.panno else v_pan end,
    dob                 = coalesce(cmz_date(v_dobtext)::date, mm.dob),
    -- T-SQL: GENDER = CASE WHEN @GENDER='2' THEN GENDER ELSE @GENDER END. Kept as written, except that 0 (no choice) also keeps it.
    gender              = case when v_gender = 2 or v_gender = 0 then mm.gender else v_gender end,
    cid                 = case when v_cid = 0 then 96 else v_cid end,
    ctid_col            = v_ctid,
    sid                 = v_sid,
    cityname            = coalesce(usp_editcontactdetails.cityname, ''),
    marital_status      = coalesce(usp_editcontactdetails.maritalstatus, ''),
    statename           = case when v_sid = 0 then '' else (select s.statename from state s where s.sid = v_sid limit 1) end,
    marriageanniversary = coalesce(cmz_date(usp_editcontactdetails.marriageanniversary), mm.marriageanniversary),
    pincode             = case when coalesce(usp_editcontactdetails.pincode, '') = '' then mm.pincode else usp_editcontactdetails.pincode end,
    nomname             = case when coalesce(usp_editcontactdetails.nominnename, '') = '' then mm.nomname else usp_editcontactdetails.nominnename end,
    nomrel              = case when coalesce(usp_editcontactdetails.nomineerelation, '') = '' then mm.nomrel else usp_editcontactdetails.nomineerelation end,
    nomdob              = coalesce(cmz_date(usp_editcontactdetails.nomineedob), mm.nomdob),
    address             = case when coalesce(usp_editcontactdetails.address, '') = '' then mm.address else usp_editcontactdetails.address end,
    town_post           = case when coalesce(usp_editcontactdetails.townpost, '') = '' then mm.town_post else usp_editcontactdetails.townpost end,
    qualification       = case when coalesce(usp_editcontactdetails.qualificationid, '') = '' then mm.qualification else usp_editcontactdetails.qualificationid end,
    occupation          = case when coalesce(usp_editcontactdetails.occupation, '') = '' then mm.occupation else usp_editcontactdetails.occupation end
  where mm.regno = v_plid;

  return query select 1;
end $$;

-- Profile completeness: ISPROFILESTATUS = 2 once the required self-verifications are done.
create or replace function cmz_profile_selfverified(p_regno bigint) returns void language plpgsql as $$
#variable_conflict use_column
declare
  v_mob integer; v_email integer; v_mobedit integer; v_emailedit integer;
begin
  if exists (select 1 from tbl_member_kyc_details k where k.regno = p_regno and k.isprofilestatus = 2) then return; end if;
  select coalesce(mm.ismobileselfverified, 0), coalesce(mm.isemailselfverified, 0) into v_mob, v_email from member_master mm where mm.regno = p_regno;
  select count(1) into v_mobedit from tbl_detailspagemasterforprofileupdation t where t.tdpmfrid = 9 and t.isedit = 1 and t.showactive = 1 and t.validationactive = 1;
  select count(1) into v_emailedit from tbl_detailspagemasterforprofileupdation t where t.tdpmfrid = 10 and t.isedit = 1 and t.showactive = 1 and t.validationactive = 1;
  if (v_mob = 1 and v_email = 1)
     or (v_mobedit = 1 and v_emailedit = 0 and v_mob = 1 and v_email = 0)
     or (v_emailedit = 1 and v_mobedit = 0 and v_email = 1 and v_mob = 0) then
    update tbl_member_kyc_details set isprofilestatus = 2 where regno = p_regno;
  end if;
end $$;

-- Empty KYC row for a member (T-SQL inserted '' into every column; '' became 0 in int columns).
create or replace function cmz_ensure_kyc_row(p_regno bigint) returns void language plpgsql as $$
#variable_conflict use_column
declare v_cols text; v_vals text;
begin
  if exists (select 1 from tbl_member_kyc_details k where k.regno = p_regno) then return; end if;
  select string_agg(quote_ident(c.column_name), ', '),
         string_agg(case when c.data_type in ('smallint', 'integer', 'bigint', 'numeric', 'boolean') then '''0''' else '''''' end, ', ')
    into v_cols, v_vals
  from information_schema.columns c
  where c.table_schema = current_schema() and c.table_name = 'tbl_member_kyc_details'
    and c.column_name = any (array['pid', 'photoimage', 'photostatus', 'idfruntbackimg', 'fruntimg', 'backimg', 'idfruntimgno', 'idfruntimgtype',
      'idfruntimgstatus', 'pcid', 'pcidtype', 'pancardimg', 'pcidno', 'panstatus', 'bid', 'bankimg', 'bankname', 'accountno', 'accountholdername',
      'ifsccode', 'branchname', 'bankstatus', 'photoremark', 'idfruntimgremark', 'panremark', 'bankremark', 'isprofilestatus', 'allstatus']);
  execute format('insert into tbl_member_kyc_details (regno, createdate%s) values ($1, now()%s)',
                 coalesce(', ' || v_cols, ''), coalesce(', ' || v_vals, '')) using p_regno;
end $$;

create or replace function usp_changemobileandemailid(plid bigint default 15, mobilenumber varchar default '', emailid varchar default '', mode integer default 1)
returns table (intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_plid   bigint := usp_changemobileandemailid.plid;
  v_mobile varchar := coalesce(usp_changemobileandemailid.mobilenumber, '');
  v_email  varchar := coalesce(usp_changemobileandemailid.emailid, '');
  v_old    varchar;
  v_res    integer;
  v_allowm integer; v_allowe integer; v_totm integer; v_tote integer;
begin
  if v_plid <> 0 then perform cmz_ensure_kyc_row(v_plid); end if;
  select coalesce(a.counting, 0) into v_allowm from tbl_memberofuser_allowed a where a.mouaid = 1;
  select coalesce(a.counting, 0) into v_allowe from tbl_memberofuser_allowed a where a.mouaid = 2;
  select count(1) into v_totm from member_master mm where mm.mobile = v_mobile;
  select count(1) into v_tote from member_master mm where mm.emailid = v_email;
  select coalesce(mm.emailid, '') into v_old from member_master mm where mm.regno = v_plid;

  if usp_changemobileandemailid.mode = 1 then
    if v_totm <= coalesce(v_allowm, 0) then
      update member_master set mobile = v_mobile, ismobileselfverified = 1 where regno = v_plid;
      v_res := 1;
    else
      v_res := 0;
    end if;
  elsif usp_changemobileandemailid.mode = 2 then
    if v_tote <= coalesce(v_allowe, 0) then
      update member_master set emailid = v_email, isemailselfverified = 1 where regno = v_plid;
      insert into tbl_changeemailid (regno, oldemailid, newemailid, date, active, status) values (v_plid, v_old, v_email, now(), 1, 1);
      v_res := 1;
    else
      v_res := 3;
    end if;
  end if;

  perform cmz_profile_selfverified(v_plid);
  return query select v_res;
end $$;

-- ===== 4. KYC document submission ======================================================================================
create or replace function usp_member_kyc_details(
  mode text, regno text default '0', photoimage text default '', fruntimg text default '', backimg text default '', pancardimg text default '',
  bankimg text default '', idno text default '', idtype text default '0', pcidtype text default '0', pcidno text default '', dob text default '',
  accountno text default '', accountholdername text default '', ifsccode text default '', branchname text default '', bankname text default '',
  kyctype text default '')
returns table (result varchar) language plpgsql as $$
#variable_conflict use_column
declare
  v_mode   integer := cmz_int(usp_member_kyc_details.mode);
  v_regno  bigint := cmz_int(usp_member_kyc_details.regno);
  v_photo  text := coalesce(usp_member_kyc_details.photoimage, '');
  v_front  text := coalesce(usp_member_kyc_details.fruntimg, '');
  v_back   text := coalesce(usp_member_kyc_details.backimg, '');
  v_pan    text := coalesce(usp_member_kyc_details.pancardimg, '');
  v_bankim text := coalesce(usp_member_kyc_details.bankimg, '');
  v_idno   text := coalesce(usp_member_kyc_details.idno, '');
  v_idtype integer := cmz_int(usp_member_kyc_details.idtype);
  v_pctype integer := cmz_int(usp_member_kyc_details.pcidtype);
  v_pcidno text := coalesce(usp_member_kyc_details.pcidno, '');
  v_dob    date := cmz_date(usp_member_kyc_details.dob)::date;
  v_kyc    text := coalesce(usp_member_kyc_details.kyctype, '');
  v_result varchar;
  v_has    boolean;
  v_ps int; v_is int; v_pns int; v_bs int; v_prs int;
  v_pa int := 0; v_ia int := 0; v_pna int := 0; v_ba int := 0;
  kt record;
begin
  v_has := exists (select 1 from tbl_member_kyc_details k where k.regno = v_regno);

  if v_mode = 1 and exists (select 1 from tbl_kyctype t where t.status is true and t.ktid = 1) then
    if v_has then
      update tbl_member_kyc_details set photoimage = case when v_photo <> '' then v_photo else photoimage end,
             pid = 1, photocreatedate = now(), photostatus = 1, createdate = now()
      where tbl_member_kyc_details.regno = v_regno;
      v_result := ' Photo Image KYC Details Updated Successfully';
    else v_result := 'Failed'; end if;
  end if;

  if v_mode = 2 and exists (select 1 from tbl_kyctype t where t.status is true and t.ktid = 2) then
    if v_has then
      update tbl_member_kyc_details set
             fruntimg = case when v_front <> '' then v_front else fruntimg end,
             backimg  = case when v_back <> '' then v_back else backimg end,
             idfruntbackimg = 2, idfruntimgtype = v_idtype, idfruntimgno = v_idno, idfruntimgcreateddate = now(), idfruntimgstatus = 1, createdate = now()
      where tbl_member_kyc_details.regno = v_regno;
      v_result := 'Id Proof Front Image KYC Details Updated Successfully';
    else v_result := 'Failed'; end if;
  end if;

  if v_mode = 5 and exists (select 1 from tbl_kyctype t where t.status is true and t.ktid = 2) then
    if v_has then
      update tbl_member_kyc_details set backimg = case when v_back <> '' then v_back else backimg end,
             idfruntbackimg = 2, idfruntimgtype = v_idtype, idfruntimgno = v_idno, idfruntimgcreateddate = now(), idfruntimgstatus = 1, createdate = now()
      where tbl_member_kyc_details.regno = v_regno;
      v_result := 'Id Proof Back Image KYC Details Updated Successfully';
    else v_result := 'Failed'; end if;
  end if;

  if v_mode = 3 and exists (select 1 from tbl_kyctype t where t.status is true and t.ktid = 3) then
    if v_has then
      update tbl_member_kyc_details set pcid = 3, pcidtype = v_pctype, pcidno = v_pcidno,
             pancardimg = case when v_pan <> '' then v_pan else pancardimg end,
             dob = coalesce(v_dob, dob), pancreateddate = now(), panstatus = 1, createdate = now()
      where tbl_member_kyc_details.regno = v_regno;
      update member_master set kycidnumber = v_pcidno, kycidtype = v_pctype, kycstatus = false, dob = coalesce(v_dob, dob)
      where member_master.regno = v_regno;
      v_result := 'Taxation Document KYC Details Updated Successfully';
    else v_result := 'Failed'; end if;
  end if;

  if v_mode = 4 and exists (select 1 from tbl_kyctype t where t.status is true and t.ktid = 4) then
    if v_has then
      update tbl_member_kyc_details set bid = 4, bankimg = case when v_bankim <> '' then v_bankim else bankimg end,
             bankname = usp_member_kyc_details.bankname, accountno = usp_member_kyc_details.accountno,
             accountholdername = usp_member_kyc_details.accountholdername, ifsccode = usp_member_kyc_details.ifsccode,
             branchname = usp_member_kyc_details.branchname, bankcreateddate = now(), bankstatus = 1, createdate = now()
      where tbl_member_kyc_details.regno = v_regno;
      update bank_accounts set active = false where bank_accounts.regno = v_regno;
      insert into bank_accounts (regno, accountholdername, accountno, bankname, branchname, ifsccode, active, dtm_date, dtm_update_date,
                                 pancardno, swiftcode, isadminapprove, isadminverified)
      values (v_regno, coalesce(usp_member_kyc_details.accountholdername, ''), coalesce(usp_member_kyc_details.accountno, ''),
              coalesce(usp_member_kyc_details.bankname, ''), coalesce(usp_member_kyc_details.branchname, ''),
              coalesce(usp_member_kyc_details.ifsccode, ''), true, now(), null, '', '', 0, 0);
      v_result := 'Bank KYC Details Updated Successfully';
    else v_result := 'Failed'; end if;
  end if;

  -- KYC mode of the member (1 offline document upload, 2 online)
  if v_result is not null and v_result <> 'Failed' then
    if v_kyc = 'OFFLINE' then update member_master set kycmode = 1 where member_master.regno = v_regno; end if;
    if v_kyc = 'ONLINE' then update member_master set kycmode = 2 where member_master.regno = v_regno; end if;
  end if;

  -- PAN already used by too many members
  if v_mode = 5 and v_pctype = 1 and exists (select 1 from tbl_memberofuser_allowed a where a.isunlimited = 1) then
    if (select count(k.pcidno) from tbl_member_kyc_details k where k.pcidno = v_pcidno)
       >= coalesce((select a.counting from tbl_memberofuser_allowed a where a.mouaid = 3), 0) then
      v_result := 'Not Permission for update Pan No. Already Exist';
    end if;
  end if;

  -- overall status. T-SQL wrote "WHERE REGNO=@REGNO AND PHOTOSTATUS=3 OR IDFRUNTIMGSTATUS=3 OR ...", which (AND binds tighter)
  -- marked every member with any rejected document; scoped to this member here.
  if v_regno <> 0 and exists (select 1 from tbl_kyctype t where t.status is true) then
    update tbl_member_kyc_details set allstatus = 3
    where tbl_member_kyc_details.regno = v_regno and (photostatus = 3 or idfruntimgstatus = 3 or panstatus = 3 or bankstatus = 3);
  end if;

  select k.photostatus, k.idfruntimgstatus, k.panstatus, k.bankstatus, k.isprofilestatus into v_ps, v_is, v_pns, v_bs, v_prs
  from tbl_member_kyc_details k where k.regno = v_regno;
  for kt in select t.ktid, t.status from tbl_kyctype t order by t.ktid loop
    if kt.status is true then
      if kt.ktid = 1 then v_pa := case when v_ps in (0, 1, 2, 3) then v_ps else 5 end; end if;
      if kt.ktid = 2 then v_ia := case when v_is in (0, 1, 2, 3) then v_is else 5 end; end if;
      if kt.ktid = 3 then v_pna := case when v_pns in (0, 1, 2, 3) then v_pns else 5 end; end if;
      if kt.ktid = 4 then v_ba := case when v_bs in (0, 1, 2, 3) then v_bs else 5 end; end if;
    end if;
  end loop;
  -- a KYC step that is switched off counts as approved
  if exists (select 1 from tbl_kyctype t where t.ktid = 1 and t.status is false) then v_pa := 2; end if;
  if exists (select 1 from tbl_kyctype t where t.ktid = 2 and t.status is false) then v_ia := 2; end if;
  if exists (select 1 from tbl_kyctype t where t.ktid = 3 and t.status is false) then v_pna := 2;
  elsif exists (select 1 from tbl_kyctype t where t.ktid = 4 and t.status is false) then v_ba := 2; end if;
  if v_pa = 0 or v_ia = 0 or v_pna = 0 or v_ba = 0 then
    update tbl_member_kyc_details set allstatus = 0 where tbl_member_kyc_details.regno = v_regno;
  end if;
  if exists (select 1 from tbl_kyctype t where t.ktid = 4 and t.status is false) then v_ba := 2; end if;
  if v_pa in (1, 2) and v_ia in (1, 2) and v_pna in (1, 2) and v_ba in (1, 2) then
    update tbl_member_kyc_details set allstatus = 1 where tbl_member_kyc_details.regno = v_regno;
  end if;
  if v_pa = 3 or v_ia = 3 or v_pna = 3 or v_ba = 3 then
    update tbl_member_kyc_details set allstatus = 3 where tbl_member_kyc_details.regno = v_regno;
  end if;

  return query select v_result;
exception when others then
  raise warning 'usp_member_kyc_details(%): %', v_regno, sqlerrm;
  return query select 'ERROR'::varchar;
end $$;

commit;
