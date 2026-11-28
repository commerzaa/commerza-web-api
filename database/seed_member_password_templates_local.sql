-- LOCAL DEVELOPMENT ONLY. Minimal SMS/email templates that the member "forgot password" request reads
-- (POST /member/visitor_signup/ForgetPassword: tbl_smsaction ID 15, tbl_emailaction EID 12).
-- Without these rows the request fails before it saves the reset link (and still answers "1"), so the flow cannot be tested.
-- Sending is switched OFF (status 0): nothing is emailed or texted. Read the link from tbl_password_change_history instead:
--   select '/Reset-Password/' || resetlink from tbl_password_change_history where plid = <regno> and islinkexpired = 0 order by tpchid desc limit 1;
-- Production already has its own rows for these IDs: do NOT run this there.
-- Safe to re-run: only inserts when the ID is missing.

begin;

insert into tbl_smsaction (id, moduleid, action_name, sms_content, action_status, sms_send_status, smscategory, templateid)
overriding system value
select 15, 0, 'Forgot Password', 'Dear $$Name$$, reset your password: $$Encryt$$', 'Active', 0, 'Member', ''
where not exists (select 1 from tbl_smsaction where id = 15);

insert into tbl_emailaction (eid, action_name, email_content, action_status, email_or_sms, api_status, autoremaindertype,
                             email_send_to, email_send_status, isemailactive, email_subject, emailcategory)
overriding system value
select 12, 'Forgot Password', '<p>Reset your member password: <a href="/Reset-Password/$$Encryt$$">/Reset-Password/$$Encryt$$</a></p>',
       'Active', 1, 0, 0, 0, 0, false, 'Forgot Password', 'Member'
where not exists (select 1 from tbl_emailaction where eid = 12);

-- keep the identity sequences ahead of the explicit IDs
select setval(pg_get_serial_sequence('tbl_smsaction', 'id'), greatest((select max(id) from tbl_smsaction), 1));
select setval(pg_get_serial_sequence('tbl_emailaction', 'eid'), greatest((select max(eid) from tbl_emailaction), 1));

commit;
