-- Complete Topup Wallet tables and procedures in affiliate DB:
--   tbl_deposit_request, tbl_fund_transfer_log
--   usp_fund_request (DepositHistory & TopupRequest)
--   usp_transferfundtouser (TransferTopupWallet)
--   usp_fund_history_transfer (TransferHistory)
--   usp_fund_history (E_Walletstatement)

BEGIN;

CREATE TABLE IF NOT EXISTS dbo.tbl_deposit_request (
  tfhid SERIAL PRIMARY KEY,
  regno BIGINT NOT NULL,
  type VARCHAR(10) DEFAULT 'Cr',
  amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  remark VARCHAR(255) DEFAULT '',
  status VARCHAR(30) DEFAULT 'Approved',
  paymentmode INTEGER DEFAULT 0,
  paymentmodename VARCHAR(80) DEFAULT '',
  challanimage TEXT DEFAULT '',
  bankname VARCHAR(150) DEFAULT '',
  branchname VARCHAR(150) DEFAULT '',
  referencenumber VARCHAR(100) DEFAULT '',
  referencedate VARCHAR(50) DEFAULT '',
  remarkbymember VARCHAR(255) DEFAULT '',
  transactionid VARCHAR(100) DEFAULT '',
  isverifiedbyadmin INTEGER DEFAULT 1,
  created_on TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dbo.tbl_fund_transfer_log (
  id SERIAL PRIMARY KEY,
  from_regno BIGINT NOT NULL,
  to_regno BIGINT NOT NULL,
  to_username VARCHAR(100) DEFAULT '',
  to_mobile VARCHAR(30) DEFAULT '',
  amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  remark VARCHAR(255) DEFAULT '',
  created_on TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW()
);

DROP FUNCTION IF EXISTS dbo.usp_fund_request(text,bigint,text,text,text,text,text,text,text,text,text,text,text,text,integer,integer);
CREATE OR REPLACE FUNCTION dbo.usp_fund_request(
  mode text DEFAULT '2'::text,
  regno bigint DEFAULT 0,
  type text DEFAULT 'Cr'::text,
  amount text DEFAULT '0'::text,
  remark text DEFAULT ''::text,
  paymentmode text DEFAULT '0'::text,
  paymentmodename text DEFAULT ''::text,
  challanimage text DEFAULT ''::text,
  bankname text DEFAULT ''::text,
  branchname text DEFAULT ''::text,
  referencenumber text DEFAULT ''::text,
  referencedate text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100
)
RETURNS TABLE(
  rownumber bigint,
  tfhid bigint,
  regno bigint,
  type text,
  amount numeric,
  date timestamp without time zone,
  remark text,
  status text,
  paymentmode integer,
  paymentmodename text,
  bankname text,
  branchname text,
  referencenumber text,
  referencedate text,
  remarkbymember text,
  transactionid text,
  isverifiedbyadmin integer
)
LANGUAGE sql
AS $function$
  SELECT
    ROW_NUMBER() OVER (ORDER BY d.created_on DESC, d.tfhid DESC)::bigint,
    d.tfhid::bigint,
    d.regno::bigint,
    COALESCE(d.type, 'Cr')::text,
    COALESCE(d.amount, 0)::numeric,
    COALESCE(d.created_on, NOW()),
    COALESCE(d.remark, '')::text,
    COALESCE(d.status, 'Pending')::text,
    COALESCE(d.paymentmode, 0)::int,
    COALESCE(d.paymentmodename, '')::text,
    COALESCE(d.bankname, '')::text,
    COALESCE(d.branchname, '')::text,
    COALESCE(d.referencenumber, '')::text,
    COALESCE(d.referencedate, '')::text,
    COALESCE(d.remarkbymember, '')::text,
    COALESCE(d.transactionid, '')::text,
    COALESCE(d.isverifiedbyadmin, 0)::int
  FROM dbo.tbl_deposit_request d
  WHERE d.regno = usp_fund_request.regno
    AND (TRIM(COALESCE(usp_fund_request.fromdate, '')) = '' OR d.created_on::date >= TRIM(usp_fund_request.fromdate)::date)
    AND (TRIM(COALESCE(usp_fund_request.todate, '')) = '' OR d.created_on::date <= TRIM(usp_fund_request.todate)::date)
  ORDER BY d.created_on DESC, d.tfhid DESC
  LIMIT COALESCE(NULLIF(usp_fund_request.maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(usp_fund_request.startrowindex, 1) - 1);
$function$;

CREATE OR REPLACE FUNCTION dbo.usp_transferfundtouser(
  mode integer DEFAULT 1,
  tmfthid text DEFAULT '0'::text,
  plid bigint DEFAULT 0,
  toplid bigint DEFAULT 0,
  amount numeric DEFAULT 0,
  remark text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  startrowindex text DEFAULT '1'::text,
  maxrows text DEFAULT '100'::text
)
RETURNS TABLE(strresult text)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_amt numeric := COALESCE(usp_transferfundtouser.amount, 0);
  v_from_bal numeric := 0;
  v_to_bal numeric := 0;
  v_to_login text := '';
  v_to_mobile text := '';
  v_from_login text := '';
  v_pid bigint := 0;
BEGIN
  IF v_amt <= 0 THEN
    RETURN QUERY SELECT 'Enter a valid amount.'::text;
    RETURN;
  END IF;
  IF usp_transferfundtouser.plid = usp_transferfundtouser.toplid THEN
    RETURN QUERY SELECT 'Cannot transfer to your own account.'::text;
    RETURN;
  END IF;

  SELECT COALESCE(mp.available_fund, 0) INTO v_from_bal
  FROM dbo.member_performance mp
  WHERE mp.regno = usp_transferfundtouser.plid
  LIMIT 1;

  IF COALESCE(v_from_bal, 0) < v_amt THEN
    RETURN QUERY SELECT 'Insufficient Topup Wallet balance.'::text;
    RETURN;
  END IF;

  SELECT COALESCE(m.loginid, m.username, ''), COALESCE(m.mobile, '')
  INTO v_to_login, v_to_mobile
  FROM dbo.member_master m WHERE m.regno = usp_transferfundtouser.toplid LIMIT 1;

  SELECT COALESCE(m.loginid, m.username, '') INTO v_from_login
  FROM dbo.member_master m WHERE m.regno = usp_transferfundtouser.plid LIMIT 1;

  UPDATE dbo.member_performance
  SET available_fund = COALESCE(available_fund, 0) - v_amt
  WHERE regno = usp_transferfundtouser.plid;

  IF EXISTS (SELECT 1 FROM dbo.member_performance mp WHERE mp.regno = usp_transferfundtouser.toplid) THEN
    UPDATE dbo.member_performance
    SET available_fund = COALESCE(available_fund, 0) + v_amt,
        credited_fund = COALESCE(credited_fund, 0) + v_amt
    WHERE regno = usp_transferfundtouser.toplid;
  ELSE
    INSERT INTO dbo.member_performance (regno, available_fund, credited_fund)
    VALUES (usp_transferfundtouser.toplid, v_amt, v_amt);
  END IF;

  SELECT COALESCE(mp.available_fund, 0) INTO v_to_bal
  FROM dbo.member_performance mp WHERE mp.regno = usp_transferfundtouser.toplid LIMIT 1;

  INSERT INTO dbo.tbl_fund_transfer_log (from_regno, to_regno, to_username, to_mobile, amount, remark, created_on)
  VALUES (usp_transferfundtouser.plid, usp_transferfundtouser.toplid, v_to_login, v_to_mobile, v_amt, COALESCE(usp_transferfundtouser.remark, ''), NOW());

  SELECT COALESCE(MAX(processid), 0) + 1 INTO v_pid FROM dbo.money_statements;
  INSERT INTO dbo.money_statements (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, old_bal, balance, trtype)
  VALUES (v_pid, usp_transferfundtouser.plid, NOW(), 'Dr', 0, v_amt,
          COALESCE(NULLIF(TRIM(usp_transferfundtouser.remark), ''), 'Deducted From Wallet Transfer For ' || v_to_login),
          v_from_bal, v_from_bal - v_amt, 2);

  INSERT INTO dbo.money_statements (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, old_bal, balance, trtype)
  VALUES (v_pid + 1, usp_transferfundtouser.toplid, NOW(), 'Cr', v_amt, 0,
          COALESCE(NULLIF(TRIM(usp_transferfundtouser.remark), ''), 'Received Wallet Transfer From ' || v_from_login),
          v_to_bal - v_amt, v_to_bal, 2);

  RETURN QUERY SELECT 'success'::text;
END;
$function$;

DROP FUNCTION IF EXISTS dbo.usp_fund_history_transfer(bigint,text,text,text,integer,integer);
CREATE OR REPLACE FUNCTION dbo.usp_fund_history_transfer(
  plid bigint DEFAULT 0,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  username text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100
)
RETURNS TABLE(
  rownumber bigint,
  date timestamp without time zone,
  username text,
  mobile text,
  amount numeric,
  remark text,
  crdrtype text
)
LANGUAGE sql
AS $function$
  SELECT
    ROW_NUMBER() OVER (ORDER BY t.created_on DESC, t.id DESC)::bigint,
    COALESCE(t.created_on, NOW()),
    COALESCE(t.to_username, '')::text,
    COALESCE(t.to_mobile, '')::text,
    COALESCE(t.amount, 0)::numeric,
    COALESCE(t.remark, '')::text,
    'Dr'::text
  FROM dbo.tbl_fund_transfer_log t
  WHERE t.from_regno = usp_fund_history_transfer.plid
    AND (TRIM(COALESCE(usp_fund_history_transfer.fromdate, '')) = '' OR t.created_on::date >= TRIM(usp_fund_history_transfer.fromdate)::date)
    AND (TRIM(COALESCE(usp_fund_history_transfer.todate, '')) = '' OR t.created_on::date <= TRIM(usp_fund_history_transfer.todate)::date)
    AND (
      TRIM(COALESCE(usp_fund_history_transfer.username, '')) = ''
      OR lower(COALESCE(t.to_username, '')) LIKE '%' || lower(TRIM(usp_fund_history_transfer.username)) || '%'
      OR COALESCE(t.to_mobile, '') LIKE '%' || TRIM(usp_fund_history_transfer.username) || '%'
    )
  ORDER BY t.created_on DESC, t.id DESC
  LIMIT COALESCE(NULLIF(usp_fund_history_transfer.maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(usp_fund_history_transfer.startrowindex, 1) - 1);
$function$;

DROP FUNCTION IF EXISTS dbo.usp_fund_history(bigint,text,text,integer,integer,text,integer,integer);
CREATE OR REPLACE FUNCTION dbo.usp_fund_history(
  tfhid bigint DEFAULT 0,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  crdrtype text DEFAULT ''::text,
  trtype integer DEFAULT 0,
  mode integer DEFAULT 0
)
RETURNS TABLE(
  rownumber bigint,
  type text,
  dramount numeric,
  amount numeric,
  date timestamp without time zone,
  remark text,
  plid bigint,
  currentbalance numeric
)
LANGUAGE sql
AS $function$
  SELECT
    ROW_NUMBER() OVER (ORDER BY ms.processid DESC)::bigint,
    COALESCE(ms.crdrtype, CASE WHEN COALESCE(ms.dr_amount, 0) > 0 THEN 'Dr' ELSE 'Cr' END)::text,
    COALESCE(ms.dr_amount, 0)::numeric,
    CASE WHEN COALESCE(ms.dr_amount, 0) > 0 THEN COALESCE(ms.dr_amount, 0) ELSE COALESCE(ms.cr_amount, 0) END::numeric,
    COALESCE(ms.processdate, NOW()),
    COALESCE(ms.remarks, '')::text,
    ms.regno::bigint,
    COALESCE(ms.balance, 0)::numeric
  FROM dbo.money_statements ms
  WHERE ms.regno = usp_fund_history.tfhid
    AND (TRIM(COALESCE(usp_fund_history.fromdate, '')) = '' OR ms.processdate::date >= TRIM(usp_fund_history.fromdate)::date)
    AND (TRIM(COALESCE(usp_fund_history.todate, '')) = '' OR ms.processdate::date <= TRIM(usp_fund_history.todate)::date)
    AND (
      TRIM(COALESCE(usp_fund_history.crdrtype, '')) = ''
      OR lower(COALESCE(ms.crdrtype, CASE WHEN COALESCE(ms.dr_amount, 0) > 0 THEN 'Dr' ELSE 'Cr' END)) = lower(TRIM(usp_fund_history.crdrtype))
    )
  ORDER BY ms.processid DESC
  LIMIT COALESCE(NULLIF(usp_fund_history.maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(usp_fund_history.startrowindex, 1) - 1);
$function$;

COMMIT;
