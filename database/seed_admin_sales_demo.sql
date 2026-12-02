-- LOCAL DEMO DATA ONLY (db_affiliate). Do not run on a live database.
-- Gives the admin dashboard's "Total Sales" (USPALLMEMBERDETAILS mode 6 = sum of package_amt, status 1) real rows to add up.
-- (The "Sales Reports" graph does not use them: on live it is the theme script's fixed demo series.)
--   1. Backfill: every approved package order (tbl_allsubscriptionmaster) gets the tbl_tempdirectincomedistribution row that
--      usp_monthlysubscription writes on activation. The seeded demo orders were inserted without it.
--   2. Demo repurchase orders by the active demo members, 2-5 per month over the last 12 months (deterministic, no random()).
--      They are marked referencenumber 'DEMO-SALES-n' and commentorremark 'Demo sales data' so they can be removed.
-- All rows are flagged as already distributed, so payout / income jobs do not pay income on them.
-- Re-runnable: earlier demo rows are removed first.
-- Apply: node scripts/apply-sql.js database/seed_admin_sales_demo.sql
-- Remove: run only the two DELETE statements below.

begin;

delete from tbl_tempdirectincomedistribution d
using tbl_allsubscriptionmaster a
where d.tasmid = a.tasmid and a.referencenumber like 'DEMO-SALES-%';
delete from tbl_allsubscriptionmaster where referencenumber like 'DEMO-SALES-%';

-- 2. Demo orders
with members as (
  select m.regno, row_number() over (order by m.regno) - 1 as i, count(*) over () as n
  from member_master m
  where m.active is true and exists (select 1 from tbl_allsubscriptionmaster a where a.regno = m.regno and a.isapproved = 1)
), pkg(i, id, name, amount) as (
  values (0, '901', 'Starter Cluster', 1000), (1, '902', 'Silver Cluster', 2500), (2, '903', 'Gold Cluster', 5000), (3, '904', 'Diamond Cluster', 10000)
), slots as (
  -- m = 0 is 11 months ago, m = 11 is the current month
  select m, k, date_trunc('month', current_date)::date - ((11 - m) || ' months')::interval as month_start
  from generate_series(0, 11) m, generate_series(0, 4) k
  where k < 2 + (m * 5) % 4
), orders as (
  select s.m, s.k,
         (s.month_start + (least(1 + (s.m * 7 + s.k * 11) % 27,
            case when s.m = 11 then extract(day from current_date)::int else 28 end) - 1) * interval '1 day' + interval '11 hours')::timestamp as at,
         (s.m * 3 + s.k) as member_i,
         case when (s.m + s.k * 2) % 7 in (0, 1, 2) then 0 when (s.m + s.k * 2) % 7 in (3, 4) then 1 when (s.m + s.k * 2) % 7 = 5 then 2 else 3 end as pkg_i,
         row_number() over (order by s.m, s.k) as seq
  from slots s
), base as (select coalesce(max(tasmid), 0) as t from tbl_allsubscriptionmaster)
insert into tbl_allsubscriptionmaster (tasmid, totalpayableamount, paymentmode, modename, commentorremark, regno, bankname, branchname,
  referencenumber, allpackageid, allpackagetype, allpackageamount, puchasedate, isactive, status, plid, allpackagename, isapproved,
  service_tax, service_tax_per, with_out_tax_amount, invoice_no, approvaldate, totalpaidinyourcurrency)
select base.t + o.seq, round(p.amount * 1.18, 2), 1, 'Challan', 'Demo sales data', mb.regno, 'State Bank of India', 'Kochi Main',
  'DEMO-SALES-' || o.seq, p.id, 'Package', p.amount::text, o.at, 1, 1, mb.regno, p.name, 1,
  round(p.amount * 0.18, 2), 18, p.amount, 'INV-DEMO-S' || o.seq, o.at, round(p.amount * 1.18, 2)
from orders o
cross join base
join members mb on mb.i = o.member_i % mb.n
join pkg p on p.i = o.pkg_i;

-- 1 + 2. One sales row per approved order that has none (same columns usp_monthlysubscription fills)
insert into tbl_tempdirectincomedistribution (tdid, regno, tsmid, package_amt, inserteddate, status, isactive, tasmid, isdirectcomedistributed,
  package_salesvolume_with_tax, isupgradepackageincomedistributed, isdoubledirectincomedistributed, package_salesvolume_without_tax,
  isservicetaxaddedforbinaryvolume)
select (select coalesce(max(tdid), 0) from tbl_tempdirectincomedistribution) + row_number() over (order by a.puchasedate, a.tasmid),
  a.regno, a.allpackageid::bigint, a.allpackageamount::numeric, a.puchasedate, 1, 1, a.tasmid, 1,
  a.totalpayableamount, 1, 1, a.allpackageamount::numeric, 0
from tbl_allsubscriptionmaster a
where a.isapproved = 1 and coalesce(a.isordercanceled, 0) = 0
  and not exists (select 1 from tbl_tempdirectincomedistribution d where d.tasmid = a.tasmid);

commit;
