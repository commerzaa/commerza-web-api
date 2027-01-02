'use strict';
/**
 * Member -> partner account helpers shared by the partner signup (partnerApi.js) and the member business packages
 * (modules/business-packages.js).
 *
 * One member (affiliate member_master, the "CO…" affiliate id) can hold one partner shop per business type (Seller,
 * Bulk Sellers, Prime Seller, ...), each a portal_master + portal_login with its own partner password, set at Register
 * Shop (POST /api/partner/activate-merchant, email OTP). The first shop's login id is the affiliate id, later ones
 * `AFFID-TYPE` (login ids are unique); dbo.commerza_partner_business_type links each shop to its member and type.
 * The partner signs in with the affiliate id + business type + that shop's password. A shop may be created earlier,
 * when admin approves a package of its type (account only, no password yet); it cannot be signed in to until
 * Register Shop sets the password (isverified = 1).
 */
const crypto = require('crypto');
const db = require('../db');
const { Encryptword } = require('../utils/crypto');
const { memberRequests } = require('./businessPackages');
const { round2, calculateClusterOfferSplit, applyAffiliateCashbackSplit } = require('./cashbackSplit');

const DB = 'shopping';

/** Member by affiliate id, username, regno, mobile or email. */
async function findAffiliateMember(identifier) {
  const id = String(identifier || '').trim();
  if (!id) return null;
  return db.queryOne(
    'affiliate',
    `SELECT mm.regno, mm.loginid, mm.username, mm.fname, mm.lname, mm.mobile, mm.emailid,
            mm.pincode, mm.address, mm.cityname, mm.statename, mm.dob, mm.panno,
            mm.kycstatus, mm.kycidtype, mm.kycidnumber, mm.kid, mm.active, mm.status
     FROM dbo.member_master mm
     WHERE lower(trim(COALESCE(mm.loginid, ''))) = lower(@id)
        OR lower(trim(COALESCE(mm.username, ''))) = lower(@id)
        OR mm.regno::text = @id
        OR trim(COALESCE(mm.mobile, '')) = @id
        OR lower(trim(COALESCE(mm.emailid, ''))) = lower(@id)
     LIMIT 1`,
    { id }
  );
}

/** Member by regno (the member token's plid). */
async function findMemberByRegno(regno) {
  const r = Number(regno);
  if (!Number.isInteger(r) || r <= 0) return null;
  return db.queryOne(
    'affiliate',
    `SELECT mm.regno, mm.loginid, mm.username, mm.fname, mm.lname, mm.mobile, mm.emailid,
            mm.pincode, mm.address, mm.cityname, mm.statename, mm.dob, mm.panno,
            mm.kycstatus, mm.kycidtype, mm.kycidnumber, mm.kid, mm.active, mm.status
     FROM dbo.member_master mm WHERE mm.regno = @r LIMIT 1`,
    { r }
  );
}

/** Profile completeness and KYC approval: both are needed before a member can buy a business package or get a partner login. */
async function evaluateMemberEligibility(m) {
  if (!m) {
    return {
      profilePercent: 0,
      profileComplete: false,
      missingProfileFields: ['Member account'],
      kycComplete: false,
      eligibleForPartner: false,
    };
  }
  const checks = [
    ['Full Name', Boolean(String(m.fname || '').trim())],
    ['Mobile No.', Boolean(String(m.mobile || '').trim())],
    ['Email ID', Boolean(String(m.emailid || '').trim())],
    ['Address', Boolean(String(m.address || '').trim())],
    ['City', Boolean(String(m.cityname || '').trim())],
    ['State', Boolean(String(m.statename || '').trim())],
    ['Pin Code', Boolean(String(m.pincode || '').trim())],
    // Date of Birth is optional (not needed to buy a business package or get a partner login)
  ];
  const filled = checks.filter(([, ok]) => ok).length;
  const missingProfileFields = checks.filter(([, ok]) => !ok).map(([label]) => label);
  const profilePercent = Math.round((filled / checks.length) * 100);
  const profileComplete = filled === checks.length;

  let kycRow = null;
  try {
    kycRow = await db.queryOne(
      'affiliate',
      'SELECT * FROM dbo.tbl_member_kyc_details WHERE regno = @r LIMIT 1',
      { r: Number(m.regno) }
    );
  } catch { kycRow = null; }

  const kycSubmitted = Boolean(
    (String(m.panno || '').trim() && String(m.kycidnumber || '').trim()) ||
    (kycRow && (kycRow.idfruntimgno || kycRow.pcidno || kycRow.bankname))
  );
  // Complete only once approved: member_master.kycstatus is set true by admin approval (PATCH /api/admin/member-kyc)
  // and by online-KYC auto-approval, and false again when the member re-submits. allstatus 1 only means submitted
  // (0 PENDING, 1 INPROCESS, 2 APPROVED, 3 REJECTED).
  const kycComplete = m.kycstatus === true;

  return {
    profilePercent,
    profileComplete,
    missingProfileFields,
    kycSubmitted,
    kycComplete,
    kycPendingReview: Boolean(kycSubmitted && !kycComplete),
    // Any member can register a shop and add products: a complete profile and approved KYC are not required.
    eligibleForPartner: Boolean(m),
  };
}

/** One sentence saying why a member is not eligible (profile and/or KYC). */
function eligibilityMessage(e) {
  const reasons = [];
  if (!e.profileComplete) {
    reasons.push(`Profile is ${e.profilePercent}% complete (missing: ${(e.missingProfileFields || []).join(', ')})`);
  }
  if (!e.kycComplete) {
    reasons.push(e.kycPendingReview ? 'KYC is submitted and pending Admin approval' : 'KYC details are not completed');
  }
  return reasons.join(' and ');
}

function memberLoginId(m) {
  return String(m.loginid || m.username || `CO${m.regno}`).trim();
}

let shopSchemaReady = null;
/** Links each shop to its member: one member can hold one shop per business type. */
function ensureShopSchema() {
  if (!shopSchemaReady) {
    shopSchemaReady = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_partner_business_type (
        pmid BIGINT PRIMARY KEY,
        business_type VARCHAR(60) NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE dbo.commerza_partner_business_type ADD COLUMN IF NOT EXISTS member_regno BIGINT;
      -- The type by id (commerza_package_types.id): renaming a type in admin keeps every shop linked.
      ALTER TABLE dbo.commerza_partner_business_type ADD COLUMN IF NOT EXISTS business_type_id INTEGER;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_partner_business_type_type') THEN
          ALTER TABLE dbo.commerza_partner_business_type
            ADD CONSTRAINT fk_partner_business_type_type FOREIGN KEY (business_type_id)
            REFERENCES dbo.commerza_package_types (id) ON DELETE SET NULL;
        END IF;
      END $$;
      UPDATE dbo.commerza_partner_business_type b SET business_type_id = t.id
      FROM dbo.commerza_package_types t
      WHERE b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type);
      DROP INDEX IF EXISTS dbo.uq_partner_shop_member_type;
      -- One shop per member per business type.
      CREATE UNIQUE INDEX IF NOT EXISTS uq_partner_shop_member_type_id
        ON dbo.commerza_partner_business_type (member_regno, business_type_id)
        WHERE member_regno IS NOT NULL AND business_type_id IS NOT NULL;
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      shopSchemaReady = null;
      throw e;
    });
  }
  return shopSchemaReady;
}

const SHOP_COLUMNS = `pl.plid, pl.pmid, pl.loginid, pl.password, pl.active, pm.isverified, pm.companyname,
                      COALESCE(tt.name, b.business_type) AS business_type, b.business_type_id`;
const TYPE_JOIN = 'LEFT JOIN dbo.commerza_package_types tt ON tt.id = b.business_type_id';
/** The type's id from its name (types are matched by id; the name is only the input). */
const TYPE_ID_SQL = '(SELECT id FROM dbo.commerza_package_types WHERE lower(name) = lower(@type::text) ORDER BY id LIMIT 1)';
const shopOut = (row) => (row ? {
  plid: Number(row.plid), pmid: Number(row.pmid), loginId: row.loginid, activated: Number(row.isverified || 0) === 1,
  companyName: row.companyname || '', businessType: row.business_type || null,
  businessTypeId: row.business_type_id == null ? null : Number(row.business_type_id), password: row.password, active: row.active,
} : null);

/**
 * The member's partner shop. With `businessType`: the shop registered for that type (one per type), else an older
 * shop with no recorded type (the member's original account, login id = affiliate id), which can be adopted.
 * Without `businessType`: any of the member's shops (the original account first).
 */
async function findPartnerAccount(m, runner = null, businessType = null) {
  await ensureShopSchema();
  const run = (sql, params) => (runner ? runner.queryOne(sql, params) : db.queryOne(DB, sql, params));
  const params = { regno: Number(m.regno), login: memberLoginId(m), type: businessType || '' };
  if (businessType) {
    const typed = await run(
      `SELECT ${SHOP_COLUMNS}
       FROM dbo.commerza_partner_business_type b
       JOIN portal_login pl ON pl.pmid = b.pmid
       LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
       ${TYPE_JOIN}
       WHERE (b.business_type_id = ${TYPE_ID_SQL} OR (b.business_type_id IS NULL AND lower(b.business_type) = lower(@type::text)))
         AND (b.member_regno = @regno OR (b.member_regno IS NULL AND lower(pl.loginid) = lower(@login)))
       ORDER BY pl.plid ASC LIMIT 1`,
      params
    );
    if (typed) return shopOut(typed);
    const untyped = await run(
      `SELECT ${SHOP_COLUMNS}
       FROM portal_login pl
       LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
       LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
       ${TYPE_JOIN}
       WHERE lower(pl.loginid) = lower(@login) AND b.pmid IS NULL
       LIMIT 1`,
      params
    );
    return untyped ? { ...shopOut(untyped), untyped: true } : null;
  }
  return shopOut(await run(
    `SELECT ${SHOP_COLUMNS}
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     ${TYPE_JOIN}
     WHERE lower(pl.loginid) = lower(@login) OR b.member_regno = @regno
     ORDER BY (lower(pl.loginid) = lower(@login)) DESC, pl.plid ASC
     LIMIT 1`,
    params
  ));
}

/** Every shop of a member: [{ pmid, businessType, activated }]. */
async function memberShops(m) {
  await ensureShopSchema();
  const rows = await db.query(
    DB,
    `SELECT ${SHOP_COLUMNS}
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     ${TYPE_JOIN}
     WHERE lower(pl.loginid) = lower(@login) OR b.member_regno = @regno
     ORDER BY pl.plid`,
    { regno: Number(m.regno), login: memberLoginId(m) }
  );
  return rows.map(shopOut).map(({ password, ...r }) => r);
}

/**
 * Where the member already uses `password`: 'Member' (member login), the business type of a registered shop
 * ('Prime Seller', ...), or null when it is not in use. Passwords are stored encrypted or, in old rows, as plain text.
 * `exceptPlid`: the shop login whose password is being changed, left out of the check.
 */
async function passwordUsedFor(m, password, exceptPlid = 0) {
  await ensureShopSchema();
  const stored = [String(password), Encryptword(password)].filter(Boolean);
  const shop = await db.queryOne(
    DB,
    `SELECT ${SHOP_COLUMNS}
     FROM portal_login pl
     LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     ${TYPE_JOIN}
     WHERE (lower(pl.loginid) = lower(@login) OR b.member_regno = @regno)
       AND pm.isverified = 1 AND pl.plid <> @exceptPlid AND pl.password = ANY(@stored::text[])
     ORDER BY pl.plid LIMIT 1`,
    { regno: Number(m.regno), login: memberLoginId(m), stored, exceptPlid: Number(exceptPlid || 0) }
  );
  if (shop) return shop.business_type || 'Partner';
  const member = await db.queryOne(
    'affiliate',
    `SELECT 1 AS x FROM dbo.member_login
     WHERE regno = @regno AND convert_from(password, 'UTF8') = ANY(@stored::text[]) LIMIT 1`,
    { regno: Number(m.regno), stored }
  );
  return member ? 'Member' : null;
}

const passwordUsedMessage = (usedFor) => `This password is already used for your ${usedFor} login. Please set a different partner password.`;

/** A login id for a new shop: the affiliate id for the first one, `AFFID-TYPE` for the others (login ids are unique). */
async function freeLoginId(tx, m, businessType) {
  const base = memberLoginId(m);
  const taken = async (id) => Boolean(await tx.queryOne('SELECT 1 AS x FROM portal_login WHERE lower(loginid) = lower(@id)', { id }));
  if (!(await taken(base))) return base;
  const slug = String(businessType || 'SHOP').toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 12) || 'SHOP';
  let id = `${base}-${slug}`;
  for (let n = 2; await taken(id); n += 1) id = `${base}-${slug}${n}`;
  return id;
}

/**
 * The member's shop for `businessType`, created when missing (inside `t`, a shopping-DB transaction, when given).
 * An older shop with no recorded type is adopted for the type. A new shop cannot be signed in to yet: it has a random
 * password and isverified = 0 until the member registers it (Register Shop: email OTP + its own partner password).
 */
async function ensurePartnerAccount(m, t = null, businessType = null) {
  const run = async (tx) => {
    await ensureShopSchema();
    // Serialise account creation: pmid / plid are MAX + 1 in these legacy tables.
    await tx.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: 'commerza_partner_account_create' });
    const existing = await findPartnerAccount(m, tx, businessType);
    if (existing) {
      if (businessType) await linkShop(tx, existing.pmid, m, businessType);
      return { ...existing, created: false };
    }

    const loginId = await freeLoginId(tx, m, businessType);
    const name = [m.fname, m.lname].filter(Boolean).join(' ').trim() || loginId;
    const email = String(m.emailid || '').trim();
    const phone = String(m.mobile || '').trim();
    const address = String(m.address || [m.cityname, m.statename].filter(Boolean).join(', ')).trim();
    const pincode = String(m.pincode || '').trim();
    const existingShops = await memberShops(m, tx).catch(() => []);
    const verifiedShop = existingShops.find((s) => s.activated && s.active !== false);
    const reusedPwRow = verifiedShop
      ? await tx.queryOne('SELECT password FROM portal_login WHERE plid = @plid LIMIT 1', { plid: verifiedShop.plid }).catch(() => null)
      : null;
    const isAutoVerified = Boolean(reusedPwRow?.password);
    // Random and never told to anyone (portal_login.password is varchar(100), so keep it short before encryption).
    const secret = crypto.randomBytes(9).toString('hex');
    const initialPassword = reusedPwRow?.password || Encryptword(secret) || secret;

    const pmid = Number(await tx.scalar('SELECT COALESCE(MAX(pmid), 0) + 1 FROM portal_master'));
    const plid = Number(await tx.scalar('SELECT COALESCE(MAX(plid), 0) + 1 FROM portal_login'));
    await tx.query(
      `INSERT INTO portal_master
        (pmid, companyname, mobileno, address, pincode, active, areaname, companydesc, comemailid, isverified, doc)
       VALUES
        (@pmid, @name, @phone, @address, @pincode, true, @area, '', @email, @verified, NOW())`,
      { pmid, name, phone, address, pincode, area: String(m.cityname || ''), email, verified: isAutoVerified ? 1 : 0 }
    );
    await tx.query(
      `INSERT INTO portal_login
        (plid, pmid, loginid, password, active, isactive, username, fname, lname, phone, emailid,
         referalcode, ismerchantpanelaccepted, doc)
       VALUES
        (@plid, @pmid, @login, @pw, true, true, @login, @fname, @lname, @phone, @email,
         @refCode, 0, NOW())`,
      {
        plid, pmid, login: loginId, pw: initialPassword,
        fname: String(m.fname || loginId), lname: String(m.lname || ''),
        phone, email, refCode: `CMZ-P${pmid}`,
      }
    );
    await tx.query(
      `INSERT INTO commerza_shop_delivery_settings (pmid, local_pincodes)
       VALUES (@pmid, @pincode)
       ON CONFLICT (pmid) DO NOTHING`,
      { pmid, pincode }
    );
    if (businessType) await linkShop(tx, pmid, m, businessType);
    return { plid, pmid, loginId, activated: isAutoVerified, companyName: name, businessType, created: true };
  };
  return t ? run(t) : db.tx(DB, run);
}

/** Records a shop's business type (by id, name kept for reading) and member. */
function linkShop(tx, pmid, m, businessType) {
  return tx.exec(
    `INSERT INTO dbo.commerza_partner_business_type (pmid, business_type, business_type_id, member_regno)
     VALUES (@pmid, @type::text, ${TYPE_ID_SQL}, @regno)
     ON CONFLICT (pmid) DO UPDATE SET business_type = EXCLUDED.business_type, business_type_id = EXCLUDED.business_type_id,
       member_regno = EXCLUDED.member_regno, updated_at = NOW()`,
    { pmid: Number(pmid), type: businessType, regno: Number(m.regno) }
  );
}

/** Member regno behind a partner account (session memberRegno first, else portal_login -> member_master). 0 when none. */
async function memberRegnoForPartner(pmid, sessionRegno = 0) {
  if (Number(sessionRegno) > 0) return Number(sessionRegno);
  await ensureShopSchema();
  const linked = await db.scalar(DB, 'SELECT member_regno FROM dbo.commerza_partner_business_type WHERE pmid = @pmid', { pmid });
  if (Number(linked) > 0) return Number(linked);
  const pl = await db.queryOne(DB, 'SELECT loginid, username, emailid, phone FROM portal_login WHERE pmid = @pmid ORDER BY plid ASC LIMIT 1', { pmid });
  if (!pl) return 0;
  const m = await findAffiliateMember(pl.loginid || pl.username || '');
  return Number(m?.regno || 0);
}

/**
 * Full login-time snapshot of a member's eligibility, shops (activated & pending setup),
 * and business packages (active, pending admin approval, expired).
 */
async function memberAccountLoginState(m) {
  if (!m) return null;
  const [eligibility, shops, requests] = await Promise.all([
    evaluateMemberEligibility(m),
    memberShops(m),
    memberRequests(Number(m.regno)),
  ]);
  const activatedShops = shops.filter((s) => s.activated && s.active !== false);
  const pendingActivationShops = shops.filter((s) => !s.activated);
  const pendingApproval = requests.filter((r) => r.status === 'pending');
  const activePackages = requests.filter((r) => r.active);
  const expiredPackages = requests.filter((r) => r.status === 'approved' && !r.active);
  return {
    affiliateId: memberLoginId(m),
    memberName: [m.fname, m.lname].filter(Boolean).join(' ').trim() || memberLoginId(m),
    eligibility,
    activatedShops,
    pendingActivationShops,
    pendingApproval,
    activePackages,
    expiredPackages,
  };
}

/**
 * Checks whether a member currently has at least one active, approved business package
 * (or is the Company account CG100001). Free members without an active package are not
 * eligible for Direct Income, Pair Matching, or Cashback.
 */
async function hasActivePaidPackage(regno) {
  const r = Number(regno || 0);
  if (!Number.isFinite(r) || r <= 0) return { eligible: false, isCompany: false };

  const comp = await db.queryOne(
    'affiliate',
    "SELECT regno FROM member_master WHERE lower(loginid) = 'cg100001' OR lower(username) = 'cg100001' LIMIT 1"
  ).catch(() => null);
  const companyRegno = Number(comp?.regno || 100001);
  if (r === companyRegno) return { eligible: true, isCompany: true };

  const reqActive = await db.scalar(
    'shopping',
    `SELECT 1 FROM dbo.commerza_member_package_requests
     WHERE member_regno = @r AND status = 'approved' AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1`,
    { r }
  ).catch(() => 0);
  if (reqActive) return { eligible: true, isCompany: false };

  const subActive = await db.scalar(
    'shopping',
    `SELECT 1
     FROM dbo.portal_login pl
     JOIN dbo.commerza_partner_subscriptions s ON s.pmid = pl.pmid
     WHERE pl.regno = @r AND COALESCE(pl.active, true) = true
       AND s.status = 'approved' AND (s.expires_at IS NULL OR s.expires_at > NOW())
     LIMIT 1`,
    { r }
  ).catch(() => 0);
  if (subActive) return { eligible: true, isCompany: false };

  const primeActive = await db.scalar(
    'shopping',
    `SELECT 1
     FROM dbo.portal_login pl
     JOIN dbo.commerza_partner_prime pp ON pp.pmid = pl.pmid
     WHERE pl.regno = @r AND COALESCE(pl.active, true) = true
       AND pp.status = 'approved' AND COALESCE(pp.is_active, true) = true
       AND (pp.expires_at IS NULL OR pp.expires_at > NOW())
     LIMIT 1`,
    { r }
  ).catch(() => 0);
  if (primeActive) return { eligible: true, isCompany: false };

  const frActive = await db.scalar(
    'shopping',
    `SELECT 1 FROM dbo.commerza_franchises
     WHERE member_regno = @r AND approval_status = 'approved' AND upper(COALESCE(status, '')) = 'ACTIVE'
       AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1`,
    { r }
  ).catch(() => 0);
  return { eligible: Boolean(frActive), isCompany: false };
}

function transferConfig(wallet) {
  if (wallet === 'income') {
    return {
      label: 'Cashback / Income Wallet',
      balanceColumn: 'availablecommissionwallet',
      transactionType: 3,
      referencePrefix: 'IWT',
    };
  }
  return {
    label: 'Top-Up Wallet',
    balanceColumn: 'available_fund',
    transactionType: 2,
    referencePrefix: 'TWT',
  };
}

/**
 * Moves an existing wallet balance between two members. This is a transfer, not newly earned income:
 * the recipient's totalincome/currentincome must not be increased. A client transferRef makes retries idempotent.
 */
async function executeMemberWalletTransfer({ wallet, fromRegno, toRegno, amount, remark = '', transferRef = '' }) {
  const cfg = transferConfig(wallet);
  const amt = Math.round(Number(amount || 0) * 100) / 100;
  const sender = Number(fromRegno || 0);
  const recipient = Number(toRegno || 0);
  if (!Number.isFinite(amt) || amt <= 0) return { ok: false, message: 'Enter a valid amount.' };
  if (!sender || !recipient) return { ok: false, message: 'Invalid sender or recipient account.' };
  if (sender === recipient) return { ok: false, message: 'Cannot transfer to your own account.' };
  const suppliedRef = String(transferRef || '').trim();
  const ref = `${cfg.referencePrefix}-${suppliedRef || crypto.randomUUID()}`.slice(0, 100);

  return db.tx('affiliate', async (t) => {
    // The same request may be retried after a network timeout. Serialize it and return its original result.
    await t.query('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `member-wallet-transfer:${ref}` });
    const previous = await t.queryOne(
      `SELECT COALESCE(dr_amount, 0) AS amount, COALESCE(balance, 0) AS balance, COALESCE(typeid, 0) AS recipient
       FROM dbo.money_statements
       WHERE regno = @sender AND lower(COALESCE(crdrtype, '')) = 'dr' AND referencenumber = @ref
       ORDER BY processid DESC LIMIT 1`,
      { sender, ref }
    );
    const [fromMem, toMem] = await Promise.all([
      t.queryOne("SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid FROM dbo.member_master WHERE regno = @r LIMIT 1", { r: sender }),
      t.queryOne("SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid, COALESCE(mobile, '') AS mobile FROM dbo.member_master WHERE regno = @r LIMIT 1", { r: recipient }),
    ]);
    if (!fromMem || !toMem) return { ok: false, message: 'Sender or recipient member account was not found.' };
    const fromLogin = String(fromMem?.loginid || `CG${sender}`);
    const toLogin = String(toMem?.loginid || `CG${recipient}`);
    if (previous) {
      if (Number(previous.amount) !== amt || Number(previous.recipient) !== recipient) {
        return { ok: false, message: 'This transfer request was already used with different details. Please start a new transfer.' };
      }
      return {
        ok: true,
        repeated: true,
        transferRef: ref,
        fromBalance: Number(previous.balance || 0),
        toLogin,
      };
    }

    // Lock both balances in a stable order so simultaneous A→B and B→A transfers cannot deadlock.
    const balances = await t.query(
      `SELECT regno, COALESCE(${cfg.balanceColumn}, 0) AS balance
       FROM dbo.member_performance WHERE regno = ANY(@ids::bigint[]) ORDER BY regno FOR UPDATE`,
      { ids: [sender, recipient] }
    );
    const byMember = new Map(balances.map((r) => [Number(r.regno), Number(r.balance || 0)]));
    const fromBal = Number(byMember.get(sender) || 0);
    const toOldBal = Number(byMember.get(recipient) || 0);
    if (fromBal < amt) return { ok: false, message: `Insufficient ${cfg.label} balance.` };

    await t.exec(
      `UPDATE dbo.member_performance
       SET ${cfg.balanceColumn} = COALESCE(${cfg.balanceColumn}, 0) - @amt WHERE regno = @r`,
      { r: sender, amt }
    );
    if (byMember.has(recipient)) {
      if (wallet === 'income') {
        await t.exec(
          `UPDATE dbo.member_performance
           SET availablecommissionwallet = COALESCE(availablecommissionwallet, 0) + @amt WHERE regno = @r`,
          { r: recipient, amt }
        );
      } else {
        await t.exec(
          `UPDATE dbo.member_performance
           SET available_fund = COALESCE(available_fund, 0) + @amt,
               credited_fund = COALESCE(credited_fund, 0) + @amt
           WHERE regno = @r`,
          { r: recipient, amt }
        );
      }
    } else if (wallet === 'income') {
      await t.exec(
        'INSERT INTO dbo.member_performance (regno, availablecommissionwallet) VALUES (@r, @amt)',
        { r: recipient, amt }
      );
    } else {
      await t.exec(
        'INSERT INTO dbo.member_performance (regno, available_fund, credited_fund) VALUES (@r, @amt, @amt)',
        { r: recipient, amt }
      );
    }
    const toNewBal = Math.round((toOldBal + amt) * 100) / 100;
    const fromNewBal = Math.round((fromBal - amt) * 100) / 100;

    const cleanRemark = String(remark || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (wallet === 'topup') {
      await t.exec(
        `INSERT INTO dbo.tbl_fund_transfer_log (from_regno, to_regno, to_username, to_mobile, amount, remark, created_on)
         VALUES (@from, @to, @toUser, @toMobile, @amt, @remark, NOW())`,
        {
          from: sender,
          to: recipient,
          toUser: toLogin,
          toMobile: String(toMem.mobile || ''),
          amt,
          remark: cleanRemark || `Top-Up Wallet transfer ${ref}`,
        }
      );
    }

    await t.exec("SELECT pg_advisory_xact_lock(hashtext('money_statements_pid'))");
    const pid = Number(await t.scalar('SELECT COALESCE(MAX(processid), 0) + 1 FROM dbo.money_statements')) || 1;
    const drRemark = `${cfg.label} transfer to ${toLogin}${cleanRemark ? ` - ${cleanRemark}` : ''}`.slice(0, 500);
    const crRemark = `${cfg.label} received from ${fromLogin}${cleanRemark ? ` - ${cleanRemark}` : ''}`.slice(0, 500);
    await t.exec(
      `INSERT INTO dbo.money_statements
         (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid,
          status, traceno, old_bal, balance, transactiontype, referencenumber)
       VALUES
         (@pid1, @from, NOW(), 'Dr', 0, @amt, @drRemark, 'Wallet Transfer', @to,
          true, @ref, @fromOld, @fromNew, @transactionType, @ref),
         (@pid2, @to, NOW(), 'Cr', @amt, 0, @crRemark, 'Wallet Transfer', @from,
          true, @ref, @toOld, @toNew, @transactionType, @ref)`,
      {
        pid1: pid,
        pid2: pid + 1,
        from: sender,
        to: recipient,
        amt,
        drRemark,
        crRemark,
        fromOld: fromBal,
        fromNew: fromNewBal,
        toOld: toOldBal,
        toNew: toNewBal,
        transactionType: cfg.transactionType,
        ref,
      }
    );

    return { ok: true, transferRef: ref, fromBalance: fromNewBal, toBalance: toNewBal, toLogin };
  });
}

/** Atomically transfers Top-Up Wallet balance and records both member statement entries. */
async function executeTopupWalletTransfer(args) {
  return executeMemberWalletTransfer({ ...args, wallet: 'topup' });
}

/**
 * Debits a gross cashback amount from the selected sender wallet and distributes it atomically:
 * 50% recipient, 20% direct referrer, 20% generation (10 x 2%), 10% admin.
 * Missing direct/generation allocations are retained in the admin pool.
 */
async function executeIncomeWalletTransfer({
  fromRegno, toRegno, amount, remark = '', transferRef = '', sourceWallet = 'income', pmid = 0, shopName = '',
}) {
  const amt = round2(Number(amount || 0));
  const sender = Number(fromRegno || 0);
  const recipient = Number(toRegno || 0);
  const normalizedSourceWallet = String(sourceWallet || 'income').trim().toLowerCase();
  if (normalizedSourceWallet !== 'income' && normalizedSourceWallet !== 'topup') {
    return { ok: false, message: 'Select a valid source wallet.' };
  }
  const sourceBalanceColumn = normalizedSourceWallet === 'topup' ? 'available_fund' : 'availablecommissionwallet';
  const sourceWalletLabel = normalizedSourceWallet === 'topup' ? 'Top-Up Wallet' : 'Income Wallet';
  if (!Number.isFinite(amt) || amt <= 0) return { ok: false, message: 'Enter a valid amount.' };
  if (!sender || !recipient) return { ok: false, message: 'Invalid sender or recipient account.' };
  if (sender === recipient) return { ok: false, message: 'Cannot transfer to your own account.' };
  const suppliedRef = String(transferRef || '').trim();
  const ref = `IWT-${suppliedRef || crypto.randomUUID()}`.slice(0, 100);
  const expectedSplit = calculateClusterOfferSplit(amt, { deductCharges: false });

  return db.tx('affiliate', async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `member-wallet-transfer:${ref}` });
    const previous = await t.queryOne(
      `SELECT COALESCE(dr_amount, 0) AS amount, COALESCE(balance, 0) AS balance,
              COALESCE(typeid, 0) AS recipient, COALESCE(remarks, '') AS remarks
       FROM dbo.money_statements
       WHERE regno = @sender AND lower(COALESCE(crdrtype, '')) = 'dr' AND referencenumber = @ref
       ORDER BY processid DESC LIMIT 1`,
      { sender, ref }
    );
    const fromMem = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid FROM dbo.member_master WHERE regno = @r LIMIT 1",
      { r: sender }
    );
    const toMem = await t.queryOne(
      "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS loginid FROM dbo.member_master WHERE regno = @r LIMIT 1",
      { r: recipient }
    );
    if (!fromMem || !toMem) return { ok: false, message: 'Sender or recipient member account was not found.' };
    const fromLogin = String(fromMem.loginid || `CG${sender}`);
    const toLogin = String(toMem.loginid || `CG${recipient}`);

    if (previous) {
      const previousSource = /Source Wallet: Top-Up Wallet/i.test(String(previous.remarks || '')) ? 'topup' : 'income';
      if (Number(previous.amount) !== amt || Number(previous.recipient) !== recipient || previousSource !== normalizedSourceWallet) {
        return { ok: false, message: 'This transfer request was already used with different details. Please start a new transfer.' };
      }
      const paid = await t.queryOne(
        `SELECT
           COALESCE(SUM(CASE WHEN referencenumber = @directRef THEN cr_amount ELSE 0 END), 0) AS direct_paid,
           COALESCE(SUM(CASE WHEN referencenumber LIKE @levelRefs THEN cr_amount ELSE 0 END), 0) AS generation_paid
         FROM dbo.money_statements
         WHERE referencenumber = @directRef OR referencenumber LIKE @levelRefs`,
        { directRef: `${ref}-DR`, levelRefs: `${ref}-L%` }
      );
      const directPaid = round2(paid?.direct_paid || 0);
      const generationPaid = round2(paid?.generation_paid || 0);
      const adminPool = round2(Math.max(0, amt - expectedSplit.selfNet - directPaid - generationPaid));
      return {
        ok: true,
        repeated: true,
        transferRef: ref,
        fromBalance: Number(previous.balance || 0),
        sourceWallet: normalizedSourceWallet,
        toLogin,
        recipientAmount: expectedSplit.selfNet,
        referralAmount: directPaid,
        generationAmount: generationPaid,
        adminAmount: adminPool,
        split: { ...expectedSplit, directCreditedAmount: directPaid, allocatedGenGross: generationPaid, adminPool },
      };
    }

    const senderWallet = await t.queryOne(
      `SELECT COALESCE(${sourceBalanceColumn}, 0) AS balance
       FROM dbo.member_performance WHERE regno = @r FOR UPDATE`,
      { r: sender }
    );
    const fromBalance = Number(senderWallet?.balance || 0);
    if (fromBalance < amt) return { ok: false, message: `Insufficient ${sourceWalletLabel} balance.` };
    const fromNewBalance = round2(fromBalance - amt);
    await t.exec(
      `UPDATE dbo.member_performance
       SET ${sourceBalanceColumn} = COALESCE(${sourceBalanceColumn}, 0) - @amt
       WHERE regno = @r`,
      { r: sender, amt }
    );

    await t.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
    const processId = Number(await t.scalar('SELECT COALESCE(MAX(processid), 0) + 1 FROM dbo.money_statements')) || 1;
    const cleanRemark = String(remark || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    const debitRemark = `[Source Wallet: ${sourceWalletLabel}] Cashback distribution to ${toLogin} · Gross ${amt} · Recipient 50%, Referral 20%, Generation 20%, Admin 10%${cleanRemark ? ` · ${cleanRemark}` : ''}`.slice(0, 500);
    await t.exec(
      `INSERT INTO dbo.money_statements
         (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid,
          status, traceno, old_bal, balance, transactiontype, referencenumber)
       VALUES
         (@pid, @sender, NOW(), 'Dr', 0, @amt, @remarks, 'Cashback Distribution', @recipient,
          true, @ref, @oldBal, @newBal, 3, @ref)`,
      {
        pid: processId,
        sender,
        recipient,
        amt,
        remarks: debitRemark,
        ref,
        oldBal: fromBalance,
        newBal: fromNewBalance,
      }
    );

    const distribution = await applyAffiliateCashbackSplit({
      transaction: t,
      totalCp: amt,
      selfMemberRegno: recipient,
      creditSelfToMember: true,
      fromLabel: fromLogin,
      idempotencyPrefix: ref,
      deductCharges: false,
      recordLegacyTracking: true,
      counterpartyRegno: sender,
      transactionType: 3,
      pmid: Number(pmid || 0),
      shopName: shopName || 'Partner Income Wallet',
      orderNo: ref,
    });
    const recipientWallet = await t.queryOne(
      'SELECT COALESCE(availablecommissionwallet, 0) AS balance FROM dbo.member_performance WHERE regno = @r',
      { r: recipient }
    );
    const senderBalances = await t.queryOne(
      `SELECT COALESCE(available_fund, 0) AS topup_balance,
              COALESCE(availablecommissionwallet, 0) AS income_balance
       FROM dbo.member_performance WHERE regno = @r`,
      { r: sender }
    );

    return {
      ok: true,
      transferRef: ref,
      fromBalance: fromNewBalance,
      topupBalance: Number(senderBalances?.topup_balance || 0),
      incomeBalance: Number(senderBalances?.income_balance || 0),
      sourceWallet: normalizedSourceWallet,
      toBalance: Number(recipientWallet?.balance || 0),
      toLogin,
      recipientAmount: distribution.split.selfNet,
      referralAmount: distribution.split.directCreditedAmount,
      generationAmount: distribution.split.allocatedGenGross,
      adminAmount: distribution.split.adminPool,
      split: distribution.split,
      directCredited: distribution.directCredited,
      levelsCredited: distribution.levelsCredited,
    };
  });
}

module.exports = {
  findAffiliateMember,
  findMemberByRegno,
  evaluateMemberEligibility,
  eligibilityMessage,
  hasActivePaidPackage,
  memberLoginId,
  findPartnerAccount,
  ensurePartnerAccount,
  memberShops,
  passwordUsedFor,
  passwordUsedMessage,
  ensureShopSchema,
  memberRegnoForPartner,
  memberAccountLoginState,
  executeTopupWalletTransfer,
  executeIncomeWalletTransfer,
};
