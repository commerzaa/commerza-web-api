-- Missing Member Portal stored procedures in affiliate DB:
--   usp_level_incomehistory, usp_distibute_level_incomehistory, usp_auto_purchaseincome (My Earnings)
--   usp_shopingstatementhistory (Shopping Wallet)
--   sp_createaticket, usp_getticket (Help Desk)
--   usp_bankwithdrawal (Withdrawal)

BEGIN;

-- 1. Generation Income (usp_level_incomehistory)
CREATE OR REPLACE FUNCTION dbo.usp_level_incomehistory(
  loginid text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  mode text DEFAULT '1'::text,
  levelincometype integer DEFAULT 1
)
RETURNS TABLE(
  rownumber bigint,
  fromusername text,
  packageamt numeric,
  commissionpercentage numeric,
  commissionamount numeric,
  adminch numeric,
  tds numeric,
  netcommission numeric,
  particular text,
  ishold integer,
  level integer,
  date timestamp without time zone,
  fromname text,
  tousername text,
  toname text,
  cityname text
)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_from date;
  v_to date;
BEGIN
  IF NULLIF(trim(COALESCE($6, '')), '') IS NOT NULL THEN
    BEGIN v_from := trim($6)::date; EXCEPTION WHEN OTHERS THEN v_from := NULL; END;
  END IF;
  IF NULLIF(trim(COALESCE($7, '')), '') IS NOT NULL THEN
    BEGIN v_to := trim($7)::date; EXCEPTION WHEN OTHERS THEN v_to := NULL; END;
  END IF;

  RETURN QUERY
  SELECT
    ROW_NUMBER() OVER (ORDER BY l.date DESC NULLS LAST, l.liid DESC) AS rownumber,
    COALESCE(fm.loginid, fm.username, l.fromid, '')::text AS fromusername,
    COALESCE(l.kit_price, 0)::numeric AS packageamt,
    COALESCE(l.comm_per, 0)::numeric AS commissionpercentage,
    COALESCE(l.amount, 0)::numeric AS commissionamount,
    COALESCE(l.admin_amt, 0)::numeric AS adminch,
    COALESCE(l.tds_amt, 0)::numeric AS tds,
    COALESCE(l.income, 0)::numeric AS netcommission,
    COALESCE(l.remark, '')::text AS particular,
    COALESCE(l.ishold, 0)::integer AS ishold,
    COALESCE(l.level, 0)::integer AS level,
    l.date,
    TRIM(CONCAT_WS(' ', fm.fname, fm.mname, fm.lname))::text AS fromname,
    COALESCE(tm.loginid, tm.username, l.toid, '')::text AS tousername,
    TRIM(CONCAT_WS(' ', tm.fname, tm.mname, tm.lname))::text AS toname,
    COALESCE(fm.cityname, '')::text AS cityname
  FROM dbo.level_income l
  LEFT JOIN dbo.member_master tm ON lower(COALESCE(tm.username, '')) = lower(COALESCE(l.toid, '')) OR lower(COALESCE(tm.loginid, '')) = lower(COALESCE(l.toid, ''))
  LEFT JOIN dbo.member_master fm ON lower(COALESCE(fm.username, '')) = lower(COALESCE(l.fromid, '')) OR lower(COALESCE(fm.loginid, '')) = lower(COALESCE(l.fromid, ''))
  WHERE (lower(COALESCE(l.toid, '')) = lower(COALESCE($1, '')) OR lower(COALESCE(tm.loginid, '')) = lower(COALESCE($1, '')))
    AND ($9 = 0 OR COALESCE(l.levelincometype, 1) = $9)
    AND (v_from IS NULL OR l.date::date >= v_from)
    AND (v_to IS NULL OR l.date::date <= v_to)
    AND (COALESCE(trim($5), '') = '' OR lower(COALESCE(fm.username, l.fromid, '')) LIKE '%' || lower(trim($5)) || '%')
  ORDER BY l.date DESC NULLS LAST, l.liid DESC
  LIMIT GREATEST(1, COALESCE($3, 100))
  OFFSET GREATEST(0, (COALESCE($2, 1) - 1) * GREATEST(1, COALESCE($3, 100)));
END;
$function$;

-- 2. Cashback Generation Distribution (usp_distibute_level_incomehistory)
CREATE OR REPLACE FUNCTION dbo.usp_distibute_level_incomehistory(
  loginid text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  mode integer DEFAULT 1,
  levelincometype integer DEFAULT 1
)
RETURNS TABLE(
  rownumber bigint,
  fromusername text,
  packageamt numeric,
  commissionpercentage numeric,
  commissionamount numeric,
  adminch numeric,
  tds numeric,
  netcommission numeric,
  particular text,
  ishold integer,
  level integer,
  date timestamp without time zone,
  fromname text,
  tousername text,
  toname text,
  cityname text
)
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN QUERY SELECT * FROM dbo.usp_level_incomehistory($1, $2, $3, $4, $5, $6, $7, $8::text, $9);
END;
$function$;

-- 3. Auto Purchase Income (usp_auto_purchaseincome)
CREATE OR REPLACE FUNCTION dbo.usp_auto_purchaseincome(
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  regno bigint DEFAULT 0,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text
)
RETURNS TABLE(
  rownumber bigint,
  username text,
  name text,
  mobile text,
  date timestamp without time zone,
  admincharge numeric,
  tds numeric,
  netincome numeric,
  matchcount integer,
  totalincome numeric
)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_from date;
  v_to date;
BEGIN
  IF NULLIF(trim(COALESCE($6, '')), '') IS NOT NULL THEN
    BEGIN v_from := trim($6)::date; EXCEPTION WHEN OTHERS THEN v_from := NULL; END;
  END IF;
  IF NULLIF(trim(COALESCE($7, '')), '') IS NOT NULL THEN
    BEGIN v_to := trim($7)::date; EXCEPTION WHEN OTHERS THEN v_to := NULL; END;
  END IF;

  RETURN QUERY
  SELECT
    ROW_NUMBER() OVER (ORDER BY a.date DESC NULLS LAST, a.apiid DESC) AS rownumber,
    COALESCE(m.loginid, m.username, a.loginid, '')::text AS username,
    TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text AS name,
    COALESCE(m.mobile, '')::text AS mobile,
    a.date,
    COALESCE(a.admincharge, 0)::numeric AS admincharge,
    COALESCE(a.tds, 0)::numeric AS tds,
    COALESCE(a.netincome, 0)::numeric AS netincome,
    COALESCE(a.matchcount, 0)::integer AS matchcount,
    COALESCE(a.totalincme, 0)::numeric AS totalincome
  FROM dbo.tbl_autopurchaseincome a
  LEFT JOIN dbo.member_master m ON m.regno = a.regno
  WHERE a.regno = $3
    AND (v_from IS NULL OR a.date::date >= v_from)
    AND (v_to IS NULL OR a.date::date <= v_to)
  ORDER BY a.date DESC NULLS LAST, a.apiid DESC
  LIMIT GREATEST(1, COALESCE($2, 100))
  OFFSET GREATEST(0, (COALESCE($1, 1) - 1) * GREATEST(1, COALESCE($2, 100)));
END;
$function$;

DROP TYPE IF EXISTS dbo.type_shopping_stmt_row CASCADE;
CREATE TYPE dbo.type_shopping_stmt_row AS (
  rownumber bigint,
  username text,
  mobile text,
  processdate timestamp without time zone,
  crdrtype text,
  cr_amount numeric,
  dr_amount numeric,
  remark text,
  old_bal numeric,
  balance numeric,
  date timestamp without time zone,
  amount numeric
);

-- 4. Shopping Wallet Statement (usp_shopingstatementhistory)
CREATE OR REPLACE FUNCTION dbo.usp_shopingstatementhistory(
  plid bigint DEFAULT 0,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  username text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  crdrtype text DEFAULT ''::text,
  trtype integer DEFAULT 0,
  incometype text DEFAULT '0'::text,
  ishold text DEFAULT '0'::text
)
RETURNS SETOF dbo.type_shopping_stmt_row
LANGUAGE plpgsql
AS $function$
DECLARE
  v_from date;
  v_to date;
BEGIN
  IF NULLIF(trim(COALESCE($2, '')), '') IS NOT NULL THEN
    BEGIN v_from := trim($2)::date; EXCEPTION WHEN OTHERS THEN v_from := NULL; END;
  END IF;
  IF NULLIF(trim(COALESCE($3, '')), '') IS NOT NULL THEN
    BEGIN v_to := trim($3)::date; EXCEPTION WHEN OTHERS THEN v_to := NULL; END;
  END IF;

  RETURN QUERY
  SELECT
    ROW_NUMBER() OVER (ORDER BY ms.processdate DESC NULLS LAST, ms.processid DESC) AS rownumber,
    COALESCE(m.loginid, m.username, '')::text AS username,
    COALESCE(m.mobile, '')::text AS mobile,
    ms.processdate,
    COALESCE(ms.crdrtype, CASE WHEN COALESCE(ms.cr_amount, 0) > 0 THEN 'Cr' ELSE 'Dr' END)::text AS crdrtype,
    COALESCE(ms.cr_amount, 0)::numeric AS cr_amount,
    COALESCE(ms.dr_amount, 0)::numeric AS dr_amount,
    COALESCE(ms.remarks, '')::text AS remark,
    COALESCE(ms.old_bal, 0)::numeric AS old_bal,
    COALESCE(ms.balance, 0)::numeric AS balance,
    ms.processdate AS date,
    CASE WHEN COALESCE(ms.cr_amount, 0) > 0 THEN ms.cr_amount ELSE COALESCE(ms.dr_amount, 0) END::numeric AS amount
  FROM dbo.money_statements ms
  LEFT JOIN dbo.member_master m ON m.regno = ms.regno
  WHERE ms.regno = $1
    AND COALESCE(ms.transactiontype, 0) = 2
    AND (COALESCE(trim($7), '') = '' OR lower(COALESCE(ms.crdrtype, '')) = lower(trim($7)))
    AND (v_from IS NULL OR ms.processdate::date >= v_from)
    AND (v_to IS NULL OR ms.processdate::date <= v_to)
  ORDER BY ms.processdate DESC NULLS LAST, ms.processid DESC
  LIMIT GREATEST(1, COALESCE($6, 100))
  OFFSET GREATEST(0, (COALESCE($5, 1) - 1) * GREATEST(1, COALESCE($6, 100)));
END;
$function$;

-- 5. Help Desk: sp_createaticket & usp_getticket
CREATE OR REPLACE FUNCTION dbo.sp_createaticket(
  fromplid bigint DEFAULT 0,
  categoryname text DEFAULT ''::text,
  catid integer DEFAULT 0,
  subject text DEFAULT ''::text,
  message text DEFAULT ''::text,
  image text DEFAULT ''::text
)
RETURNS TABLE(intresult1 text, memberemailid text, ticketid text)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_tmid integer;
  v_ticketno text;
  v_email text;
BEGIN
  SELECT COALESCE(MAX(tmid), 0) + 1 INTO v_tmid FROM dbo.tbl_ticketmaster;
  v_ticketno := 'TKT' || LPAD(v_tmid::text, 6, '0');
  SELECT COALESCE(emailid, '') INTO v_email FROM dbo.member_master WHERE regno = $1 LIMIT 1;

  INSERT INTO dbo.tbl_ticketmaster (
    tmid, ticketno, fromplid, categoryname, subject, date, lastupdate, status, active, message, tmimage, catid, isreadadmin, isreadmem, isdelete
  ) VALUES (
    v_tmid, v_ticketno, $1, COALESCE($2, ''), COALESCE($4, ''), NOW(), NOW(), 'Open', 1, COALESCE($5, ''), COALESCE($6, ''), COALESCE($3, 0), 0, 1, 0
  );

  RETURN QUERY SELECT 'Ok'::text, COALESCE(v_email, '')::text, v_ticketno::text;
END;
$function$;

CREATE OR REPLACE FUNCTION dbo.usp_getticket(
  tmid text DEFAULT '0'::text,
  mode text DEFAULT '1'::text
)
RETURNS TABLE(
  col1 text,
  col2 text,
  col3 text,
  col4 text,
  col5 text,
  col6 text,
  col7 text,
  col8 text
)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_id bigint;
BEGIN
  BEGIN v_id := trim($1)::bigint; EXCEPTION WHEN OTHERS THEN v_id := 0; END;

  IF $2 = '1' THEN
    RETURN QUERY
    SELECT
      COALESCE(t.ticketno, '')::text,
      COALESCE(t.categoryname, '')::text,
      COALESCE(t.subject, '')::text,
      COALESCE(to_char(t.date, 'DD Mon YYYY HH12:MI AM'), '')::text,
      COALESCE(to_char(t.lastupdate, 'DD Mon YYYY HH12:MI AM'), '')::text,
      COALESCE(t.message, '')::text,
      COALESCE(t.tmimage, '')::text,
      COALESCE(t.status, 'Open')::text
    FROM dbo.tbl_ticketmaster t
    WHERE t.tmid = v_id OR t.ticketno = $1
    LIMIT 1;
  ELSIF $2 = '2' THEN
    RETURN QUERY
    SELECT
      COALESCE(r.message, '')::text,
      COALESCE(to_char(r.date, 'DD Mon YYYY HH12:MI AM'), '')::text,
      COALESCE(r.trid::text, '')::text,
      ''::text,
      COALESCE(r.image, '')::text,
      COALESCE(r.fromtype::text, '0')::text,
      ''::text,
      ''::text
    FROM dbo.tbl_ticketreply r
    WHERE r.tmid = v_id
    ORDER BY r.date ASC;
  ELSE
    RETURN QUERY
    SELECT COUNT(*)::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text
    FROM dbo.tbl_ticketreply r
    WHERE r.tmid = v_id;
  END IF;
END;
$function$;

-- 6. Withdrawal: usp_bankwithdrawal
CREATE OR REPLACE FUNCTION dbo.usp_bankwithdrawal(
  regno bigint DEFAULT 0,
  amount numeric DEFAULT 0,
  wallettype integer DEFAULT 3,
  bankname text DEFAULT ''::text,
  branchname text DEFAULT ''::text,
  ifsc text DEFAULT ''::text,
  accountholdername text DEFAULT ''::text,
  accountnumber text DEFAULT ''::text,
  orderid text DEFAULT ''::text
)
RETURNS TABLE(strresult text)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_bal numeric := 0;
  v_wdid bigint;
BEGIN
  IF COALESCE($2, 0) <= 0 THEN
    RETURN QUERY SELECT 'Invalid withdrawal amount.'::text;
    RETURN;
  END IF;

  SELECT COALESCE(availablecommissionwallet, 0) INTO v_bal
  FROM dbo.member_performance WHERE member_performance.regno = $1 LIMIT 1;

  IF v_bal < $2 THEN
    RETURN QUERY SELECT 'Insufficient withdrawable balance.'::text;
    RETURN;
  END IF;

  UPDATE dbo.member_performance
  SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) - $2,
      totalearningwithdrawals = COALESCE(totalearningwithdrawals, 0) + $2
  WHERE member_performance.regno = $1;

  SELECT COALESCE(MAX(wdid), 0) + 1 INTO v_wdid FROM dbo.tbl_withdrawals;

  INSERT INTO dbo.tbl_withdrawals (
    wdid, plid, type, crdrtype, withdrawamount, admincharge, tds, paybleamount, date, status, remarks, incometype, orderid
  ) VALUES (
    v_wdid, $1, 'Bank', 'Dr', $2, 0, 0, $2, NOW(), 'Pending', COALESCE($4, '') || ' ' || COALESCE($8, ''), COALESCE($3, 3), COALESCE($9, '')
  );

  RETURN QUERY SELECT 'success'::text;
END;
$function$;

-- 7. Change Password procedures (usp_getpassworddetails, usp_contactpasswordchange, usp_changepasswordhistory)
CREATE OR REPLACE FUNCTION dbo.usp_getpassworddetails(
  mode integer DEFAULT 1,
  regno bigint DEFAULT 0
)
RETURNS TABLE(
  loginid text,
  password bytea,
  tpassword bytea
)
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN QUERY
  SELECT COALESCE(m.loginid, '')::text, m.password, m.tpassword
  FROM dbo.member_login m
  WHERE m.regno = $2
  LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION dbo.usp_contactpasswordchange(
  plid bigint DEFAULT 0,
  oldpass text DEFAULT ''::text,
  newpass text DEFAULT ''::text,
  confpass text DEFAULT ''::text,
  mode text DEFAULT '1'::text
)
RETURNS TABLE(intresult text)
LANGUAGE plpgsql
AS $function$
DECLARE
  v_cur bytea;
BEGIN
  IF COALESCE($3, '') = '' OR COALESCE($3, '') <> COALESCE($4, '') THEN
    RETURN QUERY SELECT 'error^Passwords do not match.'::text;
    RETURN;
  END IF;

  IF $5 = '2' THEN
    SELECT tpassword INTO v_cur FROM dbo.member_login WHERE regno = $1 LIMIT 1;
    IF v_cur IS NOT NULL AND encode(v_cur, 'escape') <> $2 AND convert_from(v_cur, 'UTF8') <> $2 THEN
      RETURN QUERY SELECT 'error^Current transaction password is incorrect.'::text;
      RETURN;
    END IF;
    UPDATE dbo.member_login SET tpassword = convert_to($3, 'UTF8') WHERE regno = $1;
  ELSE
    SELECT password INTO v_cur FROM dbo.member_login WHERE regno = $1 LIMIT 1;
    IF v_cur IS NOT NULL AND encode(v_cur, 'escape') <> $2 AND convert_from(v_cur, 'UTF8') <> $2 THEN
      RETURN QUERY SELECT 'error^Current password is incorrect.'::text;
      RETURN;
    END IF;
    UPDATE dbo.member_login SET password = convert_to($3, 'UTF8') WHERE regno = $1;
  END IF;

  RETURN QUERY SELECT 'success^Password updated successfully.'::text;
END;
$function$;

CREATE OR REPLACE FUNCTION dbo.usp_changepasswordhistory(
  plid bigint DEFAULT 0,
  username text DEFAULT ''::text,
  oldpassword text DEFAULT ''::text,
  newpassword text DEFAULT ''::text,
  confirmpassword text DEFAULT ''::text,
  ipaddress text DEFAULT ''::text,
  latitude text DEFAULT ''::text,
  longitude text DEFAULT ''::text,
  type text DEFAULT ''::text,
  status text DEFAULT ''::text
)
RETURNS TABLE(ok integer)
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN QUERY SELECT 1;
END;
$function$;

COMMIT;
