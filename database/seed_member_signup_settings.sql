-- Settings rows and identity defaults that member sign-up (usp_membermaster / SignUpNow) needs in db_affiliate.
-- The SQL Server dump (db/affilate.sql) is schema only, so these tables arrived empty, and IDENTITY columns arrived as plain
-- NOT NULL integers. Without this, SignUpNow answers "Object reference not set to an instance of an object."
--
-- Additive and safe to re-run: rows are inserted only when their key is missing; existing rows are never changed.
-- Values chosen for a dev/test setup:
--   * binary (left/right) placement ON; single-leg, matrix and board-matrix plans OFF
--   * mobile/e-mail OTP and captcha OFF; e-mail format validation ON
--   * one member per mobile / e-mail / PAN
--   * every e-mail and SMS template present but NOT sent (send_status 0), so no real messages go out
-- Apply after member_signup_procs.sql:  node scripts/apply-sql.js database/seed_member_signup_settings.sql

begin;

-- ===== 1. IDENTITY columns lost in migration: give them sequences =====
do $$
declare
  r record;
  seq text;
begin
  for r in select * from (values
    ('tbl_member_kyc_details', 'mkdid'),
    ('tbl_joingcalllog', 'tjclid'),
    ('tbl_multi_board_matrix_memberstatus', 'tmbmmsid'),
    ('tbl_matrixmemberstatus', 'tmmsid'),
    ('tbl_singlelegmemberstatus', 'tslmsid')
  ) v(tbl, col)
  loop
    if exists (select 1 from information_schema.columns c
               where c.table_schema = 'public' and c.table_name = r.tbl and c.column_name = r.col and c.column_default is null
                 and c.is_identity = 'NO') then
      seq := r.tbl || '_' || r.col || '_seq';
      execute format('create sequence if not exists public.%I owned by public.%I.%I', seq, r.tbl, r.col);
      execute format('select setval(%L, coalesce((select max(%I) from public.%I), 0) + 1, false)', 'public.' || seq, r.col, r.tbl);
      execute format('alter table public.%I alter column %I set default nextval(%L)', r.tbl, r.col, 'public.' || seq);
      raise notice 'auto-numbering added: %.%', r.tbl, r.col;
    end if;
  end loop;
end $$;

-- ===== 2. Registration form settings (TBL_DETAILSPAGEMASTERFORREGISTRATION) =====
insert into tbl_detailspagemasterforregistration (tdpmfrid, fieldname, displayshow, showactive, validationactive, isedit, status, active)
select v.* from (values
  (3,  'Sponsor side selection',  1, 1, 0, 1, 1, 1),   -- usp_scalerdata(5): side picker shown
  (5,  'Email',                   1, 1, 1, 1, 1, 1),   -- validate(): email format checked
  (15, 'Advance registration',    0, 0, 0, 0, 1, 1),
  (22, 'Mobile OTP verification', 0, 0, 0, 0, 1, 1),   -- SignUpNow: no SMS OTP
  (33, 'Complex password',        0, 0, 0, 0, 1, 1),
  (34, 'Email OTP verification',  0, 0, 0, 0, 1, 1)    -- SignUpNow: no e-mail OTP
) v(tdpmfrid, fieldname, displayshow, showactive, validationactive, isedit, status, active)
where not exists (select 1 from tbl_detailspagemasterforregistration t where t.tdpmfrid = v.tdpmfrid);

-- ===== 3. How many members may share one mobile / e-mail / PAN (TBL_MEMBEROFUSER_ALLOWED) =====
insert into tbl_memberofuser_allowed (mouaid, type, counting, isunlimited, creted_date)
select v.mouaid, v.type, v.counting, 0, now() from (values
  (1, 'Mobile', 1::bigint),
  (2, 'Email',  1::bigint),
  (3, 'PAN',    1::bigint)
) v(mouaid, type, counting)
where not exists (select 1 from tbl_memberofuser_allowed t where t.mouaid = v.mouaid);

-- ===== 4. Placement plans (TBL_ACTIVE_MATRIXSETING): binary only =====
insert into tbl_active_matrixseting (tammsid, singlelegstatus, issinglelegwidthfix, singlelegwidth, multiboardstatus, ismultiboardwidthfix,
  multiboardwidth, matrixstatus, ismatrixwidthfix, matrixwidth, binarystatus, binarydefaultside, lastupdateddate, isactive)
select 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, now(), 1
where not exists (select 1 from tbl_active_matrixseting);

-- ===== 5. E-mail templates read after registration (TBL_EMAILACTION) =====
-- eid 2 must exist with email_send_status 0, or usp_membermaster defers placement and rejects the sign-up.
insert into tbl_emailaction (eid, action_name, email_content, action_status, email_or_sms, api_status, email_send_to, email_send_status, isemailactive, email_subject)
select v.eid, v.action_name, v.body, 'Active', 1, 0, 0, 0, false, v.subject from (values
  (1, 'Welcome Mail',            'Welcome {UserName}. Your account has been created.',      'Welcome'),
  (2, 'Email Verification',      'Please verify your e-mail address.',                     'Verify your e-mail'),
  (8, 'New Joining To Sponsor',  'A new member has joined under you.',                     'New member joined')
) v(eid, action_name, body, subject)
where not exists (select 1 from tbl_emailaction t where t.eid = v.eid);

-- ===== 6. SMS templates read after registration (TBL_SMSACTION) =====
insert into tbl_smsaction (id, moduleid, action_name, sms_content, action_status, sms_send_status)
select v.id, 0, v.action_name, v.body, 'Active', 0 from (values
  (1,    'Welcome SMS',             'Welcome {UserName}. Your account has been created.'),
  (2,    'Email Verification SMS',  'Please verify your e-mail address.'),
  (1058, 'Registration SMS',        'Your registration is complete.')
) v(id, action_name, body)
where not exists (select 1 from tbl_smsaction t where t.id = v.id);

commit;
