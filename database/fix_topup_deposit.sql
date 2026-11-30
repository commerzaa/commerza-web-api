-- Seed company bank details and payment modes for /member/wallet/deposit

BEGIN;

INSERT INTO dbo.tbl_admin_bankdetails
  (tabdid, empid, accountholdername, accountno, bankname, branchname, ifsccode, date, updatedate, status, active, logo, filename, bankid, purposefor, corporateid)
SELECT
  1, 1, 'COMMERZA GLOBAL PRIVATE LIMITED', '50200119109877', 'HDFC', 'TIRUR TOWN', 'HDFC0001200',
  NOW(), NOW(), 1, 1, '', '', 1, '9946220005@hdfc', ''
WHERE NOT EXISTS (
  SELECT 1 FROM dbo.tbl_admin_bankdetails WHERE accountno = '50200119109877'
);

INSERT INTO dbo.tbl_paymode (pmoid, paymode, status, type)
SELECT v.pmoid, v.paymode, 1, 1
FROM (
  VALUES
    (1, 'UPI / QR'),
    (4, 'IMPS'),
    (6, 'NEFT'),
    (7, 'RTGS'),
    (9, 'Bank Transfer'),
    (10, 'Cash Deposit')
) AS v(pmoid, paymode)
WHERE NOT EXISTS (
  SELECT 1 FROM dbo.tbl_paymode p WHERE p.pmoid = v.pmoid
);

COMMIT;
