-- Admin panel money pages: PostgreSQL ports. Source: affilate_procedures_tsql.sql. `create function`: fails, changing nothing, if one exists.
-- Needs admin_report_procs.sql (cmz_adm_*), member ports usp_paymentmanagement / cmz_int / cmz_report_date / fun_getcurrentdate.
-- Every writing function locks the row it decides on (for update) and does all its writes in the caller's single statement, so it is all or nothing.
-- Apply: node scripts/apply-sql.js database/admin_money_procs.sql

begin;

create function cmz_adm_num(v text) returns numeric language sql immutable as $$
  select case when btrim(coalesce(v, '')) ~ '^[+-]?\d+(\.\d+)?$' then btrim(v)::numeric end
$$;

-- ---------------------------------------------------------------------------------------------------- USP_TBL_ADMINLOG
create function cmz_adm_log(p_emp integer, p_page text, p_tables text, p_procs text, p_remark text) returns void language sql as $$
  insert into tbl_adminlog (emp_id, page_name, event_type, table_names, procedure_names, sessionid, date, status, column_description, sid, remark)
  values (coalesce(p_emp, 0), p_page, 'Submit', p_tables, p_procs, '0', fun_getcurrentdate(), 1, '',
          (select s.sid from tbl_submenu s where s.herf = p_page and s.status limit 1), p_remark)
$$;

-- ---------------------------------------------------------------------------------------------------- USP_MANAGEEMPLYEELEDGER (CR only: DR only ever wrote nothing)
create function cmz_adm_use_limit(p_emp integer, p_amount numeric, p_trace text, p_username text, p_wallet integer) returns text language plpgsql as $$
declare v_old numeric;
begin
  select coalesce(e.availablelimit, 0) into v_old from tbl_employee_master e where e.emp_id = p_emp for update;
  if v_old is null or p_amount is null or p_amount <= 0 or v_old < p_amount then return 'Error^Contact to Admin!, Limit Exceed for Credit Wallet'; end if;
  update tbl_employee_master set availablelimit = v_old - p_amount, used = coalesce(used, 0) + p_amount where emp_id = p_emp;
  insert into tbl_employeeledger (emp_id, date, crdrtype, cr_amount, dr_amount, remarks, status, traceno, old_bal, balance)
  values (p_emp, fun_getcurrentdate(), 'CR', p_amount, 0,
          (case p_wallet when 1 then 'E-WALLET' else 'COMMISSION' end) || ' CREDIT TO ' || p_username || ' TRANID: ' || p_trace, true, p_trace, v_old, v_old - p_amount);
  return 'SUCCESS';
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_FUND_TRANSFER
-- PORT-NOTE: mode 1 only checks the employee limit. The original took the limit here while the member was credited later by a second request
--   (USP_FUND_HISTORY_ADMIN): a failure in between lost the limit, and calling the second request alone skipped the limit. Both now happen there.
-- PORT-NOTE: mode 3 refuses a debit above the balance (the original let the wallet go negative).
-- PORT-NOTE: mode 5 tests the status of the request itself (the original tested whether ANY request was pending, so one could be approved twice),
--   credits the member stored on the request instead of the one the browser sent, and stores the real old balance (the original stored 0).
-- PORT-NOTE: mode 2 applies every filter to the count and the total too. Dates are DD-MM-YYYY. Mode 4 has no caller.
create type cmz_adm_fundreq_row as (rownumber bigint, tfhid bigint, regno bigint, type text, amount numeric, date text, byuser bigint, remark text, status text, mobile text,
  username text, emailid text, fullname text, byuserfullname text, byusername text, generatedby integer, paymentmode integer, paymentmodename text, challanimage text,
  bankname text, branchname text, referencenumber text, referencedate text, remarkbymember text, approvedondate text, isverifiedbyadmin integer, activitybyuserid text,
  ifsccode text, transactionid text, btcaddress text, ano text, bk text, paymentstatus text, totalcount bigint, amttotal numeric, strresult text);
create function usp_fund_transfer(mode text default '2', regno text default '0', byuserregno text default '0', type text default '', amount text default '0', remark text default '',
  fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100', tfhid text default '0', emailid text default '',
  minamount text default '0', maxamount text default '0', isverifiedbyadmin text default '-1', orderbyfield text default '', paymentmode text default '0',
  transactionid text default '', activitybyuser text default '', activity_by_emp_id text default '0', txid text default '', amountbtc text default '0', date text default '',
  aprovetransactionid text default '', eid text default '0', orderbydate text default '', sessionid text default '0', reference_n0 text default '', selectvalue text default '')
returns setof cmz_adm_fundreq_row language plpgsql as $$
#variable_conflict use_column
declare
  v_mode integer := coalesce(cmz_int(usp_fund_transfer.mode), 0);
  v_regno bigint := coalesce(cmz_int(usp_fund_transfer.regno), 0);
  v_emp integer := coalesce(cmz_int(usp_fund_transfer.eid), 0);
  v_amount numeric := cmz_adm_num(usp_fund_transfer.amount);
  v_ver integer := coalesce(cmz_int(coalesce(usp_fund_transfer.isverifiedbyadmin, '-1')), -1);
  v_tran text := coalesce(nullif(usp_fund_transfer.transactionid, '0'), '');
  v_ref text := coalesce(nullif(usp_fund_transfer.reference_n0, '0'), '');
  v_rem text := coalesce(usp_fund_transfer.remark, '');
  v_sel text := coalesce(usp_fund_transfer.selectvalue, '');
  v_min numeric := coalesce(cmz_adm_num(usp_fund_transfer.minamount), 0);
  v_max numeric := coalesce(cmz_adm_num(usp_fund_transfer.maxamount), 0);
  v_pm integer := coalesce(cmz_int(usp_fund_transfer.paymentmode), 0);
  v_bal numeric;
  v_user text;
  q tbl_fund_request;
  r cmz_adm_fundreq_row;
begin
  if v_mode = 1 then
    r.strresult := case when coalesce(v_amount, 0) > 0 and exists (select 1 from tbl_employee_master e where e.emp_id = v_emp and coalesce(e.availablelimit, 0) >= v_amount)
                        then 'success' else 'Error^Contact to Admin!, Limit Exceed for Credit Wallet' end;
    return next r;

  elsif v_mode = 2 then
    return query
    with f as (
      select t.*, m.username m_user, m.mobile m_mobile, m.emailid m_email, cmz_adm_name(m) m_name, b.username b_user, b.fname b_fname, b.mname b_mname, b.lname b_lname, b.regno b_regno,
             ab.accountno, ab.bankname ab_bank, o.paymentstatus pay_status
      from tbl_fund_request t
      join member_master m on m.regno = t.regno
      left join member_master b on b.regno = t.byuser
      left join tbl_admin_bankdetails ab on ab.tabdid = t.bankid
      left join lateral (select h.paymentstatus from tbl_onlinepaymenthistory h where coalesce(t.referencenumber, '') <> '' and h.orderid = t.referencenumber order by h.tophid desc limit 1) o on true
      where upper(t.type) = 'CR' and t.isrequesteddata = 1
        and (v_ver < 0 or (coalesce(t.isverifiedbyadmin, 0) = v_ver and t.generatedby = 2))
        and (v_tran = '' or t.transactionid ilike v_tran || '%') and (v_ref = '' or t.referencenumber = v_ref)
        and (v_rem = '' or cmz_adm_search(m, v_sel, v_rem))
        and (coalesce(usp_fund_transfer.emailid, '') = '' or m.mobile ilike '%' || usp_fund_transfer.emailid || '%')
        and (v_pm <= 0 or t.paymentmode = v_pm) and (v_min <= 0 or v_max <= 0 or t.amount between v_min and v_max)
        and cmz_adm_range(t.date::date, usp_fund_transfer.fromdate, usp_fund_transfer.todate, false)),
    n as (
      select f.*, row_number() over (order by case when usp_fund_transfer.orderbyfield = 'AVASC' then f.amount end, case when usp_fund_transfer.orderbyfield = 'AVDESC' then f.amount end desc,
                                              case when lower(usp_fund_transfer.orderbydate) = 'asc' then f.tfhid end, f.tfhid desc) rn,
             count(*) over () total, sum(coalesce(f.amount, 0)) over () tot from f)
    select n.rn, n.tfhid, n.regno, n.type::text, coalesce(n.amount, 0)::numeric, to_char(n.date, 'DD-MM-YYYY'), n.byuser, n.remark, case when n.status = 1 then 'ACTIVE' else 'DEACTIVE' end,
      n.m_mobile::text, n.m_user::text, coalesce(n.m_email, '')::text, n.m_name, case when n.b_regno is null then null else concat_ws(' ', coalesce(n.b_fname, 'ADMIN'), n.b_mname, n.b_lname) end,
      coalesce(n.b_user, 'ADMIN')::text, n.generatedby, coalesce(n.paymentmode, 0), coalesce(n.paymentmodename, '')::text, coalesce(n.challanimage, ''), coalesce(n.bankname, ''),
      coalesce(n.branchname, ''), coalesce(n.referencenumber, ''), coalesce(to_char(n.referencedate, 'DD Mon YYYY'), ''), coalesce(n.remarkbymember, ''), to_char(n.approvedondate, 'DD Mon YYYY'),
      coalesce(n.isverifiedbyadmin, 0), coalesce(n.activitybyuserid, 'N/A')::text, coalesce(n.ifsccode, ''), coalesce(n.transactionid, '')::text, coalesce(n.btcaddress, '')::text,
      n.accountno::text, n.ab_bank::text, case n.pay_status when 1 then 'Success' when 2 then 'Declined' when 0 then 'Pending' else 'Not Captured' end, n.total, n.tot::numeric, 'success'::text
    from n where cmz_adm_page(usp_fund_transfer.startrowindex, usp_fund_transfer.maxrows, n.rn) order by n.rn;

  elsif v_mode = 3 then
    select m.username into v_user from member_master m where m.regno = v_regno;
    select coalesce(p.available_fund, 0) into v_bal from member_performance p where p.regno = v_regno for update;
    r.strresult := case when v_user is null or v_bal is null then 'Error^Member not found.' when coalesce(v_amount, 0) <= 0 then 'Error^Amount should be a non negative number.'
                        when v_amount > v_bal then 'Error^Insufficient balance. Available balance is ' || round(v_bal, 2) || '.' else 'success' end;
    if r.strresult = 'success' then
      update member_performance set credited_fund = coalesce(credited_fund, 0) - v_amount, available_fund = v_bal - v_amount where member_performance.regno = v_regno;
      insert into tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, currentbalance, oldbalance, p_type, isrequesteddata)
      values (v_regno, 'Dr', v_amount, coalesce(cmz_int(usp_fund_transfer.byuserregno), 0), fun_getcurrentdate(), v_rem, 1, 1, 1, v_bal - v_amount, v_bal, 'DEBIT BY ADMIN', 1);
      perform cmz_adm_log(v_emp, '~/AdminPanel/debit-fund', 'MEMBER_PERFORMANCE,Tbl_Fund_History', 'Usp_Fund_Transfer', round(v_amount, 2) || ' Rs. Amount has been debited in ' || v_user || ' account');
    end if;
    return next r;

  elsif v_mode = 5 then
    select t.* into q from tbl_fund_request t where t.tfhid = coalesce(cmz_int(usp_fund_transfer.tfhid), 0) and t.isrequesteddata = 1 and upper(t.type) = 'CR' for update;
    r.strresult := case
      when q.tfhid is null then 'Error^Request not found.'
      when coalesce(q.isverifiedbyadmin, 0) = 1 then 'Error^This request is already approved.'
      when coalesce(q.isverifiedbyadmin, 0) <> 0 then 'Error^This request is already rejected.'
      when lower(usp_fund_transfer.type) not in ('approve', 'reject') then 'Error^Invalid action.' else 'success' end;
    if r.strresult = 'success' and lower(usp_fund_transfer.type) = 'reject' then
      update tbl_fund_request set approvedondate = fun_getcurrentdate(), isverifiedbyadmin = 2, remark = v_rem, activitybyuserid = usp_fund_transfer.activitybyuser,
        activity_by_emp_id = coalesce(cmz_int(usp_fund_transfer.activity_by_emp_id), 0) where tbl_fund_request.tfhid = q.tfhid;
    elsif r.strresult = 'success' then
      perform pg_advisory_xact_lock(hashtext('cmz_ref:' || coalesce(q.referencenumber, '')));
      select coalesce(p.available_fund, 0) into v_bal from member_performance p where p.regno = q.regno for update;
      r.strresult := case
        when q.paymentmodename = 'BTC' and coalesce(usp_fund_transfer.txid, '') = '' then 'Error^Transaction Id OR Hash Code Can Not Be Blank In Case Of BTC'
        when q.paymentmodename = 'BTC' then 'Error^BTC requests are not supported.'
        when v_bal is null then 'Error^Member wallet not found.'
        when coalesce(q.amount, 0) <= 0 then 'Error^Amount should be a non negative number.'
        when coalesce(q.referencenumber, '') <> '' and (
             exists (select 1 from tbl_allsubscriptionmaster a where a.referencenumber = q.referencenumber and a.status = 1 and coalesce(a.isapproved, 0) not in (0, 2, 3))
          or exists (select 1 from tbl_fund_request x where x.referencenumber = q.referencenumber and coalesce(x.isverifiedbyadmin, 0) not in (0, 2))
          or exists (select 1 from tbl_atc_fund_history x where x.referencenumber = q.referencenumber and coalesce(x.isverifiedbyadmin, 0) not in (0, 2)))
          then 'Error^This reference number is already used.' else 'success' end;
      if r.strresult = 'success' then
        update member_performance set credited_fund = coalesce(credited_fund, 0) + q.amount, available_fund = v_bal + q.amount where member_performance.regno = q.regno;
        update tbl_fund_request set approvedondate = fun_getcurrentdate(), isverifiedbyadmin = 1, remark = v_rem, activitybyuserid = usp_fund_transfer.activitybyuser,
          activity_by_emp_id = coalesce(cmz_int(usp_fund_transfer.activity_by_emp_id), 0), currentbalance = v_bal + q.amount, oldbalance = v_bal,
          referencedate = coalesce(cmz_report_date(usp_fund_transfer.date)::timestamp, referencedate) where tbl_fund_request.tfhid = q.tfhid;
        insert into tbl_fund_history (regno, type, amount, date, byuser, remark, status, active, generatedby, paymentmode, paymentmodename, challanimage, bankname, branchname, referencenumber,
          referencedate, remarkbymember, approvedondate, isverifiedbyadmin, iswrongdeduction, ifsccode, isrequesteddata, activitybyuserid, activity_by_emp_id, btcaddress, btcuserid, btclabelname,
          bitcoinamount, transactionid, currentbalance, oldbalance, adminch, bankid, p_type, tds, platformcharge, transactiontype)
        select t.regno, t.type, t.amount, t.date, t.byuser, t.remark, t.status, t.active, t.generatedby, t.paymentmode, t.paymentmodename, t.challanimage, t.bankname, t.branchname, t.referencenumber,
          t.referencedate, t.remarkbymember, t.approvedondate, t.isverifiedbyadmin, t.iswrongdeduction, t.ifsccode, t.isrequesteddata, t.activitybyuserid, t.activity_by_emp_id, t.btcaddress, t.btcuserid,
          t.btclabelname, t.bitcoinamount, t.transactionid, v_bal + q.amount, v_bal, t.adminch, t.bankid, '', 0, 0, 1
        from tbl_fund_request t where t.tfhid = q.tfhid;
      end if;
    end if;
    return next r;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_INCOME_TRANSFER (modes 1 and 3; the rest duplicates USP_FUND_TRANSFER and has no caller)
create function usp_income_transfer(mode text default '1', regno text default '0', byuserregno text default '0', type text default '', amount text default '0', remark text default '',
  fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100', tfhid text default '0', emailid text default '',
  minamount text default '0', maxamount text default '0', isverifiedbyadmin text default '-1', orderbyfield text default '', paymentmode text default '0',
  transactionid text default '', activitybyuser text default '', activity_by_emp_id text default '0', txid text default '', amountbtc text default '0', date text default '',
  aprovetransactionid text default '', eid text default '0', orderbydate text default '', sessionid text default '0')
returns table(strresult text) language plpgsql as $$
#variable_conflict use_column
declare
  v_mode integer := coalesce(cmz_int(usp_income_transfer.mode), 0);
  v_regno bigint := coalesce(cmz_int(usp_income_transfer.regno), 0);
  v_emp integer := coalesce(cmz_int(usp_income_transfer.eid), 0);
  v_amount numeric := cmz_adm_num(usp_income_transfer.amount);
  v_bal numeric;
  v_user text;
begin
  if v_mode = 1 then -- see USP_FUND_TRANSFER mode 1
    return query select f.strresult from usp_fund_transfer(mode => '1', amount => usp_income_transfer.amount, eid => usp_income_transfer.eid) f;
  elsif v_mode = 3 then
    select m.username into v_user from member_master m where m.regno = v_regno;
    select coalesce(p.availablecommissionwallet, 0) into v_bal from member_performance p where p.regno = v_regno for update;
    if v_user is null or v_bal is null then return query select 'Error^Member not found.'; return; end if;
    if coalesce(v_amount, 0) <= 0 then return query select 'Error^Amount should be a non negative number.'; return; end if;
    if v_amount > v_bal then return query select 'Error^Insufficient balance. Available balance is ' || round(v_bal, 2) || '.'; return; end if;
    update member_performance set credit_commissionbyadmin = coalesce(credit_commissionbyadmin, 0) - v_amount, availablecommissionwallet = v_bal - v_amount where member_performance.regno = v_regno;
    insert into money_statements (regno, processdate, crdrtype, dr_amount, remarks, type, typeid, status, pmoid, old_bal, balance, transactiontype, emp_id)
    values (v_regno, fun_getcurrentdate(), 'Dr', v_amount, coalesce(usp_income_transfer.remark, ''), 'By Admin', 0, true, 0, v_bal, v_bal - v_amount, 0, 0);
    perform cmz_adm_log(v_emp, '~/AdminPanel/Debit_Commission', 'MEMBER_PERFORMANCE,Money_Statements', 'USP_Income_TRANSFER', round(v_amount, 2) || ' Rs. Amount has been debited in ' || v_user || ' Income Wallet');
    return query select 'success'::text;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_FUND_HISTORY_ADMIN / USP_EWALLET_HISTORY_ADMIN (credit by admin; regno = employee id)
-- PORT-NOTE: takes the employee limit and credits the member together (see USP_FUND_TRANSFER mode 1). An unknown username is refused.
create function cmz_adm_credit(p_wallet integer, p_emp integer, p_username text, p_amount text, p_remark text, p_mode text, p_modename text, p_image text, p_bank text, p_branch text, p_ref text,
  p_refdate text, p_ifsc text, p_activity text) returns text language plpgsql as $$
declare
  v_amount numeric := cmz_adm_num(p_amount);
  v_ref text := coalesce(btrim(p_ref), '');
  v_trace text := upper(gen_random_uuid()::text);
  v_regno bigint;
  v_user text;
  v_bal numeric;
  v_res text;
begin
  if coalesce(v_amount, 0) <= 0 then return 'Error^Amount should be a non negative number.'; end if;
  if v_ref <> '' then
    perform pg_advisory_xact_lock(hashtext('cmz_ref:' || v_ref));
    if (p_wallet = 1 and exists (select 1 from tbl_fund_history f where f.referencenumber = v_ref)) or (p_wallet = 2 and exists (select 1 from money_statements s where s.referencenumber = v_ref)) then
      return 'ReferenceUsed';
    end if;
  end if;
  select m.regno, m.username into v_regno, v_user from member_master m where m.username = p_username limit 1;
  select coalesce(case p_wallet when 1 then p.available_fund else p.availablecommissionwallet end, 0) into v_bal from member_performance p where p.regno = v_regno for update;
  if v_bal is null then return 'Error^Member not found.'; end if;
  v_res := cmz_adm_use_limit(p_emp, v_amount, v_trace, v_user, p_wallet);
  if v_res <> 'SUCCESS' then return v_res; end if;
  if p_wallet = 1 then
    update member_performance set credited_fund = coalesce(credited_fund, 0) + v_amount, available_fund = v_bal + v_amount where regno = v_regno;
    insert into tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, paymentmode, paymentmodename, challanimage, bankname, branchname, referencenumber, referencedate,
      ifsccode, isrequesteddata, transactionid, approvedondate, activitybyuserid, currentbalance, oldbalance, activity_by_emp_id, p_type)
    values (v_regno, 'Cr', v_amount, 0, fun_getcurrentdate(), coalesce(p_remark, ''), 1, 1, 2, coalesce(cmz_int(p_mode), 0), coalesce(p_modename, ''), coalesce(p_image, ''), coalesce(p_bank, ''),
      coalesce(p_branch, ''), v_ref, cmz_report_date(p_refdate), coalesce(p_ifsc, ''), 1, v_trace, fun_getcurrentdate(), p_activity, v_bal + v_amount, v_bal, p_emp, 'CREDITED BY ADMIN');
    perform cmz_adm_log(p_emp, '~/AdminPanel/fund-management', 'TBL_EMPLOYEE_MASTER,MEMBER_MASTER,TBL_EmployeeLedger,MEMBER_PERFORMANCE', 'Usp_Fund_Transfer,USP_MANAGEEMPLYEELEDGER',
      round(v_amount, 2) || ' Rs. Amount has been credited in ' || v_user || ' account');
  else
    update member_performance set credit_commissionbyadmin = coalesce(credit_commissionbyadmin, 0) + v_amount, availablecommissionwallet = v_bal + v_amount where regno = v_regno;
    insert into money_statements (regno, processdate, crdrtype, cr_amount, remarks, type, typeid, status, traceno, pmoid, old_bal, balance, transactiontype, emp_id, referencenumber)
    values (v_regno, fun_getcurrentdate(), 'Cr', v_amount, coalesce(p_remark, ''), 'By Admin', 0, true, v_trace, 0, v_bal, v_bal + v_amount, 0, 0, v_ref);
    perform cmz_adm_log(p_emp, '~/AdminPanel/E-wallet-management', 'TBL_EMPLOYEE_MASTER,MEMBER_MASTER,TBL_EmployeeLedger,MEMBER_PERFORMANCE', 'USP_Income_TRANSFER,USP_MANAGEEMPLYEELEDGER',
      round(v_amount, 2) || ' Rs. Amount has been credited in ' || v_user || ' account');
  end if;
  return 'success';
end $$;

create function usp_fund_history_admin(mode text default '1', regno text default '0', type text default '', amount text default '0', remark text default '', paymentmode text default '0',
  paymentmodename text default '', challanimage text default '', bankname text default '', branchname text default '', referencenumber text default '', referencedate text default '',
  fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100', ifsccode text default '', btcaddress text default '', btcuserid text default '',
  btclabelname text default '', bitcoinamount text default '0', transactionid text default '', bwafw text default '0', activitybyuser text default '', username text default '')
returns table(strresult text) language sql as $$
  select cmz_adm_credit(1, cmz_int($2), $25, $4, $5, $6, $7, $8, $9, $10, $11, $12, $17, $24) where cmz_int($1) = 1
$$;
create function usp_ewallet_history_admin(mode text default '1', regno text default '0', type text default '', amount text default '0', remark text default '', paymentmode text default '0',
  paymentmodename text default '', challanimage text default '', bankname text default '', branchname text default '', referencenumber text default '', referencedate text default '',
  fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100', ifsccode text default '', btcaddress text default '', btcuserid text default '',
  btclabelname text default '', bitcoinamount text default '0', transactionid text default '', bwafw text default '0', activitybyuser text default '', username text default '')
returns table(strresult text) language sql as $$
  select cmz_adm_credit(2, cmz_int($2), $25, $4, $5, $6, $7, $8, $9, $10, $11, $12, $17, $24) where cmz_int($1) = 1
$$;

-- ---------------------------------------------------------------------------------------------------- UPS_GETDETAILSUSERNAME (first 50)
create function ups_getdetailsusername(username text default 's') returns table(username_out text, "Username" text) language sql stable as $$
  select m.username::text, m.username::text from member_master m where strpos(lower(m.username), lower(coalesce($1, ''))) > 0 order by m.username limit 50
$$;

-- ---------------------------------------------------------------------------------------------------- USP_MDREQUESTEDWITHDRAWALLIST / USP_UPDATEMDWITHDRAWALSTATUS
-- PORT-NOTE: where TBL_MASTER_DISTRIBUTOR does not exist the merchant number is shown instead of the merchant login.
create function usp_mdrequestedwithdrawallist(startrowindex text default '1', maxrows text default '1000', searchfield text default '', searchvalue text default '', status text default '',
  fromdate text default '', todate text default '', tmdid text default '0', tfmid text default '0')
returns table(rownumber bigint, tmdwrid integer, mdid text, tmdid_out integer, withdrawaldatetime text, withdrawalincurrency text, withdrawalamount numeric, accountholdername text,
  accountnumber text, bankname text, ifscorswiftcode text, withdrawalrate numeric, approvalstatus text, adminactivitydatetime text, adminremarks text, transactionid text,
  activitybyadminyuser text, totalcount bigint) language plpgsql stable as $$
#variable_conflict use_column
declare v_merchants jsonb := '{}';
begin
  if to_regclass('tbl_master_distributor') is not null then
    execute 'select coalesce(jsonb_object_agg(d.tmdid::text, d.loginid), ''{}'') from tbl_master_distributor d where d.tmdid in (select tmdid from tbl_mdwithdrawalrequest)' into v_merchants;
  end if;
  return query
  select * from (
    select row_number() over (order by w.withdrawaldatetime desc, w.tmdwrid desc) rn, w.tmdwrid, coalesce(v_merchants ->> w.tmdid::text, w.tmdid::text), w.tmdid,
      to_char(w.withdrawaldatetime, 'DD Mon YYYY HH24:MI:SS'), w.withdrawalincurrency::text, coalesce(w.withdrawalamount, 0)::numeric, w.accountholdername::text, w.accountnumber::text, w.bankname::text,
      w.ifscorswiftcode::text, coalesce(w.withdrawalrate, 0)::numeric, (case coalesce(w.isapproved, 0) when 0 then 'Pending' when 1 then 'Approved' when 2 then 'Rejected' end),
      to_char(w.adminactivitydatetime, 'DD Mon YYYY HH24:MI:SS'), w.adminremarks::text, w.transactionid::text, w.activitybyadminyuser::text, count(*) over ()
    from tbl_mdwithdrawalrequest w
    where w.status = 1 and w.active = 1
      and (coalesce(cmz_int(usp_mdrequestedwithdrawallist.tmdid), 0) = 0 or w.tmdid = cmz_int(usp_mdrequestedwithdrawallist.tmdid))
      and (coalesce(cmz_int(usp_mdrequestedwithdrawallist.tfmid), 0) = 0 or w.resellerid = cmz_int(usp_mdrequestedwithdrawallist.tfmid))
      and (coalesce(usp_mdrequestedwithdrawallist.status, '') = '' or coalesce(w.isapproved, 0)::text = usp_mdrequestedwithdrawallist.status)
      and (coalesce(usp_mdrequestedwithdrawallist.searchvalue, '') = '' or w.accountholdername = usp_mdrequestedwithdrawallist.searchvalue)
      and (case when coalesce(usp_mdrequestedwithdrawallist.todate, '') = '' and coalesce(usp_mdrequestedwithdrawallist.fromdate, '') = '' then true
                else w.withdrawaldatetime::date between coalesce(cmz_report_date(usp_mdrequestedwithdrawallist.fromdate), cmz_report_date(usp_mdrequestedwithdrawallist.todate))
                     and coalesce(cmz_report_date(usp_mdrequestedwithdrawallist.todate), cmz_report_date(usp_mdrequestedwithdrawallist.fromdate)) end)) x
  where cmz_adm_page(usp_mdrequestedwithdrawallist.startrowindex, usp_mdrequestedwithdrawallist.maxrows, x.rn) order by x.rn;
end $$;

-- PORT-NOTE: an unknown request, another status or a merchant without a wallet is refused (the original answered success).
create function usp_updatemdwithdrawalstatus(status text default '0', remark text default '', tmdwrid text default '0', empusername text default '')
returns table(strresult text, transactionid text) language plpgsql as $$
#variable_conflict use_column
declare
  v_status integer := coalesce(cmz_int(usp_updatemdwithdrawalstatus.status), 0);
  v_trace text := upper(gen_random_uuid()::text);
  v_bal numeric;
  w tbl_mdwithdrawalrequest;
begin
  select x.* into w from tbl_mdwithdrawalrequest x where x.tmdwrid = coalesce(cmz_int(usp_updatemdwithdrawalstatus.tmdwrid), 0) for update;
  if w.tmdwrid is null then return query select 'Request not found!'::text, ''::text; return; end if;
  if w.isapproved = 1 then return query select 'Request Already Approved!'::text, v_trace; return; end if;
  if coalesce(w.isapproved, 0) <> 0 then return query select 'Request Already Rejected!'::text, v_trace; return; end if;
  if v_status not in (1, 2) then return query select 'Invalid status!'::text, v_trace; return; end if;
  if v_status = 1 then
    select coalesce(b.availablebalance, 0) into v_bal from tbl_master_distributor_wallet b where b.tmdid = w.tmdid for update;
    if v_bal is null then return query select 'Merchant wallet not found!'::text, v_trace; return; end if;
    if coalesce(w.withdrawalamount, 0) <= 0 then return query select 'Invalid amount!'::text, v_trace; return; end if;
    update tbl_master_distributor_wallet set creditedbalance = coalesce(creditedbalance, 0) + w.withdrawalamount, availablebalance = v_bal + w.withdrawalamount where tbl_master_distributor_wallet.tmdid = w.tmdid;
    insert into tbl_master_distributor_walletstatements (tmdid, processdate, crdrtype, cr_amount, dr_amount, remarks, old_balance, balance, isactive, status, transactionid, referencenumber, manualremarks)
    values (w.tmdid, fun_getcurrentdate(), 'Cr', w.withdrawalamount, 0, 'CP Point Request Approved', v_bal, v_bal + w.withdrawalamount, 1, 1, v_trace, v_trace, '');
  end if;
  update tbl_mdwithdrawalrequest set isapproved = v_status, adminactivitydatetime = fun_getcurrentdate(), activitybyadminyuser = left(usp_updatemdwithdrawalstatus.empusername, 100),
    adminremarks = left(coalesce(usp_updatemdwithdrawalstatus.remark, ''), 100) where tbl_mdwithdrawalrequest.tmdwrid = w.tmdwrid;
  return query select 'success'::text, v_trace;
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_MANAGESUBSCRIPTIONMASTER (mode 1 list)
-- PORT-NOTE: TBL_PAYITFORWARDREQUEST is joined as in the original: an order without such a row is not listed.
create function usp_managesubscriptionmaster(mode text default '1', plid text default '0', startrowindex text default '1', maxrows text default '100', reqfield text default '0', "asc" text default '1',
  orderbyfield text default '', searchfield text default '', searchvalue text default '', fromdate text default '', todate text default '', username text default '', purchagedate text default '',
  allpackagename text default '', totalpayableamount text default '0', paymentmode text default '', bankname text default '', branchname text default '', referencenumber text default '',
  referencedate text default '', status text default '', loginid text default '', transid text default '', mobile text default '', isdownload text default '0', userid text default '0',
  package text default '', jointype text default '0', userdownlinemember text default '', side text default '0', topupsearching text default '', orderbydate text default '')
returns table(rownumber bigint, tasmid bigint, totalpayable numeric, paymode integer, modename text, regno integer, referencedate_out text, transaction_id text, username_out text, tousername text,
  mobile_out text, shortallpackagename text, allpackagename_out text, puchasedate text, status_out text, totalpaidinyourcurrency numeric, "Username" text, "AllPackageName" text, "ReferenceDate" text,
  "Status" text, "MOBILE" text, recordcount bigint, totalusd bigint) language sql stable as $$
  with f as (
    select a.*, f1.username u_from, f2.username u_to, p.mobile p_mobile, coalesce(a.transaction_id, '') tid,
      case coalesce(a.isapproved, 0) when 1 then 'Cleared' when 2 then 'Rejected' when 3 then 'Canceled' when 0 then 'Pending' end st
    from tbl_allsubscriptionmaster a
    join member_master p on p.regno = a.plid
    join tbl_payitforwardrequest q on q.tasmid = a.tasmid
    join member_master f1 on f1.regno = q.requestfromregno
    join member_master f2 on f2.regno = q.requesttoregno
    where a.status = 1 and cmz_int($1) = 1
      and (coalesce($31, '') not in ('SelfTopup', 'PayItForward') or ($31 = 'SelfTopup') = (f1.username = f2.username))
      and cmz_adm_range(a.puchasedate::date, $10, $11, false)
      and (coalesce($8, '') = '' or coalesce($9, '') = '' or (case when lower($9) = 'transid' then coalesce(a.transaction_id, '') ilike '%' || $8 || '%' else cmz_adm_search(p, $9, $8) end))
      and cmz_adm_in_downline(p.loginid, $29, $30)
      and (coalesce($21, '') = '' or coalesce(a.isapproved, 0)::text = $21)
      and (coalesce(cmz_int($16), 0) = 0 or a.paymentmode = cmz_int($16))
      and (coalesce($27, '') = '' or strpos('~' || coalesce(a.allpackagename, '') || '~', '~' || $27 || '~') > 0)),
  n as (select f.*, row_number() over (order by case when lower($32) = 'asc' then f.puchasedate end, case when lower(coalesce($32, '')) <> 'asc' then f.puchasedate end desc, f.tasmid desc) rn,
               count(*) over () total, sum(coalesce(f.totalpaidinyourcurrency, 0)) over () usd from f)
  select n.rn, n.tasmid, n.totalpayableamount, n.paymentmode, coalesce(nullif(n.modename, ''), 'N/A'), n.regno, to_char(n.puchasedate + interval '1 year', 'DD Mon YYYY'), n.tid, n.u_from, n.u_to, n.p_mobile,
    case when length(n.allpackagename) > 30 then left(n.allpackagename, 29) || '... ' else coalesce(n.allpackagename, '') end, coalesce(n.allpackagename, ''), to_char(n.puchasedate, 'Mon DD YYYY HH12:MI AM'),
    n.st, coalesce(n.totalpaidinyourcurrency, 0), n.u_from, coalesce(n.allpackagename, ''), to_char(n.puchasedate + interval '1 year', 'DD Mon YYYY'), n.st, n.p_mobile, n.total, round(n.usd)::bigint
  from n where cmz_adm_page($3, $4, n.rn) order by n.rn
$$;

create function usp_getsubscriptiondetails(regno text default '1', tasmid text default '0', plid text default '1')
returns table("DATE" text, "TASMID" bigint, "FNAME" text, "LNAME" text, "USERNAME" text, "RegNo" integer, "EMAIL" text, "PHONE" text, "ModeName" text, "BankName" text, "BranchName" text,
  "ReferenceDate" text, "ReferenceNumber" text, "AllPackageName" text, "PuchaseDate" timestamp, "AllPackageAmount" text, "TotalPayableAmount" numeric, "CommentORRemark" text, "ProcessingFee" numeric,
  "IMAGENAME" text, "STATUS" text, "ALLPACKAGEID" text, "SERVICE_TAX" numeric, "WITH_OUT_TAX_AMOUNT" numeric, "INVOICE_NO" text, "SERVICE_TAX_PER" numeric, "Transaction_id" text)
language sql stable as $$
  select to_char(a.puchasedate, 'Mon DD YYYY HH12:MI AM'), a.tasmid, m.fname, coalesce(m.lname, ''), m.username, a.regno, m.loginid, m.mobile, coalesce(nullif(btrim(a.modename), ''), 'N/A'),
    coalesce(nullif(a.bankname, ''), 'N/A'), coalesce(nullif(a.branchname, ''), 'N/A'), coalesce(nullif(a.referencedate, ''), 'N/A'), coalesce(nullif(a.referencenumber, ''), 'N/A'), coalesce(a.allpackagename, ''),
    a.puchasedate, a.allpackageamount, a.totalpayableamount, a.commentorremark, coalesce(a.processingfee, 0), a.imagename, case when a.isapproved = 1 then 'Cleared' else 'Pending' end, a.allpackageid,
    round(a.service_tax, 2), round(a.with_out_tax_amount, 2), a.invoice_no, round(a.service_tax_per, 2), a.transaction_id
  from tbl_allsubscriptionmaster a join member_master m on m.regno = a.regno where a.tasmid = cmz_int($2)
$$;

-- PORT-NOTE: verify / reject only act on a pending order (the originals re-activated approved orders and rejected paid ones). 0 = refused.
create function cmz_adm_verify_payment(tasmid text, remarks text) returns table(intresult integer) language plpgsql as $$
declare v_state integer;
begin
  select coalesce(a.isapproved, 0) into v_state from tbl_allsubscriptionmaster a where a.tasmid = cmz_int($1) and a.status = 1 for update;
  if v_state is distinct from 0 then return query select 0; return; end if;
  return query select p.intresult from usp_paymentmanagement(cmz_int($1)::bigint, coalesce($2, '')) p;
end $$;
create function usp_paymentmanagement1(tasmid text, remarks text) returns table(intresult integer) language plpgsql as $$
declare v_n integer;
begin
  update tbl_allsubscriptionmaster a set isapproved = 2, commentorremark = coalesce($2, '') where a.tasmid = cmz_int($1) and a.status = 1 and coalesce(a.isapproved, 0) = 0;
  get diagnostics v_n = row_count;
  return query select v_n;
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_BANKWITHDRAWLREQUESTREPORT
-- PORT-NOTE: dates are compared as dates (the original compared DD-MM-YYYY strings); the totals use the same rows as the list (they ignored PayMode <> 2).
create function usp_bankwithdrawlrequestreport(withdrawalfromdate text default '', withdrawaltodate text default '', loginid text default '', phone text default '', accountno text default '',
  ifsccode text default '', accountholdername text default '', bankname text default '', branchname text default '', startrowindex text default '1', maxrows text default '10000', mode text default '1',
  username text default '', status text default '', userdownlinemember text default '', side text default '0', totaltds text default '0', totaladminc text default '0',
  sumwithdrawlpoints1 text default '0', totalamt text default '0', orderbydate text default '', name text default '')
returns table("RowNumber" bigint, "Date" text, "EmailId" text, "UserName" text, "FullName" text, "PHONE" text, "WITHDRAWAMOUNT" numeric, "ADMINCHARGE" numeric, "TDS" numeric, "PayableAmount" numeric,
  "AccountNo" text, "AccountHolderName" text, "BankName" text, "BranchName" text, "IFSCCODE" text, "WDID" bigint, "Status" text, "ADMIN_REMARK" text, "ATC_WalletAddress" text, "ActivityByUserId" text,
  "Processing_Fee" numeric, "INCOMETYPENAME" text, "Repurchase" numeric, recordcount bigint, sumwithdrawalamt numeric, "totalTDS" numeric, "TotalAdminC" numeric, "SUMWITHDRAWLPOINTS1" numeric, "TotalAmt" numeric)
language sql stable as $$
  with f as (
    select w.*, m.emailid m_email, m.username m_user, coalesce(m.fname, '') || ' ' || coalesce(m.lname, '') m_name, m.mobile m_mobile,
      h.accountno h_acc, h.accountholdername h_holder, h.bankname h_bank, h.branchname h_branch, h.ifsc h_ifsc,
      coalesce(w.withdrawlpoints, 0) pts, coalesce(w.admincharge, 0) adm, coalesce(w.tds, 0) td
    from tbl_withdrawals w
    join lateral (select x.* from withdrawal_history x where x.wdid = w.wdid order by x.whid limit 1) h on true
    join member_master m on m.regno = w.plid
    where w.plid > 0 and upper(w.status) = 'PENDING' and w.paymode <> 2 and cmz_int($12) = 1
      and (coalesce($1, '') = '' and coalesce($2, '') = '' or w.date::date between coalesce(cmz_report_date($1), cmz_report_date($2)) and coalesce(cmz_report_date($2), cmz_report_date($1)))
      and (coalesce($3, '') = '' or m.emailid ilike '%' || $3 || '%') and (coalesce($4, '') = '' or m.mobile ilike '%' || $4 || '%')
      and (coalesce($5, '') = '' or h.accountno ilike '%' || $5 || '%') and (coalesce($6, '') = '' or h.ifsc ilike '%' || $6 || '%')
      and (coalesce($7, '') = '' or h.accountholdername ilike '%' || $7 || '%') and (coalesce($8, '') = '' or h.bankname ilike '%' || $8 || '%')
      and (coalesce($9, '') = '' or h.branchname ilike '%' || $9 || '%') and (coalesce($13, '') = '' or m.username ilike '%' || $13 || '%')
      and (coalesce($14, '') = '' or upper(w.status) = upper($14)) and (coalesce($22, '') = '' or lower(m.fname) = lower($22))
      and cmz_adm_in_downline(m.loginid, $15, $16)),
  n as (select f.*, row_number() over (order by case when lower($21) = 'asc' then f.date::date end, case when lower(coalesce($21, '')) <> 'asc' then f.date::date end desc, f.wdid desc) rn,
      count(*) over () total, sum(pts) over () s_pts, sum(td) over () s_tds, sum(adm) over () s_adm from f)
  select n.rn, to_char(n.date, 'DD Mon YYYY'), n.m_email, n.m_user, n.m_name, n.m_mobile, n.pts, n.adm, n.td, n.pts - (n.adm + n.td), n.h_acc, n.h_holder, n.h_bank, n.h_branch, coalesce(n.h_ifsc, ''), n.wdid,
    n.status, n.admin_remark, coalesce(n.wallet_address, 'Not Assocaited'), coalesce(n.activitybyuserid, 'N/A'), coalesce(n.processing_fee, 0), coalesce(n.incometypename, ''), coalesce(n.repurchase, 0),
    n.total, n.s_pts, n.s_tds, n.s_adm, n.s_pts, n.s_pts - n.s_tds - n.s_adm
  from n where cmz_adm_page($10, $11, n.rn) order by n.rn
$$;

-- ---------------------------------------------------------------------------------------------------- USP_BANKWITHDRAWAL_APPROVEORREJECT (modes 1 paid, 2 rejected, 3 hold, 4 pending)
-- PORT-NOTE: paid / rejected is final for every mode (the original let hold / pending reopen a paid request, which could then be rejected and refunded).
-- PORT-NOTE: a rejection goes back to the wallet the money came from (INCOMETYPE 2 coin, 5 shopping, else commission); the original always credited commission.
create function usp_bankwithdrawal_approveorreject(wdid text default '0', mode text default '0', activitybyuserid text default '', paidmode text default '0', remark text default '',
  transaction text default '', paiddate text default '', sendby text default '') returns table(strresult text, intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_mode integer := coalesce(cmz_int(usp_bankwithdrawal_approveorreject.mode), 0);
  v_pm integer := coalesce(cmz_int(usp_bankwithdrawal_approveorreject.paidmode), 0);
  v_rem text := left(coalesce(usp_bankwithdrawal_approveorreject.remark, ''), 100);
  v_act text := usp_bankwithdrawal_approveorreject.activitybyuserid;
  v_tran text := coalesce(usp_bankwithdrawal_approveorreject.transaction, '');
  v_date timestamp := coalesce(cmz_report_date(usp_bankwithdrawal_approveorreject.paiddate)::timestamp, fun_getcurrentdate()::timestamp);
  v_name text;
  v_status text;
  v_imps numeric;
  v_pts numeric;
  v_bal numeric;
  w tbl_withdrawals;
begin
  select x.* into w from tbl_withdrawals x where x.wdid = coalesce(cmz_int(usp_bankwithdrawal_approveorreject.wdid), 0) for update;
  if w.wdid is null then return query select 'WITHDRAWAL REQUEST NOT FOUND !'::text, 0; return; end if;
  if v_mode not in (1, 2, 3, 4) then return query select 'INVALID STATUS !'::text, 0; return; end if;
  if upper(w.status) in ('PAID', 'REJECTED') then
    return query select ('PAYMENT ALREADY ' || upper(w.status) || ' SO YOU CAN NOT ' ||
      (case v_mode when 1 then 'PAY' || (case when upper(w.status) = 'PAID' then ' AGAIN' else '' end) when 2 then 'REJECT IT' || (case when upper(w.status) = 'REJECTED' then ' AGAIN' else '' end) else 'CHANGE IT' end)
      || ' !')::text, 0;
    return;
  end if;
  v_status := (array['PAID', 'REJECTED', 'HOLD', 'PENDING'])[v_mode];
  select coalesce(p.paymode, '') into v_name from tbl_paymode p where p.pmoid = v_pm;
  v_name := coalesce(v_name, '');
  if v_mode = 1 then
    v_imps := case when coalesce(w.withdrawamount, 0) <= 1000 then 10 else 20 end;
    update tbl_withdrawals set status = v_status, paid_status = v_status, activitybyuserid = v_act, withdrawamount = withdrawamount - v_imps, paid_mode = v_pm, paymodename = v_name,
      admin_remark = v_rem, trans_id = v_tran, aprovedate = v_date, impscharge = v_imps where tbl_withdrawals.wdid = w.wdid;
    update withdrawal_history set status = v_status, memberremarks = v_rem, paymode = v_pm::text, paymodename = v_name where withdrawal_history.wdid = w.wdid;
  elsif v_mode in (3, 4) then
    update tbl_withdrawals set status = v_status, paid_status = v_status, activitybyuserid = v_act where tbl_withdrawals.wdid = w.wdid;
    update withdrawal_history set status = v_status, memberremarks = v_rem where withdrawal_history.wdid = w.wdid;
  else
    v_pts := coalesce(w.withdrawlpoints, 0);
    select coalesce(case w.incometype when 2 then p.availablecoinwallet when 5 then p.totalavailableshoppingpoints else p.availablecommissionwallet end, 0) into v_bal
      from member_performance p where p.regno = w.plid for update;
    if v_bal is null then return query select 'MEMBER WALLET NOT FOUND !'::text, 0; return; end if;
    update tbl_withdrawals set status = v_status, paid_status = v_status, rejectamt = v_pts, admin_remark = v_rem, activitybyuserid = v_act, paid_mode = v_pm, paymodename = v_name, trans_id = v_tran,
      aprovedate = v_date where tbl_withdrawals.wdid = w.wdid;
    update withdrawal_history set status = v_status, memberremarks = v_rem, paymode = v_pm::text, paymodename = v_name where withdrawal_history.wdid = w.wdid;
    if w.incometype = 2 then
      update member_performance set withdrawalamount = coalesce(withdrawalamount, 0) - v_pts, availablecoinwallet = v_bal + v_pts, used_coin_wallet = coalesce(used_coin_wallet, 0) - v_pts where regno = w.plid;
      insert into tbl_growthwallet_statement (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal)
      values (w.plid, fun_getcurrentdate(), 'CR', v_pts, 0, 'DUE TO WITHDRAWAL REJECTION', 'DUE TO WITHDRAWAL REJECTION', 0, true, '', 0, v_bal + v_pts, v_bal);
    elsif w.incometype = 5 then
      update member_performance set withdrawalamount = coalesce(withdrawalamount, 0) - v_pts, totalavailableshoppingpoints = v_bal + v_pts, totalusedshoppingpoints = coalesce(totalusedshoppingpoints, 0) - v_pts where regno = w.plid;
      insert into sopping_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal)
      values (w.plid, fun_getcurrentdate(), 'CR', v_pts, 0, 'DUE TO WITHDRAWAL REJECTION', 'DUE TO WITHDRAWAL REJECTION', 0, true, '', 0, v_bal + v_pts, v_bal);
    else
      update member_performance set withdrawalamount = coalesce(withdrawalamount, 0) - v_pts, availablecommissionwallet = v_bal + v_pts, usedcommissionwallet = coalesce(usedcommissionwallet, 0) - v_pts where regno = w.plid;
      insert into money_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal)
      values (w.plid, fun_getcurrentdate(), 'CR', v_pts, 0, 'DUE TO WITHDRAWAL REJECTION', 'DUE TO WITHDRAWAL REJECTION', 0, true, '', 0, v_bal + v_pts, v_bal);
    end if;
  end if;
  return query select 'SUCCESS'::text, 1;
end $$;

-- ---------------------------------------------------------------------------------------------------- USP_GET10LASTRECORD
create function usp_get10lastrecord(wdid text default '0')
returns table("DATE" text, "USERNAME" text, "PHONE" text, "WithDrawlPoints" numeric, "ACCOUNTHOLDERNAME" text, "ACCOUNTNO" text, "BANKNAME" text, "BRANCHNAME" text, "IFSC" text, "STATUS" text)
language sql stable as $$
  select to_char(h.date, 'DD-MM-YYYY'), m.username, m.mobile, coalesce(h.amount, 0), coalesce(h.accountholdername, ''), coalesce(h.accountno, ''), coalesce(h.bankname, ''), coalesce(h.branchname, ''), coalesce(h.ifsc, ''), h.status
  from withdrawal_history h join member_master m on m.regno = h.plid
  where h.plid = (select x.plid from withdrawal_history x where x.wdid = cmz_int($1) limit 1) and h.wdid <> cmz_int($1) and upper(h.status) <> 'PENDING' order by h.date desc limit 10
$$;

-- ---------------------------------------------------------------------------------------------------- GET_ADMINATCDETAILS
-- PORT-NOTE: the coin panel is hidden in the view; blank ids keep the page from calling the external coin API. The coin payout
--   (USP_ATCTRANSFER, USP_WITHDRAWAL_APPROVEORREJECT) and the bank club file (USP_CLUBHISTORY, USP_TRANSACTION_COUNT) have no visible button and are not ported.
create function get_adminatcdetails() returns table(atc_walletaddress text, atcuserid text, inr numeric) language sql stable as $$
  select ''::text, ''::text, coalesce((select r.inr from tbl_atc_inr_ratio_master r limit 1), 0)::numeric
$$;

-- ---------------------------------------------------------------------------------------------------- SP_ERRORLOG_FRONTEND (admin API errors were lost without it)
create function sp_errorlog_frontend(number text, description text, procedurename text, errorline text, url text, panel text) returns void language sql as $$
  insert into tbl_errorlog (number, description, procedurename, errorstate, errorseverity, errorline, errortime, status, url, panel)
  values (cmz_int($1), left($2, 500), left($3, 500), 0, 0, cmz_int($4), fun_getcurrentdate(), 1, left($5, 500), left($6, 100))
$$;

commit;
