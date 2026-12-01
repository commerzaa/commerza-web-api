-- Member "Cluster Packages" pages (read side): PostgreSQL versions of the db_affiliate procedures they call.
-- Caller: src/modules/cluster-package.js (buyclusterpackage, Purchasehistory, ClusterPackage/updgradepackage).
--   usp_managesubscription    <- dbo.USP_MANAGESUBSCRIPTION    (mode 1 package list from KIT_MASTER, mode 4 subscriptions)
--   usp_paid_forwordlist      <- dbo.USP_PAID_FORWORDLIST      (purchase history: pay-it-forward purchases made / received)
--   usp_package_upgrade       <- dbo.usp_Package_Upgrade       (the member's packages)
--   usp_upgrade_package_list  <- dbo.Usp_Upgrade_package_list  (upgrade requests)
-- The purchase itself (PurchaseKitOrPackage -> USP_ALLSUBSCRIPTIONMASTER, commissions, matrix placement) is not in this file.
-- Modes 2, 3, 5, 6, 7 of USP_MANAGESUBSCRIPTION (e-mail / SMS / WhatsApp / traffic packs, coin hold slabs) have no callers
-- in commerza-web-api and are not ported.
-- Paging: (page-1)*maxrows+1 .. page*maxrows. Dates accept YYYY-MM-DD and DD-MM-YYYY.
--
-- Safe to re-run. Apply:  node scripts/apply-sql.js database/member_package_procs.sql

begin;

-- ===== Packages offered =================================================================================================
drop function if exists usp_managesubscription(text, text, text);
drop type if exists cmz_subscription_row;
create type cmz_subscription_row as (
  -- KIT_MASTER (mode 1)
  kid integer, pcode varchar, title varchar, image varchar, type varchar, amount numeric, dap numeric, pv numeric, bv numeric, distamount numeric,
  vatinper numeric, cmgamount numeric, directincome numeric, binaryincome numeric, epin_commission numeric, status integer, roi integer,
  noofmonth integer, noofcities bigint, noofkeywords bigint,
  -- TBL_SUBSCRIPTIONMASTER (mode 4)
  tsmid integer, subscriptionheading text, subscriptiondetails text, noofdaysforactivation integer, issmslimits integer, noofsms bigint,
  isemaillimits integer, noofemail bigint, iswhatsuplimits integer, noofwhatsupmessage bigint, isnoofwebsitelimits integer,
  noofwebsiteselection integer, isleadlandingpagelimits integer, noofleadlandingpage integer, isdiscountapplicable integer,
  commentorremark text, isactive integer, istrailsubscription integer, ttsid integer, price numeric, discount numeric, netpayable numeric,
  mininvestment numeric, maxinvestment numeric, mrp numeric, packagecolor varchar, amountcolor varchar, service_tax_per numeric);

create or replace function usp_managesubscription(mode text default '4', plid text default '1', tempplid text default '1071')
returns setof cmz_subscription_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_mode    integer := coalesce(cmz_int(usp_managesubscription.mode), 4);
  v_plid    bigint := coalesce(cmz_int(usp_managesubscription.plid), 0);
  v_temp    bigint := coalesce(cmz_int(usp_managesubscription.tempplid), 0);
  v_upgrade integer := 0;
  r         cmz_subscription_row;
begin
  if v_mode = 1 then
    for r.kid, r.pcode, r.title, r.image, r.type, r.amount, r.dap, r.pv, r.bv, r.distamount, r.vatinper, r.cmgamount, r.directincome,
        r.binaryincome, r.epin_commission, r.status, r.roi, r.noofmonth, r.noofcities, r.noofkeywords in
      select k.kid, k.pcode, k.title, k.image, k.type, round(k.amount, 2), k.dap, k.pv, k.bv, k.distamount, k.vatinper, k.cmgamount,
             k.directincome, k.binaryincome, k.epin_commission, k.status, k.roi, k.noofmonth, k.noofcities, k.noofkeywords
      from kit_master k where k.status = 1 order by k.amount
    loop
      return next r;
    end loop;
    return;
  end if;

  if v_mode = 4 then
    select coalesce(s.limits, 0)::int into v_upgrade from settings s where s.caption = 'Upgrading System' and s.active is true limit 1;
    for r.tsmid, r.subscriptionheading, r.subscriptiondetails, r.noofdaysforactivation, r.issmslimits, r.noofsms, r.isemaillimits, r.noofemail,
        r.iswhatsuplimits, r.noofwhatsupmessage, r.isnoofwebsitelimits, r.noofwebsiteselection, r.isleadlandingpagelimits, r.noofleadlandingpage,
        r.isdiscountapplicable, r.commentorremark, r.isactive, r.status, r.istrailsubscription, r.ttsid, r.price, r.discount, r.netpayable,
        r.mininvestment, r.maxinvestment, r.image, r.mrp, r.packagecolor, r.amountcolor, r.service_tax_per, r.bv in
      select sm.tsmid, sm.subscriptionheading, sm.subscriptiondetails, sm.noofdaysforactivation, sm.issmslimits, sm.noofsms, sm.isemaillimits,
             sm.noofemail, sm.iswhatsuplimits, sm.noofwhatsupmessage, sm.isnoofwebsitelimits, sm.noofwebsiteselection, sm.isleadlandingpagelimits,
             sm.noofleadlandingpage, sm.isdiscountapplicable, sm.commentorremark, sm.isactive, sm.status, sm.istrailsubscription, sm.ttsid,
             sm.price, sm.discount, sm.netpayable, sm.mininvestment, sm.maxinvestment, coalesce(km.image, ''), coalesce(sm.mrp, 0),
             sm.packagecolor, sm.amountcolor, coalesce(sm.service_tax_per, 0), coalesce(km.bv, 0)
      from tbl_subscriptionmaster sm left join kit_master km on km.kid = sm.tsmid
      where sm.isactive = 1 and sm.status = 1
        and (case
               when coalesce(v_upgrade, 0) = 0 then (v_plid = 1 or sm.istrailsubscription = 0)
               -- upgrading system on: hide packages the member (or the member being bought for) already holds
               else sm.istrailsubscription = 0 and sm.tsmid not in (
                 select a.allpackageid::int from tbl_allsubscriptionmaster a
                 where a.isapproved = 1 and coalesce(a.isordercanceled, 0) = 0 and a.allpackageid ~ '^\d+$'
                   and a.plid = (case when v_temp = v_plid then v_plid else v_temp end))
             end)
      order by sm.price
    loop
      return next r;
    end loop;
  end if;
end $$;

-- ===== Purchase history =================================================================================================
drop function if exists usp_paid_forwordlist(text, text, text, text, text, text, text, text, text);
drop type if exists cmz_paidforward_row;
create type cmz_paidforward_row as (
  rownumber bigint, isordercancancel integer, tasmid bigint, tflid bigint, purchasedate text, username varchar, allpackagename text,
  courierstatus text, totalpaidincurrency numeric, coinrate numeric, modename text, refnum text, status text,
  remark text, totalpayableamount numeric, paidfrom varchar, quittsmid bigint, quitdate text, directmember varchar, totalcount bigint);

create or replace function usp_paid_forwordlist(
  plid text default '0', startrowindex text default '1', maxrows text default '100', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', username text default '', paymentmode text default '0')
returns setof cmz_paidforward_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_plid bigint := coalesce(cmz_int(usp_paid_forwordlist.plid), 0);
  v_page integer := greatest(coalesce(cmz_int(usp_paid_forwordlist.startrowindex), 1), 1);
  v_size integer := greatest(coalesce(cmz_int(usp_paid_forwordlist.maxrows), 100), 1);
  v_from date := cmz_report_date(usp_paid_forwordlist.fromdate);
  v_to   date := cmz_report_date(usp_paid_forwordlist.todate);
  v_user text := btrim(coalesce(usp_paid_forwordlist.username, ''));
  v_pm   text := btrim(coalesce(usp_paid_forwordlist.paymentmode, '0'));
begin
  return query
  with rows as (
    select t.tasmid as t_id, a.puchasedate, mm.username as u, a.allpackagename, a.totalpaidinyourcurrency, a.coinratewhilepurchased,
           a.modename, a.referencenumber, a.commentorremark, a.totalpayableamount, coalesce(a.isordercanceled, 0) as cancelled,
           (case when coalesce(a.isapproved, 0) = 0 and coalesce(a.isordercanceled, 0) = 0 then 'Pending'
                 when coalesce(a.isapproved, 0) = 1 and coalesce(a.isordercanceled, 0) = 0 then 'Approved'
                 when coalesce(a.isapproved, 0) = 3 and coalesce(a.isordercanceled, 0) = 1 then 'Order Cancelled'
                 when coalesce(a.isapproved, 0) = 2 then 'Rejected' end) as st,
           mm2.username as paid_from, coalesce(q.tasmid, 0) as quit_id, coalesce(to_char(q.date, 'DD Mon YYYY'), '') as quit_date,
           coalesce(mm3.username, 'N/A') as direct_member, cs.courierstatus as courier,
           row_number() over (order by t.tasmid) as rn, count(*) over () as cnt
    from tbl_payitforwardrequest t
    join tbl_allsubscriptionmaster a on t.requesttoregno = a.regno and t.tasmid = a.tasmid
    left join tbl_quit_package_subscription q on q.tasmid = t.tasmid
    join member_master mm on mm.regno = a.regno
    join member_master mm2 on mm2.regno = t.requestfromregno
    left join member_master mm3 on mm3.regno = a.directregno  -- T-SQL: INNER JOIN, yet ISNULL(MM3.USERNAME,'N/A'); rows without a direct member are kept
    left join tbl_courierstatus cs on cs.tsmid = t.tasmid
    where (t.requestfromregno = v_plid or t.requesttoregno = v_plid)
      and (v_user = '' or mm.username ilike '%' || v_user || '%')
      -- T-SQL: a single date matches that day only
      and (v_from is null or (case when v_to is null then a.puchasedate::date = v_from else a.puchasedate::date >= v_from end))
      and (v_to is null or (case when v_from is null then a.puchasedate::date = v_to else a.puchasedate::date <= v_to end))
      and (v_pm in ('', '0') or a.paymentmode::text = v_pm)
  )
  select r.rn, r.cancelled::int, r.t_id::bigint, r.rn, to_char(r.puchasedate, 'DD Mon YYYY'), r.u::varchar, r.allpackagename::text,
         coalesce(r.courier, 'N/A')::text, r.totalpaidinyourcurrency::numeric, r.coinratewhilepurchased::numeric, r.modename::text,
         r.referencenumber::text, r.st::text, r.commentorremark::text, r.totalpayableamount::numeric, r.paid_from::varchar, r.quit_id::bigint,
         r.quit_date::text, r.direct_member::varchar, r.cnt
  from rows r
  where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by r.rn;
end $$;

-- ===== Packages held / upgrade requests =================================================================================
drop function if exists usp_package_upgrade(text, text);
drop type if exists cmz_packageheld_row;
create type cmz_packageheld_row as (allpackagename text, totalpayableamount numeric, puchasedate timestamp, tasmid bigint, strresult varchar);

create or replace function usp_package_upgrade(regno text default '7', loginid text default '')
returns setof cmz_packageheld_row language sql stable as $$
  select coalesce(a.allpackagename, ''), coalesce(a.totalpayableamount, 0), a.puchasedate, a.tasmid, null::varchar
  from tbl_allsubscriptionmaster a where a.regno = coalesce(cmz_int(usp_package_upgrade.regno), 0)
  order by a.puchasedate desc nulls last
$$;

drop function if exists usp_upgrade_package_list(text, text, text, text, text, text, text, text, text);
drop type if exists cmz_upgraderequest_row;
create type cmz_upgraderequest_row as (
  rownumber bigint, urid bigint, oldtitle varchar, oldprice numeric, newtitle varchar, newprice numeric, totalpayble numeric, status integer,
  paymode varchar, username varchar, date text, totalcount bigint, totalpayable numeric);

create or replace function usp_upgrade_package_list(
  regno text default '0', startrowindex text default '1', maxrows text default '10', searchfield text default '', searchvalue text default '',
  fromdate text default '', todate text default '', status text default '0', orderbydate text default 'asc')
returns setof cmz_upgraderequest_row language plpgsql stable as $$
#variable_conflict use_column
declare
  v_regno  bigint := coalesce(cmz_int(usp_upgrade_package_list.regno), 0);
  v_page   integer := greatest(coalesce(cmz_int(usp_upgrade_package_list.startrowindex), 1), 1);
  v_size   integer := greatest(coalesce(cmz_int(usp_upgrade_package_list.maxrows), 10), 1);
  v_from   date := cmz_report_date(usp_upgrade_package_list.fromdate);
  v_to     date := cmz_report_date(usp_upgrade_package_list.todate);
  v_status text := btrim(coalesce(usp_upgrade_package_list.status, '0'));
  v_sv     text := btrim(coalesce(usp_upgrade_package_list.searchvalue, ''));
  v_asc    boolean := lower(coalesce(usp_upgrade_package_list.orderbydate, 'asc')) = 'asc';
begin
  -- (T-SQL ignored @Regno and listed every member's requests; a regno > 0 now limits the list to that member)
  return query
  with rows as (
    select ur.*, mm.username as u, ko.title as old_title, kn.title as new_title,
           row_number() over (order by case when v_asc then ur.date end asc, case when not v_asc then ur.date end desc, ur.urid) as rn,
           count(*) over () as cnt, sum(coalesce(ur.totalpayble, 0)) over () as total
    from upgrade_requests ur
    left join member_master mm on mm.regno = ur.regno
    left join kit_master ko on ko.kid = ur.oldkid
    left join kit_master kn on kn.kid = ur.newkid
    where (v_regno <= 0 or ur.regno = v_regno)
      and (v_sv = '' or lower(coalesce(usp_upgrade_package_list.searchfield, '')) <> 'username' or mm.username ilike '%' || v_sv || '%')
      and (v_status not in ('1', '2') or ur.status = v_status::int)
      and (v_from is null or ur.date::date >= v_from) and (v_to is null or ur.date::date <= v_to)
  )
  select r.rn, r.urid, coalesce(r.old_title, '')::varchar, coalesce(r.oldprice, 0), coalesce(r.new_title, '')::varchar, coalesce(r.newprice, 0),
         coalesce(r.totalpayble, 0), r.status, r.paymode::varchar, r.u::varchar, to_char(r.date, 'DD-MM-YYYY'), r.cnt, r.total
  from rows r
  where r.rn between (v_page - 1) * v_size + 1 and v_page * v_size
  order by r.rn;
end $$;

commit;
