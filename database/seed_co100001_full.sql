-- Comprehensive seed for CO100001 (regno=100001):
--   1. Package details & features in kit_master
--   2. Sponsor CO100000 + full profile, KYC, paid Gold Kit package & performance for CO100001
--   3. 10 downline members (CO100002..CO100011) across Left & Right legs & levels 1-4
--   4. Sample earnings, shopping, merchant cashback, QR, and withdrawal records

BEGIN;

-- 1. Update kit_master with features/descriptions, capping, and commissions
UPDATE dbo.kit_master SET
  capping = 2500, directincome = 50, binaryincome = 50, noofmonth = 12,
  decription = 'Entry cluster membership|100 PV & 100 BV credit|Direct Referral Bonus 10%|Binary Matching Bonus (₹2,500/day cap)|12 Months Shopping & Portal Access'
WHERE kid = 1;

UPDATE dbo.kit_master SET
  capping = 5000, directincome = 150, binaryincome = 150, noofmonth = 12,
  decription = 'Silver cluster membership|350 PV & 350 BV credit|Direct Referral Bonus 10%|Binary Matching Bonus (₹5,000/day cap)|Generation Income up to 3 Levels|Priority Support & Merchant Cashback'
WHERE kid = 2;

UPDATE dbo.kit_master SET
  capping = 10000, directincome = 350, binaryincome = 350, noofmonth = 12,
  decription = 'Gold cluster membership|850 PV & 850 BV credit|Direct Referral Bonus 12%|Binary Matching Bonus (₹10,000/day cap)|Generation Income up to 5 Levels|Auto Global & Auto Purchase Node Eligibility|Priority Merchant Cashback & Withdrawals'
WHERE kid = 3;

UPDATE dbo.kit_master SET
  capping = 25000, directincome = 750, binaryincome = 750, noofmonth = 24,
  decription = 'Platinum cluster membership|2,000 PV & 2,000 BV credit|Direct Referral Bonus 15%|Binary Matching Bonus (₹25,000/day cap)|Full 10-Level Generation Income|Auto Global + Auto Purchase Leadership Pool|24 Months Validity & Zero Processing Delay'
WHERE kid = 4;

-- 2. Ensure Sponsor CO100000 exists for Sponsor Details card
INSERT INTO dbo.member_master (
  regno, loginid, title, fname, lname, username, emailid, mobile, address, statename, cityname, pincode,
  kid, kitprice, regdate, doc, introregno, parentregno, active, status, side, kycstatus, leftid, rightid
) VALUES (
  100000, 'CO100000', 'Mr', 'Arjun', 'Nair', 'CO100000', 'arjun.nair@commerzaa.com', '9847000100',
  'Marine Drive, Ernakulam', 'Kerala', 'Kochi', '682031',
  4, 7500, NOW() - INTERVAL '180 days', NOW() - INTERVAL '180 days', 0, 0, true, true, 1, true, 'CO100001', '0'
)
ON CONFLICT (regno) DO UPDATE SET
  fname = EXCLUDED.fname,
  lname = EXCLUDED.lname,
  emailid = EXCLUDED.emailid,
  mobile = EXCLUDED.mobile,
  active = true;

-- 3. Update CO100001 full profile + Gold Kit (kid=3, Rs.3500) + Sponsor + Left/Right legs
UPDATE dbo.member_master SET
  title = 'Mr',
  fname = 'Rahul',
  lname = 'Menon',
  fath_hus_name = 'Suresh Menon',
  dob = '1992-05-14',
  gender = true,
  marital_status = 'Married',
  address = 'MG Road, Ravipuram, Ernakulam',
  cid = 96,
  sid = 18,
  statename = 'Kerala',
  cityname = 'Kochi',
  pincode = '682016',
  panno = 'ABCPM1234K',
  nomname = 'Anjali Menon',
  nomrel = 'Spouse',
  kid = 3,
  kitprice = 3500,
  doc = COALESCE(doc, NOW() - INTERVAL '60 days'),
  introregno = 100000,
  parentregno = 100000,
  sponserid = 'CO100000',
  rootid = 'CO100000',
  leftid = 'CO100002',
  rightid = 'CO100003',
  active = true,
  status = true,
  kycstatus = true,
  kycmode = 1,
  isprofileselfverified = 1,
  ismobileselfverified = 1,
  isemailselfverified = 1,
  defaultsponserside = 1
WHERE regno = 100001;

-- 4. Approved KYC for CO100001
DELETE FROM dbo.tbl_member_kyc_details WHERE regno = 100001;
INSERT INTO dbo.tbl_member_kyc_details (
  mkdid, regno, pid, photoimage, photostatus, idfruntimgtype, idfruntimgno, idfruntimgstatus,
  fruntimg, backimg, pcidno, pancardimg, panstatus, accountno, accountholdername, ifsccode, branchname, bankname, bankimg, bankstatus,
  allstatus, isprofilestatus, createdate, updateddate, allapproveddate,
  photoremark, idfruntimgremark, panremark, bankremark
) VALUES (
  COALESCE((SELECT MAX(mkdid) FROM dbo.tbl_member_kyc_details), 0) + 1,
  100001, 1, 'https://placehold.co/400x240/e0f2fe/0369a1.png?text=Profile+Photo', 2, 2, 'P98471234', 2,
  'https://placehold.co/400x240/e0f2fe/0369a1.png?text=Passport+Front', 'https://placehold.co/400x240/e0f2fe/0369a1.png?text=Passport+Back',
  'ABCPM1234K', 'https://placehold.co/400x240/e0f2fe/0369a1.png?text=PAN+Card', 2,
  '30582677474', 'Rahul Menon', 'SBIN0000143', 'MG Road Kochi', 'State Bank of India',
  'https://placehold.co/400x240/e0f2fe/0369a1.png?text=SBI+Passbook', 2,
  2, 2, NOW() - INTERVAL '30 days', NOW(), NOW() - INTERVAL '28 days',
  'Verified', 'Verified', 'Verified', 'Verified'
);

-- 5. Paid Package Subscription for CO100001 (Gold Kit Rs.3500)
DELETE FROM dbo.tbl_allsubscriptionmaster WHERE regno = 100001 AND allpackagename = 'Gold Kit';
INSERT INTO dbo.tbl_allsubscriptionmaster (
  tasmid, totalpayableamount, paymentmode, modename, commentorremark, regno,
  allpackageid, allpackagetype, allpackageamount, puchasedate, isactive, status, plid,
  allpackagename, isapproved, transaction_id, isordercanceled, approvaldate, directregno
) VALUES (
  COALESCE((SELECT MAX(tasmid) FROM dbo.tbl_allsubscriptionmaster), 0) + 1,
  3500, 1, 'Topup Wallet', 'Gold Kit Activated', 100001,
  '3', 'Upgrade', '3500', NOW() - INTERVAL '30 days', 1, 1, 100001,
  'Gold Kit', 1, 'PKG-GOLD-100001', 0, NOW() - INTERVAL '30 days', 100000
);

-- 6. Member Performance balances for CO100001
UPDATE dbo.member_performance SET
  available_fund = GREATEST(COALESCE(available_fund, 0), 10300),
  availablecommissionwallet = GREATEST(COALESCE(availablecommissionwallet, 0), 4850),
  totalearning = GREATEST(COALESCE(totalearning, 0), 7850),
  totalearningwithdrawals = GREATEST(COALESCE(totalearningwithdrawals, 0), 3000),
  pbv = 850,
  tlbv = 6500,
  trbv = 4500,
  clbv = 2000,
  crbv = 500,
  paidbv = 4000
WHERE regno = 100001;

-- 7. 10 Under / Downline Members (CO100002..CO100011) across Left & Right legs (Levels 1-4)
INSERT INTO dbo.member_master (
  regno, loginid, title, fname, lname, username, emailid, mobile, statename, cityname, pincode,
  kid, kitprice, regdate, doc, introregno, parentregno, sponserid, rootid, leftid, rightid, active, status, side, kycstatus
) VALUES
  -- Level 1 under CO100001
  (100002, 'CO100002', 'Mr', 'Vishnu', 'Prasad', 'CO100002', 'vishnu.p@commerzaa.com', '9847100002', 'Kerala', 'Thrissur', '680001',
   3, 3500, NOW() - INTERVAL '45 days', NOW() - INTERVAL '44 days', 100001, 100001, 'CO100001', 'CO100001', 'CO100004', 'CO100005', true, true, 1, true),
  (100003, 'CO100003', 'Ms', 'Nisha', 'Varma', 'CO100003', 'nisha.v@commerzaa.com', '9847100003', 'Kerala', 'Calicut', '673001',
   2, 1500, NOW() - INTERVAL '40 days', NOW() - INTERVAL '39 days', 100001, 100001, 'CO100001', 'CO100001', 'CO100006', 'CO100007', true, true, 2, true),
  -- Level 2 under CO100002 (Left leg)
  (100004, 'CO100004', 'Mr', 'Anoop', 'Thomas', 'CO100004', 'anoop.t@commerzaa.com', '9847100004', 'Kerala', 'Kottayam', '686001',
   2, 1500, NOW() - INTERVAL '32 days', NOW() - INTERVAL '31 days', 100001, 100002, 'CO100001', 'CO100002', 'CO100008', 'CO100009', true, true, 1, true),
  (100005, 'CO100005', 'Ms', 'Meera', 'Krishnan', 'CO100005', 'meera.k@commerzaa.com', '9847100005', 'Kerala', 'Palakkad', '678001',
   1, 500, NOW() - INTERVAL '28 days', NOW() - INTERVAL '27 days', 100002, 100002, 'CO100002', 'CO100002', '0', '0', true, true, 2, false),
  -- Level 2 under CO100003 (Right leg)
  (100006, 'CO100006', 'Mr', 'Faisal', 'Kabeer', 'CO100006', 'faisal.k@commerzaa.com', '9847100006', 'Kerala', 'Malappuram', '676505',
   2, 1500, NOW() - INTERVAL '25 days', NOW() - INTERVAL '24 days', 100001, 100003, 'CO100001', 'CO100003', 'CO100010', '0', true, true, 1, true),
  (100007, 'CO100007', 'Ms', 'Divya', 'Soman', 'CO100007', 'divya.s@commerzaa.com', '9847100007', 'Kerala', 'Kannur', '670001',
   0, 0, NOW() - INTERVAL '20 days', NULL, 100003, 100003, 'CO100003', 'CO100003', '0', 'CO100011', false, true, 2, false),
  -- Level 3 under CO100004 & CO100006 & CO100007
  (100008, 'CO100008', 'Mr', 'Sreeraj', 'R', 'CO100008', 'sreeraj.r@commerzaa.com', '9847100008', 'Kerala', 'Kollam', '691001',
   1, 500, NOW() - INTERVAL '15 days', NOW() - INTERVAL '14 days', 100004, 100004, 'CO100004', 'CO100004', '0', '0', true, true, 1, false),
  (100009, 'CO100009', 'Ms', 'Lakshmi', 'Devi', 'CO100009', 'lakshmi.d@commerzaa.com', '9847100009', 'Kerala', 'Alappuzha', '688001',
   0, 0, NOW() - INTERVAL '12 days', NULL, 100004, 100004, 'CO100004', 'CO100004', '0', '0', false, true, 2, false),
  (100010, 'CO100010', 'Mr', 'Jithin', 'Mathew', 'CO100010', 'jithin.m@commerzaa.com', '9847100010', 'Kerala', 'Ernakulam', '682020',
   1, 500, NOW() - INTERVAL '10 days', NOW() - INTERVAL '9 days', 100006, 100006, 'CO100006', 'CO100006', '0', '0', true, true, 1, false),
  (100011, 'CO100011', 'Mr', 'Rohan', 'Das', 'CO100011', 'rohan.d@commerzaa.com', '9847100011', 'Kerala', 'Trivandrum', '695001',
   1, 500, NOW() - INTERVAL '5 days', NOW() - INTERVAL '4 days', 100001, 100007, 'CO100001', 'CO100007', '0', '0', true, true, 2, false)
ON CONFLICT (regno) DO UPDATE SET
  fname = EXCLUDED.fname,
  lname = EXCLUDED.lname,
  kid = EXCLUDED.kid,
  kitprice = EXCLUDED.kitprice,
  introregno = EXCLUDED.introregno,
  parentregno = EXCLUDED.parentregno,
  sponserid = EXCLUDED.sponserid,
  rootid = EXCLUDED.rootid,
  leftid = EXCLUDED.leftid,
  rightid = EXCLUDED.rightid,
  active = EXCLUDED.active,
  side = EXCLUDED.side;

-- 8. Sample Direct Income, Level/Generation Income, Auto Purchase Income, Shopping CP, Merchant Cashback, QR Requests
INSERT INTO dbo.directincomes (diid, opid, fromid, toid, amount, income, level, type, date, remark, status, active, isskip, kit_price, comm_per, tds_amt, admin_amt, incometype)
SELECT COALESCE((SELECT MAX(diid) FROM dbo.directincomes), 0) + 1, 'DIR-100002', 'CO100002', 'CO100001', 350, 315, 1, 'Direct', NOW() - INTERVAL '20 days', 'Direct referral bonus from CO100002', true, true, false, 3500, 10, 17.5, 17.5, 1
WHERE NOT EXISTS (SELECT 1 FROM dbo.directincomes WHERE opid = 'DIR-100002');

INSERT INTO dbo.directincomes (diid, opid, fromid, toid, amount, income, level, type, date, remark, status, active, isskip, kit_price, comm_per, tds_amt, admin_amt, incometype)
SELECT COALESCE((SELECT MAX(diid) FROM dbo.directincomes), 0) + 1, 'DIR-100003', 'CO100003', 'CO100001', 150, 135, 1, 'Direct', NOW() - INTERVAL '15 days', 'Direct referral bonus from CO100003', true, true, false, 1500, 10, 7.5, 7.5, 2
WHERE NOT EXISTS (SELECT 1 FROM dbo.directincomes WHERE opid = 'DIR-100003');

INSERT INTO dbo.level_income (liid, opid, fromid, toid, amount, income, level, type, date, remark, status, active, isskip, kit_price, comm_per, tds_amt, admin_amt, levelincometype, ishold)
SELECT COALESCE((SELECT MAX(liid) FROM dbo.level_income), 0) + 1, 'GEN-100002', 'CO100002', 'CO100001', 175, 157.50, 1, 'Generation', NOW() - INTERVAL '18 days', 'Level 1 Generation Bonus', true, true, false, 3500, 5, 8.75, 8.75, 1, 0
WHERE NOT EXISTS (SELECT 1 FROM dbo.level_income WHERE opid = 'GEN-100002');

INSERT INTO dbo.level_income (liid, opid, fromid, toid, amount, income, level, type, date, remark, status, active, isskip, kit_price, comm_per, tds_amt, admin_amt, levelincometype, ishold)
SELECT COALESCE((SELECT MAX(liid) FROM dbo.level_income), 0) + 1, 'GEN-100004', 'CO100004', 'CO100001', 45, 40.50, 2, 'Generation', NOW() - INTERVAL '10 days', 'Level 2 Generation Bonus', true, true, false, 1500, 3, 2.25, 2.25, 1, 0
WHERE NOT EXISTS (SELECT 1 FROM dbo.level_income WHERE opid = 'GEN-100004');

INSERT INTO dbo.tbl_repurchasedetails (rdid, regno, loginid, username, orderdate, orderno, orderamount, bv, status, isactive, pv, cashback)
SELECT COALESCE((SELECT MAX(rdid) FROM dbo.tbl_repurchasedetails), 0) + 1, 100001, 100001, 'CO100001', NOW() - INTERVAL '12 days', 'OD9012451', 2499, 125, 1, 1, 125, 50
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_repurchasedetails WHERE orderno = 'OD9012451');

INSERT INTO dbo.tbl_merchant_tranfer_bv (mtbid, regno, date, totalbv, gernationbv_per, gernationbv, repurchasebv_per, repurchasebv, admin_per, admincharge, self_per, selfbv, active, status)
SELECT COALESCE((SELECT MAX(mtbid) FROM dbo.tbl_merchant_tranfer_bv), 0) + 1, 100001, NOW() - INTERVAL '8 days', 20, 25, 5, 25, 5, 5, 0.50, 45, 9.00, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_merchant_tranfer_bv WHERE regno = 100001);

INSERT INTO dbo.tbl_qr_cashback_request (regno, request_date, cashback_point, merchant_name, merchant_mobile, place, process_action)
SELECT 100001, NOW() - INTERVAL '5 days', 15.00, 'Commerzaa Fresh Mart', '9847011223', 'Kochi', 'Processed'
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_qr_cashback_request WHERE regno = 100001);

INSERT INTO dbo.tbl_autopurchaseincome (apiid, regno, loginid, leftcount, rightcount, matchcount, comm, totalincme, admincharge, tds, netincome, date, active, status)
SELECT COALESCE((SELECT MAX(apiid) FROM dbo.tbl_autopurchaseincome), 0) + 1, 100001, 'CO100001', 4, 3, 3, 200, 600, 30, 28.50, 541.50, NOW() - INTERVAL '7 days', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_autopurchaseincome WHERE regno = 100001);

INSERT INTO dbo.tbl_withdrawals (wdid, plid, type, crdrtype, withdrawamount, admincharge, tds, paybleamount, date, status, remarks, incometype, orderid)
SELECT COALESCE((SELECT MAX(wdid) FROM dbo.tbl_withdrawals), 0) + 1, 100001, 'Bank', 'Dr', 3000, 150, 150, 2700, NOW() - INTERVAL '10 days', 'PAID', 'State Bank of India 30582677474', 3, 'WD-100001'
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_withdrawals WHERE plid = 100001 AND status = 'PAID');

INSERT INTO dbo.tbl_retailprofitbonusdetails (trpbidid, regno, orderid, principleamount, bonusamount, orderdatetime, orderconfirmeddatetime, status, active)
SELECT COALESCE((SELECT MAX(trpbidid) FROM dbo.tbl_retailprofitbonusdetails), 0) + 1, 100001, 9012451, 4500, 450, NOW() - INTERVAL '6 days', NOW() - INTERVAL '5 days', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM dbo.tbl_retailprofitbonusdetails WHERE regno = 100001);

COMMIT;
