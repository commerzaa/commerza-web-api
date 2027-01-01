'use strict';
/**
 * Commission of Bulk Product List orders, shared between the levels by the percentages admin set on approval
 * (commerza_bulk_listings.commission_split, copied to the order when it is taken).
 *
 * Settlement of an order (each step is done once, in this order):
 *   1 the Bulk Marketer collects the full payment and sends all of it to admin   cash_sent_*      (partner)
 *   2 admin confirms the cash arrived                                            cash_received_*  (admin)
 *   3 admin pays the product's shop: total - commission (after delivery)         seller_paid_*    (admin)
 *   4 admin sets the commission: every earner gets its share in its member wallet     commerza_bulk_commissions (admin)
 * From step 1 on the order cannot be edited, cancelled or reopened and its payments cannot be removed; admin can undo the
 * last step. The payments of steps 1-3 are made outside this system: these are records of them.
 *
 * Who earns, by the BUYER's pincode (the shop the order was taken from; when no pincode is known, the shop of the Bulk
 * Seller who took the order):
 * Only active "Bulk Marketers" packages earn; a Bulk Sellers package earns nothing.
 *   state / zone / district / taluk - merchants with an active Bulk Marketers package for that state / zone / district / taluk
 *   town      - merchants with an active Bulk Marketers package for that pincode
 *   merchant  - the merchant who took the order, when it has an active Bulk Marketers package
 * Several merchants at one level share the level's percentage equally. The product's own seller never earns on it.
 * A level with nobody goes to ZzOON, which also keeps the rest.
 *
 * Entries (dbo.commerza_bulk_commissions) are what each one earned per level. Each merchant's total of the order is credited
 * to the income wallet of the member who owns the shop (affiliate member_performance.availablecommissionwallet, statement
 * money_statements.traceno = bulk-order-<id>), which the member withdraws in the Member Portal. The shop is notified (bell, phone / computer) and emailed.
 */
const crypto = require('crypto');
const db = require('../db');
const { effectiveAreaSql, areaLabel } = require('./packageArea');
const { extraAreaRows } = require('./marketerLevels');
const { lookupPincode } = require('./deliveryPricing');
const { zonesOf, districtName, sameName } = require('./locationDirectory');
const { taluksOfPlace, taluksOfPincodes, allAreaRows } = require('./bulkDeliveryArea');
const { ensureNotificationSchema, notifyPartner } = require('./partnerNotifications');
const { memberRegnoForPartner } = require('./memberAccount');
const { creditMemberIncomeWallet } = require('./cashbackSplit');
const mailer = require('./mailer');

const DB = 'shopping';
const AREA_LEVELS = ['state', 'zone', 'district', 'taluk', 'town'];
const SHARED_LEVELS = [...AREA_LEVELS, 'merchant'];
const LEVELS = [...SHARED_LEVELS, 'commerzaa'];

/** Run by ensureOrderSchema (modules/bulk-orders.js), after commerza_bulk_orders exists. */
const COMMISSION_SCHEMA_SQL = `
      -- Copied from the listing when the order is taken, so later changes to the listing do not change it.
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS listing_commission NUMERIC(12,2);      -- per unit
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS listing_split JSONB;
      -- Orders taken before commissions were copied to the order
      UPDATE dbo.commerza_bulk_orders o SET listing_commission = l.commission_per_unit, listing_split = l.commission_split
      FROM dbo.commerza_bulk_listings l
      WHERE o.source = 'listing' AND o.listing_split IS NULL AND l.id = o.listing_id AND l.status = 'approved';
      -- Settlement
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS cash_sent_at TIMESTAMP;
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS cash_mode VARCHAR(20) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS cash_reference VARCHAR(100) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS cash_received_at TIMESTAMP;
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS cash_received_by VARCHAR(120) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS seller_paid_at TIMESTAMP;
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS seller_paid_amount NUMERIC(14,2);
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS seller_paid_mode VARCHAR(20) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS seller_paid_reference VARCHAR(100) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS seller_paid_by VARCHAR(120) NOT NULL DEFAULT '';
      CREATE TABLE IF NOT EXISTS dbo.commerza_bulk_commissions (
        id SERIAL PRIMARY KEY,
        order_id INT NOT NULL REFERENCES dbo.commerza_bulk_orders(id) ON DELETE CASCADE,
        level VARCHAR(20) NOT NULL,                        -- state | zone | district | taluk | town | merchant | commerzaa
        pmid BIGINT,                                       -- the merchant who earns; NULL = ZzOON
        member_regno BIGINT,                               -- the member whose wallet got it
        receiver_name VARCHAR(200) NOT NULL DEFAULT '',
        share_percent NUMERIC(6,2) NOT NULL,               -- the level's percent of the commission
        shared_by INT NOT NULL DEFAULT 1,                  -- merchants sharing the level equally
        commission_total NUMERIC(14,2) NOT NULL,           -- commission of the whole order
        amount NUMERIC(14,2) NOT NULL,
        buyer_pincode VARCHAR(6) NOT NULL DEFAULT '',
        buyer_area VARCHAR(250) NOT NULL DEFAULT '',
        basis VARCHAR(32) NOT NULL,                        -- fingerprint of the order it was worked out from
        status VARCHAR(10) NOT NULL DEFAULT 'earned',      -- earned | reversed
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        reversed_at TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cbc_earned ON dbo.commerza_bulk_commissions (order_id, level, COALESCE(pmid, 0))
        WHERE status = 'earned';
      CREATE INDEX IF NOT EXISTS ix_cbc_pmid ON dbo.commerza_bulk_commissions (pmid, id DESC);
      CREATE INDEX IF NOT EXISTS ix_cbc_member ON dbo.commerza_bulk_commissions (member_regno, id DESC);`;

/** An active Bulk Marketers package request (alias r): the only packages that earn commission. */
const EARNING_PACKAGE_SQL = `r.area = 'partner' AND lower(trim(r.business_type)) LIKE 'bulk marketer%' AND r.status = 'approved'
         AND (r.expires_at IS NULL OR r.expires_at > NOW())`;

/** true: levels admin gave a marketer on top of its package also earn that level's share (old behaviour). */
const EXTRA_LEVELS_EARN = false;

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/** Commission of the whole order in rupees (alias o). */
const TOTAL_COMMISSION_SQL = 'round(o.qty * COALESCE(o.listing_commission, 0), 2)';
/** What happens next with a Bulk Product List order (alias o): see "Settlement" above. Cancelled orders have no step. */
const STEPS = ['collect', 'send', 'receive', 'delivery', 'pay_shop', 'commission', 'done'];
const STEP_SQL = `CASE
    WHEN EXISTS (SELECT 1 FROM dbo.commerza_bulk_commissions c WHERE c.order_id = o.id AND c.status = 'earned') THEN 'done'
    WHEN o.seller_paid_at IS NOT NULL THEN CASE WHEN ${TOTAL_COMMISSION_SQL} > 0 THEN 'commission' ELSE 'done' END
    WHEN o.cash_received_at IS NOT NULL THEN CASE WHEN o.status = 'delivered' THEN 'pay_shop' ELSE 'delivery' END
    WHEN o.cash_sent_at IS NOT NULL THEN 'receive'
    WHEN COALESCE((SELECT SUM(amount) FROM dbo.commerza_bulk_order_payments WHERE order_id = o.id), 0) >= o.total_amount THEN 'send'
    ELSE 'collect' END`;

const ORDER_STATE_SQL = `
  SELECT o.*, ${TOTAL_COMMISSION_SQL} AS commission_total, ${STEP_SQL} AS step
  FROM dbo.commerza_bulk_orders o WHERE o.id = @id AND o.source = 'listing' AND o.status <> 'cancelled'`;

/** Locks a Bulk Product List order and returns it with its step, or null. */
async function lockSettlement(t, orderId) {
  await t.queryOne('SELECT id FROM dbo.commerza_bulk_orders WHERE id = @id FOR UPDATE', { id: orderId });
  return t.queryOne(ORDER_STATE_SQL, { id: orderId });
}

const basisOf = (o) => crypto.createHash('md5')
  .update(JSON.stringify([Number(o.listing_id), Number(o.commission_total), Number(o.customer_pmid || 0), o.customer_address || '', o.listing_split]))
  .digest('hex');

/** The buyer's place: { pincode, state, district, taluks, zones }. Throws an Error with a readable reason when unknown. */
async function buyerPlace(o, needsZone) {
  const shops = await db.query(
    DB,
    'SELECT pmid, pincode::text AS pincode FROM portal_master WHERE pmid = ANY(@ids::bigint[])',
    { ids: [Number(o.pmid), Number(o.customer_pmid || 0)] }
  );
  const shopPin = (pmid) => String(shops.find((s) => Number(s.pmid) === Number(pmid))?.pincode || '').trim();
  const inAddress = (String(o.customer_address || '').match(/\b[1-9]\d{5}\b/g) || []).pop();
  const pincode = [o.customer_pmid ? shopPin(o.customer_pmid) : '', inAddress, shopPin(o.pmid)].find((p) => /^[1-9]\d{5}$/.test(p || ''));
  if (!pincode) throw new Error('No pincode for the buyer or the Bulk Seller');
  const place = await lookupPincode(pincode);
  if (!place.valid || !place.state || !place.district) throw new Error(`Could not find the area of pincode ${pincode}`);
  const district = await districtName(place.state, place.district);
  let zones = [];
  if (needsZone) {
    zones = (await zonesOf(place.state)).filter((z) => z.districts.some((d) => sameName(d, district))).map((z) => z.name);
    if (!zones.length) throw new Error(`Could not find the zone of ${district}`);
  }
  return { pincode, pincodes: [pincode], state: place.state, district, taluks: taluksOfPlace(place), zones };
}

/**
 * The area of the Bulk Marketer who took the order, from its package rows (own level + levels admin gave):
 * { pincode, pincodes, state, district, taluks, zones }, or null when it has none.
 */
function takerPlace(rows) {
  if (!rows.length) return null;
  const first = (k) => rows.map((r) => r[k]).find(Boolean) || '';
  const pincodes = [...new Set(rows.flatMap((r) => String(r.area_pincodes || '').split(',')).filter(Boolean))];
  return {
    pincode: pincodes[0] || '',
    pincodes,
    state: first('area_state'),
    district: first('area_district'),
    taluks: [...new Set(rows.map((r) => r.area_taluk).filter(Boolean))],
    zones: [...new Set(rows.map((r) => r.area_zone).filter(Boolean))],
  };
}

/** Active merchants per area level for the order's buyer, without the product's own seller. Returns { place, holders }. */
async function holdersFor(o) {
  const [rows, seller] = await Promise.all([
    db.query(
      DB,
      `SELECT r.pmid, r.member_regno, r.extra_levels, COALESCE(NULLIF(pm.companyname, ''), r.member_name) AS name,
              ${effectiveAreaSql()}
       FROM dbo.commerza_member_package_requests r
       JOIN dbo.commerza_packages p ON p.id = r.package_id
       JOIN portal_master pm ON pm.pmid = r.pmid AND pm.active = true
       WHERE ${EARNING_PACKAGE_SQL} AND COALESCE(r.area_level, p.area_level) IS NOT NULL
       ORDER BY r.id`
    ),
    db.queryOne(DB, 'SELECT member_regno FROM dbo.commerza_bulk_listings WHERE id = @id', { id: o.listing_id }),
  ]);
  // A marketer also holds the higher levels admin gave it when approving its package (lib/marketerLevels.js).
  const packages = rows.flatMap((p) => [p, ...extraAreaRows(p)]);
  // The levels follow the area of the Bulk Marketer who took the order (its package's level plus the levels admin gave it):
  // State / Zone / District / Taluk / Town holders of that area share their cuts. A taker without a marketer package
  // falls back to the buyer's address.
  const place = takerPlace(packages.filter((p) => Number(p.pmid) === Number(o.pmid))) || await buyerPlace(o, packages.some((p) => p.area_level === 'zone'));
  const inState = (p) => Boolean(place.state) && sameName(p.area_state, place.state);
  const inDistrict = (p) => inState(p) && Boolean(place.district) && sameName(p.area_district, place.district);
  const covers = {
    state: inState,
    zone: (p) => inState(p) && place.zones.some((z) => sameName(z, p.area_zone)),
    district: inDistrict,
    taluk: (p) => inDistrict(p) && place.taluks.some((t) => sameName(t, p.area_taluk)),
    town: (p) => String(p.area_pincodes || '').split(',').some((pin) => pin && place.pincodes.includes(pin)),
  };
  const isSeller = (h) => h.pmid === Number(o.supplier_pmid)
    || (seller?.member_regno != null && h.regno != null && Number(h.regno) === Number(seller.member_regno));
  const holders = {};
  for (const level of AREA_LEVELS) {
    // Receivers: marketers whose OWN package is this level (State package -> State share ...). The levels admin gave a
    // marketer on top (extra_levels) only describe the area of the taker above; they do not earn a share themselves.
    const found = (EXTRA_LEVELS_EARN ? packages : rows).filter((p) => p.area_level === (level === 'town' ? 'pincode' : level) && covers[level](p))
      .map((p) => ({ pmid: Number(p.pmid), name: p.name, regno: p.member_regno }));
    const seen = new Set();
    holders[level] = found.filter((h) => {
      if (isSeller(h) || seen.has(h.pmid)) return false;
      seen.add(h.pmid);
      return true;
    });
  }
  return { place, holders };
}

/** An area as { state, districts, taluks, pins }; null = all of them, or not known. `near(district)`: taluks matter there. */
async function areaParts(a, near = () => true) {
  const pins = a.area_level === 'pincode' ? String(a.area_pincodes || '').split(',').filter(Boolean) : null;
  let districts = a.area_district ? [a.area_district] : null;
  if (a.area_level === 'zone') districts = (await zonesOf(a.area_state)).find((z) => sameName(z.name, a.area_zone))?.districts || null;
  let taluks = a.area_level === 'taluk' ? [a.area_taluk] : null;
  if (pins && near(districts)) taluks = [...new Set([...(await taluksOfPincodes(pins)).values()].flat())];
  return { state: a.area_state, districts, taluks: taluks?.length ? taluks : null, pins };
}
const meet = (x, y) => !x || !y || x.some((v) => y.some((w) => sameName(v, w)));

/**
 * Active Bulk Marketers per level in a listing's delivery area, without its seller, so admin sees where a share has nobody
 * to go to: { state: [{ pmid, name }], ..., merchant }. merchant = everyone there who can take the order. Returns null
 * when the listing does not exist.
 */
async function marketersFor(listingId) {
  const [l, rows] = await Promise.all([
    db.queryOne(DB, 'SELECT * FROM dbo.commerza_bulk_listings WHERE id = @id', { id: listingId }),
    db.query(
      DB,
      `SELECT r.pmid, r.member_regno, r.extra_levels, COALESCE(NULLIF(pm.companyname, ''), r.member_name) AS name, pm.pincode::text AS shop_pincode,
              ${effectiveAreaSql()}
       FROM dbo.commerza_member_package_requests r
       JOIN dbo.commerza_packages p ON p.id = r.package_id
       JOIN portal_master pm ON pm.pmid = r.pmid AND pm.active = true
       WHERE ${EARNING_PACKAGE_SQL} ORDER BY r.id`
    ),
  ]);
  if (!l) return null;
  const packages = rows.flatMap((p) => [p, ...extraAreaRows(p)]); // + the higher levels admin gave a marketer
  const out = Object.fromEntries(SHARED_LEVELS.map((level) => [level, []]));
  // area = where the marketer holds this level ("Kerala", "Malappuram, Kerala"); ownLevel = set when admin gave it this level.
  const add = (level, p) => {
    if (out[level].some((h) => h.pmid === Number(p.pmid))) return;
    out[level].push({
      pmid: Number(p.pmid), name: p.name || `Shop #${p.pmid}`,
      area: level === 'merchant' ? '' : areaLabel(p.area_level ? p : null).replace(/^All India$/, ''),
      ownLevel: p.extra_of || null,
    });
  };
  // A listing can deliver to several areas: a shop earns when its area meets any of them.
  const spots = l.area_level ? allAreaRows(l) : [null]; // null = All India
  for (const spot of spots) {
    const there = spot ? await areaParts(spot) : null;
    for (const p of packages) {
      if (Number(p.pmid) === Number(l.pmid) || (l.member_regno != null && Number(p.member_regno) === Number(l.member_regno))) continue;
      let a = p;
      if (!p.area_level) { // a package without an area: the shop's own pincode decides what it sees
        const pin = String(p.shop_pincode || '').trim();
        const place = there && /^[1-9]\d{5}$/.test(pin) ? await lookupPincode(pin) : null;
        if (there && !place?.valid) continue;
        a = { area_level: 'pincode', area_state: place?.state, area_district: place && await districtName(place.state, place.district), area_pincodes: pin };
      }
      if (there) {
        if (!sameName(a.area_state, there.state)) continue;
        const here = await areaParts(a, (districts) => Boolean(there.taluks) && meet(districts, there.districts));
        if (!meet(here.districts, there.districts) || !meet(here.taluks, there.taluks)) continue;
        add('merchant', p);
        if (!p.area_level || !meet(here.pins, there.pins)) continue;
      } else {
        add('merchant', p);
        if (!p.area_level) continue;
      }
      add(p.area_level === 'pincode' ? 'town' : p.area_level, p);
    }
  }
  return out;
}

/** Splits `total` rupees. Returns entries adding up to exactly `total`; the last one is ZzOON's own share. */
function shareOut(total, split, holders) {
  const entries = [];
  let givenPercent = 0;
  let givenPaise = 0;
  const add = (level, percent, sharedBy, h, paise) => {
    entries.push({ level, percent, sharedBy, pmid: h?.pmid ?? null, regno: h?.regno ?? null, name: h?.name || 'ZzOON', amount: paise / 100 });
    givenPaise += paise;
  };
  for (const level of SHARED_LEVELS) {
    const percent = Number(split?.[level] || 0);
    if (!(percent > 0)) continue;
    givenPercent += percent;
    const list = holders[level] || [];
    const paise = Math.floor(total * percent + 1e-6); // total * 100 paise * percent / 100; rounding goes to ZzOON
    if (!list.length) add(level, percent, 1, null, paise); // nobody at this level
    else list.forEach((h) => add(level, percent, list.length, h, Math.floor(paise / list.length)));
  }
  add('commerzaa', round2(100 - givenPercent), 1, null, Math.round(total * 100) - givenPaise);
  return entries;
}

const LEVEL_NAMES = { state: 'State', zone: 'Zone', district: 'District', taluk: 'Taluk', town: 'Town', merchant: 'Took the order' };
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const walletRef = (orderId) => `bulk-order-${orderId}`;

/** A reason to show admin; thrown to roll everything back. */
class Refused extends Error {}

/** Member who owns a shop, or 0. `fallback` = member of the shop's package. */
const ownerOf = async (pmid, fallback = 0) => Number(await memberRegnoForPartner(pmid)) || Number(fallback || 0);

/** What the member behind a shop can withdraw now: the balance of the Member Portal Withdrawal page. */
async function memberBalance(pmid) {
  const regno = await ownerOf(pmid);
  if (!regno) return 0;
  return Number(await db.scalar('affiliate', 'SELECT COALESCE(availablecommissionwallet, 0) FROM dbo.member_performance WHERE regno = @regno', { regno }) || 0);
}

/**
 * Makes what each member's income wallet holds from one order equal to `targets` (Map regno -> rupees; a member not in it
 * -> 0), with a line in its Income Wallet Statement. The member wallets are in another database than the orders, so one
 * transaction cannot cover both: only the difference is paid, so running it again after a crash never pays twice.
 * Call it with the order locked. Throws Refused, with nothing changed, when money to take back is already used.
 * Returns Map regno -> balance after.
 */
async function settleMemberWallets(orderId, targets, remark) {
  const ref = walletRef(orderId);
  return db.tx('affiliate', async (t) => {
    const rows = await t.query(
      'SELECT regno, SUM(COALESCE(cr_amount, 0) - COALESCE(dr_amount, 0)) AS amount FROM dbo.money_statements WHERE traceno = @ref GROUP BY regno',
      { ref }
    );
    const has = new Map(rows.map((r) => [Number(r.regno), round2(r.amount)]));
    const balances = new Map();
    for (const regno of [...new Set([...has.keys(), ...targets.keys()])].sort((x, y) => x - y)) {
      const delta = round2((targets.get(regno) || 0) - (has.get(regno) || 0));
      const member = await t.queryOne(
        "SELECT COALESCE(NULLIF(loginid, ''), NULLIF(username, ''), 'CG' || regno::text) AS login FROM dbo.member_master WHERE regno = @regno",
        { regno }
      );
      if (!member) throw new Refused(`Member ${regno} was not found, so its wallet cannot be used`);
      const before = Number(await t.scalar('SELECT COALESCE(availablecommissionwallet, 0) FROM dbo.member_performance WHERE regno = @regno FOR UPDATE', { regno }) || 0);
      if (delta < 0 && before < -delta) throw new Refused(`Member ${member.login} has already used this commission (${rupees(-delta)}), so it cannot be taken back`);
      balances.set(regno, round2(before + delta));
      if (!delta) continue;
      await creditMemberIncomeWallet(t, { regno, loginid: member.login, gross: delta, adminCharge: 0, tds: 0, net: delta });
      await t.query("SELECT pg_advisory_xact_lock(hashtext('money_statements.processid'))");
      await t.exec(
        `INSERT INTO dbo.money_statements (processid, regno, processdate, crdrtype, cr_amount, dr_amount, remarks, type, typeid, status,
                                           traceno, old_bal, balance, transactiontype, referencenumber)
         SELECT COALESCE(MAX(processid), 0) + 1, @regno, NOW(), @crdr, @cr, @dr, @remark, 'Bulk Commission', @orderId, true, @ref, @before, @after, 2, @ref
         FROM dbo.money_statements`,
        { regno, crdr: delta > 0 ? 'Cr' : 'Dr', cr: Math.max(delta, 0), dr: Math.max(-delta, 0), remark: remark.slice(0, 500), orderId, ref, before, after: round2(before + delta) }
      );
    }
    return balances;
  });
}

/** Emails the Bulk Marketers after the commission is set. Never throws: the money is already in the wallets. */
async function mailReceivers(mails) {
  if (!mailer.isConfigured()) return;
  for (const m of mails) {
    try {
      const to = String(await db.scalar(DB, 'SELECT comemailid FROM portal_master WHERE pmid = @pmid', { pmid: m.pmid }) || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(to)) continue;
      // notice() takes text with tags as HTML; product and shop names are typed by users.
      await mailer.sendMail({ to, ...mailer.templates.notice({ subject: m.title, heading: m.title, name: m.name, message: m.message.replace(/[<>]/g, '') }) });
    } catch (e) {
      console.error(`[bulk-commission] email to shop ${m.pmid} failed:`, e.message);
    }
  }
}

/** Total per merchant: [{ pmid, regno, name, amount, levels: ['Taluk 15%', ...] }]. */
function byReceiver(entries) {
  const out = new Map();
  for (const e of entries) {
    if (!e.pmid) continue;
    const r = out.get(e.pmid) || { pmid: e.pmid, regno: e.regno, name: e.name, amount: 0, levels: [] };
    r.amount = round2(r.amount + e.amount);
    r.levels.push(`${LEVEL_NAMES[e.level]} ${e.percent}%${e.sharedBy > 1 ? ` shared by ${e.sharedBy}` : ''}`);
    out.set(e.pmid, r);
  }
  return [...out.values()];
}

/** Who would get what now. `key` identifies exactly this result. Throws an Error with a readable reason. */
async function workOut(o) {
  const { place, holders } = await holdersFor(o);
  if (Number(o.pmid) !== Number(o.supplier_pmid)) {
    const taker = await db.queryOne(
      DB,
      `SELECT pm.companyname AS name, r.member_regno FROM portal_master pm
       JOIN dbo.commerza_member_package_requests r ON r.pmid = pm.pmid AND ${EARNING_PACKAGE_SQL}
       WHERE pm.pmid = @pmid AND pm.active = true ORDER BY r.id LIMIT 1`,
      { pmid: Number(o.pmid) }
    );
    if (taker) holders.merchant = [{ pmid: Number(o.pmid), name: taker.name || `Shop #${o.pmid}`, regno: taker.member_regno }];
  }
  const entries = shareOut(Number(o.commission_total), o.listing_split, holders);
  for (const e of entries) {
    if (!e.pmid) continue;
    e.regno = await ownerOf(e.pmid, e.regno);
    if (!e.regno) throw new Error(`${e.name} has no member account, so its commission has no wallet to go to`);
  }
  return {
    entries,
    pincode: place.pincode,
    area: [place.taluks[0], place.district, place.state].filter(Boolean).join(', ').replace(/(^|[\s,])[a-z]/g, (m) => m.toUpperCase()).slice(0, 250),
    key: crypto.createHash('md5').update(JSON.stringify([basisOf(o), entries.map((e) => [e.level, e.pmid, e.regno, e.amount])])).digest('hex'),
  };
}

/**
 * The commission of an order for admin to check: what was given, or (not set yet) what each one would get now.
 * Returns { error } or { set, total, area, pincode, key, entries }.
 */
async function viewCommission(orderId) {
  const o = await db.queryOne(DB, ORDER_STATE_SQL, { id: orderId });
  if (!o) return { error: 'Bulk order not found, or it is cancelled' };
  const total = Number(o.commission_total);
  const rows = await db.query(
    DB,
    `SELECT c.*, COALESCE(NULLIF(pm.companyname, ''), c.receiver_name) AS name_now, pm.mobileno AS mobile
     FROM dbo.commerza_bulk_commissions c LEFT JOIN portal_master pm ON pm.pmid = c.pmid
     WHERE c.order_id = @id AND c.status = 'earned' ORDER BY c.id`,
    { id: orderId }
  );
  if (rows.length) {
    return {
      set: true, total, area: rows[0].buyer_area, pincode: rows[0].buyer_pincode, key: '',
      entries: rows.map((r) => ({
        level: r.level, percent: Number(r.share_percent), sharedBy: Number(r.shared_by), pmid: r.pmid == null ? null : Number(r.pmid), name: r.name_now, mobile: r.mobile || '', amount: Number(r.amount),
      })),
    };
  }
  if (!(total > 0)) return { error: 'This order has no commission' };
  try {
    const w = await workOut(o);
    const pmids = [...new Set(w.entries.map((e) => e.pmid).filter(Boolean))];
    const shops = pmids.length ? await db.query(DB, 'SELECT pmid, mobileno FROM portal_master WHERE pmid = ANY(@pmids::bigint[])', { pmids }) : [];
    const mobiles = new Map(shops.map((s) => [Number(s.pmid), s.mobileno || '']));
    return { set: false, total, ...w, entries: w.entries.map((e) => ({ ...e, mobile: mobiles.get(e.pmid) || '' })) };
  } catch (e) {
    return { error: `${e.message}. Try again.` };
  }
}

/**
 * Step 4: gives every earner of an order its share, once: entries, wallet credit and notification together. `key` is from
 * viewCommission, so admin sets exactly what was shown. Returns { error } (nothing recorded) or { total, receivers }.
 */
async function setCommission(orderId, key) {
  const o = await db.queryOne(DB, ORDER_STATE_SQL, { id: orderId });
  if (!o) return { error: 'Bulk order not found, or it is cancelled' };
  if (o.step !== 'commission') return { error: o.step === 'done' ? 'The commission of this order is already set' : 'Pay the shop first, then set the commission' };
  let w;
  try {
    w = await workOut(o);
  } catch (e) {
    return { error: `${e.message}. The commission is not set; try again.` };
  }
  if (w.key !== key) return { error: 'The split changed after you opened it. Check it again, then set the commission.' };
  await ensureNotificationSchema();
  const total = Number(o.commission_total);
  const basis = basisOf(o);
  const receivers = byReceiver(w.entries).filter((r) => r.amount > 0);
  const result = await db.tx(DB, async (t) => {
    // The area lookups ran without a lock: record only if the order is still the one they were done for.
    const now = await lockSettlement(t, orderId);
    if (!now || now.step !== 'commission' || basisOf(now) !== basis) return { error: 'This order was changed meanwhile. Reload the page.' };
    for (const e of w.entries) {
      await t.exec(
        `INSERT INTO dbo.commerza_bulk_commissions
           (order_id, level, pmid, member_regno, receiver_name, share_percent, shared_by, commission_total, amount, buyer_pincode, buyer_area, basis)
         VALUES (@orderId, @level, @pmid, @regno, @name, @percent, @sharedBy, @total, @amount, @pincode, @area, @basis)`,
        { ...e, orderId, total, basis, pincode: w.pincode, area: w.area, name: String(e.name).slice(0, 200) }
      );
    }
    const taker = await t.scalar('SELECT companyname AS name FROM portal_master WHERE pmid = @pmid', { pmid: Number(o.pmid) }) || `Shop #${o.pmid}`;
    const what = `${o.product_name}, ${Number(o.qty)} ${o.unit_code} (${rupees(o.total_amount)}), order ${o.order_no}`;
    const targets = new Map();
    for (const r of receivers) targets.set(r.regno, round2((targets.get(r.regno) || 0) + r.amount));
    const balances = await settleMemberWallets(orderId, targets, `Bulk commission: ${what}, taken by ${taker}`);
    const mails = [];
    for (const r of receivers) {
      const note = {
        pmid: r.pmid,
        title: `You earned ${rupees(r.amount)} bulk commission`,
        message: `${rupees(r.amount)} was added to your member wallet for ${what}. Taken by ${r.pmid === Number(o.pmid) ? 'you' : taker}, area ${w.area}. Your share: ${r.levels.join(' + ')}. Member wallet balance: ${rupees(balances.get(r.regno))}. Withdraw it in the Member Portal.`,
      };
      await notifyPartner(t, { ...note, type: 'bulk_commission', link: '/bulk/commission' });
      mails.push({ ...note, name: r.name });
    }
    return { total, receivers: receivers.length, mails };
  }).catch((e) => { if (e instanceof Refused) return { error: e.message }; throw e; });
  if (result.mails) mailReceivers(result.mails); // not awaited: a slow mail server must not hold up admin
  return result;
}

/**
 * Admin undo, inside its transaction: takes back the commission, also from the member wallets. Returns { error } (nothing
 * changed) when a member has already used the money, else { reversed: entries taken back }. Call ensureNotificationSchema() before.
 */
async function reverseCommission(t, orderId) {
  const o = await t.queryOne('SELECT order_no, product_name FROM dbo.commerza_bulk_orders WHERE id = @id', { id: orderId });
  let balances;
  try {
    balances = await settleMemberWallets(orderId, new Map(), `Bulk commission taken back by admin: ${o.product_name}, order ${o.order_no}`);
  } catch (e) {
    if (e instanceof Refused) return { error: e.message };
    throw e;
  }
  const rows = await t.query(
    `UPDATE dbo.commerza_bulk_commissions SET status = 'reversed', reversed_at = NOW()
     WHERE order_id = @id AND status = 'earned' RETURNING pmid, member_regno, amount`,
    { id: orderId }
  );
  const taken = new Map();
  for (const r of rows) {
    if (r.pmid == null) continue;
    const x = taken.get(Number(r.pmid)) || { regno: Number(r.member_regno), amount: 0 };
    x.amount = round2(x.amount + Number(r.amount));
    taken.set(Number(r.pmid), x);
  }
  for (const [pmid, x] of taken) {
    if (!(x.amount > 0)) continue;
    await notifyPartner(t, {
      pmid,
      type: 'bulk_commission_reversed',
      title: `${rupees(x.amount)} bulk commission taken back`,
      message: `Admin took back the commission of ${o.product_name}, order ${o.order_no}. Member wallet balance: ${rupees(balances.get(x.regno) || 0)}.`,
      link: '/bulk/commission',
    });
  }
  return { reversed: rows.length };
}

module.exports = {
  LEVELS, STEPS, STEP_SQL, TOTAL_COMMISSION_SQL, COMMISSION_SCHEMA_SQL, EARNING_PACKAGE_SQL, lockSettlement, viewCommission, marketersFor, setCommission, reverseCommission, memberBalance, shareOut,
};
