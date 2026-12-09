-- Fix referral bonus & package activation procedures in affiliate DB:
-- 1. usp_allsubscriptionmaster:
--    - Deducts E-Wallet or Commission Wallet (payment mode 16)
--    - Inserts into tbl_allsubscriptionmaster (turns Free/Red -> Active/Green in Binary Tree)
--    - Updates member_master (kid, kitprice, doc)
--    - Credits sponsor / Member of Direct Income in member_performance
--    - Inserts referral bonus history row into directincomes
-- 2. usp_refferalincome:
--    - Queries directincomes for Referral Bonus reports
-- Apply: node scripts/apply-sql.js database/fix_referral_bonus_procs.sql

BEGIN;

CREATE OR REPLACE FUNCTION dbo.usp_allsubscriptionmaster(
  totalpayableamount text DEFAULT '0'::text,
  paymentmode text DEFAULT '14'::text,
  modename text DEFAULT 'E-Wallet'::text,
  commentorremark text DEFAULT ''::text,
  regno bigint DEFAULT 0,
  imagename text DEFAULT ''::text,
  bankname text DEFAULT ''::text,
  branchname text DEFAULT ''::text,
  referencedate text DEFAULT ''::text,
  referencenumber text DEFAULT ''::text,
  walletid text DEFAULT ''::text,
  transactionpassword text DEFAULT ''::text,
  googleauthenticationcode text DEFAULT ''::text,
  allpackageid text DEFAULT '0'::text,
  allpackagetype text DEFAULT ''::text,
  allpackageamount text DEFAULT '0'::text,
  plid bigint DEFAULT 0,
  allpackagename text DEFAULT ''::text,
  processingfee text DEFAULT '0'::text,
  noofatccoin text DEFAULT '0'::text,
  investmentinr numeric DEFAULT 0,
  fromregno integer DEFAULT 0,
  incometype integer DEFAULT 0,
  memberofdirectincome text DEFAULT ''::text,
  sides integer DEFAULT 0,
  memberofparent text DEFAULT ''::text
)
RETURNS TABLE(intresult text, tranids text)
LANGUAGE plpgsql
SET search_path = dbo, public
AS $function$
DECLARE
  v_amt numeric := COALESCE(NULLIF(usp_allsubscriptionmaster.totalpayableamount, '')::numeric, 0);
  v_payer bigint := COALESCE(NULLIF(usp_allsubscriptionmaster.fromregno, 0)::bigint, usp_allsubscriptionmaster.regno);
  v_bal numeric := 0;
  v_comm_bal numeric := 0;
  v_tx text := 'PKG-' || LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 26);
  v_direct_input text := TRIM(COALESCE(usp_allsubscriptionmaster.memberofdirectincome, ''));
  v_direct_regno bigint := 0;
  v_direct_loginid text := '';
  v_direct_comm numeric := 0;
  v_buyer_loginid text := '';
  v_current_kid integer := 0;
  v_current_price numeric := 0;
  v_requested_price numeric := 0;
  v_kid integer := COALESCE(NULLIF(regexp_replace(COALESCE(usp_allsubscriptionmaster.allpackageid, '0'), '[^0-9]', '', 'g'), '')::integer, 0);
  v_pkg_title text := COALESCE(NULLIF(usp_allsubscriptionmaster.allpackagename, ''), 'Cluster Package');
  v_diid bigint := 0;
BEGIN
  -- Always resolve buyer loginid
  SELECT COALESCE(mm.loginid, mm.username, 'CO' || mm.regno::text),
         COALESCE(mm.introregno, 0),
         COALESCE(mm.kid, 0)
  INTO v_buyer_loginid, v_direct_regno, v_current_kid
  FROM member_master mm
  WHERE mm.regno = usp_allsubscriptionmaster.regno
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'InvalidMember'::text, ''::text;
    RETURN;
  END IF;

  IF v_kid > 0 THEN
    SELECT COALESCE(k.amount, 0) INTO v_requested_price
    FROM kit_master k
    WHERE k.kid = v_kid
    LIMIT 1;

    IF FOUND AND v_requested_price > 0 THEN
      IF v_current_kid > 0 THEN
        SELECT COALESCE(k.amount, 0) INTO v_current_price
        FROM kit_master k
        WHERE k.kid = v_current_kid
        LIMIT 1;
        v_current_price := COALESCE(v_current_price, 0);
        IF v_kid = v_current_kid OR v_requested_price <= v_current_price THEN
          RETURN QUERY SELECT 'HirePackageCondision'::text, ''::text;
          RETURN;
        END IF;
        v_amt := v_requested_price - v_current_price;
      ELSE
        v_amt := v_requested_price;
      END IF;
    ELSIF v_kid = v_current_kid AND v_current_kid > 0 THEN
      RETURN QUERY SELECT 'HirePackageCondision'::text, ''::text;
      RETURN;
    END IF;
  END IF;

  IF v_direct_input <> '' THEN
    SELECT mm.regno, COALESCE(mm.loginid, mm.username, '')
    INTO v_direct_regno, v_direct_loginid
    FROM member_master mm
    WHERE lower(COALESCE(mm.username, '')) = lower(v_direct_input)
       OR lower(COALESCE(mm.loginid, '')) = lower(v_direct_input)
    LIMIT 1;

    IF COALESCE(v_direct_regno, 0) = 0 THEN
      RETURN QUERY SELECT 'InvalidMember'::text, ''::text;
      RETURN;
    END IF;
    IF COALESCE(v_direct_regno, 0) = usp_allsubscriptionmaster.regno AND usp_allsubscriptionmaster.regno > 1 THEN
      RETURN QUERY SELECT 'InvalidMember'::text, ''::text;
      RETURN;
    END IF;
  ELSE
    IF COALESCE(v_direct_regno, 0) > 0 THEN
      SELECT COALESCE(sp.loginid, sp.username, '') INTO v_direct_loginid
      FROM member_master sp WHERE sp.regno = v_direct_regno LIMIT 1;
    END IF;
  END IF;

  IF usp_allsubscriptionmaster.paymentmode = '14' THEN
    SELECT COALESCE(mp.available_fund, 0) INTO v_bal
    FROM member_performance mp
    WHERE mp.regno = v_payer
    FOR UPDATE;

    IF COALESCE(v_bal, 0) < v_amt THEN
      RETURN QUERY SELECT 'INSUFUND'::text, ''::text;
      RETURN;
    END IF;

    UPDATE member_performance
    SET available_fund = COALESCE(available_fund, 0) - v_amt,
        used_fund = COALESCE(used_fund, 0) + v_amt
    WHERE member_performance.regno = v_payer;
  ELSIF usp_allsubscriptionmaster.paymentmode = '16' THEN
    SELECT COALESCE(mp.availablecommissionwallet, 0) INTO v_comm_bal
    FROM member_performance mp
    WHERE mp.regno = v_payer
    FOR UPDATE;

    IF COALESCE(v_comm_bal, 0) < v_amt THEN
      RETURN QUERY SELECT 'INSUFUND'::text, ''::text;
      RETURN;
    END IF;

    UPDATE member_performance
    SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) - v_amt,
        usedcommissionwallet = COALESCE(usedcommissionwallet, 0) + v_amt
    WHERE member_performance.regno = v_payer;

    INSERT INTO money_statements
      (regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status, traceno, pmoid, balance, old_bal, withdrawlpoints)
    VALUES
      (v_payer, NOW(), 'Dr', 0, v_amt, 'Package purchase for ' || v_buyer_loginid, 'Package Purchase', 0, true, v_tx, 0,
       v_comm_bal - v_amt, v_comm_bal, v_amt);
  END IF;

  -- Activate package in tbl_allsubscriptionmaster (turns Free/Red -> Active/Green in Binary Tree)
  INSERT INTO tbl_allsubscriptionmaster
    (regno, totalpayableamount, allpackagename, puchasedate, isordercanceled, isactive)
  VALUES
    (usp_allsubscriptionmaster.regno, v_amt, v_pkg_title, NOW(), 0, 1);

  -- Sync package details on member_master
  UPDATE member_master
  SET kid = CASE WHEN v_kid > 0 THEN v_kid ELSE COALESCE(kid, 0) END,
      kitprice = CASE WHEN v_requested_price > 0 THEN v_requested_price WHEN v_amt > 0 THEN v_amt ELSE COALESCE(kitprice, 0) END,
      doc = COALESCE(doc, NOW()),
      active = true
  WHERE member_master.regno = usp_allsubscriptionmaster.regno;

  -- Credit direct referral commission to Member of Direct Income (or sponsor)
  IF COALESCE(v_direct_regno, 0) > 0 AND v_direct_regno <> usp_allsubscriptionmaster.regno AND v_amt > 0 THEN
    SELECT COALESCE(NULLIF(k.directincome, 0), ROUND(v_amt * 0.10, 2))
    INTO v_direct_comm
    FROM kit_master k
    WHERE k.kid::text = usp_allsubscriptionmaster.allpackageid
       OR lower(COALESCE(k.title, '')) = lower(v_pkg_title)
    LIMIT 1;

    IF COALESCE(v_direct_comm, 0) <= 0 THEN
      v_direct_comm := ROUND(v_amt * 0.10, 2);
    END IF;
    v_direct_comm := LEAST(GREATEST(COALESCE(v_direct_comm, 0), 0), v_amt);

    IF EXISTS (SELECT 1 FROM member_performance mp WHERE mp.regno = v_direct_regno) THEN
      UPDATE member_performance
      SET referralincome = COALESCE(referralincome, 0) + v_direct_comm,
          availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + v_direct_comm,
          totalincome = COALESCE(totalincome, 0) + v_direct_comm,
          currentincome = COALESCE(currentincome, 0) + v_direct_comm
      WHERE member_performance.regno = v_direct_regno;
    ELSE
      INSERT INTO member_performance
        (regno, referralincome, availablecommissionwallet, totalincome, currentincome)
      VALUES
        (v_direct_regno, v_direct_comm, v_direct_comm, v_direct_comm, v_direct_comm);
    END IF;

    -- Record direct referral income history so Referral Bonus reports display it
    SELECT GREATEST(
      COALESCE((SELECT MAX(diid) FROM directincomes), 0) + 1,
      nextval('directincomes_diid_seq')
    ) INTO v_diid;

    INSERT INTO directincomes
      (diid, opid, fromid, toid, amount, income, level, type, date, remark, payid, status, active, isskip, kit_price, comm_per, tds_amt, tds_per, admin_amt, admin_per, member_active, incometype)
    VALUES
      (v_diid, v_tx, v_buyer_loginid, v_direct_loginid, v_amt, v_direct_comm, 1, 'Direct Referral', NOW(),
       'Direct referral bonus on ' || v_pkg_title || ' (' || v_buyer_loginid || ')', 0, true, true, false, v_amt,
       CASE WHEN v_amt > 0 THEN ROUND((v_direct_comm / v_amt) * 100, 2) ELSE 0 END,
       0, 0, 0, 0, 1, 1);
  END IF;

  RETURN QUERY SELECT 'success'::text, v_tx;
END;
$function$;

CREATE OR REPLACE FUNCTION dbo.usp_refferalincome(
  plid bigint DEFAULT 0,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 50,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  incometype integer DEFAULT 2
)
RETURNS TABLE(rownumber bigint, fromid text, amount numeric, date timestamp without time zone, remark text)
LANGUAGE sql
SET search_path = dbo, public
AS $function$
  SELECT
    ROW_NUMBER() OVER (ORDER BY d.diid DESC)::bigint,
    COALESCE(d.fromid, '')::text,
    COALESCE(d.income, 0)::numeric,
    COALESCE(d.date, NOW()),
    COALESCE(d.remark, 'Direct Referral Income')::text
  FROM directincomes d
  JOIN member_master mm ON lower(mm.loginid) = lower(d.toid) OR lower(COALESCE(mm.username, '')) = lower(d.toid)
  WHERE mm.regno = usp_refferalincome.plid
  ORDER BY d.diid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 50)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$function$;

COMMIT;
