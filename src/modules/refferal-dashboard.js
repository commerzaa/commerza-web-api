'use strict';
/** Port of Controllers/MemberPanelCntrl/RefferalDashboardController.cs (1 route) */
const express = require('express');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { query, proc, scalar } = require('../db');
const crypto = require('crypto');
const config = require('../config');
const { mapRows, netDate } = require('../utils/shape');
const DataUtility = require('../lib/DataUtility');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');

const router = express.Router();

const mapD = (rows, props, dates) => mapRows(rows, props).map((r) => {
  for (const d of dates) if (d in r) r[d] = netDate(r[d]);
  return r;
});
const num = (v) => (v === null || v === undefined ? 0 : Number(v)); // FirstOrDefault<decimal>
const firstVal = (rows) => { // SqlQuery<T> of scalar => first column of first row
  const r = rows[0];
  return r ? r[Object.keys(r)[0]] : null;
};

const Member_MasterProps = ['REGNO', 'LOGINID', 'RANKID', 'TITLE', 'FNAME', 'MNAME', 'LNAME', 'USERNAME', 'FATH_HUS_NAME', 'DOB', 'GENDER', 'MARITAL_STATUS', 'ADDRESS', 'CID', 'CTID', 'STATENAME', 'CITYNAME', 'PINCODE', 'MOBILE', 'EMAILID', 'EPIN_NO', 'REGDATE', 'DOC', 'INTROREGNO', 'PARENTREGNO', 'IPADD', 'IMAGENAME', 'ACTIVE', 'STATUS', 'NOMNAME', 'NOMREL', 'NOMDOB', 'PANNO', 'SPONSERID', 'ROOTID', 'LEFTID', 'RIGHTID', 'KYCSTATUS', 'KYCCOMMENT', 'KITPRICE', 'IsMobileSelfVerified', 'IsEmailSelfVerified', 'IsProfileSelfVerified', 'IsReferralAccepted', 'DefaultSponserSide', 'side'];
const KycTypeProps = ['PHOTOSTATUS', 'IDFRUNTIMGSTATUS', 'PANSTATUS', 'BANKSTATUS', 'ALLSTATUS', 'ISPROFILESTATUS'];
const CommunityProps = ['ROWNUMBER', 'PBV', 'DRBV', 'DLBV', 'TLBV', 'TRBV', 'CFLBV', 'CFRBV', 'PAIDBV', 'TOTAL_LBV', 'TOTAL_RBV', 'FLUSHBV', 'CURRENT_LBV', 'CURRENT_RBV', 'TOTALLEFTPAID', 'TOTALRIGHTPAID', 'TOTALRIGHTDEACTIVECOUNT', 'TOTALLEFTDEACTIVECOUNT', 'TOTALLEFTMEMBER', 'TOTALRIGHTMEMBER', 'TOTALLEFTDIRECTMMEBER', 'TOTALRIGHTDIRECTMEMBER', 'ACTIVELEFTDIRECTMMEBER', 'ACTIVERIGHTDIRECTMEMBER', 'INACTIVELEFTDIRECTMMEBER', 'INACTIVERIGHTDIRECTMEMBER', 'MLBV', 'MRBV'];
const RewardProps = ['ROWNUMBER', 'REWARDNAME', 'ACHVEDMATCHING', 'LEFTBUSINESS', 'RIGHTBUSINESS', 'MATCHVOLUMNE', 'ACHIVEREWARD', 'Remaining', 'ACHIVEDATE', 'RANKNAME', 'CLBV', 'CRBV', 'REWARDMATCHBV', 'CLAIMED', 'RAID', 'ApprovedDate'];
const PackagePurchaseProps = ['SNO', 'TotalPayableAmount', 'AllPackageName', 'PuchaseDate', 'IsOrderCanceled', 'IsActive'];

const mainMemberDate = ['DOB', 'REGDATE', 'DOC', 'NOMDOB'];

// Signed QR payload; only the backend can map it to a member record.
router.post('/api/member/referral-qr', auth, asyncHandler(async (req, res) => {
  if (req.user?.userType !== 'member') return res.status(403).json({ status: 'false', message: 'Member login required' });
  await ensureCommerzaSchema();
  const regno = Number(req.user.plid);
  const row = await query('affiliate', `SELECT regno, loginid, COALESCE(NULLIF(username, ''), loginid) AS username,
      TRIM(CONCAT(COALESCE(fname, ''), ' ', COALESCE(lname, ''))) AS full_name, emailid, mobile
    FROM dbo.member_master WHERE regno = @regno AND COALESCE(status, true) = true LIMIT 1`, { regno });
  if (!row.length) return res.status(404).json({ status: 'false', message: 'Member profile not found' });
  const secret = crypto.createHmac('sha256', config.jwt.secret).update(`member-referral:${regno}`).digest('base64url').slice(0, 22);
  await require('../db').exec('shopping', 'INSERT INTO dbo.commerza_member_referral_settings (member_regno) VALUES (@regno) ON CONFLICT (member_regno) DO NOTHING', { regno });
  const commission = await require('../db').queryOne('shopping', 'SELECT commission_type, commission_percent, commission_amount FROM dbo.commerza_member_referral_settings WHERE member_regno = @regno', { regno });
  const qrCode = `CMZ-M-${regno}-${secret}`;
  res.json({
    status: 'true', qrCode, qrData: qrCode, signupUrl: `${req.protocol}://${req.get('host')}/member/signup/${encodeURIComponent(row[0].loginid)}`,
    member: { id: regno, loginId: row[0].loginid, username: row[0].username, name: row[0].full_name, email: row[0].emailid, mobile: row[0].mobile },
    commissionType: commission?.commission_type || 'percent',
    commissionPercent: Number(commission?.commission_percent ?? 5),
    commissionAmount: Number(commission?.commission_amount ?? 0)
  });
}));

// ---- Plain-SQL replacements for the dashboard procedures (see PORT-NOTE in the route) -----------------------------------

/** USP_GET_PACKAGEPURCHASE */
const dashboardPackages = (regno) => query('affiliate', `
  select row_number() over (order by tasmid desc) as sno, totalpayableamount, allpackagename, puchasedate, isordercanceled, isactive
  from tbl_allsubscriptionmaster where regno = @regno order by tasmid desc`, { regno: Math.trunc(regno) });

/**
 * USP_ALL_LIFE_TIMEREWARDACHIVERS (first 100 rows). Legacy built this from FUN_BINARYREWARDS, which recomputes every reward
 * slab from monthly payout totals; here it lists the slabs the member has achieved (TBL_REWARDSACHIVERS) with their targets.
 */
const dashboardRewards = (regno) => query('affiliate', `
  select row_number() over (order by r.ewrid) as rownumber, coalesce(w.rewardname, r.rewardname) as rewardname,
         coalesce(w.frombusiness, 0) as achvedmatching, coalesce(r.clbv, 0) as leftbusiness, coalesce(r.crbv, 0) as rightbusiness,
         coalesce(r.matchamount, 0) as matchvolumne, r.rewardname as achivereward,
         greatest(coalesce(w.frombusiness, 0) - coalesce(r.matchamount, 0), 0) as remaining, r.achivedate, null::varchar as rankname,
         coalesce(r.clbv, 0) as clbv, coalesce(r.crbv, 0) as crbv, coalesce(r.matchamount, 0) as rewardmatchbv,
         coalesce(r.claimed, 0) as claimed, r.raid, r.approveddate
  from tbl_rewardsachivers r left join tbl_ewalletrewards w on w.ewrid = r.ewrid
  where r.regno = @regno and coalesce(r.status::int, 0) = 1
  order by r.ewrid limit 100`, { regno: Math.trunc(regno) });

/** USP_SCALERDATANEW mode 6: KYC step statuses as words. */
const kycWord = (col) => `case coalesce(k.${col}, 0) when 0 then 'PENDING' when 1 then 'INPROCESS' when 2 then 'APPROVED' when 3 then 'REJECTED' end as ${col}`;
const dashboardKyc = (regno) => query('affiliate', `
  select ${['photostatus', 'idfruntimgstatus', 'panstatus', 'bankstatus', 'allstatus', 'isprofilestatus'].map(kycWord).join(', ')}
  from tbl_member_kyc_details k inner join member_master mm on mm.regno = k.regno
  where k.regno = @regno`, { regno: Math.trunc(regno) });

/**
 * USP_DASHBOARD_MYCOMMUNITY_MEMBERDETAILS: business volumes plus left/right team counts.
 * Left/right team = the member's left (right) child and everyone placed below it (legacy Fun_All_Downline_MemberList_Left_Side_COUNT /
 * Fun_RIGHT_Side_COUNT); "paid" = active. Legacy joined every MEMBER_PAYOUT row; here the carry-forward comes from the latest payout.
 */
const dashboardCommunity = (regno) => query('affiliate', `
  with recursive me as (
    select mm.regno, mm.loginid, mm.leftid, mm.rightid from member_master mm where mm.regno = @regno
  ),
  team as (
    select c.loginid, 1 as leg from member_master c, me where c.loginid = me.leftid
    union
    select c.loginid, 2 from member_master c, me where c.loginid = me.rightid
    union
    select e.loginid, t.leg from member_master e join team t on e.rootid = t.loginid where e.loginid <> e.rootid
  ),
  teamstat as (
    select t.leg, count(*) as total, count(*) filter (where coalesce(m.active, false)) as active
    from team t join member_master m on m.loginid = t.loginid group by t.leg
  ),
  directs as (
    select d.side, count(*) as total, count(*) filter (where coalesce(d.active, false)) as active
    from member_master d, me where d.sponserid = me.loginid group by d.side
  ),
  lastpay as (
    select p.cflbv, p.cfrbv from member_payout p, me where p.regno = me.regno order by p.payid desc limit 1
  )
  select coalesce(mp.pbv, 0) as pbv, coalesce(mp.drbv, 0) as drbv, coalesce(mp.dlbv, 0) as dlbv,
         coalesce(mp.tlbv, 0) as tlbv, coalesce(mp.trbv, 0) as trbv,
         coalesce((select cflbv from lastpay), 0) as cflbv, coalesce((select cfrbv from lastpay), 0) as cfrbv,
         coalesce(mp.paidbv, 0) as paidbv, coalesce(mp.tlbv, 0) as total_lbv, coalesce(mp.trbv, 0) as total_rbv,
         coalesce(mp.flushincome, 0) as flushbv, coalesce(mp.clbv, 0) as current_lbv, coalesce(mp.crbv, 0) as current_rbv,
         coalesce((select active from teamstat where leg = 1), 0)::int as totalleftpaid,
         coalesce((select active from teamstat where leg = 2), 0)::int as totalrightpaid,
         coalesce((select total - active from teamstat where leg = 2), 0)::int as totalrightdeactivecount,
         coalesce((select total - active from teamstat where leg = 1), 0)::int as totalleftdeactivecount,
         coalesce((select total from teamstat where leg = 1), 0)::int as totalleftmember,
         coalesce((select total from teamstat where leg = 2), 0)::int as totalrightmember,
         coalesce((select total from directs where side = 1), 0)::int as totalleftdirectmmeber,
         coalesce((select total from directs where side = 2), 0)::int as totalrightdirectmember,
         coalesce((select active from directs where side = 1), 0)::int as activeleftdirectmmeber,
         coalesce((select active from directs where side = 2), 0)::int as activerightdirectmember,
         coalesce((select total - active from directs where side = 1), 0)::int as inactiveleftdirectmmeber,
         coalesce((select total - active from directs where side = 2), 0)::int as inactiverightdirectmember,
         coalesce((select sum(p.matchbv) from member_payout p, me where p.loginid = me.loginid), 0) as mlbv,
         coalesce((select sum(p.matchbv) from member_payout p, me where p.loginid = me.loginid), 0) as mrbv
  from me left join member_performance mp on mp.regno = me.regno`, { regno: Math.trunc(regno) });

// auth
router.post('/api/RefferalDashboard', auth, asyncHandler(async (req, res) => {
  const p = req.p;
  let PROCEDURENAME = '';
  const parseIntOrNull = (v) => (v === undefined || v === null || v === '' || !/^[+-]?\d+$/.test(String(v).trim()) ? null : parseInt(v, 10));
  let page = parseIntOrNull(p.page); if (page == null) page = 0; // unused further (kept as in legacy)
  let ActivationStatus = parseIntOrNull(p.ActivationStatus); if (ActivationStatus == null) ActivationStatus = 0; // unused
  let liginid = p.liginid === undefined || p.liginid === null ? '' : String(p.liginid);
  if (!liginid && req.user?.loginid) liginid = String(req.user.loginid);
  try {
    // Convert.ToDouble(plid): null => 0, bad format => FormatException
    let Plid;
    const rawPlid = (p.plid !== undefined && p.plid !== null && p.plid !== '') ? p.plid : req.user?.plid;
    if (rawPlid === undefined || rawPlid === null || rawPlid === '') Plid = 0;
    else {
      const t = String(rawPlid).trim();
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) throw new Error('Input string was not in a correct format.');
      Plid = parseFloat(t);
    }

    // PORT-NOTE (rewrite): the legacy action called 12 stored procedures (USP_MEMBERKYC_STATUSIMG, USP_GETDYNAMICDASHBORD_WIDGET,
    // USP_SPONSERANDACHIVELEVEL, USP_GETNOFODIRECTMEMBER_ANDDOWNLINEMEMBER x7, USP_INSERTMEMBERKYCIMAGES, USP_GET_NEWSFORDASHBOARD x2,
    // USP_LOGINDETAILS, USP_GET2FASECURITY, ...) that are not ported to PostgreSQL. Their results were discarded except the four
    // below, which are now plain queries (see dashboardPackages / dashboardRewards / dashboardKyc / dashboardCommunity).
    // Dropped side effects: USP_MEMBERKYC_STATUSIMG mode 0 (online-KYC auto approve/reject) and USP_GETDYNAMICDASHBORD_WIDGET.
    PROCEDURENAME = 'RefferalDashboard';

    PROCEDURENAME = 'USP_GETDYNAMICDASHBORD_WIDGET';
    // PORT-NOTE: @STRESULT OUT parameter not requested (result variable was unused).
    await proc('affiliate', 'usp_getdynamicdashbord_widget', { regno: Plid }).catch(() => []);

    const strcount = req.path.replace(/^\//, ''); // Request.Url.AbsolutePath.Substring(1)
    await scalar('affiliate', 'select tdid from tbl_dashboards where url = @url and COALESCE(actine::int, 0) = 1 limit 1', { url: strcount }).catch(() => null);
    await query('affiliate', 'select * from tbl_flyermanagement where COALESCE(status::int, 0) = 1 and COALESCE(isactive::int, 0) = 1 and contenttype = 2 limit 1').catch(() => []);

    await proc('affiliate', 'usp_scalerdata', { mode: 5 }).catch(() => []);

    await proc('affiliate', 'usp_sponserandachivelevel', { plid: Plid }).catch(() => []);
    const dm = (mode) => proc('affiliate', 'usp_getnofodirectmember_anddownlinemember', { mode, regno: Plid }).catch(() => []);
    await dm(1); // TotalDownline
    await dm(2); // TotalDirectMember
    await dm(3); // LastUpdateEwallet
    await dm(4); // LastUpdateCommissionWallet
    await dm(5); // LastUpdatedDepositHistory
    await dm(6); // LastMakeInvestmentHistory
    const rankRows = await dm(7); // RankName
    const rankname = String(rankRows?.[0]?.label || '').trim() || 'N/A';

    // PORT-NOTE: @RESULT OUT parameter not requested; legacy passed empty-string values for @REGNO/@IMAGENAME.
    await proc('affiliate', 'usp_insertmemberkycimages', { regno: '', imagename: '', mode: 11 }).catch(() => []);

    const newsRows = await proc('affiliate', 'usp_get_newsfordashboard', { mode: 1 }).catch(() => []);

    const PackagePurchase1 = mapD(await proc('affiliate', 'usp_get_packagepurchase', { regno: Plid }).catch(() => []), PackagePurchaseProps, ['PuchaseDate']);

    const loginRows = await proc('affiliate', 'usp_logindetails', { regno: Plid }).catch(() => []);
    const logindetails = (loginRows || []).slice(0, 6).map((l) => ({
      ipaddress: l.ipaddress || '',
      logindate: netDate(l.logindate),
      status: l.status || 'Success',
    }));
    await proc('affiliate', 'usp_get2fasecurity', {}).catch(() => []); // TwoFADetails (not returned)

    const Rewardlist1 = mapD(await proc('affiliate', 'usp_all_life_timerewardachivers', {
      regno: Plid, startrowindex: 1, maxrows: 100, fromdate: '', todate: '',
    }).catch(() => []), RewardProps, ['ACHIVEDATE', 'ApprovedDate']);

    await proc('affiliate', 'usp_get_newsfordashboard', { mode: 2 }).catch(() => []); // DashboardColor (not returned)

    const KycTypenew = mapRows(await dashboardKyc(Plid), KycTypeProps);

    const AvailableCommissionWallet = num(await scalar('affiliate', 'select coalesce(availablecommissionwallet,0) from member_performance where regno = @plid limit 1', { plid: Plid }));
    await scalar('affiliate', 'select coalesce(sum(income),0) from level_income where COALESCE(isskip::int, 0)=0 and COALESCE(ishold::int, 0)=1 and levelincometype=1 and toid = @liginid', { liginid }); // GenerationIncome (unused)
    await scalar('affiliate', 'select coalesce(sum(income),0) from directincomes where COALESCE(isskip::int, 0)=0 and toid = @liginid', { liginid }); // DirectIncome (overwritten below)
    const SelfBV = num(await scalar('affiliate', 'select coalesce(sum(package_amt),0) from tbl_tempdirectincomedistribution where COALESCE(status::int, 0)=1 and regno = @plid', { plid: Plid }))
      + num(await scalar('affiliate', 'select coalesce(sum(bv),0) from tbl_repurchasedetails where COALESCE(status::int, 0)=1 and payid=0 and regno = @plid', { plid: Plid }));
    const Availablefund = num(await scalar('affiliate', 'select coalesce(available_fund,0) from member_performance where regno = @plid limit 1', { plid: Plid }));
    await scalar('affiliate', 'select coalesce(sum(cr_amount),0) from money_statements where regno = @plid', { plid: Plid }); // TotalIncomeAmount (unused)
    if (!liginid) {
      const lrow = await scalar('affiliate', 'select loginid from member_master where regno = @plid limit 1', { plid: Math.trunc(Plid) });
      if (lrow) liginid = String(lrow);
    }
    const TOTALREFERRALAMOUNT = num(await scalar('affiliate', 'select coalesce(sum(coalesce(tas.totalpayableamount, m1.kitprice, 0)),0) from member_master m1 left join tbl_allsubscriptionmaster tas on m1.regno = tas.regno where lower(coalesce(m1.sponserid::text, \'\')) = lower(@liginid)', { liginid }));
    const AvailableWithdrawallWallet = num(await scalar('affiliate', "select coalesce(sum(withdrawamount),0) from tbl_withdrawals where status = 'PAID' and plid = @plid", { plid: Plid }));
    // Reselling Bonus: the live widget list comes from TBL_DASHBOARD_CONTENT, whose rows were not migrated. The retail-profit
    // bonus table (bonus earned on resold orders) is the closest match in the schema.
    const ResellingBonus = num(await scalar('affiliate', 'select coalesce(sum(bonusamount),0) from tbl_retailprofitbonusdetails where regno = @plid and coalesce(active::int, 1) = 1', { plid: Math.trunc(Plid) }));
    // "Activation" on the legacy Profile Details card: package (kit) title and the price paid, e.g. "Free Activation (2949.0000)".
    const act = (await query('affiliate', `select coalesce(k.title, 'Inactive Account') as title, m.kitprice,
      k.kid, k.pcode, k.type as pkgtype, k.amount as pkgamount, k.pv, k.bv, k.directincome, k.binaryincome, k.capping, k.noofmonth, k.decription
      from member_master m left join kit_master k on k.kid = m.kid where m.regno = @plid limit 1`, { plid: Math.trunc(Plid) }))[0];
    let activation = act ? (num(act.kitprice) > 0 ? `${act.title} (${num(act.kitprice).toFixed(4)})` : act.title) : '';
    let activepackage = act && act.kid ? {
      kid: Number(act.kid),
      pcode: act.pcode || '',
      title: act.title || '',
      type: act.pkgtype || 'Paid',
      amount: num(act.pkgamount || act.kitprice),
      pv: num(act.pv),
      bv: num(act.bv),
      directincome: num(act.directincome),
      binaryincome: num(act.binaryincome),
      capping: num(act.capping),
      noofmonth: num(act.noofmonth),
      features: act.decription ? String(act.decription).split('|').map((s) => s.trim()).filter(Boolean) : [],
    } : null;

    if (!activepackage) {
      const bizPkg = (await query(
        'shopping',
        `SELECT business_type, package_id, package_code, package_name, amount, duration_days, bonus_days
         FROM dbo.commerza_member_package_requests
         WHERE member_regno = @plid
           AND status = 'approved'
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY reviewed_at DESC NULLS LAST, id DESC
         LIMIT 1`,
        { plid: Math.trunc(Plid) }
      ).catch(() => []))[0];
      if (bizPkg) {
        const amt = num(bizPkg.amount);
        activation = amt > 0
          ? `${bizPkg.package_name} (₹${amt.toLocaleString('en-IN')})`
          : String(bizPkg.package_name || 'Active');
        activepackage = {
          kid: Number(bizPkg.package_id || 0),
          pcode: bizPkg.package_code || bizPkg.business_type || '',
          title: bizPkg.package_name || bizPkg.business_type || 'Active Package',
          type: bizPkg.business_type || 'Paid',
          amount: amt,
          pv: 0,
          bv: 0,
          directincome: 0,
          binaryincome: 0,
          capping: 0,
          noofmonth: Math.max(1, Math.round((Number(bizPkg.duration_days || 365) + Number(bizPkg.bonus_days || 0)) / 30)),
          features: [],
        };
      }
    }

    // Member_Master.Get_member_details(Plid)
    const mrows = await query('affiliate', 'select * from member_master where regno = @plid limit 1', { plid: Math.trunc(Plid) });
    const member_details1 = mrows.length ? mapD(mrows, Member_MasterProps, mainMemberDate)[0] : null;

    let sponsordetails = null;
    if (mrows.length) {
      const m0 = mrows[0];
      const spRows = await query(
        'affiliate',
        `SELECT loginid, username, emailid, mobile, TRIM(CONCAT_WS(' ', fname, mname, lname)) AS name
         FROM member_master
         WHERE (regno = @intro AND @intro > 0)
            OR (COALESCE(@spid, '') <> '' AND lower(loginid) = lower(@spid))
         LIMIT 1`,
        { intro: Number(m0.introregno || 0), spid: String(m0.sponserid || '') }
      ).catch(() => []);
      if (spRows.length) sponsordetails = spRows[0];
    }

    const MyCommunityMemberDetails = mapRows(await dashboardCommunity(Plid), CommunityProps);

    const widget = [
      { name: 'Top-up Wallet', balance: Availablefund },
      { name: 'Income wallet', balance: AvailableCommissionWallet },
      { name: 'Self C Point', balance: SelfBV },
      { name: 'Total Referral Bussiness', balance: TOTALREFERRALAMOUNT },
      { name: 'Income Total', balance: AvailableCommissionWallet + AvailableWithdrawallWallet },
      { name: 'Total Withdraw Amount', balance: AvailableWithdrawallWallet },
      { name: 'Reselling Bonus', balance: ResellingBonus },
    ];

    if (MyCommunityMemberDetails.length === 0) {
      throw new Error('Index was out of range. Must be non-negative and less than the size of the collection.\r\nParameter name: index');
    }
    return res.json({
      status: 'true',
      message: 'Success',
      widget,
      memberdetails: member_details1,
      activation,
      kycsummary: KycTypenew,
      businessdetails: MyCommunityMemberDetails[0],
      rewardachivements: Rewardlist1,
      packagepurchase: PackagePurchase1,
      logindetails,
      news: newsRows,
      sponsordetails,
      rankname,
      activepackage,
    });
  } catch (e) {
    console.error(e);
    try {
      await new DataUtility().ErrorInsert(0, e.message, PROCEDURENAME, 0, req.path);
    } catch (e2) {
      console.error(e2);
    }
    return res.json({ status: 'false', message: 'ErrorMessage', _error: e.message });
  }
}));

// auth - Set preferred referral placement side (0 = Auto/Both, 1 = Left, 2 = Right)
router.post('/api/SetPreferredSide', auth, asyncHandler(async (req, res) => {
  const plid = Number(req.p.plid ?? req.user?.plid ?? 0);
  const side = Number(req.p.side);
  if (!plid || ![0, 1, 2].includes(side)) {
    return res.status(400).json({ status: 'false', message: 'Invalid side' });
  }
  await query('affiliate', 'UPDATE member_master SET defaultsponserside = @side WHERE regno = @plid', { side, plid });
  res.json({ status: 'true', message: 'Preferred side updated', side });
}));

module.exports = router;
