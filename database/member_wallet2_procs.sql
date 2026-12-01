-- Member "Income Wallet", "Shopping Wallet" and "Withdrawal" pages: PostgreSQL versions of the db_affiliate procedures.
-- Callers: src/modules/income-wallet.js, src/modules/shpping-wallet.js, src/modules/my-community.js (OnlineShoppingCP_points,
--          MerchantTransferCashback), src/modules/withdrawal.js (BankWithdrawalHistory, withdrawal_request).
--   usp_transactionhistory_commission <- dbo.USP_TRANSACTIONHISTORY_Commission (income wallet statement, MONEY_STATEMENTS)
--   usp_shopingstatementhistory       <- dbo.USP_SHOPINGSTATEMENTHISTORY       (shopping wallet statement, SOPPING_STATEMENTS)
--   sp_userrepurchase_details         <- dbo.SP_userRePurchase_Details         (shopping CP points)
--   sp_usermertant_details            <- dbo.SP_userMERTANT_Details            (merchant cashback)
--   usp_bankwithdrawal_history        <- dbo.USP_BANKWITHDRAWAL_HISTORY
--   usp_bankwithdrawal                <- dbo.USP_BANKWITHDRAWAL                (withdrawal request: debits the wallet)
--
-- Differences from T-SQL (deliberate):
--   * USP_BANKWITHDRAWAL only checked "amount > available balance" when the balance was above zero, so a member with an empty
--     wallet could request any amount and go negative. The balance check now always applies; amounts of 0 or less are
--     refused; the member's balance row is locked during the request.
--   * paging is (page-1)*maxrows+1 .. page*maxrows everywhere; dates accept YYYY-MM-DD and DD-MM-YYYY; "to date" alone means
--     "up to that date".
--   * merchant names come from the db_affiliate copy of PORTAL_MASTER (T-SQL read [db_shopping].dbo.PORTAL_MASTER).
-- Not seeded: withdrawal rules (TBL_TRANSCONDITIONS: minimum, maximum, admin charge %, TDS %) and wallet names
-- (TBL_WALLETTYPE). Without a rule row there is no minimum / maximum and no charges, as in T-SQL.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_wallet2_procs.sql

begin;

-- withdrawal e-mail read after a successful request (withdrawal.js); present but not sent
insert into tbl_emailaction (eid, action_name, email_content, action_status, email_or_sms, api_status, email_send_to, email_send_status, isemailactive, email_subject)
select 39, 'Withdrawal Request', 'Your withdrawal request has been received.', 'Active', 1, 0, 0, 0, false, 'Withdrawal Request'
where not exists (select 1 from tbl_emailaction t where t.eid = 39);

-- ===== Statements =======================================================================================================
drop type if exists cmz_statement_row cascade;
create type cmz_statement_row as (
  rownumber bigint, username varchar, mobile varchar, name varchar, processdate text, crdrtype varchar, cr_amount numeric, dr_amount numeric,
  remark text, old_bal numeric, balance numeric, particular varchar, date timestamp, amount numeric, totalcount bigint,
  cramount numeric, dramount numeric, strresult varchar);

-- p_table: MONEY_STATEMENTS (income wallet) or SOPPING_STATEMENTS (shopping wallet)
create or replace function cmz_statement_list(p_table text, p_regno bigint, p_page integer, p_size integer, p_from date, p_to date,
                                              p_crdr text, p_trtype integer, p_username text, p_particular text, p_ishold integer,
                                              p_asc boolean, p_require_status boolean)
returns setof cmz_statement_row language plpgsql stable as $$
begin
  if to_regclass(p_table) is null then return; end if;
  return query execute format($q$
    with rows as (
      select ms.*, mm.username as u, mm.mobile as mob, mm.fname as nm
      from %I ms join member_master mm on mm.regno = ms.regno
      where (coalesce(ms.cr_amount, 0) > 0 or coalesce(ms.dr_amount, 0) > 0)
        and (not $11 or ms.status is true)
        and ($9 is null or coalesce(ms.ishold, 0) = $9)
        and ($1 = 0 or ms.regno = $1)
        and ($4::date is null or ms.processdate::date >= $4) and ($5::date is null or ms.processdate::date <= $5)
        and ($6 = '' or upper(ms.crdrtype) = upper($6))
        and ($7 <= 0 or ms.transactiontype = $7)
        and ($8 = '' or mm.username = $8)
        and ($10 = '' or ms.type ilike '%%' || $10 || '%%')
    ),
    numbered as (
      select r.*, row_number() over (order by case when $12 then r.processid end asc, case when not $12 then r.processid end desc) as rn,
             count(*) over () as cnt, sum(coalesce(r.cr_amount, 0)) over () as cr, sum(coalesce(r.dr_amount, 0)) over () as dr
      from rows r
    )
    select n.rn, n.u::varchar, n.mob::varchar, n.nm::varchar, to_char(n.processdate, 'YYYY-MM-DD HH24:MI:SS'), n.crdrtype::varchar,
           coalesce(n.cr_amount, 0), coalesce(n.dr_amount, 0), n.remarks, n.old_bal, n.balance, n.type::varchar, n.processdate,
           coalesce(n.cr_amount, 0) + coalesce(n.dr_amount, 0), n.cnt, n.cr, n.dr, 'success'::varchar
    from numbered n
    where n.rn between ($2 - 1) * $3 + 1 and $2 * $3
    order by n.rn$q$,
    p_table)
  using p_regno, p_page, p_size, p_from, p_to, coalesce(p_crdr, ''), coalesce(p_trtype, 0), coalesce(p_username, ''), p_ishold,
        coalesce(p_particular, ''), p_require_status, p_asc;
end $$;

-- MONEY_STATEMENTS has no ISHOLD column; the shared query reads it only when p_ishold is set (SOPPING_STATEMENTS).
create or replace function usp_transactionhistory_commission(
  plid text default '1', fromdate text default '', todate text default '', startrowindex text default '1', maxrows text default '100',
  crdrtype text default '', trtype text default '0', orderbydate text default 'desc', particular text default '')
returns setof cmz_statement_row language plpgsql stable as $$
#variable_conflict use_column
declare v_regno bigint := coalesce(cmz_int(usp_transactionhistory_commission.plid), 0);
begin
  if not exists (select 1 from member_master m where m.regno = v_regno) then v_regno := 0; end if;
  return query
  with rows as (
    select ms.*, mm.username as u, mm.mobile as mob, mm.fname as nm
    from money_statements ms join member_master mm on mm.regno = ms.regno
    where (coalesce(ms.cr_amount, 0) > 0 or coalesce(ms.dr_amount, 0) > 0) and ms.status is true
      and (v_regno = 0 or ms.regno = v_regno)
      and (cmz_report_date(usp_transactionhistory_commission.fromdate) is null or ms.processdate::date >= cmz_report_date(usp_transactionhistory_commission.fromdate))
      and (cmz_report_date(usp_transactionhistory_commission.todate) is null or ms.processdate::date <= cmz_report_date(usp_transactionhistory_commission.todate))
      and (coalesce(usp_transactionhistory_commission.crdrtype, '') = '' or upper(ms.crdrtype) = upper(usp_transactionhistory_commission.crdrtype))
      and (coalesce(usp_transactionhistory_commission.particular, '') = '' or ms.type ilike '%' || usp_transactionhistory_commission.particular || '%')
  ),
  numbered as (
    select r.*, row_number() over (order by case when lower(coalesce(usp_transactionhistory_commission.orderbydate, '')) = 'asc' then r.processid end asc,
                                            case when lower(coalesce(usp_transactionhistory_commission.orderbydate, '')) <> 'asc' then r.processid end desc) as rn,
           count(*) over () as cnt, sum(coalesce(r.cr_amount, 0)) over () as cr, sum(coalesce(r.dr_amount, 0)) over () as dr
    from rows r
  )
  select n.rn, n.u::varchar, n.mob::varchar, n.nm::varchar, to_char(n.processdate, 'YYYY-MM-DD HH24:MI:SS'), n.crdrtype::varchar,
         coalesce(n.cr_amount, 0), coalesce(n.dr_amount, 0), n.remarks, n.old_bal, n.balance, n.type::varchar, n.processdate,
         coalesce(n.cr_amount, 0) + coalesce(n.dr_amount, 0), n.cnt, n.cr, n.dr, 'success'::varchar
  from numbered n
  where n.rn between (greatest(coalesce(cmz_int(usp_transactionhistory_commission.startrowindex), 1), 1) - 1) * greatest(coalesce(cmz_int(usp_transactionhistory_commission.maxrows), 100), 1) + 1
                 and greatest(coalesce(cmz_int(usp_transactionhistory_commission.startrowindex), 1), 1) * greatest(coalesce(cmz_int(usp_transactionhistory_commission.maxrows), 100), 1)
  order by n.rn;
end $$;

create or replace function usp_shopingstatementhistory(
  plid text default '1', fromdate text default '', todate text default '', username text default '', startrowindex text default '1',
  maxrows text default '100', crdrtype text default '', trtype text default '0', incometype text default '1', ishold text default '0',
  orderbydate text default 'desc')
returns setof cmz_statement_row language plpgsql stable as $$
#variable_conflict use_column
declare v_regno bigint := coalesce(cmz_int(usp_shopingstatementhistory.plid), 0);
begin
  if not exists (select 1 from member_master m where m.regno = v_regno) then v_regno := 0; end if;
  return query select * from cmz_statement_list('sopping_statements', v_regno,
    greatest(coalesce(cmz_int(usp_shopingstatementhistory.startrowindex), 1), 1), greatest(coalesce(cmz_int(usp_shopingstatementhistory.maxrows), 100), 1),
    cmz_report_date(usp_shopingstatementhistory.fromdate), cmz_report_date(usp_shopingstatementhistory.todate),
    usp_shopingstatementhistory.crdrtype, coalesce(cmz_int(usp_shopingstatementhistory.trtype), 0), usp_shopingstatementhistory.username, '',
    coalesce(cmz_int(usp_shopingstatementhistory.ishold), 0), lower(coalesce(usp_shopingstatementhistory.orderbydate, '')) = 'asc', false);
end $$;

-- ===== Shopping CP points / merchant cashback ===========================================================================
drop function if exists sp_userrepurchase_details(text, text, text, text, text, text, text, text);
drop type if exists cmz_repurchase_row;
create type cmz_repurchase_row as (
  rownumber bigint, orderdate timestamp, orderno varchar, orderamount numeric, bv numeric, pv numeric, cashback numeric, mobile varchar,
  merchantname varchar, address varchar, merchantmobile varchar, totalcount bigint);

create or replace function sp_userrepurchase_details(
  startrowindex text default '1', maxrows text default '1000', searchfield text default '', searchvalue text default '', rolename text default '',
  fromdate text default '', todate text default '', regno text default '33')
returns setof cmz_repurchase_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(sp_userrepurchase_details.regno), 0);
  v_page  integer := greatest(coalesce(cmz_int(sp_userrepurchase_details.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(sp_userrepurchase_details.maxrows), 1000), 1);
  v_from  date := cmz_report_date(sp_userrepurchase_details.fromdate);
  v_to    date := cmz_report_date(sp_userrepurchase_details.todate);
  v_sv    text := btrim(coalesce(sp_userrepurchase_details.searchvalue, ''));
begin
  return query
  with rows as (
    select rpd.*, mm.mobile as mob, pm.companyname as pm_name, pm.mobileno as pm_mobile,
           row_number() over (order by rpd.rdid desc) as rn, count(*) over () as cnt
    from tbl_repurchasedetails rpd
    join member_master mm on rpd.regno = mm.regno
    left join portal_master pm on pm.pmid = rpd.merchantid
    where rpd.merchantid = 0 and rpd.orderamount > 0
      and (v_regno <= 0 or rpd.regno = v_regno)
      and (v_sv = '' or rpd.orderno ilike '%' || v_sv || '%')
      -- T-SQL: one date alone matched that exact day
      and (v_from is null or (case when v_to is null then rpd.orderdate::date = v_from else rpd.orderdate::date >= v_from end))
      and (v_to is null or (case when v_from is null then rpd.orderdate::date = v_to else rpd.orderdate::date <= v_to end))
  )
  select r.rn, r.orderdate, coalesce(r.orderno, '')::varchar, coalesce(r.orderamount, 0), coalesce(r.bv, 0), coalesce(r.pv, 0),
         coalesce(r.cashback, 0), r.mob::varchar, coalesce(r.pm_name, '')::varchar, ''::varchar, coalesce(r.pm_mobile, '')::varchar, r.cnt
  from rows r
  where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by r.rn;
end $$;

drop function if exists sp_usermertant_details(text, text, text, text, text, text, text);
drop type if exists cmz_merchantcashback_row;
create type cmz_merchantcashback_row as (
  rownumber bigint, totalamount numeric, per numeric, cpoint numeric, amount numeric, orderno varchar, date timestamp, mid integer,
  merchantname varchar, address varchar, merchantmobile varchar, username varchar, name varchar, mobile varchar, emailid varchar, totalcount bigint);

create or replace function sp_usermertant_details(
  regno text default '0', startrowindex text default '1', maxrows text default '1000', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '')
returns setof cmz_merchantcashback_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno bigint := coalesce(cmz_int(sp_usermertant_details.regno), 0);
  v_page  integer := greatest(coalesce(cmz_int(sp_usermertant_details.startrowindex), 1), 1);
  v_size  integer := greatest(coalesce(cmz_int(sp_usermertant_details.maxrows), 1000), 1);
  v_from  date := cmz_report_date(sp_usermertant_details.fromdate);
  v_to    date := cmz_report_date(sp_usermertant_details.todate);
  v_sf    text := upper(coalesce(sp_usermertant_details.searchfield, ''));
  v_sv    text := btrim(coalesce(sp_usermertant_details.searchvalue, ''));
begin
  return query
  with rows as (
    select rpd.*, mm.username as u, mm.fname as nm, mm.mobile as mob, mm.emailid as em, pm.companyname as pm_name, pm.mobileno as pm_mobile,
           row_number() over (order by rpd.mtiwid desc) as rn, count(*) over () as cnt
    from tbl_merchanttranferincomewallet rpd
    join member_master mm on rpd.regno = mm.regno
    left join portal_master pm on pm.plid = rpd.mid
    where (v_regno <= 0 or rpd.regno = v_regno)
      and (v_sv = '' or (v_sf = 'ORDERNO' and rpd.orderno ilike '%' || v_sv || '%') or (v_sf = 'USERNAME' and mm.username ilike '%' || v_sv || '%')
           or (v_sf = 'NAME' and mm.fname ilike '%' || v_sv || '%') or (v_sf = 'MOBILE' and mm.mobile ilike '%' || v_sv || '%')
           or (v_sf = 'EMAILID' and mm.emailid ilike '%' || v_sv || '%')
           or v_sf not in ('ORDERNO', 'USERNAME', 'NAME', 'MOBILE', 'EMAILID'))
      and (v_from is null or (case when v_to is null then rpd.date::date = v_from else rpd.date::date >= v_from end))
      and (v_to is null or (case when v_from is null then rpd.date::date = v_to else rpd.date::date <= v_to end))
  )
  select r.rn, coalesce(r.totalamount, 0), coalesce(r.per, 0), coalesce(r.cpoint, 0), coalesce(r.amount, 0), coalesce(r.orderno, '')::varchar,
         r.date, coalesce(r.mid, 0), coalesce(r.pm_name, '')::varchar, ''::varchar, coalesce(r.pm_mobile, '')::varchar, coalesce(r.u, '')::varchar,
         coalesce(r.nm, '')::varchar, coalesce(r.mob, '')::varchar, coalesce(r.em, '')::varchar, r.cnt
  from rows r
  where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by r.rn;
end $$;

-- ===== Withdrawals ======================================================================================================
drop function if exists usp_bankwithdrawal_history(text, text, text, text, text, text, text, text);
drop type if exists cmz_withdrawalhistory_row;
create type cmz_withdrawalhistory_row as (
  rownumber bigint, username varchar, accountholdername varchar, bankname varchar, branchname varchar, accountno varchar, ifsc varchar,
  status varchar, date timestamp, withdrwalamount numeric, admincharge numeric, amount numeric, tds numeric, netpayable numeric,
  processing_fee numeric, incometypename varchar, repurchase numeric, totalcount bigint);

create or replace function usp_bankwithdrawal_history(
  plid text default '2', startrowindex text default '1', maxrows text default '10', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', status text default '')
returns setof cmz_withdrawalhistory_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno  bigint := coalesce(cmz_int(usp_bankwithdrawal_history.plid), 0);
  v_page   integer := greatest(coalesce(cmz_int(usp_bankwithdrawal_history.startrowindex), 1), 1);
  v_size   integer := greatest(coalesce(cmz_int(usp_bankwithdrawal_history.maxrows), 10), 1);
  v_from   date := cmz_report_date(usp_bankwithdrawal_history.fromdate);
  v_to     date := cmz_report_date(usp_bankwithdrawal_history.todate);
  v_status text := coalesce(usp_bankwithdrawal_history.status, '');
begin
  return query
  with rows as (
    select mm.username as u, wh.accountholdername as ahn, wh.bankname as bn, wh.branchname as brn, wh.accountno as acc, wh.ifsc as ifsc_,
           wh.status as st, wh.date as d, twh.admincharge as ac, twh.withdrawamount as wa, twh.tds as tds_, twh.processing_fee as pf,
           twh.incometypename as itn, twh.repurchase as rp,
           row_number() over (order by twh.date, twh.wdid) as rn, count(*) over () as cnt
    from member_master mm
    join tbl_withdrawals twh on mm.regno = twh.plid
    join withdrawal_history wh on twh.wdid = wh.wdid
    where twh.paymode = 1 and mm.regno = v_regno
      and (v_from is null or wh.date::date >= v_from) and (v_to is null or wh.date::date <= v_to)
      and (v_status not in ('Pending', 'REJECTED', 'PAID') or wh.status = v_status)
  )
  select r.rn, r.u::varchar, r.ahn::varchar, r.bn::varchar, r.brn::varchar, r.acc::varchar, r.ifsc_::varchar, r.st::varchar, r.d,
         coalesce(r.ac, 0) + coalesce(r.wa, 0) + coalesce(r.tds_, 0) + coalesce(r.pf, 0), coalesce(r.ac, 0), coalesce(r.wa, 0) + coalesce(r.tds_, 0),
         coalesce(r.tds_, 0), coalesce(r.wa, 0), coalesce(r.pf, 0), coalesce(r.itn, '')::varchar, coalesce(r.rp, 0), r.cnt
  from rows r
  where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by r.rn;
end $$;

-- Withdrawal request. Wallet types: 3 income (commission) wallet, 2 coin wallet, 5 shopping points.
drop function if exists usp_bankwithdrawal(text, text, text, text, text, text, text, text, text, text, text);
create or replace function usp_bankwithdrawal(
  regno text default '0', amount text default '0', wallettype text default '3', bankname text default '', branchname text default '',
  ifsc text default '', accountholdername text default '', accountnumber text default '', orderid text default '', paymode text default '1',
  acid text default '0')
returns table (strresult varchar, wdidtemp bigint, payableamount varchar) language plpgsql as $$
#variable_conflict use_column
declare
  v_regno  bigint := coalesce(cmz_int(usp_bankwithdrawal.regno), 0);
  v_amount numeric := case when btrim(coalesce(usp_bankwithdrawal.amount, '')) ~ '^[+-]?\d+(\.\d+)?$' then btrim(usp_bankwithdrawal.amount)::numeric end;
  v_wt     integer := coalesce(cmz_int(usp_bankwithdrawal.wallettype), 3);
  v_paymode integer := coalesce(cmz_int(usp_bankwithdrawal.paymode), 1);
  v_avail  numeric;
  v_min numeric := 0; v_max numeric := 0; v_adm numeric := 0; v_tdsp numeric := 0; v_fee numeric := 0;
  v_wtname varchar := '';
  v_total numeric; v_admamt numeric; v_tdsamt numeric; v_feeamt numeric; v_net numeric;
  v_wdid bigint;
  v_after numeric;
begin
  if not exists (select 1 from member_master m where m.regno = v_regno) then
    return query select 'error'::varchar, 0::bigint, ''::varchar; return;
  end if;

  -- balance of the chosen wallet, locked for this request
  select case v_wt when 3 then coalesce(p.availablecommissionwallet, 0) when 2 then coalesce(p.availablecoinwallet, 0)
                   when 5 then coalesce(p.totalavailableshoppingpoints, 0) else 0 end
    into v_avail
  from member_performance p where p.regno = v_regno for update;

  select coalesce(c.minamount, 0), coalesce(c.maxamount, 0), coalesce(c.admincharge, 0), coalesce(c.tds, 0), coalesce(c.extracharge, 0)
    into v_min, v_max, v_adm, v_tdsp, v_fee
  from tbl_transconditions c where c.tcid = v_wt;
  v_min := coalesce(v_min, 0); v_max := coalesce(v_max, 0); v_adm := coalesce(v_adm, 0); v_tdsp := coalesce(v_tdsp, 0); v_fee := coalesce(v_fee, 0);
  select coalesce(w.wallettypename, '') into v_wtname from tbl_wallettype w where w.twtid = v_wt;

  if exists (select 1 from tbl_withdrawals w where w.plid = v_regno and w.incometype = v_wt and w.status = 'Pending') then
    return query select 'Withdrawal is Allready Pending !'::varchar, 0::bigint, ''::varchar; return;
  end if;
  if not exists (select 1 from tbl_member_kyc_details k where k.regno = v_regno and k.allstatus = 2) then
    return query select 'KYC is Allready Pending !'::varchar, 0::bigint, ''::varchar; return;
  end if;
  if v_amount is null or v_amount <= 0 then
    return query select 'Withdrawal Must be Greater than Zero. !'::varchar, 0::bigint, ''::varchar; return;
  end if;
  if v_amount < v_min then
    return query select ('Minimum withdrawal is: ' || v_min::text || ' !')::varchar, 0::bigint, ''::varchar; return;
  end if;
  if v_max > 0 and v_amount > v_max then
    return query select ('Maximum withdrawal is: ' || v_max::text || ' !')::varchar, 0::bigint, ''::varchar; return;
  end if;
  if v_wt not in (2, 3, 5) or v_amount > coalesce(v_avail, 0) then
    return query select 'Exceed withdrawal amount '::varchar, 0::bigint, ''::varchar; return;
  end if;

  v_total  := v_amount;
  v_admamt := v_amount * v_adm / 100;
  v_tdsamt := v_amount * v_tdsp / 100;
  v_feeamt := v_amount * v_fee / 100;
  v_net    := v_amount - (v_admamt + v_tdsamt + v_feeamt);

  insert into tbl_withdrawals (plid, type, crdrtype, withdrawamount, admincharge, tds, paybleamount, remainamount, transamount, date, status,
    remarks, acceptamt, rejectamt, tds_per, admicharge_per, trans_id, acid, withdrawlpoints, tds_section_id, tds_perforadspoints,
    admincharge_perforadspoints, tds_section_id_foradspoints, binaryanddirectwithdrawal, adspointswithdrawal, withdrawlpointsforadspoints,
    tdsforbinaryanddirect, tdsforadspoints, incometype, paymode, paymodename, memberremarks, processing_fee, incometypename, orderid)
  values (v_regno, '', 'Dr', v_net, v_admamt, v_tdsamt, 0, 0, 0, now(), 'Pending', '', 0, 0, v_tdsp, v_adm, gen_random_uuid()::text, 0, v_total,
    0, 0, 0, 0, 0, 0, 0, 0, 0, v_wt, v_paymode, 'Bank', '', v_feeamt, v_wtname, usp_bankwithdrawal.orderid)
  returning wdid into v_wdid;

  insert into withdrawal_history (wdid, plid, crdrtype, amount, trantype, date, remarks, accountholdername, accountno, bankname, branchname, ifsc,
    responsetype, status, tranid, withdrawlpoints, paymode, paymodename, memberremarks)
  values (v_wdid, v_regno, '', v_net, 'Dr', now(), '', usp_bankwithdrawal.accountholdername, usp_bankwithdrawal.accountnumber,
    usp_bankwithdrawal.bankname, usp_bankwithdrawal.branchname, usp_bankwithdrawal.ifsc, '', 'Pending', '', 0, v_paymode::text, 'Bank', '');

  if v_wt = 3 then
    update member_performance set availablecommissionwallet = coalesce(availablecommissionwallet, 0) - v_total,
           usedcommissionwallet = coalesce(usedcommissionwallet, 0) + v_total, withdrawalamount = coalesce(withdrawalamount, 0) + v_total,
           admincharge = coalesce(admincharge, 0) + v_admamt, tds = coalesce(tds, 0) + v_tdsamt
    where member_performance.regno = v_regno;
    select p.availablecommissionwallet into v_after from member_performance p where p.regno = v_regno;
    insert into money_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, withdrawlpoints)
    values (v_regno, now(), 'Dr', 0, v_total, 'BANK WITHDRAWAL', 'BANK WITHDRAWAL', 0, true, '', 0, coalesce(v_after, 0), coalesce(v_after, 0) + v_total, v_total);
  elsif v_wt = 2 then
    update member_performance set availablecoinwallet = coalesce(availablecoinwallet, 0) - v_total,
           used_coin_wallet = coalesce(used_coin_wallet, 0) + v_total, withdrawalamount = coalesce(withdrawalamount, 0) + v_total,
           admincharge = coalesce(admincharge, 0) + v_admamt, tds = coalesce(tds, 0) + v_tdsamt
    where member_performance.regno = v_regno;
    select p.availablecoinwallet into v_after from member_performance p where p.regno = v_regno;
    insert into tbl_growthwallet_statement (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, withdrawlpoints)
    values (v_regno, now(), 'Dr', 0, v_total, 'BANK WITHDRAWAL', 'BANK WITHDRAWAL', 0, true, '', 0, coalesce(v_after, 0), coalesce(v_after, 0) + v_total, v_total);
  else
    update member_performance set totalavailableshoppingpoints = coalesce(totalavailableshoppingpoints, 0) - v_total,
           totalusedshoppingpoints = coalesce(totalusedshoppingpoints, 0) + v_total, withdrawalamount = coalesce(withdrawalamount, 0) + v_total,
           admincharge = coalesce(admincharge, 0) + v_admamt, tds = coalesce(tds, 0) + v_tdsamt
    where member_performance.regno = v_regno;
    select p.totalavailableshoppingpoints into v_after from member_performance p where p.regno = v_regno;
    -- (T-SQL wrote the new balance into OLD_BAL as well; the balance before the withdrawal is used here)
    insert into sopping_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, withdrawlpoints)
    values (v_regno, now(), 'Dr', 0, v_total, 'BANK WITHDRAWAL', 'BANK WITHDRAWAL', 0, true, '', 0, coalesce(v_after, 0), coalesce(v_after, 0) + v_total, v_total);
  end if;

  return query select 'success'::varchar, v_wdid, trunc(v_net)::bigint::text::varchar;
end $$;

commit;
