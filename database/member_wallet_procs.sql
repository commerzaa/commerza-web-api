-- Member "Topup Wallet" pages: PostgreSQL versions of the db_affiliate procedures they call.
-- Caller: src/modules/topup-wallet.js (DepositHistory, TopupRequest, E_Walletstatement, TransferHistory, TransferTopupWallet).
--   usp_fund_request          <- dbo.USP_FUND_REQUEST          (mode 1 new top-up request, mode 2 request history)
--   usp_fund_history          <- dbo.USP_FUND_HISTORY          (top-up wallet statement)
--   usp_fund_history_transfer <- dbo.USP_FUND_HISTORY_Transfer (wallet transfers sent)
--   usp_transferfundtouser    <- dbo.USP_TRANSFERFUNDTOUSER    (mode 1 only: top-up wallet transfer to another member)
-- Paging: startrowindex = page (1-based), maxrows = page size. OUTPUT params are columns (strresult, totalcount, ...).
--
-- Differences from T-SQL (deliberate):
--   * USP_FUND_HISTORY filtered "TRANSACTIONTYPE = @transtype" with @transtype defaulting to 0, so rows typed 1/2 (the demo
--     data) never showed; here the type filter applies only when transtype > 0.
--   * USP_TRANSFERFUNDTOUSER: a transfer of 0 or less is rejected (T-SQL relied on the configured minimum), the sender's
--     balance row is locked for the transfer, and a missing TBL_EWALLETCONDITION multiple no longer divides by zero.
--   * USP_FUND_REQUEST: the "Bluefoxmovie Wallet" auto-approval (EXEC Usp_Fund_Transfer) is not ported; such requests stay
--     pending for admin approval like every other mode.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_wallet_procs.sql

begin;

-- ===== 0. Settings and templates the pages need =========================================================================
-- Transfer rules (one row): min / max per transfer, amount multiple, fee % (deduction), crossline 1 = only to own downline
insert into tbl_ewalletcondition (min, max, multiple, deduction, crossline, status)
select 1, 1000000, 1, 0, 0, 1 where not exists (select 1 from tbl_ewalletcondition);

-- Top-up payment modes offered on the Topup Request page (type 1). Admin bank accounts (TBL_ADMIN_BANKDETAILS) are not
-- seeded: add the company's real account in the admin panel.
insert into tbl_paymode (pmoid, paymode, status, type, active, istopupstatus_enable)
select v.pmoid, v.paymode, 1, 1, 1, 1 from (values (1, 'NEFT / RTGS / IMPS'), (4, 'UPI'), (6, 'Cash Deposit'), (7, 'Cheque')) v(pmoid, paymode)
where not exists (select 1 from tbl_paymode p where p.pmoid = v.pmoid);

-- E-mail / SMS templates read by TopupRequest (5) and TransferTopupWallet (42, 43 / 45, 46). Present but not sent (status 0).
insert into tbl_emailaction (eid, action_name, email_content, action_status, email_or_sms, api_status, email_send_to, email_send_status, isemailactive, email_subject)
select v.eid, v.n, v.n, 'Active', 1, 0, 0, 0, false, v.n from (values
  (5, 'Topup Request OTP'), (42, 'Wallet Transfer Debit'), (43, 'Wallet Transfer Credit')) v(eid, n)
where not exists (select 1 from tbl_emailaction t where t.eid = v.eid);
insert into tbl_smsaction (id, moduleid, action_name, sms_content, action_status, sms_send_status, smscategory)
select v.id, 0, v.n, v.n, 'Active', 0, v.cat from (values
  (5, 'Topup Request OTP', 'Topup'), (45, 'Wallet Transfer Debit', 'Transfer'), (46, 'Wallet Transfer Credit', 'Transfer')) v(id, n, cat)
where not exists (select 1 from tbl_smsaction t where t.id = v.id);

-- ===== 1. Top-up requests ===============================================================================================
drop function if exists usp_fund_request(text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text);
drop type if exists cmz_fundrequest_row;
create type cmz_fundrequest_row as (
  rownumber bigint, tfhid bigint, regno bigint, type varchar, amount numeric, date text, byuser bigint, remark text, status text,
  username varchar, emailid varchar, fullname text, byuserfullname text, byusername varchar, generatedby integer, paymentmode integer,
  paymentmodename varchar, challanimage text, bankname text, branchname text, referencenumber text, referencedate text,
  remarkbymember text, approvedondate text, isverifiedbyadmin integer, transactionid varchar, totalcount bigint, strresult varchar);

create or replace function usp_fund_request(
  mode text default '2', regno text default '0', type text default '', amount text default '0', remark text default '',
  paymentmode text default '0', paymentmodename text default '', challanimage text default '', bankname text default '',
  branchname text default '', referencenumber text default '', referencedate text default '', fromdate text default '', todate text default '',
  startrowindex text default '1', maxrows text default '100', ifsccode text default '', btcaddress text default '', btcuserid text default '',
  btclabelname text default '', bitcoinamount text default '0', transactionid text default '', bwafw text default '0', bankid text default '0')
returns setof cmz_fundrequest_row language plpgsql as $$
#variable_conflict use_column
declare
  v_mode  integer := coalesce(cmz_int(usp_fund_request.mode), 2);
  v_regno bigint := coalesce(cmz_int(usp_fund_request.regno), 0);
  v_ref   text := coalesce(usp_fund_request.referencenumber, '');
  v_page  integer := greatest(coalesce(cmz_int(usp_fund_request.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(usp_fund_request.maxrows), 100), 1);
  v_from  date := cmz_report_date(usp_fund_request.fromdate);
  v_to    date := cmz_report_date(usp_fund_request.todate);
  v_amt   numeric;
  v_id    bigint;
  v_r     cmz_fundrequest_row;
begin
  if v_mode = 1 then
    v_amt := case when btrim(coalesce(usp_fund_request.amount, '')) ~ '^[+-]?\d+(\.\d+)?$' then btrim(usp_fund_request.amount)::numeric else 0 end;
    -- a reference number may be used once (not counting rejected requests)
    if v_ref <> '' and (
         exists (select 1 from tbl_allsubscriptionmaster s where s.referencenumber = v_ref and s.status = 1 and coalesce(s.isapproved, 0) <> 2)
      or exists (select 1 from tbl_fund_request f where f.referencenumber = v_ref and coalesce(f.isverifiedbyadmin, 0) <> 2)
      or exists (select 1 from tbl_atc_fund_history a where a.referencenumber = v_ref and coalesce(a.isverifiedbyadmin, 0) <> 2)) then
      v_r.strresult := 'ReferenceUsed';
      return next v_r; return;
    end if;

    insert into tbl_fund_request (regno, type, amount, byuser, date, remark, status, active, generatedby, paymentmode, paymentmodename,
      challanimage, bankname, branchname, referencenumber, referencedate, remarkbymember, ifsccode, isrequesteddata, btcaddress, btcuserid,
      btclabelname, bitcoinamount, transactionid, bankid)
    values (v_regno, usp_fund_request.type, v_amt, v_regno, now(), '', 1, 1, 2, coalesce(cmz_int(usp_fund_request.paymentmode), 0),
      usp_fund_request.paymentmodename, usp_fund_request.challanimage, usp_fund_request.bankname, usp_fund_request.branchname, v_ref,
      cmz_date(usp_fund_request.referencedate), usp_fund_request.remark, usp_fund_request.ifsccode, 1, usp_fund_request.btcaddress,
      usp_fund_request.btcuserid, usp_fund_request.btclabelname,
      case when btrim(coalesce(usp_fund_request.bitcoinamount, '')) ~ '^\d+(\.\d+)?$' then btrim(usp_fund_request.bitcoinamount)::numeric else 0 end,
      gen_random_uuid()::text, coalesce(cmz_int(usp_fund_request.bankid), 0))
    returning tfhid into v_id;

    -- crypto top-up bookkeeping (best-effort: these tables exist only where that payment mode was used)
    begin
      if coalesce(cmz_int(usp_fund_request.bwafw), 0) <> 0 and to_regclass('tbl_bfxwalletaddressforewallettopup') is not null then
        execute 'update tbl_bfxwalletaddressforewallettopup set tfhid = $1 where bwafw = $2' using v_id, cmz_int(usp_fund_request.bwafw);
      end if;
      if to_regclass('tbl_autogeneratedbtcwalletaddressofadmin') is not null then
        execute 'update tbl_autogeneratedbtcwalletaddressofadmin set isactive = 0 where plid = $1' using v_regno;
      end if;
    exception when others then null;
    end;

    v_r.strresult := 'success';
    return next v_r; return;
  end if;

  if v_mode = 2 then
    return query
    with rows as (
      select f.*, mm.username as m_username, mm.emailid as m_email,
             coalesce(mm.fname, '') || ' ' || coalesce(mm.mname, '') || ' ' || coalesce(mm.lname, '') as m_fullname,
             bu.username as bu_username, coalesce(bu.fname, 'Admin') || ' ' || coalesce(bu.mname, '') || ' ' || coalesce(bu.lname, '') as bu_fullname,
             row_number() over (order by f.date desc, f.tfhid desc) as rn, count(*) over () as total
      from tbl_fund_request f
      join member_master mm on mm.regno = f.regno
      left join member_master bu on bu.regno = f.byuser
      where upper(f.type) = 'CR' and f.isrequesteddata = 1 and mm.regno = v_regno
        and (v_from is null or f.date::date >= v_from) and (v_to is null or f.date::date <= v_to)
    )
    select r.rn, r.tfhid, r.regno, r.type::varchar, coalesce(r.amount, 0), coalesce(to_char(r.date, 'YYYY-MM-DD HH24:MI:SS'), ''), r.byuser,
           r.remark, (case when coalesce(r.status, 0) = 1 then 'Active' else 'Deactive' end), r.m_username::varchar, coalesce(r.m_email, '')::varchar,
           r.m_fullname, r.bu_fullname, coalesce(r.bu_username, 'Admin')::varchar, r.generatedby, coalesce(r.paymentmode, 0),
           coalesce(r.paymentmodename, '')::varchar, coalesce(r.challanimage, ''), coalesce(r.bankname, ''), coalesce(r.branchname, ''),
           coalesce(r.referencenumber, 'N/A'), coalesce(to_char(r.referencedate, 'Mon DD YYYY'), 'N/A'), coalesce(r.remarkbymember, ''),
           to_char(r.approvedondate, 'YYYY-MM-DD HH24:MI:SS'), coalesce(r.isverifiedbyadmin, 0), r.transactionid::varchar, r.total, 'success'::varchar
    from rows r
    where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
    order by r.rn;
  end if;
end $$;

-- ===== 2. Top-up wallet statement =======================================================================================
drop function if exists usp_fund_history(text, text, text, text, text, text, text, text, text, text, text, text, text, text);
drop type if exists cmz_fundhistory_row;
create type cmz_fundhistory_row as (
  rownumber bigint, type text, dramount numeric, amount numeric, date text, remark text, currentbalance numeric, username varchar,
  membername text, paymode varchar, particular varchar, mobile varchar, plid bigint, transferdate timestamp,
  totalcount bigint, totalcramount numeric, totaldramount numeric, cramount text, dramount_total text, avalibalefund text, strresult varchar);

create or replace function usp_fund_history(
  tfhid text default '0', fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100',
  crdrtype text default 'Dr', trtype text default '0', mode text default '0', orderbydate text default '', emp_id text default '0',
  sessionid text default '0', remark text default '', searchfields text default '', searchvalue text default '', transtype text default '0')
returns setof cmz_fundhistory_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(usp_fund_history.tfhid), 0);
  v_page  integer := greatest(coalesce(cmz_int(usp_fund_history.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(usp_fund_history.maxrows), 100), 1);
  v_mode  integer := coalesce(cmz_int(usp_fund_history.mode), 0);
  v_tt    integer := coalesce(cmz_int(usp_fund_history.transtype), 0);
  v_from  date := cmz_report_date(usp_fund_history.fromdate);
  v_to    date := cmz_report_date(usp_fund_history.todate);
  v_crdr  text := coalesce(usp_fund_history.crdrtype, '');
  v_rem   text := coalesce(usp_fund_history.remark, '');
  v_sf    text := lower(coalesce(usp_fund_history.searchfields, ''));
  v_sv    text := coalesce(usp_fund_history.searchvalue, '');
  v_asc   boolean := upper(coalesce(usp_fund_history.orderbydate, '')) = 'ASC';
begin
  if not exists (select 1 from member_master m where m.regno = v_regno) then v_regno := 0; end if;
  return query
  with rows as (
    select t.*, mm.username as m_username, mm.mobile as m_mobile,
           coalesce(mm.fname, '') || ' ' || coalesce(mm.mname, '') || ' ' || coalesce(mm.lname, '') as m_name,
           coalesce(py.paymode, 'Direct Debit') as py_mode
    from tbl_fund_history t
    join member_master mm on mm.regno = t.regno
    left join tbl_paymode py on py.pmoid = t.paymentmode
    where t.status = 1 and t.active = 1 and coalesce(t.isverifiedbyadmin, 0) <> 2
      and (v_mode <> 1 or t.isrequesteddata = 1)
      and (v_rem = '' or (v_mode = 1 and t.remark ilike '%' || v_rem || '%') or (v_mode <> 1 and t.p_type ilike '%' || v_rem || '%'))
      and (v_tt <= 0 or t.transactiontype = v_tt)
      and (v_sv = '' or (v_sf = 'loginid' and mm.loginid = v_sv) or (v_sf = 'username' and mm.username = v_sv)
           or (v_sf = 'membername' and mm.fname = v_sv) or (v_sf = 'mobileno' and mm.mobile = v_sv) or (v_sf = 'emailid' and mm.emailid = v_sv)
           or (v_sf = 'cityname' and mm.cityname = v_sv) or (v_sf = 'statename' and mm.statename = v_sv) or v_sf not in
              ('loginid', 'username', 'membername', 'mobileno', 'emailid', 'cityname', 'statename'))
      and (v_regno = 0 or t.regno = v_regno)
      and (v_from is null or t.date::date >= v_from) and (v_to is null or t.date::date <= v_to)
      and (v_crdr = '' or upper(t.type) = upper(v_crdr))
  ),
  numbered as (
    select r.*, row_number() over (order by case when v_asc then r.tfhid end asc, case when not v_asc then r.tfhid end desc) as rn,
           count(*) over () as total,
           sum(case when upper(r.type) = 'CR' then coalesce(r.amount, 0) else 0 end) over () as tcr,
           sum(case when upper(r.type) = 'DR' then coalesce(r.amount, 0) else 0 end) over () as tdr
    from rows r
  )
  select n.rn, upper(n.type), (case when upper(n.type) = 'DR' then coalesce(n.amount, 0) else 0 end),
         (case when upper(n.type) = 'CR' then coalesce(n.amount, 0) else 0 end), to_char(n.date, 'DD-MM-YYYY'), n.remark,
         n.currentbalance, n.m_username::varchar, n.m_name, n.py_mode::varchar, n.p_type::varchar, n.m_mobile::varchar, n.regno, n.date,
         n.total, n.tcr, n.tdr,
         (select coalesce(p.credited_fund, 0)::text from member_performance p where p.regno = v_regno),
         (select coalesce(p.used_fund, 0)::text from member_performance p where p.regno = v_regno),
         (select coalesce(p.available_fund, 0)::text from member_performance p where p.regno = v_regno),
         'success'::varchar
  from numbered n
  where n.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by n.rn;
end $$;

-- ===== 3. Transfers sent =================================================================================================
drop function if exists usp_fund_history_transfer(text, text, text, text, text, text);
drop type if exists cmz_fundtransfer_row;
create type cmz_fundtransfer_row as (
  rownumber bigint, username varchar, mobile varchar, date timestamp, amount numeric, remark text, totalcount bigint, strresult varchar);

create or replace function usp_fund_history_transfer(plid text default '15', fromdate text default '', todate text default '', username text default '',
                                                     startrowindex text default '1', maxrows text default '100')
returns setof cmz_fundtransfer_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(usp_fund_history_transfer.plid), 0);
  v_page  integer := greatest(coalesce(cmz_int(usp_fund_history_transfer.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(usp_fund_history_transfer.maxrows), 100), 1);
  v_from  date := cmz_report_date(usp_fund_history_transfer.fromdate);
  v_to    date := cmz_report_date(usp_fund_history_transfer.todate);
  v_user  text := coalesce(usp_fund_history_transfer.username, '');
begin
  if not exists (select 1 from member_master m where m.regno = v_regno) then v_regno := 0; end if;
  return query
  with rows as (
    select mm.username as u, mm.mobile as mob, ms.transfer_date as d, ms.amount as a, ms.remark as r,
           row_number() over (order by ms.transfer_date desc, ms.tmiftid desc) as rn, count(*) over () as total
    from tbl_member_inr_fundtransfer ms
    join member_master mm on mm.regno = ms.toplid
    where ms.amount > 0
      and (v_regno = 0 or ms.fromplid = v_regno)
      and (v_from is null or ms.transfer_date::date >= v_from) and (v_to is null or ms.transfer_date::date <= v_to)
      and (v_user = '' or mm.username = v_user)
  )
  select x.rn, x.u::varchar, x.mob::varchar, x.d, x.a, x.r, x.total, 'success'::varchar
  from rows x
  where x.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by x.rn;
end $$;

-- ===== 4. Transfer top-up wallet balance to another member (mode 1) =====================================================
drop function if exists usp_transferfundtouser(text, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text);
create or replace function usp_transferfundtouser(
  mode text default '4', tmfthid text default '0', plid text default '0', toplid text default '0', amount text default '0', remark text default '',
  fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100', searchusername text default '',
  typeofcrdr text default '0', paymode text default '12', incomedata text default '0', orderbydate text default 'asc', remarknew text default '')
returns table (strresult varchar, totalcount integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_mode   integer := coalesce(cmz_int(usp_transferfundtouser.mode), 0);
  v_from   bigint := coalesce(cmz_int(usp_transferfundtouser.plid), 0);
  v_to     bigint := coalesce(cmz_int(usp_transferfundtouser.toplid), 0);
  v_amount numeric := case when btrim(coalesce(usp_transferfundtouser.amount, '')) ~ '^[+-]?\d+(\.\d+)?$' then btrim(usp_transferfundtouser.amount)::numeric end;
  v_remark text := coalesce(usp_transferfundtouser.remark, '');
  v_touser varchar; v_toreg bigint; v_fromreg bigint; v_fromlogin varchar; v_byuser varchar;
  v_bal numeric; v_min numeric := 0; v_max numeric := 0; v_mult numeric := 0; v_ded numeric := 0; v_cross integer := 0;
  v_dedamt numeric; v_frombal numeric; v_tobal numeric;
begin
  if v_from = v_to then
    return query select 'You can not transfer amount to yourself!'::varchar, 0; return;
  end if;
  if v_mode <> 1 then
    -- other modes (ATC transfer, admin histories) have no callers in commerza-web-api and are not ported
    return query select 'Some error occured while performing the request.'::varchar, 0; return;
  end if;

  select mm.username, mm.regno into v_touser, v_toreg from member_master mm where mm.regno = v_to;
  select mm.regno, mm.loginid, mm.username into v_fromreg, v_fromlogin, v_byuser from member_master mm where mm.regno = v_from;
  if coalesce(v_toreg, 0) <= 0 or coalesce(v_touser, '') = '' or v_fromreg is null then
    return query select 'Some error occured while performing the request.'::varchar, 0; return;
  end if;
  if v_amount is null or v_amount <= 0 then
    return query select 'Please enter a valid amount.'::varchar, 0; return;
  end if;

  -- sender balance, locked until the transfer commits
  select coalesce(p.available_fund, 0) into v_bal from member_performance p where p.regno = v_fromreg for update;
  select coalesce(c.min, 0), coalesce(c.max, 0), coalesce(c.multiple, 0), coalesce(c.deduction, 0), coalesce(c.crossline, 0)
    into v_min, v_max, v_mult, v_ded, v_cross
  from tbl_ewalletcondition c order by c.tewcid desc limit 1;

  if v_cross = 1 and not exists (select 1 from cmz_binary_downline(v_fromlogin) b join member_master m on m.loginid = b.loginid where m.regno = v_toreg) then
    return query select 'Crossline Tranfer Not Allowed.'::varchar, 0; return;
  end if;
  if v_amount > coalesce(v_bal, 0) then
    return query select 'You have insufficient fund.'::varchar, 0; return;
  end if;
  if v_amount < v_min then
    return query select ('Your minimum Fund Transfer should be ' || to_char(v_min, 'FM999999999990.00'))::varchar, 0; return;
  end if;
  if v_amount > v_max then
    return query select ('Your maximum Fund Transfer should be ' || to_char(v_max, 'FM999999999990.00'))::varchar, 0; return;
  end if;
  if v_mult > 0 and mod(v_amount, v_mult) <> 0 then
    return query select ('Your amount multiple should be ' || to_char(v_mult, 'FM999999999990.00'))::varchar, 0; return;
  end if;

  v_dedamt := v_amount * v_ded / 100;
  if v_amount + v_dedamt > coalesce(v_bal, 0) then
    return query select 'You have insufficient fund.'::varchar, 0; return;
  end if;

  insert into tbl_member_inr_fundtransfer (fromplid, toplid, tousername, amount, transfer_date, remark, modify_date, status, active, transactionid)
  values (v_from, v_to, v_touser, v_amount, now(), v_remark, now(), 1, 1, gen_random_uuid()::text);

  update member_performance set available_fund = coalesce(available_fund, 0) - (v_amount + v_dedamt),
                                used_fund = coalesce(used_fund, 0) + (v_amount + v_dedamt)
  where member_performance.regno = v_fromreg;
  select p.available_fund into v_frombal from member_performance p where p.regno = v_fromreg;
  insert into tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, currentbalance, adminch, isverifiedbyadmin, p_type)
  values (v_from, 'Dr', v_amount + v_dedamt, v_from, now(), v_remark, 1, 1, 1, v_frombal, 0, 1, 'FUND SEND TO ' || v_touser);

  update member_performance set credited_fund = coalesce(credited_fund, 0) + v_amount, available_fund = coalesce(available_fund, 0) + v_amount
  where member_performance.regno = v_toreg;
  select p.available_fund into v_tobal from member_performance p where p.regno = v_toreg;
  insert into tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, currentbalance, adminch, isverifiedbyadmin, p_type)
  values (v_to, 'Cr', v_amount, v_from, now(), v_remark, 1, 1, 1, v_tobal, v_dedamt, 1, 'FUND RECEIVED FROM ' || v_byuser);

  return query select 'success'::varchar, 0;
end $$;

commit;
