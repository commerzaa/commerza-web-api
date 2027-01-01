'use strict';
/**
 * Product and KYC notifications, for the back office bell (admin) and the partner panel bell and devices (seller):
 *
 *   productSubmitted   seller adds a product / variant, or sends a rejected one again   -> admin
 *   productsImported   seller uploads an Excel file (live at once, no approval)          -> admin
 *   productsReviewed   admin approves / rejects variants                                 -> seller
 *   bulkRequested      seller sends bulk details of a product                            -> admin
 *   bulkReviewed       admin approves / rejects a bulk request                           -> seller
 *   priceReviewed      admin approves / rejects a new MRP / price or an offer            -> seller
 *   kycReviewed        admin approves / rejects KYC, or some of its documents            -> seller
 *   stockChanged       stock falls to LOW_STOCK_AT, or runs out                          -> seller and admin
 *
 * Call these after the change is committed, without await: they are best effort and never throw, so a notification that
 * fails cannot undo or block the approval, order or stock change it is about.
 *
 * Sizes of one product are saved and approved one request at a time. Repeats about the same thing (same ref) within
 * REPEAT_WINDOW replace the previous notification, and the text is counted from the database, so "Approve all" on five
 * sizes shows one notification, not five.
 */
const db = require('../db');
const { ensureNotificationSchema, notifyPartner } = require('./partnerNotifications');
const { ensureAdminNotificationSchema } = require('./adminNotifications');

const DB = 'shopping';
const LOW_STOCK_AT = 3;
const REPEAT_WINDOW = '2 minutes';

const cut = (v, n) => String(v ?? '').trim().slice(0, n);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const withReason = (r) => (cut(r, 300) ? ` Reason: ${cut(r, 300)}` : '');

/**
 * Runs in the background; logs instead of throwing. One at a time, in the order called: otherwise a slower earlier job
 * could replace "5 of 5 variants" with its older "3 of 5".
 */
let last = Promise.resolve();
const bestEffort = (name, fn) => (...args) => {
  last = last.then(() => fn(...args)).catch((e) => console.error(`[notifications] ${name}: ${e.message}`));
  return last;
};

async function toAdmin({ type, ref, title, message, link }) {
  await ensureAdminNotificationSchema();
  await db.tx(DB, async (t) => {
    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `admin-note:${ref}` });
    await t.exec(
      `DELETE FROM dbo.commerza_admin_notifications WHERE ref = @ref AND created_at > NOW() - INTERVAL '${REPEAT_WINDOW}'`,
      { ref }
    );
    await t.exec(
      'INSERT INTO dbo.commerza_admin_notifications (type, ref, title, message, link) VALUES (@type, @ref, @title, @message, @link)',
      { type, ref, title: cut(title, 200), message: cut(message, 1000), link: cut(link, 300) }
    );
    t.afterCommit(() => require('./live').publish('admin', 'admin.changed', { area: 'notifications' }));
  });
}

async function toSeller({ pmid, type, ref, title, message, link }) {
  await ensureNotificationSchema();
  await db.tx(DB, async (t) => {
    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@key))', { key: `shop-note:${pmid}:${ref}` });
    await t.exec(
      `DELETE FROM dbo.commerza_partner_notifications WHERE pmid = @pmid AND ref = @ref AND created_at > NOW() - INTERVAL '${REPEAT_WINDOW}'`,
      { pmid, ref }
    );
    await notifyPartner(t, { pmid, type, ref, title, message, link });
  });
}

const PRODUCT_SQL = `
  SELECT mp.mprid, mp.producttitle AS title, mp.companyid AS pmid, COALESCE(pm.companyname, '') AS shop
  FROM ims_masterproduct mp LEFT JOIN portal_master pm ON pm.pmid = mp.companyid`;

const productSubmitted = bestEffort('productSubmitted', async ({ mprid }) => {
  const p = await db.queryOne(DB, `${PRODUCT_SQL} WHERE mp.mprid = @mprid`, { mprid });
  if (!p) return;
  const n = Number(await db.scalar(DB, 'SELECT COUNT(*)::int FROM ims_subproduct WHERE mprid = @mprid AND COALESCE(isverified, 0) = 0', { mprid }));
  if (!n) return; // reviewed meanwhile
  await toAdmin({
    type: 'product_added', ref: `product:${mprid}`, title: 'Product waiting for approval',
    message: `${p.shop || 'A seller'} sent "${cut(p.title, 200)}" (${plural(n, 'variant')}) for approval.`,
    link: '/AdminPanel/unapproved-product',
  });
});

const productsImported = bestEffort('productsImported', async ({ pmid, uploadId, count }) => {
  if (!(count > 0)) return;
  const shop = await db.scalar(DB, 'SELECT companyname FROM portal_master WHERE pmid = @pmid', { pmid });
  await toAdmin({
    type: 'product_upload', ref: `upload:${uploadId}`, title: 'Products uploaded from a file',
    message: `${shop || 'A seller'} uploaded ${plural(count, 'product')} from a file. They are live without approval.`,
    link: '/AdminPanel/Product-File-Uploads',
  });
});

/** sprids: only the variants whose status this review changed. */
const productsReviewed = bestEffort('productsReviewed', async ({ sprids, action, remark }) => {
  if (!sprids.length) return;
  const approved = action === 'approve';
  const products = await db.query(
    DB,
    `SELECT mp.mprid, mp.producttitle AS title, mp.companyid AS pmid,
            COUNT(*) FILTER (WHERE COALESCE(sp.isverified, 0) = @state)::int AS n, COUNT(*)::int AS total
     FROM ims_masterproduct mp JOIN ims_subproduct sp ON sp.mprid = mp.mprid
     WHERE mp.mprid IN (SELECT mprid FROM ims_subproduct WHERE sprid = ANY(@ids::bigint[])) AND COALESCE(sp.isverified, 0) <> 3
     GROUP BY mp.mprid, mp.producttitle, mp.companyid ORDER BY mp.mprid`,
    { ids: sprids, state: approved ? 1 : 2 }
  );
  const shops = new Map();
  for (const p of products) if (Number(p.pmid) > 0 && p.n > 0) shops.set(Number(p.pmid), [...(shops.get(Number(p.pmid)) || []), p]);
  for (const [pmid, list] of shops) {
    const [p] = list;
    const one = list.length === 1;
    const word = approved ? 'approved' : 'rejected';
    const what = one
      ? `"${cut(p.title, 200)}" was ${word} by admin${p.total > 1 ? ` (${p.n} of ${p.total} variants)` : ''}.`
      : `${list.length} products were ${word} by admin: ${list.slice(0, 5).map((x) => cut(x.title, 60)).join(', ')}${list.length > 5 ? '…' : ''}.`;
    await toSeller({
      pmid, type: `product_${word}`, ref: one ? `product_${word}:${p.mprid}` : `products_${word}:${list.map((x) => x.mprid).join(',')}`,
      title: `${one ? 'Product' : 'Products'} ${word}`, message: what + (approved ? '' : withReason(remark)), link: '/products',
    });
  }
});

/** The bulk requests of the same product (its sizes), or just the request itself when it has no linked product. */
async function bulkGroup(id) {
  const l = await db.queryOne(
    DB,
    `SELECT l.id, l.pmid, l.product_name, l.reject_reason, sp.mprid, mp.producttitle AS title, COALESCE(pm.companyname, '') AS shop
     FROM dbo.commerza_bulk_listings l
     LEFT JOIN ims_subproduct sp ON sp.sprid = l.sprid
     LEFT JOIN ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN portal_master pm ON pm.pmid = l.pmid
     WHERE l.id = @id`,
    { id }
  );
  if (!l) return null;
  const counts = l.mprid ? await db.queryOne(
    DB,
    `SELECT COUNT(*) FILTER (WHERE l.status = 'pending')::int AS pending, COUNT(*) FILTER (WHERE l.status = 'approved')::int AS approved,
            COUNT(*) FILTER (WHERE l.status = 'rejected')::int AS rejected, COUNT(*)::int AS total
     FROM dbo.commerza_bulk_listings l JOIN ims_subproduct sp ON sp.sprid = l.sprid WHERE sp.mprid = @mprid AND l.pmid = @pmid`,
    { mprid: l.mprid, pmid: l.pmid }
  ) : null;
  return {
    pmid: Number(l.pmid), shop: l.shop, reason: l.reject_reason, counts,
    name: cut(counts && counts.total > 1 ? l.title : l.product_name, 200),
    key: l.mprid ? `p${l.mprid}` : `l${l.id}`,
  };
}

const bulkRequested = bestEffort('bulkRequested', async ({ id }) => {
  const g = await bulkGroup(id);
  if (!g) return;
  const n = g.counts ? g.counts.pending : 1;
  if (!n) return;
  await toAdmin({
    type: 'bulk_request', ref: `bulk:${g.key}`, title: 'Bulk product waiting for approval',
    message: `${g.shop || 'A seller'} sent bulk details of "${g.name}"${n > 1 ? ` (${n} variants)` : ''} for approval.`,
    link: '/AdminPanel/Bulk-Seller-Requests',
  });
});

const bulkReviewed = bestEffort('bulkReviewed', async ({ id, status }) => {
  const g = await bulkGroup(id);
  if (!g) return;
  const approved = status === 'approved';
  const some = g.counts && g.counts.total > 1 ? ` (${g.counts[status]} of ${g.counts.total} variants)` : '';
  await toSeller({
    pmid: g.pmid, type: `bulk_${status}`, ref: `bulk_${status}:${g.key}`, title: `Bulk product ${status}`,
    message: approved
      ? `"${g.name}"${some} was approved by admin and is now listed for Bulk Sellers.`
      : `The bulk details of "${g.name}"${some} were rejected by admin.${withReason(g.reason)}`,
    link: '/products/bulk-requests',
  });
});

/** id: the reviewed commerza_product_price_requests row. */
const priceReviewed = bestEffort('priceReviewed', async ({ id }) => {
  const r = await db.queryOne(
    DB,
    `SELECT r.pmid, r.mprid, r.kind, r.status, r.new_mrp, r.new_price, r.reject_reason, mp.producttitle AS title,
            (SELECT COUNT(DISTINCT x.sprid)::int FROM dbo.commerza_product_price_requests x
             WHERE x.mprid = r.mprid AND x.kind = r.kind AND x.status = r.status AND x.reviewed_at > NOW() - INTERVAL '${REPEAT_WINDOW}') AS n
     FROM dbo.commerza_product_price_requests r JOIN ims_masterproduct mp ON mp.mprid = r.mprid WHERE r.id = @id`,
    { id }
  );
  if (!r || !['approved', 'rejected'].includes(r.status)) return;
  const approved = r.status === 'approved';
  const offer = r.kind === 'offer';
  const name = `"${cut(r.title, 200)}"${r.n > 1 ? ` (${r.n} variants)` : ''}`;
  const prices = offer || r.n > 1 ? '' : ` MRP ₹${Number(r.new_mrp)}, selling price ₹${Number(r.new_price)}.`;
  await toSeller({
    pmid: Number(r.pmid), type: `${r.kind}_${r.status}`, ref: `${r.kind}_${r.status}:${r.mprid}`,
    title: `${offer ? 'Offer' : 'Price change'} ${r.status}`,
    message: `${offer ? 'Your offer on' : 'The new price of'} ${name} was ${r.status} by admin.${approved ? prices : ` The current price stays.${withReason(r.reject_reason)}`}`,
    link: offer ? '/offer-products' : '/products',
  });
});

/** Shops that use this member's KYC: linked to the member, or (older shops) with the member's login id, email or phone. */
async function shopsOfMember(regno) {
  const { findMemberByRegno, memberLoginId } = require('./memberAccount');
  const m = await findMemberByRegno(regno);
  if (!m) return [];
  const rows = await db.query(
    DB,
    `SELECT DISTINCT pl.pmid FROM portal_login pl LEFT JOIN dbo.commerza_partner_business_type b ON b.pmid = pl.pmid
     WHERE pl.pmid > 0 AND (b.member_regno = @regno OR (COALESCE(b.member_regno, 0) = 0 AND (
       lower(pl.loginid) = ANY(@logins::text[])
       OR (@email <> '' AND lower(COALESCE(pl.emailid, '')) = @email)
       OR (@phone <> '' AND COALESCE(pl.phone::text, '') = @phone))))`,
    {
      regno: Number(m.regno),
      logins: [memberLoginId(m), m.loginid].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean),
      email: String(m.emailid || '').trim().toLowerCase(), phone: String(m.mobile || '').trim(),
    }
  );
  return rows.map((r) => Number(r.pmid));
}

/**
 * One of: { regno } the member's KYC, for all shops of the member; { pmid } the KYC of one shop.
 * status: 'approved' | 'rejected' | 'changes_rejected' (the KYC stays approved) | 'partial' (some documents approved, the
 * rest still being checked). documents: { approved: [names], rejected: [names], waiting: [names] }, when reviewed one by one.
 */
const kycReviewed = bestEffort('kycReviewed', async ({ regno, pmid, status, remark, documents = {} }) => {
  const names = (k) => (documents[k] || []).join(', ');
  const again = ' Correct it in Shop Profile & KYC and send it again.';
  const note = {
    approved: ['KYC approved', 'Your KYC was approved by admin.'],
    rejected: ['KYC rejected', `Your KYC was rejected by admin${names('rejected') ? `: ${names('rejected')}` : ''}.${withReason(remark)}${again}`],
    changes_rejected: ['KYC changes rejected', `The changes to your KYC were rejected by admin. Your KYC stays approved.${withReason(remark)}${again}`],
    partial: ['KYC update', `Approved by admin: ${names('approved')}. Still being checked: ${names('waiting')}.`],
  }[status];
  if (!note) return;
  for (const id of regno ? await shopsOfMember(regno) : [Number(pmid)]) {
    if (id > 0) await toSeller({ pmid: id, type: `kyc_${status}`, ref: 'kyc', title: note[0], message: note[1], link: '/profile' });
  }
});

/** 'out' | 'low' when the change crosses a limit, else null: a stock of 2 going to 1 was already announced at 3. */
function stockAlert(before, after) {
  const b = Number(before || 0);
  const a = Number(after || 0);
  if (b > 0 && a <= 0) return 'out';
  return b > LOW_STOCK_AT && a <= LOW_STOCK_AT ? 'low' : null;
}

const stockChanged = bestEffort('stockChanged', async ({ sprid, before, after }) => {
  const alert = stockAlert(before, after);
  if (!alert) return;
  const p = await db.queryOne(
    DB,
    `SELECT mp.producttitle AS title, mp.companyid AS pmid, sp.color, sp.size, COALESCE(pm.companyname, '') AS shop
     FROM ims_subproduct sp JOIN ims_masterproduct mp ON mp.mprid = sp.mprid LEFT JOIN portal_master pm ON pm.pmid = mp.companyid
     WHERE sp.sprid = @sprid AND COALESCE(sp.isverified, 0) = 1`,
    { sprid }
  );
  if (!p) return; // not on sale yet, or deleted
  const name = [cut(p.title, 200), p.color, p.size].filter(Boolean).join(' · ');
  const title = alert === 'out' ? 'Out of stock' : 'Low stock';
  const state = alert === 'out' ? 'is out of stock' : `has only ${Number(after)} left in stock`;
  const note = { type: `stock_${alert}`, ref: `stock:${sprid}`, title };
  // Separately, so one failing does not lose the other.
  const sent = await Promise.allSettled([
    Number(p.pmid) > 0 ? toSeller({ ...note, pmid: Number(p.pmid), message: `"${name}" ${state}. Update the stock.`, link: '/products/stock' }) : null,
    toAdmin({
      ...note, message: `"${name}"${p.shop ? ` of ${p.shop}` : ''} ${state}.`,
      link: `/AdminPanel/ready-listing?search=${encodeURIComponent(cut(p.title, 80))}`,
    }),
  ]);
  const failed = sent.find((s) => s.status === 'rejected');
  if (failed) throw failed.reason;
});

module.exports = {
  LOW_STOCK_AT, stockAlert, productSubmitted, productsImported, productsReviewed, bulkRequested, bulkReviewed,
  priceReviewed, kycReviewed, stockChanged,
};
