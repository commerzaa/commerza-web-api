-- LOCAL DEMO DATA ONLY (db_affiliate). Do not run on a live database.
-- KYC rows for demo members CO900001..CO900012 so admin "Member KYC" can be checked: every status, links that open the
-- document popup, re-attempt history, filters.
-- Images: uploads/KYC_Images/demo_<regno>_{photo,front,back,tax,bank}.jpg (not in git; uploads/ is ignored). The admin API
-- returns tbl_companymaster.software_url + '/KYC_Images/<file>', like live; locally software_url is '' and the admin
-- panel's dev server forwards /KYC_Images/* to the API's /uploads/KYC_Images/*.
-- Status codes (as USP_MEMBERKYC_DETAILS_REPORT reads them): 0 PENDING (nothing uploaded), 1 INPROCESS, 2 APPROVED, 3 REJECTED.
-- Re-runnable. Remove: the two DELETE statements below.
-- Apply: node scripts/apply-sql.js database/seed_admin_kyc_demo.sql

begin;

delete from public.tbl_member_kyc_history where regno between 900001 and 900012 and kyc_historyremark = 'Demo KYC data';
delete from public.tbl_member_kyc_details where regno between 900001 and 900012;

-- regno, photo, residential, tax, bank, profile, days ago submitted
with s(regno, ph, rp, tx, bk, pr, ago) as (values
  (900001, 2, 2, 2, 2, 2, 58), (900002, 2, 2, 2, 2, 2, 50), (900003, 1, 1, 1, 1, 0, 3), (900004, 2, 3, 2, 1, 0, 12),
  (900005, 1, 0, 0, 0, 0, 1), (900006, 2, 2, 1, 0, 0, 6), (900007, 3, 3, 3, 3, 0, 20), (900008, 2, 2, 2, 1, 0, 9),
  (900009, 0, 0, 0, 0, 0, 2), (900010, 2, 1, 2, 2, 0, 15), (900011, 2, 2, 2, 2, 2, 40), (900012, 1, 2, 0, 3, 0, 4)
), t as (
  select s.*, m.panno, m.fname || ' ' || m.lname as holder, m.dob, (now() - (s.ago || ' days')::interval)::timestamp as created,
         case when s.ph = 2 and s.rp = 2 and s.tx = 2 and s.bk = 2 then 2 when 3 in (s.ph, s.rp, s.tx, s.bk) then 3
              when 1 in (s.ph, s.rp, s.tx, s.bk) then 1 else 0 end as alls,
         row_number() over (order by s.regno) as n
  from s join public.member_master m on m.regno = s.regno
)
insert into public.tbl_member_kyc_details (mkdid, regno, pid, photoimage, photostatus, idfruntbackimg, idfruntimgtype, idfruntimgno, idfruntimgstatus,
  fruntimg, backimg, pcid, pcidtype, pcidno, pancardimg, dob, panstatus, bid, bankimg, accountno, accountholdername, ifsccode, branchname, bankname,
  bankstatus, allstatus, photocreatedate, photoapprovedate, idfruntimgcreateddate, idfruntimgapproveddate, pancreateddate, panapproveddate,
  bankcreateddate, bankapproveddate, photoremark, idfruntimgremark, panremark, bankremark, allapproveddate, createdate, updateddate, isprofilestatus)
select (select coalesce(max(mkdid), 0) from public.tbl_member_kyc_details) + t.n, t.regno, 1,
  case when t.ph > 0 then 'demo_' || t.regno || '_photo.jpg' else '' end, t.ph,
  2, 1, case when t.rp > 0 then 'DEMO-' || t.regno || '-RP' else '' end, t.rp,
  case when t.rp > 0 then 'demo_' || t.regno || '_front.jpg' else '' end, case when t.rp > 0 then 'demo_' || t.regno || '_back.jpg' else '' end,
  3, 1, case when t.tx > 0 then t.panno else '' end, case when t.tx > 0 then 'demo_' || t.regno || '_tax.jpg' else '' end, t.dob::date, t.tx,
  4, case when t.bk > 0 then 'demo_' || t.regno || '_bank.jpg' else '' end,
  case when t.bk > 0 then '5000' || t.regno else '' end, case when t.bk > 0 then t.holder else '' end,
  case when t.bk > 0 then 'DEMO0001234' else '' end, case when t.bk > 0 then 'Kochi Main' else '' end, case when t.bk > 0 then 'Demo Bank Ltd.' else '' end,
  t.bk, t.alls,
  case when t.ph > 0 then t.created end, case when t.ph in (2, 3) then t.created + interval '1 day' end,
  case when t.rp > 0 then t.created end, case when t.rp in (2, 3) then t.created + interval '1 day' end,
  case when t.tx > 0 then t.created end, case when t.tx in (2, 3) then t.created + interval '1 day' end,
  case when t.bk > 0 then t.created end, case when t.bk in (2, 3) then t.created + interval '1 day' end,
  case when t.ph = 3 then 'Photo is not clear' else '' end, case when t.rp = 3 then 'Address does not match' else '' end,
  case when t.tx = 3 then 'Name mismatch' else '' end, case when t.bk = 3 then 'Cheque not readable' else '' end,
  case when t.alls = 2 then t.created + interval '2 days' end, t.created, t.created + interval '1 day', t.pr
from t;

-- Earlier rejected attempts: the list shows these members as "Re-Attempt KYC"
insert into public.tbl_member_kyc_history (mkhid, regno, pid, kyctype, photoimage, photostatus, idfruntbackimg, idfruntimgtype, idfruntimgno,
  idfruntimgstatus, fruntimg, backimg, pcid, pcidtype, pcidno, pancardimg, dob, panstatus, bid, bankimg, accountno, accountholdername, ifsccode,
  branchname, bankname, bankstatus, allstatus, photoremark, idfruntimgremark, panremark, bankremark, createdate, updateddate, isprofilestatus,
  kychistory_createddate, kyc_historyremark)
select (select coalesce(max(mkhid), 0) from public.tbl_member_kyc_history) + row_number() over (order by k.regno), k.regno, k.pid, 'All', k.photoimage, 3,
  k.idfruntbackimg, k.idfruntimgtype, k.idfruntimgno, 3, k.fruntimg, k.backimg, k.pcid, k.pcidtype, k.pcidno, k.pancardimg, k.dob, 3, k.bid, k.bankimg,
  k.accountno, k.accountholdername, k.ifsccode, k.branchname, k.bankname, 3, 3, 'Photo is not clear', 'Address does not match', 'Name mismatch',
  'Cheque not readable', k.createdate - interval '10 days', k.createdate - interval '9 days', 0, k.createdate - interval '9 days', 'Demo KYC data'
from public.tbl_member_kyc_details k where k.regno in (900002, 900007);

-- A few online KYC members so the "KYC Mode" column shows both values
update public.member_master set kycmode = case when regno in (900003, 900006, 900009, 900012) then 2 else 1 end where regno between 900001 and 900012;

commit;
