-- Complete My Community tables and stored procedures in affiliate DB:
--   usp_new_member_get_member_downlinelist_side_wise (MyDownlineList)
--   sp_userrepurchase_details (OnlineShoppingCP_points)
--   sp_usermertant_details (MerchantTransferCashback)
--   usp_createleveltree, usp_creategernationtree_level (GenerationSystem)
--   usp_createleveltreematrix_level (AutoGlobalSystem)
--   usp_autopurchasetree_level (AutoPurchaseSystem)
--   tbl_qr_cashback_request, usp_qr_request_report (QRRequestReport)

BEGIN;

DROP TYPE IF EXISTS dbo.type_downline_row CASCADE;
CREATE TYPE dbo.type_downline_row AS (
  rownumber bigint,
  loginid text,
  sponserid text,
  rootid text,
  emplevel integer,
  name text,
  mobile text,
  cityname text,
  regdate text,
  status text,
  emailid text,
  doc timestamp without time zone,
  tlbv numeric,
  clbv numeric,
  trbv numeric,
  crbv numeric,
  paidbv numeric,
  username text,
  kitprice numeric,
  kitname text,
  regno bigint,
  side text,
  spounser_username text,
  root_username text,
  lcount integer,
  rcount integer,
  sidename text,
  title text,
  packageamt numeric,
  statename text
);

-- 1. My Downline List (21-param signature matching my-community.js)
DROP FUNCTION IF EXISTS dbo.usp_new_member_get_member_downlinelist_side_wise(text,integer,integer,text,text,text,text,integer);
CREATE OR REPLACE FUNCTION dbo.usp_new_member_get_member_downlinelist_side_wise(
  loginid text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  levenumber integer DEFAULT 0,
  side integer DEFAULT 0,
  name text DEFAULT ''::text,
  username text DEFAULT ''::text,
  emailid text DEFAULT ''::text,
  sponserid text DEFAULT ''::text,
  checkadminside integer DEFAULT 0,
  activationstatus integer DEFAULT 0,
  userdownlinemember text DEFAULT ''::text,
  orderbydate text DEFAULT ''::text,
  fromlevel integer DEFAULT 0,
  tolevel integer DEFAULT 0,
  orderbylevel integer DEFAULT 0,
  mainsearch text DEFAULT ''::text
)
RETURNS SETOF dbo.type_downline_row
LANGUAGE plpgsql
AS $function$
DECLARE
  v_root_regno bigint;
  v_from date;
  v_to date;
BEGIN
  SELECT m.regno INTO v_root_regno
  FROM dbo.member_master m
  WHERE lower(COALESCE(m.username, '')) = lower(COALESCE($1, ''))
     OR lower(COALESCE(m.loginid, '')) = lower(COALESCE($1, ''))
  LIMIT 1;

  IF v_root_regno IS NULL THEN
    RETURN;
  END IF;

  IF NULLIF(trim(COALESCE($6, '')), '') IS NOT NULL THEN
    BEGIN v_from := trim($6)::date; EXCEPTION WHEN OTHERS THEN v_from := NULL; END;
  END IF;
  IF NULLIF(trim(COALESCE($7, '')), '') IS NOT NULL THEN
    BEGIN v_to := trim($7)::date; EXCEPTION WHEN OTHERS THEN v_to := NULL; END;
  END IF;

  RETURN QUERY
  WITH RECURSIVE tree AS (
    SELECT
      m.regno,
      1 AS lvl,
      COALESCE(m.side, 0) AS branch_side
    FROM dbo.member_master m
    WHERE m.introregno = v_root_regno OR m.parentregno = v_root_regno
    UNION ALL
    SELECT
      c.regno,
      t.lvl + 1,
      t.branch_side
    FROM dbo.member_master c
    JOIN tree t ON (c.introregno = t.regno OR c.parentregno = t.regno)
    WHERE t.lvl < 15 AND c.regno <> t.regno
  ),
  dedup AS (
    SELECT DISTINCT ON (t.regno) t.regno, t.lvl, t.branch_side
    FROM tree t
    ORDER BY t.regno, t.lvl
  ),
  filtered AS (
    SELECT
      COALESCE(m.loginid, m.username, '')::text AS loginid,
      COALESCE(sp.loginid, sp.username, '')::text AS sponserid,
      COALESCE(rt.loginid, rt.username, '')::text AS rootid,
      d.lvl::integer AS emplevel,
      TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text AS name,
      COALESCE(m.mobile, '')::text AS mobile,
      COALESCE(m.cityname, '')::text AS cityname,
      COALESCE(to_char(m.regdate, 'DD Mon YYYY HH12:MI AM'), '')::text AS regdate,
      CASE WHEN COALESCE(m.active, false) THEN 'Active' ELSE 'In Active' END::text AS status,
      COALESCE(m.emailid, '')::text AS emailid,
      m.doc,
      0::numeric AS tlbv,
      0::numeric AS clbv,
      0::numeric AS trbv,
      0::numeric AS crbv,
      0::numeric AS paidbv,
      COALESCE(m.username, m.loginid, '')::text AS username,
      COALESCE(m.kitprice, 0)::numeric AS kitprice,
      COALESCE(m.title, '')::text AS kitname,
      m.regno::bigint,
      COALESCE(m.side::text, '0')::text AS side,
      COALESCE(sp.username, '')::text AS spounser_username,
      COALESCE(rt.username, '')::text AS root_username,
      0::integer AS lcount,
      0::integer AS rcount,
      CASE WHEN COALESCE(d.branch_side, m.side, 0) = 1 THEN 'Left'
           WHEN COALESCE(d.branch_side, m.side, 0) = 2 THEN 'Right'
           ELSE '' END::text AS sidename,
      COALESCE(m.title, '')::text AS title,
      COALESCE(m.kitprice, 0)::numeric AS packageamt,
      COALESCE(m.statename, '')::text AS statename,
      m.regdate AS raw_regdate,
      CASE WHEN COALESCE(m.active, false) THEN 1 ELSE 0 END AS raw_active,
      d.branch_side
    FROM dedup d
    JOIN dbo.member_master m ON m.regno = d.regno
    LEFT JOIN dbo.member_master sp ON sp.regno = m.introregno
    LEFT JOIN dbo.member_master rt ON rt.regno = m.parentregno
    WHERE ($9 = 0 OR d.branch_side = $9 OR COALESCE(m.side, 0) = $9)
      AND ($8 = 0 OR d.lvl = $8)
      AND ($15 = 0 OR ($15 = 1 AND COALESCE(m.active, false) = true) OR ($15 = 2 AND COALESCE(m.active, false) = false))
      AND (v_from IS NULL OR m.regdate::date >= v_from)
      AND (v_to IS NULL OR m.regdate::date <= v_to)
      AND (
        COALESCE(trim($5), '') = ''
        OR (lower(COALESCE($4, '')) = 'username' AND (lower(COALESCE(m.username, '')) LIKE '%' || lower(trim($5)) || '%' OR lower(COALESCE(m.loginid, '')) LIKE '%' || lower(trim($5)) || '%'))
        OR (lower(COALESCE($4, '')) = 'name' AND lower(TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))) LIKE '%' || lower(trim($5)) || '%')
        OR (lower(COALESCE($4, '')) = 'mobile' AND COALESCE(m.mobile, '') LIKE '%' || trim($5) || '%')
        OR (COALESCE(trim($4), '') = '' AND (
          lower(COALESCE(m.username, '')) LIKE '%' || lower(trim($5)) || '%'
          OR lower(COALESCE(m.loginid, '')) LIKE '%' || lower(trim($5)) || '%'
          OR lower(TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))) LIKE '%' || lower(trim($5)) || '%'
          OR COALESCE(m.mobile, '') LIKE '%' || trim($5) || '%'
        ))
      )
  )
  SELECT
    ROW_NUMBER() OVER (ORDER BY f.raw_regdate DESC, f.regno DESC) AS rownumber,
    f.loginid, f.sponserid, f.rootid, f.emplevel, f.name, f.mobile, f.cityname, f.regdate, f.status,
    f.emailid, f.doc, f.tlbv, f.clbv, f.trbv, f.crbv, f.paidbv, f.username, f.kitprice, f.kitname,
    f.regno, f.side, f.spounser_username, f.root_username, f.lcount, f.rcount, f.sidename, f.title,
    f.packageamt, f.statename
  FROM filtered f
  ORDER BY f.raw_regdate DESC, f.regno DESC
  LIMIT GREATEST(1, COALESCE($3, 100))
  OFFSET GREATEST(0, (COALESCE($2, 1) - 1) * GREATEST(1, COALESCE($3, 100)));
END;
$function$;

-- 2. Online Shopping CP Points
CREATE OR REPLACE FUNCTION dbo.sp_userrepurchase_details(
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  rolename text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  regno bigint DEFAULT 0
)
RETURNS TABLE(
  rownumber bigint,
  orderdate timestamp without time zone,
  orderno text,
  orderamount numeric,
  bv numeric,
  pv numeric,
  cashback numeric,
  mobile text,
  merchantname text,
  address text,
  merchantmobile text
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
    ROW_NUMBER() OVER (ORDER BY r.orderdate DESC NULLS LAST, r.rdid DESC) AS rownumber,
    r.orderdate,
    COALESCE(r.orderno, '')::text AS orderno,
    COALESCE(r.orderamount, 0)::numeric AS orderamount,
    COALESCE(r.bv, 0)::numeric AS bv,
    COALESCE(r.pv, 0)::numeric AS pv,
    COALESCE(r.cashback, 0)::numeric AS cashback,
    COALESCE(m.mobile, '')::text AS mobile,
    ''::text AS merchantname,
    ''::text AS address,
    ''::text AS merchantmobile
  FROM dbo.tbl_repurchasedetails r
  LEFT JOIN dbo.member_master m ON m.regno = r.regno
  WHERE r.regno = $8
    AND (v_from IS NULL OR r.orderdate::date >= v_from)
    AND (v_to IS NULL OR r.orderdate::date <= v_to)
    AND (COALESCE(trim($4), '') = '' OR lower(COALESCE(r.orderno, '')) LIKE '%' || lower(trim($4)) || '%')
  ORDER BY r.orderdate DESC NULLS LAST, r.rdid DESC
  LIMIT GREATEST(1, COALESCE($2, 100))
  OFFSET GREATEST(0, (COALESCE($1, 1) - 1) * GREATEST(1, COALESCE($2, 100)));
END;
$function$;

-- 3. Merchant Transfer Cashback
CREATE OR REPLACE FUNCTION dbo.sp_usermertant_details(
  regno bigint DEFAULT 0,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 1000,
  searchfield text DEFAULT ''::text,
  searchvalue text DEFAULT ''::text,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text
)
RETURNS TABLE(
  rownumber bigint,
  totalamount numeric,
  per numeric,
  cpoint numeric,
  amount numeric,
  orderno text,
  date timestamp without time zone,
  remarks text,
  mid bigint,
  merchantname text,
  address text,
  merchantmobile text,
  username text,
  name text,
  mobile text,
  emailid text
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
    ROW_NUMBER() OVER (ORDER BY t.date DESC NULLS LAST, t.mtbid DESC) AS rownumber,
    COALESCE(t.totalbv, 0)::numeric AS totalamount,
    COALESCE(t.self_per, 0)::numeric AS per,
    COALESCE(t.totalbv, 0)::numeric AS cpoint,
    COALESCE(t.selfbv, 0)::numeric AS amount,
    COALESCE(t.mtbid::text, '')::text AS orderno,
    t.date,
    ''::text AS remarks,
    0::bigint AS mid,
    ''::text AS merchantname,
    ''::text AS address,
    ''::text AS merchantmobile,
    COALESCE(m.username, '')::text AS username,
    TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text AS name,
    COALESCE(m.mobile, '')::text AS mobile,
    COALESCE(m.emailid, '')::text AS emailid
  FROM dbo.tbl_merchant_tranfer_bv t
  LEFT JOIN dbo.member_master m ON m.regno = t.regno
  WHERE t.regno = $1
    AND (v_from IS NULL OR t.date::date >= v_from)
    AND (v_to IS NULL OR t.date::date <= v_to)
  ORDER BY t.date DESC NULLS LAST, t.mtbid DESC
  LIMIT GREATEST(1, COALESCE($3, 1000))
  OFFSET GREATEST(0, (COALESCE($2, 1) - 1) * GREATEST(1, COALESCE($3, 1000)));
END;
$function$;

-- 4. Generation System lookup & tree
CREATE OR REPLACE FUNCTION dbo.usp_createleveltree(
  plid bigint DEFAULT 0,
  username text DEFAULT ''::text,
  mode integer DEFAULT 1
)
RETURNS TABLE(regno bigint)
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN QUERY
  SELECT m.regno::bigint
  FROM dbo.member_master m
  WHERE (COALESCE($2, '') <> '' AND (lower(m.username) = lower(trim($2)) OR lower(m.loginid) = lower(trim($2))))
     OR (COALESCE($2, '') = '' AND m.regno = $1)
  LIMIT 1;
END;
$function$;

DROP TYPE IF EXISTS dbo.type_unilevel_row CASCADE;
CREATE TYPE dbo.type_unilevel_row AS (
  regno bigint,
  loginid text,
  name text,
  imagename text,
  username text,
  regdate text,
  ppv numeric,
  pdap numeric,
  intro_refid bigint,
  plid bigint,
  totaldirectcount bigint,
  totalreferralcount bigint,
  fname text,
  activationdate text,
  mobile text,
  emailid text,
  active integer,
  status text,
  parentusername text
);

CREATE OR REPLACE FUNCTION dbo.usp_creategernationtree_level(
  plid bigint DEFAULT 0,
  username text DEFAULT ''::text,
  mode integer DEFAULT 2
)
RETURNS SETOF dbo.type_unilevel_row
LANGUAGE plpgsql
AS $function$
DECLARE
  v_target bigint;
BEGIN
  IF $3 = 4 AND COALESCE(trim($2), '') <> '' THEN
    SELECT m.regno INTO v_target
    FROM dbo.member_master m
    WHERE lower(m.username) = lower(trim($2)) OR lower(m.loginid) = lower(trim($2))
    LIMIT 1;
    RETURN QUERY
    SELECT
      m.regno::bigint,
      COALESCE(m.loginid, m.username, '')::text,
      TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text,
      COALESCE(m.imagename, '')::text,
      COALESCE(m.username, m.loginid, '')::text,
      COALESCE(to_char(m.regdate, 'DD Mon YYYY'), '')::text,
      0::numeric,
      0::numeric,
      COALESCE(m.introregno, 0)::bigint,
      m.regno::bigint,
      (SELECT COUNT(*) FROM dbo.member_master d WHERE d.introregno = m.regno)::bigint,
      (SELECT COUNT(*) FROM dbo.member_master d WHERE d.parentregno = m.regno)::bigint,
      COALESCE(m.fname, '')::text,
      COALESCE(to_char(m.doc, 'DD Mon YYYY'), 'N/A')::text,
      COALESCE(m.mobile, '')::text,
      COALESCE(m.emailid, '')::text,
      CASE WHEN COALESCE(m.active, false) THEN 1 ELSE 0 END::integer,
      CASE WHEN COALESCE(m.active, false) THEN 'Active' ELSE 'In Active' END::text,
      COALESCE(sp.username, '')::text
    FROM dbo.member_master m
    LEFT JOIN dbo.member_master sp ON sp.regno = m.introregno
    WHERE m.regno = v_target;
    RETURN;
  END IF;

  v_target := $1;
  IF (v_target IS NULL OR v_target = 0) AND COALESCE(trim($2), '') <> '' THEN
    SELECT m.regno INTO v_target
    FROM dbo.member_master m
    WHERE lower(m.username) = lower(trim($2)) OR lower(m.loginid) = lower(trim($2))
    LIMIT 1;
  END IF;

  RETURN QUERY
  SELECT
    m.regno::bigint,
    COALESCE(m.loginid, m.username, '')::text,
    TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text,
    COALESCE(m.imagename, '')::text,
    COALESCE(m.username, m.loginid, '')::text,
    COALESCE(to_char(m.regdate, 'DD Mon YYYY'), '')::text,
    0::numeric,
    0::numeric,
    COALESCE(m.introregno, 0)::bigint,
    m.regno::bigint,
    (SELECT COUNT(*) FROM dbo.member_master d WHERE d.introregno = m.regno)::bigint,
    (SELECT COUNT(*) FROM dbo.member_master d WHERE d.parentregno = m.regno)::bigint,
    COALESCE(m.fname, '')::text,
    COALESCE(to_char(m.doc, 'DD Mon YYYY'), 'N/A')::text,
    COALESCE(m.mobile, '')::text,
    COALESCE(m.emailid, '')::text,
    CASE WHEN COALESCE(m.active, false) THEN 1 ELSE 0 END::integer,
    CASE WHEN COALESCE(m.active, false) THEN 'Active' ELSE 'In Active' END::text,
    COALESCE(sp.username, '')::text
  FROM dbo.member_master m
  LEFT JOIN dbo.member_master sp ON sp.regno = m.introregno
  WHERE ($3 = 5 AND m.introregno = v_target)
     OR ($3 <> 5 AND (m.regno = v_target OR m.introregno = v_target))
  ORDER BY CASE WHEN m.regno = v_target THEN 0 ELSE 1 END, m.regno ASC;
END;
$function$;

-- 5. Auto Global System tree
CREATE OR REPLACE FUNCTION dbo.usp_createleveltreematrix_level(
  plid bigint DEFAULT 0,
  username text DEFAULT ''::text,
  mode integer DEFAULT 2
)
RETURNS SETOF dbo.type_unilevel_row
LANGUAGE plpgsql
AS $function$
BEGIN
  IF $3 = 1 THEN
    RETURN QUERY
    SELECT
      m.regno::bigint,
      COALESCE(m.loginid, m.username, '')::text,
      TRIM(CONCAT_WS(' ', m.fname, m.mname, m.lname))::text,
      ''::text, ''::text, ''::text, 0::numeric, 0::numeric,
      0::bigint, m.regno::bigint, 0::bigint, 0::bigint,
      ''::text, ''::text, ''::text, ''::text, 1::integer, ''::text, ''::text
    FROM dbo.member_master m
    WHERE lower(m.username) = lower(trim(COALESCE($2, ''))) OR lower(m.loginid) = lower(trim(COALESCE($2, '')))
    LIMIT 1;
    RETURN;
  END IF;

  RETURN QUERY SELECT * FROM dbo.usp_creategernationtree_level($1, $2, $3);
END;
$function$;

-- 6. Auto Purchase System tree
CREATE OR REPLACE FUNCTION dbo.usp_autopurchasetree_level(
  plid bigint DEFAULT 0,
  username text DEFAULT ''::text,
  mode integer DEFAULT 2
)
RETURNS SETOF dbo.type_unilevel_row
LANGUAGE plpgsql
AS $function$
BEGIN
  RETURN QUERY SELECT * FROM dbo.usp_creategernationtree_level($1, $2, $3);
END;
$function$;

-- 7. QR Request Report table & proc
CREATE TABLE IF NOT EXISTS dbo.tbl_qr_cashback_request (
  qrid SERIAL PRIMARY KEY,
  regno BIGINT NOT NULL,
  request_date TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW(),
  cashback_point NUMERIC(18,2) DEFAULT 0,
  merchant_name VARCHAR(200) DEFAULT '',
  merchant_mobile VARCHAR(100) DEFAULT '',
  place VARCHAR(150) DEFAULT '',
  process_action VARCHAR(30) DEFAULT 'Pending'
);

CREATE OR REPLACE FUNCTION dbo.usp_qr_request_report(
  regno bigint DEFAULT 0,
  fromdate text DEFAULT ''::text,
  todate text DEFAULT ''::text,
  startrowindex integer DEFAULT 1,
  maxrows integer DEFAULT 100
)
RETURNS TABLE(
  rownumber bigint,
  date text,
  cashbackpoint numeric,
  merchantname text,
  merchantmobile text,
  place text,
  processaction text
)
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
    ROW_NUMBER() OVER (ORDER BY q.request_date DESC, q.qrid DESC) AS rownumber,
    COALESCE(to_char(q.request_date, 'DD/MM/YYYY HH12:MI:AM'), '')::text AS date,
    COALESCE(q.cashback_point, 0)::numeric AS cashbackpoint,
    COALESCE(q.merchant_name, '')::text AS merchantname,
    COALESCE(q.merchant_mobile, '')::text AS merchantmobile,
    COALESCE(q.place, '')::text AS place,
    COALESCE(q.process_action, 'Pending')::text AS processaction
  FROM dbo.tbl_qr_cashback_request q
  WHERE q.regno = $1
    AND (v_from IS NULL OR q.request_date::date >= v_from)
    AND (v_to IS NULL OR q.request_date::date <= v_to)
  ORDER BY q.request_date DESC, q.qrid DESC
  LIMIT GREATEST(1, COALESCE($5, 100))
  OFFSET GREATEST(0, (COALESCE($4, 1) - 1) * GREATEST(1, COALESCE($5, 100)));
END;
$function$;

COMMIT;
