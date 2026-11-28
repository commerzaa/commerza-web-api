-- Package purchase ("Buy Package", payment mode 14 = top-up wallet): PostgreSQL versions of the db_affiliate procedure chain.
-- Callers: src/modules/cluster-package.js (PurchaseKitOrPackage), member/subscribe-us.js, merchant / franchise / portal
-- make-payment pages (usp_allsubscriptionmaster); admin investment-history.js and subscription-requests.js (usp_paymentmanagement).
--   usp_allsubscriptionmaster                   <- dbo.USP_ALLSUBSCRIPTIONMASTER                  (order + payment + activation)
--   usp_paymentmanagement                       <- dbo.USP_PAYMENTMANAGEMENT                      (approve order, invoice number)
--   usp_monthlysubscription                     <- dbo.USP_MONTHLYSUBSCRIPTION                    (activate member, queue BV, ROI)
--   usp_auto_fill_matrix_with_cross_leg         <- dbo.USP_AUTO_FILL_MATRIX_WITH_CROSS_LEG        (matrix plans; no-ops while
--   usp_auto_fill_matrix_with_cross_leg_newid   <- dbo.USP_AUTO_FILL_MATRIX_WITH_CROSS_LEG_NEWID   switched off in
--   usp_auto_fill_matrix_without_cross_leg      <- dbo.USP_AUTO_FILL_MATRIX_WITHOUT_CROSS_LEG      TBL_ACTIVE_MATRIXSETING)
--   usp_managepayitforward                      <- dbo.USP_MANAGEPAYITFORWARD                     (who paid for whom)
--
-- What a purchase does: records the order (TBL_ALLSUBSCRIPTIONMASTER), approves it with an invoice number, activates the
-- member (ACTIVE, KID, DOC), queues the package business volume in TBL_TEMPDIRECTINCOMEDISTRIBUTION for the payout job
-- (no commission is paid here), creates the ROI record (TBL_GROWTHMASTER), raises the withdrawal limit, debits the payer's
-- wallet with a TBL_FUND_HISTORY line, and places the member in the auto-fill matrices when those plans are on.
-- Package rates (BV %, ROI, binary rate, service tax, handling charge, shopping credit, withdrawal limit %) come from
-- TBL_SUBSCRIPTIONMASTER by package id; where a package has no row there, those amounts are 0 (as in T-SQL).
--
-- Differences from T-SQL (deliberate):
--   * the final matrix loop (WHILE @TOTALCOUNT>=@COUNT) never ended when the member was already in the new-joining matrix
--     (a second purchase hung the request); it now runs at most once.
--   * missing settings no longer fail every purchase: no TBL_ATC_INR_RATIO_MASTER rate -> rate 1; no 'PackageMultipleOf'
--     -> no multiple rule; no 'Invoiceinitials' -> 'INV' (T-SQL produced a divide-by-zero or a NULL invoice number).
--   * the coin-wallet (mode 12) re-check after tax compared against the top-up wallet balance (always 0 there, so mode 12
--     always failed); it compares against the coin wallet now.
--   * the payer's wallet row is locked for the purchase; the transaction password is not stored on the order (T-SQL kept
--     the value sent by the page in TRANSACTIONPASSWORD).
--   * a failing matrix placement is logged (TBL_JOINGCALLLOG) and does not cancel the purchase.
--   * approving an order that is already approved (usp_paymentmanagement) returns 1 without activating it a second time.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_purchase_procs.sql

begin;

-- one SETTINGS value (LIMITS) by caption; p_active_only = only when ACTIVE
create or replace function cmz_setting(p_caption text, p_active_only boolean default true) returns numeric language sql stable as $$
  select s.limits from settings s where s.caption = p_caption and (not p_active_only or s.active is true) limit 1
$$;

-- ===== Matrix placement (auto-fill plans) ===============================================================================
-- Cross-leg matrix: the member is placed under the plan's current "next root"; the next root moves on when it is full.
-- p_newjoining: the new-joining copy of the plan (its own settings / status tables, with left / right child ids).
create or replace function cmz_cross_leg_place(p_regno bigint, p_newjoining boolean) returns varchar language plpgsql as $$
declare
  v_settings text := case when p_newjoining then 'tbl_active_matrixseting_newjoining' else 'tbl_active_matrixseting' end;
  v_status   text := case when p_newjoining then 'tbl_auto_fill_matrix_with_cross_legmemberstatus_newjoining' else 'tbl_auto_fill_matrix_with_cross_legmemberstatus' end;
  v_on integer; v_width integer; v_root varchar; v_next varchar; v_new varchar; v_sponsor varchar; v_children text; v_side integer := 0; v_count integer;
begin
  if to_regclass(v_settings) is null or to_regclass(v_status) is null then return 'Auto Fill With cross leg not active in system.'; end if;
  execute format('select coalesce(autofillmatrixwithcrosslegstatus::int, 0), coalesce(autofillmatrixwithcrosslegwidth::int, 0),
                         rootidtobefetchfornextjoiningforautofillmatrixwithcrossleg from %I where coalesce(isactive::int, 0) = 1 limit 1', v_settings)
    into v_on, v_width, v_root;
  if coalesce(v_on, 0) <> 1 or coalesce(v_width, 0) <= 0 then return 'Auto Fill With cross leg not active in system.'; end if;

  select m.loginid, m.sponserid into v_new, v_sponsor from member_master m where m.regno = p_regno;
  v_new := coalesce(v_new, ''); v_root := coalesce(v_root, '');
  if p_newjoining then
    execute format('select coalesce(allchildid, '''') from %I where loginid = $1', v_status) into v_children using v_root;
    v_side := case when coalesce(v_children, '') = '' then 1 else 2 end;
  end if;
  execute format('update %I set allchildid = coalesce(allchildid, '''') || (case when coalesce(allchildid, '''') = '''' then $1 else '','' || $1 end),
                 noofchild = coalesce(noofchild, 0) + (case when $1 = '''' then 0 else 1 end) where loginid = $2', v_status) using v_new, v_root;
  if p_newjoining then
    execute format('update %I set leftid = case when $1 = 1 then $2 else leftid end, rightid = case when $1 = 2 then $2 else rightid end
                    where loginid = $3', v_status) using v_side, v_new, v_root;
    execute format('insert into %I (plid, loginid, rootid, allchildid, noofchild, sponserid, side, leftid, rightid) values ($1, $2, $3, '''', 0, $4, $5, '''', '''')', v_status)
      using p_regno, v_new, v_root, v_sponsor, v_side;
  else
    execute format('insert into %I (plid, loginid, rootid, allchildid, noofchild, sponserid) values ($1, $2, $3, '''', 0, $4)', v_status)
      using p_regno, v_new, v_root, v_sponsor;
  end if;

  if v_width = 1 then
    v_next := v_new;
  else
    execute format('select coalesce(noofchild, 0) from %I where loginid = $1', v_status) into v_count using v_root;
    if coalesce(v_count, 0) >= v_width then
      -- a sibling of the current root with room, else the oldest member with room
      execute format('select loginid from %I where coalesce(noofchild, 0) < $1 and rootid in (select rootid from %I where loginid = $2) order by tafmmsid limit 1',
                     v_status, v_status) into v_next using v_width, v_root;
      if v_next is null then
        execute format('select loginid from %I where coalesce(noofchild, 0) < $1 order by tafmmsid limit 1', v_status) into v_next using v_width;
      end if;
    else
      v_next := v_root;
    end if;
  end if;
  execute format('update %I set rootidtobefetchfornextjoiningforautofillmatrixwithcrossleg = $1', v_settings) using v_next;
  return 'success';
end $$;

create or replace function usp_auto_fill_matrix_with_cross_leg(regno bigint default 3)
returns table (stroutput varchar) language plpgsql as $$
declare v_out varchar;
begin
  begin
    v_out := cmz_cross_leg_place(usp_auto_fill_matrix_with_cross_leg.regno, false);
  exception when others then
    raise warning 'usp_auto_fill_matrix_with_cross_leg(%): %', usp_auto_fill_matrix_with_cross_leg.regno, sqlerrm;
    v_out := 'error';
  end;
  perform cmz_joingcalllog(usp_auto_fill_matrix_with_cross_leg.regno, 'auto_fill_matrix_with_cross_leg', v_out);
  return query select v_out;
end $$;

create or replace function usp_auto_fill_matrix_with_cross_leg_newid(regno bigint default 3)
returns table (stroutput varchar) language plpgsql as $$
declare v_out varchar;
begin
  begin
    v_out := cmz_cross_leg_place(usp_auto_fill_matrix_with_cross_leg_newid.regno, true);
  exception when others then
    raise warning 'usp_auto_fill_matrix_with_cross_leg_newid(%): %', usp_auto_fill_matrix_with_cross_leg_newid.regno, sqlerrm;
    v_out := 'error';
  end;
  perform cmz_joingcalllog(usp_auto_fill_matrix_with_cross_leg_newid.regno, 'auto_fill_matrix_with_cross_leg', v_out);
  return query select v_out;
end $$;

-- Force matrix without cross leg: under the sponsor while the sponsor's matrix is open, otherwise the first open position at
-- the shallowest level of the sponsor's matrix downline (same rules as usp_multi_board_matrix, on its own status table).
create or replace function usp_auto_fill_matrix_without_cross_leg(regno bigint default 0)
returns table (stroutput varchar) language plpgsql as $$
declare
  v_regno bigint := usp_auto_fill_matrix_without_cross_leg.regno;
  v_on integer; v_width integer; v_new varchar; v_sponsor varchar; v_root varchar; v_auto varchar; v_out varchar := 'success';
begin
  begin
    select coalesce(s.autofillmatrixwithoutcrosslegstatus::int, 0), coalesce(s.autofillmatrixwithoutcrosslegwidth::int, 0) into v_on, v_width
    from tbl_active_matrixseting s where coalesce(s.isactive::int, 0) = 1 limit 1;
    if coalesce(v_on, 0) <> 1 or coalesce(v_width, 0) <= 0 then
      v_out := 'Auto Fill Without cross leg not active in system.';
    else
      select m.loginid, m.sponserid into v_new, v_sponsor from member_master m where m.regno = v_regno;
      v_new := coalesce(v_new, '');
      if exists (select 1 from tbl_auto_fill_matrix_without_cross_legmemberstatus s where coalesce(s.matrixfull::int, 0) = 0 and s.loginid = v_sponsor) then
        v_root := v_sponsor;
      else
        drop table if exists pg_temp.cmz_fm_temp;
        create temp table cmz_fm_temp on commit drop as
          with recursive el as (
            select b.loginid::varchar as loginid, b.plid::bigint as regno, b.rootid::varchar as rootid, 1 as emplevel
            from tbl_auto_fill_matrix_without_cross_legmemberstatus b
            where b.rootid = v_sponsor and coalesce(b.rootid, '0') <> '0' and b.rootid <> ''
            union all
            select e.loginid::varchar, e.plid::bigint, e.rootid::varchar, el.emplevel + 1
            from tbl_auto_fill_matrix_without_cross_legmemberstatus e join el on e.rootid = el.loginid
            where coalesce(e.rootid, '0') <> '0' and e.rootid <> '' and e.rootid <> e.loginid
          )
          select el.* from el join member_performance mp on mp.loginid = el.loginid;
        delete from cmz_fm_temp t where t.emplevel <> (select min(t2.emplevel) from cmz_fm_temp t2);
        if not exists (select 1 from tbl_auto_fill_matrix_without_cross_legmemberstatus s
                       where s.sponserid = v_sponsor and coalesce(s.matrixfull::int, 0) = 0 and s.rootid in (select t.loginid from cmz_fm_temp t)) then
          select t.loginid into v_root from cmz_fm_temp t order by t.regno limit 1;
        else
          select s.loginid into v_root from tbl_auto_fill_matrix_without_cross_legmemberstatus s
          where s.loginid in (select t.loginid from cmz_fm_temp t) and s.loginid <> v_sponsor
            and s.loginid not in (select s2.rootid from tbl_auto_fill_matrix_without_cross_legmemberstatus s2
                                  where s2.rootid in (select t.loginid from cmz_fm_temp t) and s2.rootid is not null)
          order by s.plid limit 1;
          if v_root is null then
            select s.rootid into v_root from tbl_auto_fill_matrix_without_cross_legmemberstatus s
            where s.rootid in (select t.loginid from cmz_fm_temp t)
            group by s.rootid having count(s.rootid) < v_width order by count(s.rootid), min(s.plid) limit 1;
          end if;
        end if;
      end if;
      v_root := coalesce(v_root, '');
      update tbl_auto_fill_matrix_without_cross_legmemberstatus set
        allchildid = coalesce(allchildid, '') || (case when coalesce(allchildid, '') = '' then v_new else ',' || v_new end),
        noofchild = coalesce(noofchild, 0) + (case when v_new = '' then 0 else 1 end)
      where loginid = v_root;
      insert into tbl_auto_fill_matrix_without_cross_legmemberstatus (plid, loginid, rootid, allchildid, noofchild, sponserid, date)
      values (v_regno, v_new, v_root, '', 0, v_sponsor, now());
      update tbl_auto_fill_matrix_without_cross_legmemberstatus set matrixfull = '1'
      where coalesce(matrixfull::int, 0) = 0
        and loginid in (select s.loginid from tbl_auto_fill_matrix_without_cross_legmemberstatus s where coalesce(s.noofchild, 0) >= v_width);
    end if;
  exception when others then
    raise warning 'usp_auto_fill_matrix_without_cross_leg(%): %', v_regno, sqlerrm;
    v_out := 'error';
  end;
  perform cmz_joingcalllog(v_regno, 'auto_fill_matrix_without_cross_leg', v_out);
  return query select v_out;
end $$;

-- ===== Pay it forward ===================================================================================================
create or replace function usp_managepayitforward(fromregno bigint default 0, toregno bigint default 0, transaction_id text default '')
returns table (intresult varchar) language plpgsql as $$
declare v_tasmid bigint;
begin
  select a.tasmid into v_tasmid from tbl_allsubscriptionmaster a where a.transaction_id = usp_managepayitforward.transaction_id order by a.tasmid desc limit 1;
  insert into tbl_payitforwardrequest (requestfromregno, requesttoregno, tasmid, status, isactive, date)
  values (usp_managepayitforward.fromregno, usp_managepayitforward.toregno, v_tasmid, 1, 1, now());
  if usp_managepayitforward.fromregno <> usp_managepayitforward.toregno then
    update tbl_allsubscriptionmaster set ispayitforward = 1 where tasmid = v_tasmid;
  end if;
  return query select 'success'::varchar;
exception when others then
  return query select 'error'::varchar;
end $$;

-- ===== Activation of one package ========================================================================================
create or replace function usp_monthlysubscription(
  plid bigint default 0, paymentmode integer default 0, paymentmodename text default '', paymentstatus integer default 0, bankname text default '',
  branchname text default '', referenceno text default '', referencedate text default '', commentorremark text default '', tsmid integer default 0,
  pakcage_name text default '', package_amt numeric default 0, tasmid bigint default 0)
returns table (intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_plid   bigint := usp_monthlysubscription.plid;
  v_tsmid  integer := usp_monthlysubscription.tsmid;
  v_tasmid bigint := usp_monthlysubscription.tasmid;
  v_amt    numeric := coalesce(usp_monthlysubscription.package_amt, 0);
  v_growth boolean := true;
  v_intro  bigint;
  v_with_tax numeric; v_bv numeric; v_taxflag integer; v_binrate numeric; v_invoice varchar;
  v_roitype numeric; v_perday numeric; v_perweek numeric; v_permonth numeric; v_periods numeric; v_cap numeric; v_hold integer;
  v_rate numeric := 0; v_days integer := 0; v_maxret numeric := 0;
  v_shop numeric; v_old numeric; v_cup numeric; v_wlp numeric;
begin
  if exists (select 1 from settings s where s.caption = 'ISMULTIROI' and s.active is true)
     and exists (select 1 from tbl_allsubscriptionmaster a where a.regno = v_plid and coalesce(a.isordercanceled, 0) = 0 and a.tasmid <> v_tasmid) then
    v_growth := false;   -- one ROI per member when multi-ROI is on (T-SQL tested the order table, which already held this order)
  end if;

  insert into tbl_membersubscriptionaccount (plid, noofdaysforactivation, activationdate, tilldate, tsmid, allocatednoofsms, remainnoofsms,
    allocatednoofemail, remainnoofemail, allocatednoofwhatsupmessage, remainnoofwhatsupmessage, paymentmode, paymentmodename, paymentstatus,
    bankname, branchname, referenceno, referencedate, activitydate, isactive, status, commentorremark, noofkeyword, noofcity, allocatednoofhits,
    remainnoofhits)
  select v_plid, sm.noofdaysforactivation, current_date, current_date + coalesce(sm.noofdaysforactivation, 0), sm.tsmid, sm.noofsms, sm.noofsms,
         sm.noofemail, sm.noofemail, sm.noofwhatsupmessage, sm.noofwhatsupmessage, usp_monthlysubscription.paymentmode,
         usp_monthlysubscription.paymentmodename, 1, usp_monthlysubscription.bankname, usp_monthlysubscription.branchname,
         usp_monthlysubscription.referenceno, cmz_date(usp_monthlysubscription.referencedate), now(), 1, 1, usp_monthlysubscription.commentorremark,
         sm.noofkeywords, sm.noofcities, sm.noofhits, sm.noofhits
  from tbl_subscriptionmaster sm where sm.status = 1 and sm.tsmid = v_tsmid limit 1;

  select coalesce(m.introregno, 0) into v_intro from member_master m where m.regno = v_plid;
  if coalesce(v_intro, 0) > 0 or v_plid = 1 then
    select coalesce(sm.isservicetaxaddedforbinaryvolume, 0), coalesce(sm.bvpercentage, 0) into v_taxflag, v_bv
    from tbl_subscriptionmaster sm where sm.tsmid = v_tsmid;
    v_taxflag := coalesce(v_taxflag, 0); v_bv := coalesce(v_bv, 0);
    select a.totalpaidinyourcurrency into v_with_tax from tbl_allsubscriptionmaster a where a.tasmid = v_tasmid;
    v_with_tax := coalesce(v_with_tax, 0);

    update member_master set active = true, kid = v_tsmid, kitprice = coalesce(kitprice, 0) + v_bv where regno = v_plid;
    update member_master set doc = now() where regno = v_plid;   -- T-SQL: set on every activation (ACTIVE was just set)

    insert into tbl_tempdirectincomedistribution (regno, tsmid, package_amt, inserteddate, status, isactive, tasmid, isdirectcomedistributed,
      package_salesvolume_with_tax, package_salesvolume_without_tax, isservicetaxaddedforbinaryvolume)
    values (v_plid, v_tsmid, v_bv, now(), 1, 1, v_tasmid, 0, v_with_tax, v_bv, v_taxflag);

    v_binrate := case when exists (select 1 from settings s where s.caption = 'BINARYINCOME' and s.active is false)
                      then (select coalesce(sm.binaryincomepercentage, 0) from tbl_subscriptionmaster sm where sm.tsmid = v_tsmid)
                      else coalesce(cmz_setting('BINARYINCOME', false), 0) end;
    update member_performance set binaryrate = greatest(coalesce(binaryrate, 0), coalesce(v_binrate, 0)) where regno = v_plid;

    select a.invoice_no into v_invoice from tbl_allsubscriptionmaster a where a.allpackageid = v_tsmid::text and a.regno = v_plid order by a.tasmid desc limit 1;
    select r.roidistributedtypetype, r.roi_percentageperday, r.roi_percentageperweek, r.roi_percentagepermonth, r.noofdayweekmonthroi, r.roimaxcapping, r.hold
      into v_roitype, v_perday, v_perweek, v_permonth, v_periods, v_cap, v_hold
    from tbl_roimaster r where r.tsmid = v_tsmid limit 1;
    if coalesce(v_roitype, 0) in (1, 2) then
      if coalesce(v_perday, 0) <> 0 then v_maxret := v_cap; v_days := coalesce(v_periods, 0); v_rate := v_perday;
      elsif coalesce(v_perweek, 0) <> 0 then v_maxret := v_cap; v_days := coalesce(v_periods, 0) * 7; v_rate := v_perweek / 7;
      elsif coalesce(v_permonth, 0) <> 0 then v_maxret := v_cap; v_days := coalesce(v_periods, 0) * 30; v_rate := v_permonth / 30;
      end if;
    end if;
    if v_growth then
      insert into tbl_growthmaster (regno, invest_amount, invest_date, last_update, dailygrowth_rate, updated_dailygrowth_rate, growthdays, paiddays,
        maxreturn, currentgrowth_day, currentreturn, status, investid, withdrawal_amount, current_amount, kid, remaindays, tasmid)
      values (v_plid, v_amt, now(), now() + make_interval(days => coalesce(v_hold, 0)), coalesce(v_rate, 0), 0, coalesce(v_days, 0), 0,
        coalesce(v_maxret, 0), 0, 0, true, v_invoice, 0, 0, v_tsmid, coalesce(v_days, 0), v_tasmid);
    end if;

    -- shopping wallet credit for the package
    if exists (select 1 from settings s where s.caption = 'SHOPPING WALLET' and s.active is true) then
      select coalesce(sm.shoppingincome, 0) into v_shop from tbl_subscriptionmaster sm where sm.tsmid = v_tsmid;
      select coalesce(p.totalavailableshoppingpoints, 0) into v_old from member_performance p where p.regno = v_plid;
      insert into sopping_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, transactiontype)
      values (v_plid, now(), 'Cr', coalesce(v_shop, 0), 0, 'Shopping wallet credited against your package', 'Shopping wallet credited against your package',
              0, true, '', 0, coalesce(v_old, 0) + coalesce(v_shop, 0), coalesce(v_old, 0), 1);
      update member_performance set totalavailableshoppingpoints = coalesce(totalavailableshoppingpoints, 0) + coalesce(v_shop, 0) where regno = v_plid;
    end if;
    -- coupon wallet credit (amount = SETTINGS 'CUPPON WALLET' LIMITS)
    if exists (select 1 from settings s where s.caption = 'CUPPON WALLET' and s.active is true) then
      v_cup := coalesce(cmz_setting('CUPPON WALLET'), 0);
      select coalesce(p.totalavailablecupponwallet, 0) into v_old from member_performance p where p.regno = v_plid;
      insert into sopping_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, transactiontype)
      values (v_plid, now(), 'Cr', v_cup, 0, 'Cuppon wallet credited against your package', 'Cuppon wallet credited against your package',
              0, true, '', 0, coalesce(v_old, 0) + v_cup, coalesce(v_old, 0), 2);
      update member_performance set totalavailablecupponwallet = coalesce(totalavailablecupponwallet, 0) + v_cup where regno = v_plid;
    end if;

    select coalesce(sm.withdrawallimitpercentage, 0) into v_wlp from tbl_subscriptionmaster sm where sm.tsmid = v_tsmid;
    update member_performance set withdrawallimit = coalesce(withdrawallimit, 0) + (coalesce(v_wlp, 0) * v_with_tax / 100),
                                  depositedatc = coalesce(depositedatc, 0) + v_amt,
                                  depositedamount = coalesce(depositedamount, 0) + v_with_tax
    where regno = v_plid;
  end if;
  return query select 1;
end $$;

-- ===== Approve an order =================================================================================================
-- Legacy parameter names (@TASMID, @REMARKS; @IntResult returned as a column): also called by the admin approval screens.
-- 1 = approved, 100 = reference number already used, 0 = failed. Errors roll back this call's changes.
create or replace function usp_paymentmanagement(tasmid bigint default 12, remarks text default '')
returns table (intresult integer) language plpgsql as $$
#variable_conflict use_column
declare
  v_tasmid bigint := usp_paymentmanagement.tasmid;
  o record;
  v_ids text[]; v_prices text[]; v_i integer;
  v_fy text; v_last text; v_num bigint; v_invoice text; v_prefix text;
begin
  select a.* into o from tbl_allsubscriptionmaster a where a.tasmid = v_tasmid for update;
  if not found then return query select 0; return; end if;
  -- already approved: report success without activating again (T-SQL re-ran the activation, queuing the business volume and
  -- the ROI record a second time)
  if coalesce(o.isapproved, 0) = 1 then return query select 1; return; end if;

  if coalesce(o.referencenumber, '') <> '' and (
       exists (select 1 from tbl_allsubscriptionmaster a where a.referencenumber = o.referencenumber and a.status = 1 and coalesce(a.isapproved, 0) not in (0, 2, 3))
    or exists (select 1 from tbl_fund_history f where f.referencenumber = o.referencenumber and coalesce(f.isverifiedbyadmin, 0) not in (0, 2))
    or exists (select 1 from tbl_atc_fund_history f where f.referencenumber = o.referencenumber and coalesce(f.isverifiedbyadmin, 0) not in (0, 2))) then
    return query select 100; return;
  end if;

  begin
    -- one activation per package of the order (ids / prices are '~'-separated; T-SQL forced every package to type 1)
    v_ids := string_to_array(coalesce(o.allpackageid, ''), '~');
    v_prices := string_to_array(coalesce(o.allpackageamount, ''), '~');
    for v_i in 1 .. coalesce(array_length(v_ids, 1), 0) loop
      if btrim(v_ids[v_i]) ~ '^\d+$' then
        perform usp_monthlysubscription(
          plid => o.plid::bigint, paymentmode => o.paymentmode, paymentmodename => o.modename, paymentstatus => o.status,
          bankname => o.bankname, branchname => o.branchname, referenceno => o.referencenumber, referencedate => o.referencedate,
          commentorremark => o.commentorremark, tsmid => btrim(v_ids[v_i])::int, pakcage_name => 'Monthly Subscription',
          package_amt => case when btrim(coalesce(v_prices[v_i], '')) ~ '^\d+(\.\d+)?$' then btrim(v_prices[v_i])::numeric else 0 end,
          tasmid => v_tasmid);
      end if;
    end loop;

    -- invoice number <initials>/<financial year>/I<serial>
    v_fy := case when extract(month from now()) <= 3
                 then lpad(((extract(year from now())::int - 1) % 100)::text, 2, '0') || '-' || lpad((extract(year from now())::int % 100)::text, 2, '0')
                 else lpad((extract(year from now())::int % 100)::text, 2, '0') || '-' || lpad(((extract(year from now())::int + 1) % 100)::text, 2, '0') end;
    select regexp_replace(a.invoice_no, '^.*/I?', '') into v_last
    from tbl_allsubscriptionmaster a where coalesce(a.invoice_no, '') <> '' and a.isapproved = 1 and a.invoice_no like '%/%'
    order by a.tasmid desc limit 1;
    v_num := case when coalesce(v_last, '') ~ '^\d+$' then v_last::bigint + 1 else 1 end;
    select s.clubcond into v_prefix from settings s where s.caption = 'Invoiceinitials' limit 1;
    v_invoice := coalesce(nullif(v_prefix, ''), 'INV') || '/' || v_fy || '/I' || lpad(v_num::text, 4, '0');

    update tbl_allsubscriptionmaster set isapproved = 1, invoice_no = v_invoice, commentorremark = usp_paymentmanagement.remarks, approvaldate = now()
    where tbl_allsubscriptionmaster.tasmid = v_tasmid;
    return query select 1;
  exception when others then
    raise warning 'usp_paymentmanagement(%): %', v_tasmid, sqlerrm;
    return query select 0;
  end;
end $$;

-- ===== Order + payment ==================================================================================================
create or replace function usp_allsubscriptionmaster(
  totalpayableamount text default '0', paymentmode text default '14', modename text default '', commentorremark text default '', regno text default '0',
  imagename text default '', bankname text default '', branchname text default '', referencedate text default '', referencenumber text default '',
  walletid text default '', transactionpassword text default '', googleauthenticationcode text default '', allpackageid text default '',
  allpackagetype text default '', allpackageamount text default '', plid text default '0', allpackagename text default '', processingfee text default '0',
  noofatccoin text default '0', investmentinr text default '0', fromregno text default '0', incometype text default '0',
  memberofdirectincome text default '', sides text default '0', memberofparent text default '')
returns table (intresult varchar, tranids varchar) language plpgsql as $$
#variable_conflict use_column
declare
  num_re   constant text := '^\s*[+-]?\d+(\.\d+)?\s*$';
  v_mode   integer := coalesce(cmz_int(usp_allsubscriptionmaster.paymentmode), 0);
  v_regno  bigint := coalesce(cmz_int(usp_allsubscriptionmaster.regno), 0);
  v_plid   bigint := coalesce(cmz_int(usp_allsubscriptionmaster.plid), 0);
  v_from   bigint := coalesce(cmz_int(usp_allsubscriptionmaster.fromregno), 0);
  v_sides  integer := coalesce(cmz_int(usp_allsubscriptionmaster.sides), 0);
  v_total  numeric := case when coalesce(usp_allsubscriptionmaster.totalpayableamount, '') ~ num_re then btrim(usp_allsubscriptionmaster.totalpayableamount)::numeric else 0 end;
  v_inr    numeric := case when coalesce(usp_allsubscriptionmaster.investmentinr, '') ~ num_re then btrim(usp_allsubscriptionmaster.investmentinr)::numeric else 0 end;
  v_atc    numeric := case when coalesce(usp_allsubscriptionmaster.noofatccoin, '') ~ num_re then btrim(usp_allsubscriptionmaster.noofatccoin)::numeric else 0 end;
  v_fee    numeric := case when coalesce(usp_allsubscriptionmaster.processingfee, '') ~ num_re then btrim(usp_allsubscriptionmaster.processingfee)::numeric else 0 end;
  v_pkgid  text := btrim(coalesce(usp_allsubscriptionmaster.allpackageid, ''));
  v_ref    text := coalesce(usp_allsubscriptionmaster.referencenumber, '');
  v_pkgnum integer := case when btrim(coalesce(usp_allsubscriptionmaster.allpackageid, '')) ~ '^\d+$' then btrim(usp_allsubscriptionmaster.allpackageid)::int end;
  v_hand numeric := 0; v_left varchar; v_right varchar; v_pkid integer; v_multiple numeric; v_hire numeric; v_rate numeric;
  v_pkgamount text; v_wallet numeric := 0; v_coin numeric := 0; v_txn text; v_taxper numeric; v_tax numeric; v_without numeric;
  v_dreg bigint := 0; v_dlogin varchar := ''; v_tasmid bigint; v_ok integer; v_after numeric; v_old numeric; v_for varchar;
begin
  select coalesce(sm.hendlingcharge, 0) into v_hand from tbl_subscriptionmaster sm where sm.tsmid = v_pkgnum;
  v_hand := coalesce(v_hand, 0);

  -- an unplaced member must have room on the chosen side of the parent
  if exists (select 1 from member_master m where m.regno = v_regno and m.rootid = '') then
    select coalesce(m.leftid, ''), coalesce(m.rightid, ''), m.kid into v_left, v_right, v_pkid
    from member_master m where m.username = usp_allsubscriptionmaster.memberofparent;
    if (v_sides = 1 and v_left <> '0' and v_pkid <> 11) or (v_sides = 2 and v_right <> '0' and v_pkid <> 11) then
      return query select 'ParentNotAvailable'::varchar, ''::varchar; return;
    end if;
  end if;

  if cmz_setting('IsMultiplePackagePurchare') = 1
     and exists (select 1 from tbl_allsubscriptionmaster a where a.regno = v_regno and coalesce(a.isordercanceled, 0) = 0) then
    return query select 'IsMultiplePackagePurchare'::varchar, ''::varchar; return;
  end if;
  if cmz_setting('isheigherpackge') = 1 then
    select a.totalpaidinyourcurrency into v_hire from tbl_allsubscriptionmaster a
    where a.regno = v_plid and coalesce(a.isordercanceled, 0) = 0 order by a.totalpaidinyourcurrency desc nulls last limit 1;
    if v_hire is not null and v_total <= v_hire then
      return query select 'HirePackageCondision'::varchar, ''::varchar; return;
    end if;
  end if;
  v_multiple := cmz_setting('PackageMultipleOf', false);
  if coalesce(v_multiple, 0) > 0 and mod(v_total, v_multiple) <> 0 then
    return query select 'InvalidMultiplePackAmount'::varchar, ''::varchar; return;
  end if;

  select r.inr into v_rate from tbl_atc_inr_ratio_master r limit 1;
  if coalesce(v_rate, 0) = 0 then v_rate := 1; end if;
  v_atc := v_atc / v_rate;
  v_pkgamount := trunc(v_atc)::bigint::text;
  if v_inr <> v_total then v_total := v_inr; end if;
  if v_total <= 0 then
    return query select 'Deposit Failed Please Try Again.'::varchar, ''::varchar; return;
  end if;

  -- payer's balance, locked for this purchase
  if v_mode = 14 then
    select coalesce(p.available_fund, 0) into v_wallet from member_performance p where p.regno = v_from for update;
    if v_total + v_hand > coalesce(v_wallet, 0) then return query select 'INSUFUND'::varchar, ''::varchar; return; end if;
  elsif v_mode = 12 then
    select coalesce(p.availablecoinwallet, 0) into v_coin from member_performance p where p.regno = v_from for update;
    if v_atc + v_hand > coalesce(v_coin, 0) then return query select 'INSUFUND'::varchar, ''::varchar; return; end if;
  end if;

  loop
    v_txn := (1000000000 + floor(random() * 8999999999))::bigint::text;
    exit when not exists (select 1 from tbl_allsubscriptionmaster a where a.transaction_id = v_txn and a.status = 1);
  end loop;

  if v_ref <> '' and (
       exists (select 1 from tbl_allsubscriptionmaster a where a.referencenumber = v_ref and a.status = 1 and coalesce(a.isapproved, 0) <> 2)
    or exists (select 1 from tbl_fund_history f where f.referencenumber = v_ref and coalesce(f.isverifiedbyadmin, 0) <> 2)
    or exists (select 1 from tbl_atc_fund_history f where f.referencenumber = v_ref and coalesce(f.isverifiedbyadmin, 0) <> 2)) then
    return query select 'ReferenceUsed'::varchar, ''::varchar; return;
  end if;

  -- service tax on top of the package price
  select coalesce(sm.service_tax_per, 0) into v_taxper from tbl_subscriptionmaster sm where sm.tsmid = v_pkgnum;
  v_without := v_total;
  v_tax := greatest(v_without * coalesce(v_taxper, 0) / 100, 0);
  v_total := v_without + v_tax;
  if (v_mode = 14 and v_total + v_hand > coalesce(v_wallet, 0)) or (v_mode = 12 and v_atc + v_hand > coalesce(v_coin, 0)) then
    return query select 'INSUFUND'::varchar, ''::varchar; return;
  end if;

  -- member who earns the direct income: the named member, else the buyer's sponsor
  if coalesce(usp_allsubscriptionmaster.memberofdirectincome, '') <> '' then
    select coalesce(m.regno, 0), coalesce(m.loginid, '') into v_dreg, v_dlogin from member_master m where m.username = usp_allsubscriptionmaster.memberofdirectincome;
  else
    select coalesce(m.sponserid, '') into v_dlogin from member_master m where m.regno = v_regno;
    select coalesce(m.regno, 0) into v_dreg from member_master m where m.loginid = v_dlogin;
  end if;
  v_dreg := coalesce(v_dreg, 0);
  if v_dreg = v_regno and v_regno > 1 then
    return query select 'InvalidMember'::varchar, ''::varchar; return;
  end if;

  begin
    insert into tbl_allsubscriptionmaster (totalpayableamount, paymentmode, modename, commentorremark, regno, imagename, bankname, branchname,
      referencedate, referencenumber, walletid, transactionpassword, googleauthenticationcode, allpackageid, allpackagetype, allpackageamount,
      puchasedate, isactive, status, plid, allpackagename, transaction_id, service_tax_per, service_tax, with_out_tax_amount, invoice_no,
      processingfee, purchasedatc, totalpaidforatcininr, totalpaidinyourcurrency, coinratewhilepurchased, hendlingcharge, directregno,
      isapproved, isordercanceled)
    values (v_atc, v_mode,
      case v_mode when 1 then 'Credit Card' when 2 then 'Debit Card' when 3 then 'NEFT' when 4 then 'Atm Transfer' when 5 then 'POS Machine'
                  when 6 then 'RTGS' when 7 then 'Cheque' when 8 then 'DD' when 9 then 'CASH' when 11 then 'Coupon' when 12 then 'Coin Wallet'
                  when 13 then 'ATC' when 14 then 'E-Wallet' when 15 then 'IMPS' else 'N/A' end,
      usp_allsubscriptionmaster.commentorremark, v_regno, usp_allsubscriptionmaster.imagename, usp_allsubscriptionmaster.bankname,
      usp_allsubscriptionmaster.branchname, usp_allsubscriptionmaster.referencedate, v_ref, usp_allsubscriptionmaster.walletid, '',
      usp_allsubscriptionmaster.googleauthenticationcode, v_pkgid, usp_allsubscriptionmaster.allpackagetype, v_pkgamount, now(), 1, 1,
      v_plid, usp_allsubscriptionmaster.allpackagename, v_txn, coalesce(v_taxper, 0), v_tax, v_without, '', v_fee, v_atc, v_inr, v_total,
      v_rate, v_hand, v_dreg, 0, 0)
    returning tbl_allsubscriptionmaster.tasmid into v_tasmid;

    if v_mode in (11, 12, 14) then
      select pm.intresult into v_ok from usp_paymentmanagement(tasmid => v_tasmid, remarks => 'Payment auto approved.') pm;
      if coalesce(v_ok, 0) <> 1 then raise exception using errcode = 'P0001', message = 'cmz_payment_failed'; end if;
    end if;

    if v_mode = 12 then
      select coalesce(p.availablecoinwallet, 0) into v_old from member_performance p where p.regno = v_from;
      update member_performance set currentincome = coalesce(currentincome, 0) - (v_atc + v_hand),
             availablecoinwallet = coalesce(availablecoinwallet, 0) - (v_atc + v_hand), used_coin_wallet = coalesce(used_coin_wallet, 0) + (v_atc + v_hand)
      where member_performance.regno = v_from;
      select coalesce(p.availablecoinwallet, 0) into v_after from member_performance p where p.regno = v_from;
      insert into money_statements (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, withdrawlpoints)
      values (v_from, now(), 'Dr', 0, v_atc + v_hand, 'Duducted from coin wallet for deposit', 'Duducted', 0, true, '', 0, v_after, v_old, 0);
    elsif v_mode = 14 then
      insert into tbl_courierstatus (regno, date, prooductname, couriertype, remark, courierstatus, status, tsmid)
      values (v_regno, now(), '', '', '', '0', 1, v_tasmid);
      update member_performance set available_fund = coalesce(available_fund, 0) - (v_total + v_hand), used_fund = coalesce(used_fund, 0) + (v_total + v_hand)
      where member_performance.regno = v_from;
      select coalesce(p.available_fund, 0) into v_after from member_performance p where p.regno = v_from;
      select m.username into v_for from member_master m where m.regno = v_regno;
      insert into tbl_fund_history (regno, type, amount, byuser, date, remark, status, active, generatedby, isverifiedbyadmin, currentbalance)
      values (v_from, 'Dr', v_total + v_hand, v_from, now(), 'Deducted From Wallet Deposit For ' || coalesce(v_for, ''), 1, 1, 1, 1, v_after);

      -- auto-fill matrix placement (each logs and ignores its own failure; no-op while the plan is off)
      if not exists (select 1 from tbl_auto_fill_matrix_with_cross_legmemberstatus s where s.plid = v_regno) and v_total > 0 then
        perform usp_auto_fill_matrix_with_cross_leg(v_regno);
        if not exists (select 1 from tbl_auto_fill_matrix_without_cross_legmemberstatus s where s.plid = v_regno) then
          perform usp_auto_fill_matrix_without_cross_leg(v_regno);
        end if;
      end if;
      if v_total > 0 and not exists (select 1 from tbl_auto_fill_matrix_with_cross_legmemberstatus_newjoining s where s.plid = v_regno) then
        perform usp_auto_fill_matrix_with_cross_leg_newid(v_regno);
      end if;
    end if;
  exception when others then
    if sqlerrm <> 'cmz_payment_failed' then raise warning 'usp_allsubscriptionmaster(%): %', v_regno, sqlerrm; end if;
    return query select 'Deposit Failed Please Try Again.'::varchar, v_txn::varchar; return;
  end;

  if v_mode in (11, 12, 14) then
    return query select ('Thanks for upgrading the account. Your payment activated. Please note your payment Order ID: ' || v_txn)::varchar, v_txn::varchar;
  else
    return query select ('Thanks for upgrading the account. As soon as your payment get confirmed your account will be activated. Please note your payment Order ID: ' || v_txn)::varchar, v_txn::varchar;
  end if;
end $$;

commit;
