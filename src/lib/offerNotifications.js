'use strict';
/**
 * Offer notifications on the customer website: when an offer is approved, open pages show a pop-up with the shop's
 * name and logo (WebSocket event 'offer.new' on the public 'catalog' channel, lib/live.js), and the bell in the header
 * lists the recent ones (GET /api/storefront/offer-notifications) for everyone who was not on the site then.
 *
 * Browsers that turned notifications on also get it while the website is closed (lib/webPush.js).
 *
 * announceOffers(sprids) is called where an offer is approved:
 *   - admin approves an offer change of a live product   (adminApi product-price-requests approve)
 *   - admin approves a product that already has an offer (adminApi products review / bulk-review)
 *   - a seller's Excel upload with offers, live at once  (partnerApi products file upload)
 *
 * One notification per shop, a few seconds after the last approval, so offers approved together ("Approve all") are
 * announced together. Each offer is announced once: approving the same product again sends nothing.
 */
const db = require('../db');
const productOffers = require('./productOffers');
const webPush = require('./webPush');
const { productOnWebsiteSql } = require('./storeType');
const { ensureCommerzaSchema } = require('./commerzaSchema');

const DB = 'shopping';
const QUIET_MS = 3000;
const LIST_LIMIT = 20;

/** Identifies one offer of a variant: changing the value or the dates makes it a new offer to announce. */
const OFFER_KEY = "concat_ws('|', sp.offer_type, sp.offer_value, extract(epoch FROM sp.offer_start_at)::bigint, extract(epoch FROM sp.offer_end_at)::bigint)";
/** The variant can be bought on the website now (same rules as the storefront product list). */
const ON_SALE = `COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1
       AND COALESCE(pm.active, true) = true AND COALESCE(pm.isverified, 0) = 1
       AND ${productOnWebsiteSql()}`;

let ready = null;
function ensureOfferNotificationSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_offer_notification_items (
        id SERIAL PRIMARY KEY,
        sprid BIGINT NOT NULL,
        offer_key VARCHAR(120) NOT NULL,
        processed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sprid, offer_key)
      );
      CREATE TABLE IF NOT EXISTS dbo.commerza_offer_notifications (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,
        sprid BIGINT NOT NULL,                      -- the product it opens (the biggest discount)
        title VARCHAR(300) NOT NULL,
        body TEXT NOT NULL,
        ends_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `).catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const dayLabel = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/** { pmid, sprid, title, body, endsAt } for one shop's approved offers, or null when none of them is running. */
function buildNotification(rows, nowMs = Date.now()) {
  const items = rows
    .map((r) => ({ r, offer: productOffers.storefrontOffer(r, nowMs) }))
    .filter((x) => x.offer)
    .sort((a, b) => b.offer.percentOff - a.offer.percentOff);
  if (!items.length) return null;

  const { r, offer } = items[0]; // the biggest discount leads
  const others = new Set(items.map((x) => Number(x.r.mprid))).size - 1;
  const sameOffer = items.every((x) => x.offer.label === offer.label);
  const startMs = r.offer_start_at ? new Date(r.offer_start_at).getTime() : 0;
  const scheduled = startMs > nowMs;
  const parts = [`${String(r.producttitle || '').trim()} ${scheduled ? 'for' : 'now'} ${rupees(offer.offerPrice)} (was ${rupees(offer.normalPrice)})`];
  if (others > 0) parts[0] += ` and ${others} more product${others === 1 ? '' : 's'} on offer`;
  if (scheduled) parts.push(`Starts ${dayLabel(startMs)}`);
  if (others === 0) {
    if (offer.dailyStart) parts.push(`${offer.dailyStart} to ${offer.dailyEnd} daily`);
    if (offer.lastDayEndsAt) parts.push(`Till ${dayLabel(offer.lastDayEndsAt)}`);
  }
  return {
    pmid: Number(r.pmid),
    sprid: Number(r.sprid),
    title: `${sameOffer ? '' : 'Up to '}${offer.label}`,
    body: `${parts.join('. ')}.`,
    endsAt: offer.lastDayEndsAt,
  };
}

/** Full address of an uploaded image: a browser notification is shown outside the website. '' when there is none. */
function publicImageUrl(raw) {
  const s = String(raw || '').trim();
  if (/^https?:\/\//i.test(s)) return s;
  const api = String(process.env.PUBLIC_API_URL || 'https://api.commerzaa.com').trim().replace(/\/+$/, '');
  return s.startsWith('/') ? `${api}${s}` : '';
}

/** Recent notifications whose offer still runs, newest first; ids: only these. */
async function listOfferNotifications(ids = null) {
  await ensureCommerzaSchema();
  await ensureOfferNotificationSchema();
  const rows = await db.query(
    DB,
    `SELECT n.id, n.pmid, n.sprid, n.title, n.body, n.created_at, mp.producttitle, sp.productimages, pm.companyname AS shop_name,
            COALESCE(NULLIF(sd.shop_logo_url, ''), pm.companyimage, '') AS shop_logo
     FROM dbo.commerza_offer_notifications n
     JOIN dbo.ims_subproduct sp ON sp.sprid = n.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     JOIN dbo.portal_master pm ON pm.pmid = n.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = n.pmid
     WHERE (n.ends_at IS NULL OR n.ends_at > NOW()) AND sp.offer_type IS NOT NULL AND ${ON_SALE}
       AND (@ids::int[] IS NULL OR n.id = ANY(@ids::int[]))
     ORDER BY n.id DESC LIMIT ${LIST_LIMIT}`,
    { ids }
  );
  return rows.map((r) => ({
    id: Number(r.id),
    shopName: String(r.shop_name || '').trim() || 'ZzOON',
    shopLogo: r.shop_logo,
    title: r.title,
    body: r.body,
    productId: Number(r.sprid),
    productName: r.producttitle,
    productImage: String(r.productimages || '').split(/[;,|^]/).map((s) => s.trim()).find((s) => /^(https?:\/\/|\/)/i.test(s)) || '',
    createdAt: r.created_at,
  }));
}

/** Turns the waiting offers into notifications (one per shop) and shows them on open pages. Returns how many. */
async function processWaitingOffers() {
  // Taken first, so two servers never announce the same offer twice.
  const claimed = await db.query(
    DB,
    'UPDATE dbo.commerza_offer_notification_items SET processed_at = NOW() WHERE processed_at IS NULL RETURNING id'
  );
  if (!claimed.length) return 0;
  const rows = await db.query(
    DB,
    `SELECT sp.sprid, sp.mprid, mp.producttitle, pm.pmid,
            sp.actualprice, sp.sellmrp, sp.dap, sp.offer_type, sp.offer_value, sp.offer_start_at, sp.offer_end_at,
            to_char(sp.offer_daily_start, 'HH24:MI') AS offer_daily_start,
            to_char(sp.offer_daily_end, 'HH24:MI') AS offer_daily_end
     FROM dbo.commerza_offer_notification_items q
     JOIN dbo.ims_subproduct sp ON sp.sprid = q.sprid AND ${OFFER_KEY} = q.offer_key
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     WHERE q.id = ANY(@ids::int[]) AND ${ON_SALE}`,
    { ids: claimed.map((r) => Number(r.id)) }
  );
  const shops = new Map();
  for (const r of rows) shops.set(Number(r.pmid), [...(shops.get(Number(r.pmid)) || []), r]);
  const ids = [];
  for (const list of shops.values()) {
    const n = buildNotification(list);
    if (!n) continue;
    const row = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_offer_notifications (pmid, sprid, title, body, ends_at)
       VALUES (@pmid, @sprid, @title, @body, @endsAt) RETURNING id`,
      n
    );
    ids.push(Number(row.id));
  }
  if (!ids.length) return 0;
  const live = require('./live');
  const created = (await listOfferNotifications(ids)).reverse();
  for (const n of created) live.publish('catalog', 'offer.new', n);
  await webPush.sendToAll(created.map((n) => ({
    title: `${n.shopName}: ${n.title}`,
    body: n.body,
    icon: publicImageUrl(n.shopLogo),
    image: publicImageUrl(n.productImage), // the big picture under the text
    url: `/product/${n.productId}`,
    tag: `offer-${n.id}`,
  })));
  return ids.length;
}

let timer = null;
function scheduleProcessing() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    processWaitingOffers().catch((e) => console.error('[offer-notifications] failed:', e.message));
  }, QUIET_MS);
  timer.unref?.();
}

/** Announces the approved variants among `sprids` that have an offer. Never throws: the approval is already saved. */
async function announceOffers(sprids) {
  const ids = [...new Set((sprids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return 0;
  try {
    await ensureOfferNotificationSchema();
    const added = await db.exec(
      DB,
      `INSERT INTO dbo.commerza_offer_notification_items (sprid, offer_key)
       SELECT sp.sprid, ${OFFER_KEY}
       FROM dbo.ims_subproduct sp
       WHERE sp.sprid = ANY(@ids::bigint[]) AND sp.offer_type IS NOT NULL AND COALESCE(sp.isverified, 0) = 1
         AND (sp.offer_end_at IS NULL OR sp.offer_end_at > NOW())
       ON CONFLICT (sprid, offer_key) DO NOTHING`,
      { ids }
    );
    if (added) scheduleProcessing();
    return added;
  } catch (e) {
    console.error('[offer-notifications] not announced:', e.message);
    return 0;
  }
}

module.exports = { announceOffers, buildNotification, listOfferNotifications, processWaitingOffers };
