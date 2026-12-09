-- PostgreSQL PL/pgSQL implementations of core Member Portal procedures in dbo (db_affiliate)
SET search_path TO dbo, public;

-- 1. Member Login & Security
DROP TYPE IF EXISTS dbo.t_member_login_row CASCADE;
CREATE TYPE dbo.t_member_login_row AS (
  plid bigint,
  pmid bigint,
  smdid bigint,
  loginid text,
  username text,
  name text,
  cid int,
  mobile text,
  emailid text,
  secretcode text
);

CREATE OR REPLACE FUNCTION dbo.usp_portallogin_m(
  username text,
  password text,
  ipaddress text DEFAULT ''
)
RETURNS SETOF dbo.t_member_login_row
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT
    mm.regno::bigint,
    0::bigint,
    0::bigint,
    mm.loginid::text,
    COALESCE(NULLIF(mm.username, ''), mm.loginid)::text,
    TRIM(CONCAT(COALESCE(mm.fname, ''), ' ', COALESCE(mm.lname, '')))::text,
    COALESCE(mm.cid, 96)::int,
    COALESCE(mm.mobile, '')::text,
    COALESCE(mm.emailid, '')::text,
    ''::text
  FROM dbo.member_master mm
  JOIN dbo.member_login ml ON ml.regno = mm.regno
  WHERE COALESCE(ml.status, true) = true
    AND (
      lower(mm.loginid) = lower(usp_portallogin_m.username)
      OR lower(COALESCE(mm.username, '')) = lower(usp_portallogin_m.username)
      OR mm.mobile = usp_portallogin_m.username
      OR lower(COALESCE(mm.emailid, '')) = lower(usp_portallogin_m.username)
    )
    AND convert_from(ml.password, 'UTF8') = usp_portallogin_m.password
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_memberloginlog(
  username text,
  password text,
  ipaddress text DEFAULT '',
  status text DEFAULT 'Success'
)
RETURNS TABLE(totalcount int, allogid bigint)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY SELECT 1::int AS totalcount, 0::bigint AS allogid;
END;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_pickadminuserrights_memberpanel(
  empid int DEFAULT 1,
  plid bigint DEFAULT 0
)
RETURNS TABLE(
  mid int,
  mainmenutitle text,
  mainhref text,
  aiclass text,
  bclass text,
  sid int,
  submenutitle text,
  subhref text,
  isedit int,
  headerclass text,
  isdelete int,
  active int,
  rid int
)
LANGUAGE sql AS $$
  SELECT
    0::int, ''::text, ''::text, ''::text, ''::text,
    0::int, ''::text, ''::text, 0::int, ''::text, 0::int, 0::int, 0::int
  WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_logindetails(regno bigint)
RETURNS TABLE(
  srno bigint,
  loginid text,
  ipaddress text,
  logindate timestamp,
  status text
)
LANGUAGE sql AS $$
  SELECT 1::bigint, mm.loginid::text, '127.0.0.1'::text, COALESCE(ml.lastlogin, NOW()), 'Success'::text
  FROM dbo.member_master mm
  LEFT JOIN dbo.member_login ml ON ml.regno = mm.regno
  WHERE mm.regno = usp_logindetails.regno
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_get2fasecurity()
RETURNS TABLE(id int, status int)
LANGUAGE sql AS $$
  SELECT 1::int, 0::int;
$$;

-- 2. Scaler & Lookup Helpers
CREATE OR REPLACE FUNCTION dbo.usp_scalerdata(
  mode int,
  identity text DEFAULT '',
  uniqueid bigint DEFAULT 0
)
RETURNS TABLE(
  regno bigint,
  loginid text,
  username text,
  fname text,
  lname text,
  mobile text,
  emailid text,
  password text,
  sponsorfname text,
  sponsoremail text,
  sponsormobile text,
  sponsorusername text
)
LANGUAGE plpgsql AS $$
BEGIN
  IF mode = 3 THEN
    RETURN QUERY
    SELECT mm.regno::bigint, mm.loginid::text, mm.username::text, mm.fname::text, mm.lname::text,
           mm.mobile::text, mm.emailid::text, ''::text, ''::text, ''::text, ''::text, ''::text
    FROM dbo.member_master mm
    WHERE lower(mm.loginid) = lower(usp_scalerdata.identity)
       OR lower(COALESCE(mm.username, '')) = lower(usp_scalerdata.identity)
       OR mm.regno::text = usp_scalerdata.identity
    LIMIT 1;
  ELSIF mode = 4 THEN
    RETURN QUERY
    SELECT mm.regno::bigint, mm.loginid::text, mm.username::text, mm.fname::text, mm.lname::text,
           mm.mobile::text, mm.emailid::text,
           COALESCE(convert_from(ml.password, 'UTF8'), '')::text,
           COALESCE(sp.fname, '')::text, COALESCE(sp.emailid, '')::text,
           COALESCE(sp.mobile, '')::text, COALESCE(sp.username, '')::text
    FROM dbo.member_master mm
    LEFT JOIN dbo.member_login ml ON ml.regno = mm.regno
    LEFT JOIN dbo.member_master sp ON sp.regno = mm.introregno
    WHERE mm.regno = usp_scalerdata.uniqueid
    LIMIT 1;
  ELSE
    RETURN QUERY
    SELECT 0::bigint, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text, ''::text
    WHERE false;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_scalerdatanew(
  mode int,
  regno bigint DEFAULT 0,
  identity text DEFAULT ''
)
RETURNS TABLE(
  photostatus int,
  idfruntimgstatus int,
  panstatus int,
  bankstatus int,
  allstatus int,
  isprofilestatus int
)
LANGUAGE sql AS $$
  SELECT 0::int, 0::int, 0::int, 0::int, 0::int, 1::int;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_checkdynmic_mobileemailpan(
  mode int DEFAULT 1,
  mobile text DEFAULT '',
  email text DEFAULT '',
  panno text DEFAULT ''
)
RETURNS TABLE(result text)
LANGUAGE plpgsql AS $$
BEGIN
  IF usp_checkdynmic_mobileemailpan.mobile <> '' AND EXISTS (SELECT 1 FROM dbo.member_master m WHERE m.mobile = usp_checkdynmic_mobileemailpan.mobile) THEN
    RETURN QUERY SELECT 'Mobile No. Allready Exists !'::text;
  ELSIF usp_checkdynmic_mobileemailpan.email <> '' AND EXISTS (SELECT 1 FROM dbo.member_master m WHERE lower(m.emailid) = lower(usp_checkdynmic_mobileemailpan.email)) THEN
    RETURN QUERY SELECT 'Email ID Allready Exists !'::text;
  ELSIF usp_checkdynmic_mobileemailpan.panno <> '' AND EXISTS (SELECT 1 FROM dbo.member_master m WHERE lower(m.panno) = lower(usp_checkdynmic_mobileemailpan.panno)) THEN
    RETURN QUERY SELECT 'Pan No. Allready Exists !'::text;
  ELSE
    RETURN QUERY SELECT 'success'::text;
  END IF;
END;
$$;

-- 3. Dashboard & Community Procs
CREATE OR REPLACE FUNCTION dbo.usp_memberkyc_statusimg(mode int DEFAULT 0, regno bigint DEFAULT 0)
RETURNS TABLE(status int)
LANGUAGE sql AS $$ SELECT 0::int; $$;

CREATE OR REPLACE FUNCTION dbo.usp_getdynamicdashbord_widget(regno bigint DEFAULT 0)
RETURNS TABLE(stresult text)
LANGUAGE sql AS $$ SELECT 'ok'::text; $$;

CREATE OR REPLACE FUNCTION dbo.usp_sponserandachivelevel(plid bigint DEFAULT 0)
RETURNS TABLE(name text, username text, mobile text, emailid text)
LANGUAGE sql AS $$
  SELECT
    TRIM(CONCAT(COALESCE(sp.fname, ''), ' ', COALESCE(sp.lname, '')))::text,
    COALESCE(sp.username, '')::text,
    COALESCE(sp.mobile, '')::text,
    COALESCE(sp.emailid, '')::text
  FROM dbo.member_master mm
  LEFT JOIN dbo.member_master sp ON sp.regno = mm.introregno
  WHERE mm.regno = usp_sponserandachivelevel.plid
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_getnofodirectmember_anddownlinemember(mode int, regno bigint)
RETURNS TABLE(totalcount bigint, label text)
LANGUAGE plpgsql AS $$
DECLARE
  cnt bigint := 0;
BEGIN
  IF mode = 1 THEN
    SELECT COUNT(*)::bigint INTO cnt FROM dbo.member_master WHERE parentregno = usp_getnofodirectmember_anddownlinemember.regno;
    RETURN QUERY SELECT cnt, 'TotalDownline'::text;
  ELSIF mode = 2 THEN
    SELECT COUNT(*)::bigint INTO cnt FROM dbo.member_master WHERE introregno = usp_getnofodirectmember_anddownlinemember.regno;
    RETURN QUERY SELECT cnt, 'TotalDirectMember'::text;
  ELSE
    RETURN QUERY SELECT 0::bigint, ''::text;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_insertmemberkycimages(regno text DEFAULT '', imagename text DEFAULT '', mode int DEFAULT 0)
RETURNS TABLE(result text)
LANGUAGE sql AS $$ SELECT 'ok'::text; $$;

CREATE OR REPLACE FUNCTION dbo.usp_get_newsfordashboard(mode int DEFAULT 1)
RETURNS TABLE(id int, title text, description text, color text)
LANGUAGE sql AS $$ SELECT 0::int, ''::text, ''::text, ''::text WHERE false; $$;

CREATE OR REPLACE FUNCTION dbo.usp_get_packagepurchase(regno bigint DEFAULT 0)
RETURNS TABLE(
  sno bigint,
  totalpayableamount numeric,
  allpackagename text,
  puchasedate timestamp,
  isordercanceled int,
  isactive int
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY s.regno)::bigint AS sno,
    COALESCE(s.totalpayableamount, 0)::numeric,
    COALESCE(s.allpackagename, 'Package')::text,
    COALESCE(s.puchasedate, NOW())::timestamp,
    COALESCE(s.isordercanceled::int, 0)::int,
    COALESCE(s.isactive::int, 1)::int
  FROM dbo.tbl_allsubscriptionmaster s
  WHERE s.regno = usp_get_packagepurchase.regno
  LIMIT 50;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_all_life_timerewardachivers(
  regno bigint DEFAULT 0,
  startrowindex int DEFAULT 1,
  maxrows int DEFAULT 100,
  fromdate text DEFAULT '',
  todate text DEFAULT ''
)
RETURNS TABLE(
  rownumber bigint,
  rewardname text,
  achvedmatching numeric,
  leftbusiness numeric,
  rightbusiness numeric,
  matchvolumne numeric,
  achivereward numeric,
  remaining numeric,
  achivedate timestamp,
  rankname text,
  clbv numeric,
  crbv numeric,
  rewardmatchbv numeric,
  claimed int,
  raid bigint,
  approveddate timestamp
)
LANGUAGE sql AS $$
  SELECT
    0::bigint, ''::text, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
    0::numeric, 0::numeric, NOW(), ''::text, 0::numeric, 0::numeric, 0::numeric, 0::int, 0::bigint, NOW()
  WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_dashboard_mycommunity_memberdetails(regno bigint DEFAULT 0)
RETURNS TABLE(
  rownumber bigint, pbv numeric, drbv numeric, dlbv numeric, tlbv numeric, trbv numeric,
  cflbv numeric, cfrbv numeric, paidbv numeric, total_lbv numeric, total_rbv numeric,
  flushbv numeric, current_lbv numeric, current_rbv numeric, totalleftpaid bigint, totalrightpaid bigint,
  totalrightdeactivecount bigint, totalleftdeactivecount bigint, totalleftmember bigint, totalrightmember bigint,
  totalleftdirectmmeber bigint, totalrightdirectmember bigint
)
LANGUAGE sql AS $$
  SELECT
    1::bigint,
    COALESCE(mp.pbv, 0)::numeric, 0::numeric, 0::numeric,
    COALESCE(mp.tlbv, 0)::numeric, COALESCE(mp.trbv, 0)::numeric,
    COALESCE(mp.cfl, 0)::numeric, COALESCE(mp.cfr, 0)::numeric,
    COALESCE(mp.paidbv, 0)::numeric,
    COALESCE(mp.tlbv, 0)::numeric, COALESCE(mp.trbv, 0)::numeric,
    COALESCE(mp.flushbv, 0)::numeric,
    COALESCE(mp.clbv, 0)::numeric, COALESCE(mp.crbv, 0)::numeric,
    0::bigint, 0::bigint, 0::bigint, 0::bigint,
    (SELECT COUNT(*)::bigint FROM dbo.member_master m WHERE m.introregno = usp_dashboard_mycommunity_memberdetails.regno AND COALESCE(m.side, 1) = 1),
    (SELECT COUNT(*)::bigint FROM dbo.member_master m WHERE m.introregno = usp_dashboard_mycommunity_memberdetails.regno AND COALESCE(m.side, 1) = 2),
    (SELECT COUNT(*)::bigint FROM dbo.member_master m WHERE m.introregno = usp_dashboard_mycommunity_memberdetails.regno AND COALESCE(m.side, 1) = 1),
    (SELECT COUNT(*)::bigint FROM dbo.member_master m WHERE m.introregno = usp_dashboard_mycommunity_memberdetails.regno AND COALESCE(m.side, 1) = 2)
  FROM (SELECT 1) x
  LEFT JOIN dbo.member_performance mp ON mp.regno = usp_dashboard_mycommunity_memberdetails.regno;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_allincome_report(regno bigint DEFAULT 0)
RETURNS TABLE(
  totalincome numeric, availablecoinwallet numeric, availablecommissionwallet numeric,
  referralincome numeric, levelincome numeric, growthreferralincome numeric,
  roi_growthlevel numeric, roi numeric, depositedatc numeric,
  holdreferraldirectincome numeric, holdgrowthreferraldirectincome numeric,
  available_fund numeric, currentincome numeric, withdrawalamount numeric,
  netcommissionwallet numeric, tlbv numeric, trbv numeric, totalavailableshoppingpoints numeric
)
LANGUAGE sql AS $$
  SELECT
    COALESCE(mp.totalincome, 0)::numeric,
    COALESCE(mp.availablecoinwallet, 0)::numeric,
    COALESCE(mp.availablecommissionwallet, 0)::numeric,
    COALESCE(mp.referralincome, 0)::numeric,
    COALESCE(mp.levelincome, 0)::numeric,
    COALESCE(mp.growthreferralincome, 0)::numeric,
    COALESCE(mp.roi_growthlevel, 0)::numeric,
    COALESCE(mp.roi, 0)::numeric,
    COALESCE(mp.depositedatc, 0)::numeric,
    COALESCE(mp.holdreferraldirectincome, 0)::numeric,
    COALESCE(mp.holdgrowthreferraldirectincome, 0)::numeric,
    COALESCE(mp.available_fund, 0)::numeric,
    COALESCE(mp.currentincome, 0)::numeric,
    COALESCE(mp.withdrawalamount, 0)::numeric,
    COALESCE(mp.availablecommissionwallet, 0)::numeric,
    COALESCE(mp.tlbv, 0)::numeric,
    COALESCE(mp.trbv, 0)::numeric,
    COALESCE(mp.totalavailableshoppingpoints, 0)::numeric
  FROM (SELECT 1) x
  LEFT JOIN dbo.member_performance mp ON mp.regno = usp_allincome_report.regno;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_referal_link()
RETURNS TABLE(rlid int, title text, image text, url text, date timestamp, active int)
LANGUAGE sql AS $$
  SELECT 0::int, ''::text, ''::text, ''::text, NOW(), 1::int WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_allsubmenu_titlewith_url()
RETURNS TABLE(sid int, title text, herf text, dashboardshotcut int)
LANGUAGE sql AS $$
  SELECT 0::int, ''::text, ''::text, 0::int WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_getewallet_rewards()
RETURNS TABLE(
  ewrid int, frombusiness numeric, tobusiness numeric, rewardsamount numeric,
  admincharge numeric, paybleamount numeric, rewardname text,
  fromdate timestamp, todate timestamp, status int, achived numeric, required numeric, matched numeric
)
LANGUAGE sql AS $$
  SELECT 0::int, 0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric, ''::text, NOW(), NOW(), 0::int, 0::numeric, 0::numeric, 0::numeric WHERE false;
$$;

-- 4. Contact, KYC, Trees, Wallets, Withdrawals, Earnings & Tickets
CREATE OR REPLACE FUNCTION dbo.usp_getcontactdetails(plid bigint DEFAULT 0)
RETURNS TABLE(regno bigint, mobile text, emailid text, address text, cityname text, statename text, pincode text)
LANGUAGE sql AS $$
  SELECT m.regno::bigint, COALESCE(m.mobile,'')::text, COALESCE(m.emailid,'')::text,
         COALESCE(m.address,'')::text, COALESCE(m.cityname,'')::text, COALESCE(m.statename,'')::text, COALESCE(m.pincode,'')::text
  FROM dbo.member_master m WHERE m.regno = usp_getcontactdetails.plid LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_check_kyc(plid bigint DEFAULT 0)
RETURNS TABLE(kycstatus int, kyccomment text)
LANGUAGE sql AS $$
  SELECT COALESCE(m.kycstatus::int, 0)::int, COALESCE(m.kyccomment, '')::text
  FROM dbo.member_master m WHERE m.regno = usp_check_kyc.plid LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_master_onlinekyc(
  mode int DEFAULT 4, mokid int DEFAULT 0, apikey text DEFAULT '',
  secretkey text DEFAULT '', verificationtype text DEFAULT '', status int DEFAULT 0
)
RETURNS TABLE(id int, verificationtype text, status int)
LANGUAGE sql AS $$ SELECT 1::int, 'manual'::text, 0::int; $$;

CREATE OR REPLACE FUNCTION dbo._kyc_status_refer_dashborad(regno bigint DEFAULT 0, title text DEFAULT '')
RETURNS TABLE(status int)
LANGUAGE sql AS $$ SELECT 0::int; $$;

DROP TYPE IF EXISTS dbo.t_tree_view_row CASCADE;
CREATE TYPE dbo.t_tree_view_row AS (
  regno bigint, loginid text, username text, name text, parentregno bigint, introregno bigint, side int, active boolean
);

CREATE OR REPLACE FUNCTION dbo.usp_createtreeview(regno bigint DEFAULT 0, side int DEFAULT 0)
RETURNS SETOF dbo.t_tree_view_row
LANGUAGE sql AS $$
  SELECT m.regno::bigint, m.loginid::text, COALESCE(m.username, m.loginid)::text,
         TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text,
         COALESCE(m.parentregno, 0)::bigint, COALESCE(m.introregno, 0)::bigint,
         COALESCE(m.side, 1)::int, COALESCE(m.active, true)
  FROM dbo.member_master m
  WHERE m.regno = usp_createtreeview.regno
     OR m.parentregno = usp_createtreeview.regno
     OR m.introregno = usp_createtreeview.regno
  ORDER BY m.regno ASC
  LIMIT 100;
$$;

DROP TYPE IF EXISTS dbo.t_downline_row CASCADE;
CREATE TYPE dbo.t_downline_row AS (
  rownumber bigint, loginid text, username text, name text, mobile text, emailid text,
  cityname text, regdate timestamp, side int, status boolean
);

CREATE OR REPLACE FUNCTION dbo.usp_new_member_get_member_downlinelist_side_wise(
  loginid text DEFAULT '',
  startrowindex int DEFAULT 1,
  maxrows int DEFAULT 50,
  searchfield text DEFAULT '',
  searchvalue text DEFAULT '',
  fromdate text DEFAULT '',
  todate text DEFAULT '',
  side int DEFAULT 0
)
RETURNS SETOF dbo.t_downline_row
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY m.regno DESC)::bigint,
    m.loginid::text, COALESCE(m.username, m.loginid)::text,
    TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text,
    COALESCE(m.mobile,'')::text, COALESCE(m.emailid,'')::text,
    COALESCE(m.cityname,'')::text, COALESCE(m.regdate, NOW()),
    COALESCE(m.side, 1)::int, COALESCE(m.active, true)
  FROM dbo.member_master m
  JOIN dbo.member_master root ON root.regno = m.introregno OR root.regno = m.parentregno
  WHERE (lower(root.loginid) = lower(usp_new_member_get_member_downlinelist_side_wise.loginid)
         OR lower(COALESCE(root.username,'')) = lower(usp_new_member_get_member_downlinelist_side_wise.loginid))
    AND (usp_new_member_get_member_downlinelist_side_wise.side = 0 OR COALESCE(m.side, 1) = usp_new_member_get_member_downlinelist_side_wise.side)
  ORDER BY m.regno DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 50)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

DROP TYPE IF EXISTS dbo.t_downline_top5_row CASCADE;
CREATE TYPE dbo.t_downline_top5_row AS (
  rownumber bigint, loginid text, sponserid text, rootid text, emplevel int, name text,
  mobile text, cityname text, regdate timestamp, status boolean, emailid text, doc timestamp,
  tlbv numeric, clbv numeric, trbv numeric, crbv numeric, paidbv numeric, username text,
  kitprice numeric, kitname text, regno bigint, side int, spounser_username text, root_username text,
  lcount bigint, rcount bigint, sidename text
);

CREATE OR REPLACE FUNCTION dbo.usp_new_member_get_member_downlinelist_side_wise_top5(loginid text DEFAULT '')
RETURNS SETOF dbo.t_downline_top5_row
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY m.regno DESC)::bigint,
    m.loginid::text, COALESCE(m.sponserid::text, ''), COALESCE(m.rootid::text, ''), 1::int,
    TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text,
    COALESCE(m.mobile,'')::text, COALESCE(m.cityname,'')::text, COALESCE(m.regdate, NOW()),
    COALESCE(m.active, true), COALESCE(m.emailid,'')::text, COALESCE(m.doc, NOW()),
    0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
    COALESCE(m.username, m.loginid)::text, COALESCE(m.kitprice, 0)::numeric, ''::text,
    m.regno::bigint, COALESCE(m.side, 1)::int, ''::text, ''::text, 0::bigint, 0::bigint,
    CASE WHEN COALESCE(m.side, 1) = 2 THEN 'Right' ELSE 'Left' END
  FROM dbo.member_master m
  JOIN dbo.member_master root ON root.regno = m.introregno
  WHERE lower(root.loginid) = lower(usp_new_member_get_member_downlinelist_side_wise_top5.loginid)
  ORDER BY m.regno DESC
  LIMIT 5;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_fund_historyget_top5record(plid bigint DEFAULT 0)
RETURNS TABLE(rownumber bigint, type text, dramount numeric, amount numeric, date timestamp, remark text, plid bigint, currentbalance numeric)
LANGUAGE sql AS $$
  SELECT 0::bigint, ''::text, 0::numeric, 0::numeric, NOW(), ''::text, 0::bigint, 0::numeric WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_gettop5_commisionstatement(plid bigint DEFAULT 0)
RETURNS TABLE(rownumber bigint, processdate timestamp, crdrtype text, cr_amount numeric, dr_amount numeric, remark text, old_bal numeric, balance numeric)
LANGUAGE sql AS $$
  SELECT 0::bigint, NOW(), ''::text, 0::numeric, 0::numeric, ''::text, 0::numeric, 0::numeric WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_wallet_history(
  plid bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 50,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT ''
)
RETURNS TABLE(rownumber bigint, processdate timestamp, crdrtype text, cr_amount numeric, dr_amount numeric, remark text, balance numeric)
LANGUAGE sql AS $$
  SELECT 0::bigint, NOW(), ''::text, 0::numeric, 0::numeric, ''::text, 0::numeric WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_bankwithdrawal_history(
  plid text DEFAULT '0', startrowindex int DEFAULT 1, maxrows int DEFAULT 50,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT '', status text DEFAULT ''
)
RETURNS TABLE(rownumber bigint, amount numeric, status text, remark text, requestdate timestamp)
LANGUAGE sql AS $$
  SELECT 0::bigint, 0::numeric, ''::text, ''::text, NOW() WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_getavailablecoinwallet(regno bigint DEFAULT 0)
RETURNS TABLE(availablecoinwallet numeric)
LANGUAGE sql AS $$
  SELECT COALESCE(mp.availablecoinwallet, 0)::numeric
  FROM (SELECT 1) x
  LEFT JOIN dbo.member_performance mp ON mp.regno = usp_getavailablecoinwallet.regno;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_allticket(
  regno bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 50
)
RETURNS TABLE(tid bigint, ticketno text, subject text, status text, createdate timestamp)
LANGUAGE sql AS $$
  SELECT 0::bigint, ''::text, ''::text, ''::text, NOW() WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_refferalincome(
  plid bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 50,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT '', incometype int DEFAULT 2
)
RETURNS TABLE(rownumber bigint, fromid text, amount numeric, date timestamp, remark text)
LANGUAGE sql AS $$
  SELECT 0::bigint, ''::text, 0::numeric, NOW(), ''::text WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_level_incomes(
  plid bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 50,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT '', mode text DEFAULT '1'
)
RETURNS TABLE(rownumber bigint, level int, amount numeric, date timestamp, remark text)
LANGUAGE sql AS $$
  SELECT 0::bigint, 1::int, 0::numeric, NOW(), ''::text WHERE false;
$$;

-- 5. Packages & Subscription Management
CREATE OR REPLACE FUNCTION dbo.usp_managesubscription(
  mode text DEFAULT '1',
  plid bigint DEFAULT 0,
  tempplid bigint DEFAULT 0
)
RETURNS TABLE(
  kid int, pcode text, title text, image text, type text, amount numeric, dap numeric, pv numeric, bv numeric,
  distamount numeric, vatinper numeric, cmgamount numeric, directincome numeric, binaryincome numeric,
  epin_commission numeric, status int, roi numeric, noofmonth int, noofcities int, noofkeywords int,
  tsmid int, subscriptionheading text, subscriptiondetails text, noofdaysforactivation int,
  issmslimits int, noofsms int, isemaillimits int, noofemail int, iswhatsuplimits int, noofwhatsupmessage int,
  isnoofwebsitelimits int, noofwebsiteselection int, isleadlandingpagelimits int, noofleadlandingpage int,
  price numeric, isdiscountapplicable int, commentorremark text, isactive int, istrailsubscription int,
  ttsid int, discount numeric, netpayable numeric, mininvestment numeric, maxinvestment numeric,
  service_tax_per numeric, packagecolor text, amountcolor text, mrp numeric
)
LANGUAGE plpgsql AS $$
BEGIN
  IF usp_managesubscription.mode = '1' THEN
    RETURN QUERY
    SELECT
      k.kid::int, COALESCE(k.pcode,'')::text, COALESCE(k.title,'')::text, COALESCE(k.image,'')::text,
      COALESCE(k.type::text,'')::text, COALESCE(k.amount,0)::numeric, COALESCE(k.dap,0)::numeric,
      COALESCE(k.pv,0)::numeric, COALESCE(k.bv,0)::numeric, COALESCE(k.distamount,0)::numeric,
      COALESCE(k.vatinper,0)::numeric, COALESCE(k.cmgamount,0)::numeric, COALESCE(k.directincome,0)::numeric,
      COALESCE(k.binaryincome,0)::numeric, COALESCE(k.epin_commission,0)::numeric,
      COALESCE(k.status::int, 1)::int, COALESCE(k.roi,0)::numeric, COALESCE(k.noofmonth,0)::int,
      COALESCE(k.noofcities,0)::int, COALESCE(k.noofkeywords,0)::int,
      0::int, ''::text, ''::text, 0::int, 0::int, 0::int, 0::int, 0::int, 0::int, 0::int,
      0::int, 0::int, 0::int, 0::int, 0::numeric, 0::int, ''::text, 1::int, 0::int,
      0::int, 0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric, ''::text, ''::text, 0::numeric
    FROM dbo.kit_master k
    WHERE COALESCE(k.status::int, 1) = 1
    ORDER BY k.kid ASC;
  ELSE
    RETURN QUERY
    SELECT
      0::int, ''::text, COALESCE(s.subscriptionheading,'')::text, ''::text,
      ''::text, COALESCE(s.price,0)::numeric, 0::numeric, 0::numeric, COALESCE(s.bv,0)::numeric,
      0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric, 0::numeric,
      COALESCE(s.status::int, 1)::int, 0::numeric, 0::int, 0::int, 0::int,
      s.tsmid::int, COALESCE(s.subscriptionheading,'')::text, COALESCE(s.subscriptiondetails,'')::text,
      COALESCE(s.noofdaysforactivation,0)::int, COALESCE(s.issmslimits::int,0)::int, COALESCE(s.noofsms,0)::int,
      COALESCE(s.isemaillimits::int,0)::int, COALESCE(s.noofemail,0)::int, COALESCE(s.iswhatsuplimits::int,0)::int,
      COALESCE(s.noofwhatsupmessage,0)::int, COALESCE(s.isnoofwebsitelimits::int,0)::int, COALESCE(s.noofwebsiteselection,0)::int,
      COALESCE(s.isleadlandingpagelimits::int,0)::int, COALESCE(s.noofleadlandingpage,0)::int,
      COALESCE(s.price,0)::numeric, COALESCE(s.isdiscountapplicable::int,0)::int, COALESCE(s.commentorremark,'')::text,
      COALESCE(s.isactive::int,1)::int, COALESCE(s.istrailsubscription::int,0)::int,
      COALESCE(s.ttsid,0)::int, COALESCE(s.discount,0)::numeric, COALESCE(s.netpayable,s.price,0)::numeric,
      COALESCE(s.mininvestment,0)::numeric, COALESCE(s.maxinvestment,0)::numeric,
      COALESCE(s.service_tax_per,0)::numeric, COALESCE(s.packagecolor,'')::text, COALESCE(s.amountcolor,'')::text,
      COALESCE(s.mrp,s.price,0)::numeric
    FROM dbo.tbl_subscriptionmaster s
    WHERE COALESCE(s.isactive::int, 1) = 1 AND COALESCE(s.status::int, 1) = 1
    ORDER BY s.tsmid ASC;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_paid_forwordlist(
  plid bigint DEFAULT 0,
  startrowindex int DEFAULT 1,
  maxrows int DEFAULT 100,
  searchfield text DEFAULT '',
  searchvalue text DEFAULT '',
  fromdate text DEFAULT '',
  todate text DEFAULT '',
  paymentmode text DEFAULT '0',
  username text DEFAULT ''
)
RETURNS TABLE(
  tflid bigint, rownumber bigint, purchasedate timestamp, username text, allpackagename text,
  totalpaidincurrency numeric, modename text, refnum text, status text, remark text,
  totalpayableamount numeric, tasmid bigint, isordercancancel int, coinrate numeric,
  paidfrom text, quitdate timestamp, quittsmid int, courierstatus text, directmember text
)
LANGUAGE sql AS $$
  SELECT
    0::bigint,
    ROW_NUMBER() OVER (ORDER BY s.regno)::bigint,
    COALESCE(s.puchasedate, NOW()),
    COALESCE(mm.username, mm.loginid, '')::text,
    COALESCE(s.allpackagename, 'Package')::text,
    COALESCE(s.totalpayableamount, 0)::numeric,
    'Wallet'::text,
    ''::text,
    CASE WHEN COALESCE(s.isactive::int, 1) = 1 THEN 'Active' ELSE 'Inactive' END,
    ''::text,
    COALESCE(s.totalpayableamount, 0)::numeric,
    0::bigint,
    COALESCE(s.isordercanceled::int, 0)::int,
    0::numeric,
    'E-Wallet'::text,
    NOW(),
    0::int,
    ''::text,
    ''::text
  FROM dbo.tbl_allsubscriptionmaster s
  LEFT JOIN dbo.member_master mm ON mm.regno = s.regno
  WHERE (usp_paid_forwordlist.plid = 0 OR s.regno = usp_paid_forwordlist.plid)
  ORDER BY s.puchasedate DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

CREATE OR REPLACE FUNCTION dbo.usp_package_upgrade(
  regno bigint DEFAULT 0,
  loginid text DEFAULT ''
)
RETURNS TABLE(
  sno bigint,
  allpackagename text,
  totalpayableamount numeric,
  puchasedate timestamp,
  isactive int
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY s.regno)::bigint,
    COALESCE(s.allpackagename, 'Package')::text,
    COALESCE(s.totalpayableamount, 0)::numeric,
    COALESCE(s.puchasedate, NOW()),
    COALESCE(s.isactive::int, 1)::int
  FROM dbo.tbl_allsubscriptionmaster s
  WHERE (usp_package_upgrade.regno = 0 OR s.regno = usp_package_upgrade.regno)
  ORDER BY s.puchasedate DESC
  LIMIT 50;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_upgrade_package_list(
  regno bigint DEFAULT 0,
  startrowindex int DEFAULT 1,
  maxrows int DEFAULT 50,
  searchfield text DEFAULT '',
  searchvalue text DEFAULT '',
  fromdate text DEFAULT '',
  todate text DEFAULT '',
  status text DEFAULT ''
)
RETURNS TABLE(
  rownumber bigint,
  username text,
  packagename text,
  amount numeric,
  upgradedate timestamp,
  status text
)
LANGUAGE sql AS $$
  SELECT
    0::bigint, ''::text, ''::text, 0::numeric, NOW(), ''::text
  WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_allsubscriptionmaster(
  totalpayableamount text DEFAULT '0',
  paymentmode text DEFAULT '14',
  modename text DEFAULT 'E-Wallet',
  commentorremark text DEFAULT '',
  regno bigint DEFAULT 0,
  imagename text DEFAULT '',
  bankname text DEFAULT '',
  branchname text DEFAULT '',
  referencedate text DEFAULT '',
  referencenumber text DEFAULT '',
  walletid text DEFAULT '',
  transactionpassword text DEFAULT '',
  googleauthenticationcode text DEFAULT '',
  allpackageid text DEFAULT '0',
  allpackagetype text DEFAULT '',
  allpackageamount text DEFAULT '0',
  plid bigint DEFAULT 0,
  allpackagename text DEFAULT '',
  processingfee text DEFAULT '0',
  noofatccoin text DEFAULT '0',
  investmentinr numeric DEFAULT 0,
  fromregno int DEFAULT 0,
  incometype int DEFAULT 0,
  memberofdirectincome text DEFAULT '',
  sides int DEFAULT 0,
  memberofparent text DEFAULT ''
)
RETURNS TABLE(intresult text, tranids text)
LANGUAGE plpgsql
SET search_path = dbo, public
AS $$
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
  v_kid integer := COALESCE(NULLIF(regexp_replace(COALESCE(usp_allsubscriptionmaster.allpackageid, '0'), '[^0-9]', '', 'g'), '')::integer, 0);
  v_pkg_title text := COALESCE(NULLIF(usp_allsubscriptionmaster.allpackagename, ''), 'Cluster Package');
  v_diid bigint := 0;
  v_current_kid integer := 0;
  v_current_price numeric := 0;
  v_requested_price numeric := 0;
BEGIN
  SELECT COALESCE(mm.loginid, mm.username, 'CO' || mm.regno::text), COALESCE(mm.introregno, 0), COALESCE(mm.kid, 0)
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

    IF COALESCE(v_direct_regno, 0) = 0 OR v_direct_regno = usp_allsubscriptionmaster.regno THEN
      RETURN QUERY SELECT 'InvalidMember'::text, ''::text;
      RETURN;
    END IF;
  ELSIF COALESCE(v_direct_regno, 0) > 0 THEN
    SELECT COALESCE(sp.loginid, sp.username, '') INTO v_direct_loginid
    FROM member_master sp WHERE sp.regno = v_direct_regno LIMIT 1;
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

  INSERT INTO tbl_allsubscriptionmaster
    (regno, totalpayableamount, allpackagename, puchasedate, isordercanceled, isactive)
  VALUES
    (usp_allsubscriptionmaster.regno, v_amt, v_pkg_title, NOW(), 0, 1);

  UPDATE member_master
  SET kid = CASE WHEN v_kid > 0 THEN v_kid ELSE COALESCE(kid, 0) END,
      kitprice = CASE WHEN v_requested_price > 0 THEN v_requested_price WHEN v_amt > 0 THEN v_amt ELSE COALESCE(kitprice, 0) END,
      doc = COALESCE(doc, NOW()),
      active = true
  WHERE member_master.regno = usp_allsubscriptionmaster.regno;

  -- Credit direct referral commission to Member of Direct Income (or sponsor) when applicable
  IF COALESCE(v_direct_regno, 0) > 0 AND v_direct_regno <> usp_allsubscriptionmaster.regno AND v_amt > 0 THEN
    SELECT COALESCE(NULLIF(k.directincome, 0), ROUND(v_amt * 0.10, 2))
    INTO v_direct_comm
    FROM kit_master k
    WHERE k.kid::text = usp_allsubscriptionmaster.allpackageid
       OR lower(COALESCE(k.title, '')) = lower(COALESCE(usp_allsubscriptionmaster.allpackagename, ''))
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
$$;

CREATE OR REPLACE FUNCTION dbo.usp_managepayitforward(
  fromregno int DEFAULT 0,
  toregno bigint DEFAULT 0,
  transaction_id text DEFAULT ''
)
RETURNS TABLE(status text)
LANGUAGE sql AS $$
  SELECT 'success'::text;
$$;

-- 6. Binary Tree (matching TREE_PROPS in smart-work.js), Direct Referrals, Statements, Commissions & Tickets
DROP FUNCTION IF EXISTS dbo.usp_createtreeview(bigint, int);
DROP TYPE IF EXISTS dbo.t_tree_view_row CASCADE;
CREATE TYPE dbo.t_tree_view_row AS (
  parentregno bigint, childregno bigint, side int, loginid text, name text, regno bigint,
  spid text, spname text, regdate timestamp, doc timestamp, title text,
  leftmembers bigint, rightmembers bigint, directmembers bigint, totalmember bigint,
  leftincome numeric, rightincome numeric, parentid bigint, childid bigint,
  active boolean, imagename text, username text, lcount bigint, lrount bigint,
  memstatus text, kid int
);

CREATE OR REPLACE FUNCTION dbo.usp_createtreeview(regno bigint DEFAULT 0, maxlevel int DEFAULT 3)
RETURNS SETOF dbo.t_tree_view_row
LANGUAGE sql AS $$
  WITH RECURSIVE tree AS (
    SELECT m.regno, COALESCE(m.parentregno, 0)::bigint AS p_regno, COALESCE(m.side, 1)::int AS m_side, 0 AS lvl
    FROM dbo.member_master m
    WHERE m.regno = usp_createtreeview.regno
    UNION ALL
    SELECT c.regno, c.parentregno::bigint, COALESCE(c.side, 1)::int, t.lvl + 1
    FROM dbo.member_master c
    JOIN tree t ON c.parentregno = t.regno
    WHERE t.lvl < COALESCE(NULLIF(usp_createtreeview.maxlevel, 0), 3)
  )
  SELECT
    COALESCE(m.parentregno, 0)::bigint,
    m.regno::bigint,
    COALESCE(m.side, 1)::int,
    m.loginid::text,
    TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text,
    m.regno::bigint,
    COALESCE(sp.loginid, '')::text,
    TRIM(CONCAT(COALESCE(sp.fname,''), ' ', COALESCE(sp.lname,'')))::text,
    COALESCE(m.regdate, NOW()),
    COALESCE(m.doc, NOW()),
    COALESCE(m.title, '')::text,
    (SELECT COUNT(*)::bigint FROM dbo.member_master l WHERE l.parentregno = m.regno AND COALESCE(l.side,1) = 1),
    (SELECT COUNT(*)::bigint FROM dbo.member_master r WHERE r.parentregno = m.regno AND COALESCE(r.side,1) = 2),
    (SELECT COUNT(*)::bigint FROM dbo.member_master d WHERE d.introregno = m.regno),
    (SELECT COUNT(*)::bigint FROM dbo.member_master d WHERE d.parentregno = m.regno),
    0::numeric, 0::numeric,
    COALESCE(m.parentregno, 0)::bigint,
    m.regno::bigint,
    COALESCE(m.active, true),
    COALESCE(m.imagename, '')::text,
    COALESCE(m.username, m.loginid)::text,
    (SELECT COUNT(*)::bigint FROM dbo.member_master l WHERE l.parentregno = m.regno AND COALESCE(l.side,1) = 1),
    (SELECT COUNT(*)::bigint FROM dbo.member_master r WHERE r.parentregno = m.regno AND COALESCE(r.side,1) = 2),
    CASE
      WHEN COALESCE(m.active, true) = false THEN 'Blocked'
      WHEN EXISTS (SELECT 1 FROM dbo.tbl_allsubscriptionmaster s WHERE s.regno = m.regno AND COALESCE(s.isactive::int,1)=1) THEN 'Active'
      ELSE 'Free'
    END::text,
    COALESCE(m.kid, 0)::int
  FROM tree t
  JOIN dbo.member_master m ON m.regno = t.regno
  LEFT JOIN dbo.member_master sp ON sp.regno = m.introregno
  ORDER BY t.lvl ASC, COALESCE(m.side, 1) ASC, m.regno ASC;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_direct_tree_list(
  loginid text DEFAULT '',
  startrowindex int DEFAULT 1,
  maxrows int DEFAULT 100,
  searchfield text DEFAULT '',
  searchvalue text DEFAULT '',
  fromdate text DEFAULT '',
  todate text DEFAULT '',
  levenumber text DEFAULT '0',
  username text DEFAULT '',
  emailid text DEFAULT '',
  sponserid text DEFAULT '',
  referraltype int DEFAULT 0,
  status int DEFAULT 0,
  side text DEFAULT '0'
)
RETURNS TABLE(
  rownumber bigint, emplevel int, loginid text, name text, emailid text, mobile text,
  regdate timestamp, doc timestamp, active boolean, status boolean, paystatus text,
  username text, imagename text, sploginid text, spemailid text, spmobile text,
  spregdate timestamp, spusername text, help_amount numeric, confirm_amount numeric,
  isdcode text, countryname text, title text, kitprice numeric, joiningtype text,
  side text, statename text, cityname text
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY m.regno DESC)::bigint,
    1::int,
    m.loginid::text,
    TRIM(CONCAT(COALESCE(m.fname,''), ' ', COALESCE(m.lname,'')))::text,
    COALESCE(m.emailid,'')::text,
    COALESCE(m.mobile,'')::text,
    COALESCE(m.regdate, NOW()),
    COALESCE(m.doc, NOW()),
    COALESCE(m.active, true),
    COALESCE(m.status, true),
    CASE WHEN EXISTS (SELECT 1 FROM dbo.tbl_allsubscriptionmaster s WHERE s.regno = m.regno AND COALESCE(s.isactive::int,1)=1) THEN 'Paid' ELSE 'Free' END::text,
    COALESCE(m.username, m.loginid)::text,
    COALESCE(m.imagename,'')::text,
    COALESCE(sp.loginid,'')::text,
    COALESCE(sp.emailid,'')::text,
    COALESCE(sp.mobile,'')::text,
    COALESCE(sp.regdate, NOW()),
    COALESCE(sp.username,'')::text,
    0::numeric, 0::numeric, '+91'::text, 'India'::text, COALESCE(m.title,'')::text,
    COALESCE(m.kitprice, 0)::numeric, 'Direct'::text,
    CASE WHEN COALESCE(m.side,1) = 2 THEN 'Right' ELSE 'Left' END::text,
    COALESCE(m.statename,'')::text, COALESCE(m.cityname,'')::text
  FROM dbo.member_master m
  JOIN dbo.member_master sp ON sp.regno = m.introregno
  WHERE (lower(sp.loginid) = lower(usp_direct_tree_list.loginid) OR lower(COALESCE(sp.username,'')) = lower(usp_direct_tree_list.loginid))
  ORDER BY m.regno DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

CREATE OR REPLACE FUNCTION dbo.usp_fund_request(
  mode text DEFAULT '2', regno bigint DEFAULT 0, type text DEFAULT 'Cr', amount text DEFAULT '0',
  remark text DEFAULT '', paymentmode text DEFAULT '0', paymentmodename text DEFAULT '',
  challanimage text DEFAULT '', bankname text DEFAULT '', branchname text DEFAULT '',
  referencenumber text DEFAULT '', referencedate text DEFAULT '',
  fromdate text DEFAULT '', todate text DEFAULT '', startrowindex int DEFAULT 1, maxrows int DEFAULT 100
)
RETURNS TABLE(
  rownumber bigint, requestdate timestamp, amount numeric, modename text,
  referencenumber text, status text, remark text
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY ms.processid DESC)::bigint,
    COALESCE(ms.processdate, NOW()),
    COALESCE(ms.cr_amount, 0)::numeric,
    'E-Wallet'::text,
    ''::text,
    'Approved'::text,
    COALESCE(ms.remarks, 'E-Wallet Top-up')::text
  FROM dbo.money_statements ms
  WHERE ms.regno = usp_fund_request.regno
    AND COALESCE(ms.cr_amount, 0) > 0
  ORDER BY ms.processid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

CREATE OR REPLACE FUNCTION dbo.usp_fund_history(
  tfhid bigint DEFAULT 0, fromdate text DEFAULT '', todate text DEFAULT '',
  startrowindex int DEFAULT 1, maxrows int DEFAULT 100,
  crdrtype text DEFAULT '', trtype int DEFAULT 0, mode int DEFAULT 0
)
RETURNS TABLE(
  rownumber bigint, date timestamp, crdrtype text, cr_amount numeric, dr_amount numeric,
  remark text, old_bal numeric, balance numeric
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY ms.processid DESC)::bigint,
    COALESCE(ms.processdate, NOW()),
    COALESCE(ms.crdrtype, 'Cr')::text,
    COALESCE(ms.cr_amount, 0)::numeric,
    COALESCE(ms.dr_amount, 0)::numeric,
    COALESCE(ms.remarks, '')::text,
    COALESCE(ms.old_bal, 0)::numeric,
    COALESCE(ms.balance, 0)::numeric
  FROM dbo.money_statements ms
  WHERE ms.regno = usp_fund_history.tfhid
  ORDER BY ms.processid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

CREATE OR REPLACE FUNCTION dbo.usp_fund_history_transfer(
  plid bigint DEFAULT 0, fromdate text DEFAULT '', todate text DEFAULT '',
  username text DEFAULT '', startrowindex int DEFAULT 1, maxrows int DEFAULT 100
)
RETURNS TABLE(rownumber bigint, date timestamp, username text, amount numeric, remark text, crdrtype text)
LANGUAGE sql AS $$
  SELECT 0::bigint, NOW(), ''::text, 0::numeric, ''::text, ''::text WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_transactionhistory_commission(
  plid bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 100,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT '',
  crdrtype text DEFAULT '', trtype int DEFAULT 0
)
RETURNS TABLE(
  rownumber bigint, processdate timestamp, crdrtype text, cr_amount numeric, dr_amount numeric,
  remark text, old_bal numeric, balance numeric
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY d.diid DESC)::bigint,
    COALESCE(d.date, NOW()),
    'Cr'::text,
    COALESCE(d.income, 0)::numeric,
    0::numeric,
    COALESCE(d.remark, 'Direct Referral Commission')::text,
    0::numeric,
    COALESCE(d.income, 0)::numeric
  FROM dbo.directincomes d
  JOIN dbo.member_master mm ON lower(mm.loginid) = lower(d.toid) OR lower(COALESCE(mm.username,'')) = lower(d.toid)
  WHERE mm.regno = usp_transactionhistory_commission.plid
  ORDER BY d.diid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

DROP FUNCTION IF EXISTS dbo.usp_allticket(bigint, int, int);
CREATE OR REPLACE FUNCTION dbo.usp_allticket(
  fromdate text DEFAULT '', todate text DEFAULT '', status text DEFAULT '0',
  searchfield text DEFAULT '', searchvalue text DEFAULT '',
  startrowindex int DEFAULT 1, maxrows int DEFAULT 100,
  fromplid text DEFAULT '0', orderbydate text DEFAULT ''
)
RETURNS TABLE(
  rownumber bigint, tmid bigint, ticketno text, date timestamp, categoryname text,
  lastupdate timestamp, subject text, status text, isreadadmin int, isreadmem int
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY t.tmid DESC)::bigint,
    t.tmid::bigint,
    COALESCE(t.ticketno, '')::text,
    COALESCE(t.date, NOW()),
    COALESCE(t.categoryname, '')::text,
    COALESCE(t.lastupdate, NOW()),
    COALESCE(t.subject, '')::text,
    COALESCE(t.status::text, 'Open')::text,
    COALESCE(t.isreadadmin::int, 0)::int,
    COALESCE(t.isreadmem::int, 1)::int
  FROM dbo.tbl_ticketmaster t
  WHERE t.fromplid::text = usp_allticket.fromplid
  ORDER BY t.tmid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;

CREATE OR REPLACE FUNCTION dbo.usp_smartworkincome(
  startrowindex int DEFAULT 1, maxrows int DEFAULT 100, regno bigint DEFAULT 0,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT ''
)
RETURNS TABLE(
  rownumber bigint, username text, name text, mobile text, date timestamp,
  admincharge numeric, tds numeric, netincome numeric, matchcount int, totalincome numeric
)
LANGUAGE sql AS $$
  SELECT 0::bigint, ''::text, ''::text, ''::text, NOW(), 0::numeric, 0::numeric, 0::numeric, 0::int, 0::numeric WHERE false;
$$;

CREATE OR REPLACE FUNCTION dbo.usp_member_earning_history(
  plid bigint DEFAULT 0, startrowindex int DEFAULT 1, maxrows int DEFAULT 100,
  searchfield text DEFAULT '', searchvalue text DEFAULT '', fromdate text DEFAULT '', todate text DEFAULT '',
  mode text DEFAULT '1', incometype text DEFAULT '1'
)
RETURNS TABLE(
  rownumber bigint, date timestamp, fromid text, income numeric, admin_amt numeric,
  tds_amt numeric, netamount numeric, remark text, level int
)
LANGUAGE sql AS $$
  SELECT
    ROW_NUMBER() OVER (ORDER BY d.diid DESC)::bigint,
    COALESCE(d.date, NOW()),
    COALESCE(d.fromid, '')::text,
    COALESCE(d.income, 0)::numeric,
    COALESCE(d.admin_amt, 0)::numeric,
    COALESCE(d.tds_amt, 0)::numeric,
    COALESCE(d.income, 0)::numeric,
    COALESCE(d.remark, 'Direct Referral Income')::text,
    COALESCE(d.level, 1)::int
  FROM dbo.directincomes d
  JOIN dbo.member_master mm ON lower(mm.loginid) = lower(d.toid) OR lower(COALESCE(mm.username,'')) = lower(d.toid)
  WHERE mm.regno = usp_member_earning_history.plid
  ORDER BY d.diid DESC
  LIMIT COALESCE(NULLIF(maxrows, 0), 100)
  OFFSET GREATEST(0, COALESCE(startrowindex, 1) - 1);
$$;


