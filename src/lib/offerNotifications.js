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
 * The same call announces an approved bulk price of these products ("Best choice!", lib/bulkPrice.js) once the website
 * sells them: when admin approves the bulk details (modules/bulk-details.js), or the product itself afterwards.
 *
 * It also announces a new product ("New product!") the first time the website sells it, once per product: a size added
 * later, or the same product approved again, is not new.
 *
 * announceProvider(pmid) does the same for a new professional or service provider, as soon as customers can book them:
 * the profile is approved and the package is active, whichever admin approves last. Once per provider and category.
 *
 * One notification per shop, a few seconds after the last approval, so offers approved together ("Approve all") are
 * announced together. Each offer is announced once: approving the same product again sends nothing.
 */
const db = require('../db');
const productOffers = require('./productOffers');
const { bulkPricesOf } = require('./bulkPrice');
const { ensureBulkSchema } = require('./bulkListings');
const { sellingPrice } = require('./productPrice');
const webPush = require('./webPush');
const { productOnWebsiteSql } = require('./storeType');
const { ensureCommerzaSchema } = require('./commerzaSchema');
const { ensureServiceProfessionalSchema } = require('./serviceProfessionalSchema');

const DB = 'shopping';
const QUIET_MS = 3000;
const LIST_LIMIT = 20;

/** Identifies one offer of a variant: changing the value or the dates makes it a new offer to announce. */
const OFFER_KEY = "concat_ws('|', sp.offer_type, sp.offer_value, extract(epoch FROM sp.offer_start_at)::bigint, extract(epoch FROM sp.offer_end_at)::bigint)";
/** The variant can be bought on the website now (same rules as the storefront product list). */
const ON_SALE = `COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1
       AND COALESCE(pm.active, true) = true AND COALESCE(pm.isverified, 0) = 1
       AND ${productOnWebsiteSql()}`;

/** Identifies a bulk price of a variant; same text as bulkKey(). Another price or minimum is announced again. */
const BULK_KEY = "concat_ws('|', 'bulk', ceil(l.min_qty)::bigint, l.price_per_unit)";
const bulkKey = (t) => `bulk|${t.minQty}|${t.price.toFixed(2)}`;

/** Identifies a provider (portal_master pm, commerza_shop_details sd) in one category. Kept with sprid 0. */
const PROVIDER_KEY = "concat_ws('|', 'provider', pm.pmid, COALESCE(sd.professional_category_id, sd.service_category_id, 0))";

/**
 * Identifies a new product (ims_subproduct sp). Kept with sprid 0, as it is announced once whatever its sizes. The same
 * text is the bulk_key of its notification, which tells it apart from an offer.
 */
const NEW_KEY = "concat_ws('|', 'new', sp.mprid)";
/** A product added longer ago than this is not announced as new when it is approved (again). */
const NEW_WITHIN = '60 days';
/** How long a new product stays in the bell. */
const NEW_SHOWN_MS = 14 * 24 * 60 * 60 * 1000;

let ready = null;
function ensureOfferNotificationSchema() {
  if (!ready) {
    ready = ensureServiceProfessionalSchema().then(() => db.exec(DB, `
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
      -- set on a bulk price notification: shown while the listing still has this price
      ALTER TABLE dbo.commerza_offer_notifications ADD COLUMN IF NOT EXISTS bulk_key VARCHAR(120);
      -- 'professional' | 'service': announces the provider pmid, sprid is 0. Providers approved before this existed are
      -- not new, so they are marked as announced, once, when the column is added.
      DO $do$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'dbo.commerza_offer_notifications'::regclass AND attname = 'provider_kind') THEN
          ALTER TABLE dbo.commerza_offer_notifications ADD COLUMN provider_kind VARCHAR(20);
          INSERT INTO dbo.commerza_offer_notification_items (sprid, offer_key, processed_at)
          SELECT 0, ${PROVIDER_KEY}, NOW()
          FROM dbo.portal_master pm JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
          WHERE lower(sd.profile_approval_status) = 'approved' AND COALESCE(pm.active, true)
          ON CONFLICT (sprid, offer_key) DO NOTHING;
        END IF;
      END $do$;
    `)).catch((e) => {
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

/** Products of `sprids` the website sells now with a bulk price below the price of one: [{ r, normal, tier }]. */
async function bulkDeals(sprids) {
  const tiers = await bulkPricesOf(sprids);
  if (!tiers.size) return [];
  const rows = await db.query(
    DB,
    `SELECT sp.sprid, sp.mprid, mp.producttitle, pm.pmid, sp.actualprice, sp.sellmrp, sp.dap, sp.offer_type,
            sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     WHERE sp.sprid = ANY(@ids::bigint[]) AND ${ON_SALE}`,
    { ids: [...tiers.keys()] }
  );
  return rows.flatMap((r) => {
    const normal = sellingPrice(r);
    return tiers.get(Number(r.sprid)).filter((tier) => tier.price < normal.price).map((tier) => ({ r, normal, tier }));
  });
}

/** Notification for one shop's approved bulk prices: "Basmati Rice, MRP ₹33. Buy 10 or more at ₹28 each." */
function buildBulkNotification(deals) {
  const off = (d) => 1 - d.tier.price / d.normal.mrp;
  const { r, normal, tier } = [...deals].sort((a, b) => off(b) - off(a))[0]; // the biggest saving leads
  const others = new Set(deals.map((d) => Number(d.r.mprid))).size - 1;
  const pcs = tier.unit === 'pcs';
  const unit = pcs ? '' : ` ${tier.unit}`;
  let range = `${tier.minQty}${unit}`;
  if (tier.maxQty === null) range += ' or more';
  else if (tier.maxQty > tier.minQty) range = `${tier.minQty} to ${tier.maxQty}${unit}`;
  const more = others > 0 ? ` ${others} more product${others === 1 ? '' : 's'} at a bulk price.` : '';
  return {
    pmid: Number(r.pmid),
    sprid: Number(r.sprid),
    title: 'Best choice!',
    body: `${String(r.producttitle || '').trim()}, MRP ${rupees(normal.mrp)}. Buy ${range} at ${rupees(tier.price)} ${pcs ? 'each' : `per ${tier.unit}`}.${more}`,
    endsAt: null,
    bulkKey: bulkKey(tier),
  };
}

/** Notification for one shop's new products: "Cotton Kurti, ₹800 (MRP ₹1,000)." Rows: every size on sale. */
function buildNewProductNotification(rows, nowMs = Date.now()) {
  const first = rows[0];
  const sizes = rows.filter((r) => Number(r.mprid) === Number(first.mprid)).map((r) => ({ r, ...sellingPrice(r, nowMs) }));
  const priced = sizes.filter((x) => x.price > 0).sort((a, b) => a.price - b.price);
  const { r, price, mrp } = priced[0] || sizes[0]; // the lowest price leads
  const others = new Set(rows.map((x) => Number(x.mprid))).size - 1;
  const from = priced.length > 1 && priced[priced.length - 1].price > price ? 'from ' : '';
  const cost = price > 0 ? `, ${from}${rupees(price)}${mrp > price ? ` (MRP ${rupees(mrp)})` : ''}` : '';
  return {
    pmid: Number(r.pmid),
    sprid: Number(r.sprid),
    title: others > 0 ? 'New products!' : 'New product!',
    body: `${String(r.producttitle || '').trim()}${cost}${others > 0 ? ` and ${others} more new product${others === 1 ? '' : 's'}` : ''}.`,
    endsAt: new Date(nowMs + NEW_SHOWN_MS),
    bulkKey: `new|${Number(r.mprid)}`,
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
  await Promise.all([ensureOfferNotificationSchema(), ensureBulkSchema()]);
  const rows = await db.query(
    DB,
    `SELECT n.id, n.pmid, n.sprid, n.title, n.body, n.created_at, mp.producttitle, sp.productimages, pm.companyname AS shop_name,
            COALESCE(NULLIF(sd.shop_logo_url, ''), pm.companyimage, '') AS shop_logo
     FROM dbo.commerza_offer_notifications n
     JOIN dbo.ims_subproduct sp ON sp.sprid = n.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     JOIN dbo.portal_master pm ON pm.pmid = n.pmid
     LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = n.pmid
     WHERE (n.ends_at IS NULL OR n.ends_at > NOW()) AND ${ON_SALE}
       AND CASE WHEN n.bulk_key IS NULL THEN sp.offer_type IS NOT NULL WHEN n.bulk_key LIKE 'new|%' THEN true ELSE EXISTS (
         SELECT 1 FROM dbo.commerza_bulk_listings l
         WHERE l.sprid = n.sprid AND l.status = 'approved' AND ${BULK_KEY} = n.bulk_key
           AND (l.available_qty IS NULL OR l.available_qty >= l.min_qty)) END
       AND (@ids::int[] IS NULL OR n.id = ANY(@ids::int[]))
     ORDER BY n.id DESC LIMIT ${LIST_LIMIT}`,
    { ids }
  );
  const providers = await db.query(
    DB,
    `SELECT n.id, n.pmid, n.provider_kind, n.title, n.body, n.created_at, pm.companyname AS shop_name,
            COALESCE(NULLIF(sd.shop_logo_url, ''), pm.companyimage, '') AS shop_logo
     FROM dbo.commerza_offer_notifications n
     JOIN dbo.portal_master pm ON pm.pmid = n.pmid
     JOIN dbo.commerza_shop_details sd ON sd.pmid = n.pmid
     WHERE n.provider_kind IS NOT NULL AND COALESCE(pm.active, true) AND lower(sd.profile_approval_status) = 'approved'
       AND COALESCE((SELECT s.expires_at FROM dbo.commerza_partner_subscriptions s WHERE s.pmid = n.pmid ORDER BY s.id DESC LIMIT 1), 'infinity') > NOW()
       AND (@ids::int[] IS NULL OR n.id = ANY(@ids::int[]))
     ORDER BY n.id DESC LIMIT ${LIST_LIMIT}`,
    { ids }
  );
  return [...rows, ...providers].sort((a, b) => b.id - a.id).slice(0, LIST_LIMIT).map((r) => ({
    id: Number(r.id),
    shopName: String(r.shop_name || '').trim() || 'ZzOON',
    shopLogo: r.shop_logo,
    title: r.title,
    body: r.body,
    /** Page it opens; empty = the product. */
    url: r.provider_kind ? `/services?tab=${r.provider_kind}s&provider=${Number(r.pmid)}` : '',
    productId: Number(r.sprid || 0),
    productName: r.producttitle || '',
    productImage: String(r.productimages || '').split(/[;,|^]/).map((s) => s.trim()).find((s) => /^(https?:\/\/|\/)/i.test(s)) || '',
    createdAt: r.created_at,
  }));
}

/** Sizes on sale of these new products. */
const NEW_ROWS_SQL = `
  SELECT sp.sprid, sp.mprid, mp.producttitle, pm.pmid, sp.actualprice, sp.sellmrp, sp.dap, sp.offer_type,
         sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end
  FROM dbo.ims_subproduct sp
  JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
  JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
  WHERE sp.mprid = ANY(@mprids::bigint[]) AND ${ON_SALE}
  ORDER BY sp.mprid DESC, sp.sprid`;

/** Queues the products of these just approved sizes that were not on sale before. */
const QUEUE_NEW_SQL = `
  INSERT INTO dbo.commerza_offer_notification_items (sprid, offer_key)
  SELECT DISTINCT 0, ${NEW_KEY}
  FROM dbo.ims_subproduct sp
  JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
  JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
  WHERE sp.sprid = ANY(@ids::bigint[]) AND ${ON_SALE} AND mp.createddate > NOW() - INTERVAL '${NEW_WITHIN}'
    AND NOT EXISTS (SELECT 1 FROM dbo.ims_subproduct o
                    WHERE o.mprid = sp.mprid AND COALESCE(o.isverified, 0) = 1 AND o.sprid <> ALL(@ids::bigint[]))
  ON CONFLICT (sprid, offer_key) DO NOTHING`;

/** Turns the waiting offers into notifications (one per shop) and shows them on open pages. Returns how many. */
async function processWaitingOffers() {
  // Taken first, so two servers never announce the same offer twice.
  const claimed = await db.query(
    DB,
    'UPDATE dbo.commerza_offer_notification_items SET processed_at = NOW() WHERE processed_at IS NULL RETURNING id, sprid, offer_key'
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
  const byShop = (list, pmidOf) => {
    const shops = new Map();
    for (const x of list) shops.set(Number(pmidOf(x)), [...(shops.get(Number(pmidOf(x))) || []), x]);
    return [...shops.values()];
  };
  const waiting = new Set(claimed.map((c) => `${c.sprid} ${c.offer_key}`));
  const bulk = claimed.filter((c) => c.offer_key.startsWith('bulk|'));
  const deals = (await bulkDeals(bulk.map((c) => c.sprid))).filter((d) => waiting.has(`${d.r.sprid} ${bulkKey(d.tier)}`));
  const fresh = claimed.filter((c) => c.offer_key.startsWith('new|')).map((c) => Number(c.offer_key.split('|')[1]));
  const newRows = fresh.length ? await db.query(DB, NEW_ROWS_SQL, { mprids: fresh }) : [];
  const ids = [];
  for (const n of [
    ...byShop(newRows, (r) => r.pmid).map((list) => buildNewProductNotification(list)),
    ...byShop(rows, (r) => r.pmid).map((list) => buildNotification(list)),
    ...byShop(deals, (d) => d.r.pmid).map((list) => buildBulkNotification(list)),
  ]) {
    if (!n) continue;
    const row = await db.queryOne(
      DB,
      `INSERT INTO dbo.commerza_offer_notifications (pmid, sprid, title, body, ends_at, bulk_key)
       VALUES (@pmid, @sprid, @title, @body, @endsAt, @bulkKey) RETURNING id`,
      { bulkKey: null, ...n }
    );
    ids.push(Number(row.id));
  }
  await send(ids);
  const fcmPush = require('./fcmPush');
  for (const n of [
    ...byShop(newRows, (r) => r.pmid).map((list) => buildNewProductNotification(list)),
    ...byShop(rows, (r) => r.pmid).map((list) => buildNotification(list)),
    ...byShop(deals, (d) => d.r.pmid).map((list) => buildBulkNotification(list)),
  ].filter(Boolean)) {
    fcmPush.notifyAllCustomers(n.title, n.body, {
      type: 'offer',
      pmid: n.pmid != null ? String(n.pmid) : '',
      sprid: n.sprid != null ? String(n.sprid) : '',
    }).catch(() => {});
  }
  return ids.length;
}

/** Shows these saved notifications on open pages and on devices that turned notifications on. */
async function send(ids) {
  if (!ids.length) return;
  const live = require('./live');
  const created = (await listOfferNotifications(ids)).reverse();
  for (const n of created) live.publish('catalog', 'offer.new', n);
  await webPush.sendToAll(created.map((n) => ({
    title: `${n.shopName}: ${n.title}`,
    body: n.body,
    icon: publicImageUrl(n.shopLogo),
    image: publicImageUrl(n.productImage), // the big picture under the text
    url: n.url || `/product/${n.productId}`,
    tag: `offer-${n.id}`,
  })));
}

/** Customers can see and book this provider (a row of loadAllProfessionalPersons / loadAllServicePersons). */
const isProviderListed = (p) => p.effectiveStatus === 'active'
  && String(p.profileApprovalStatus || 'pending').toLowerCase() === 'approved';

/** "Plumbing in Tirur, Kerala. From ₹299 per visit." */
function buildProviderNotification(p, kind) {
  const d = p.serviceDetails || {};
  const what = String(p.professionalCategoryName || p.categoryName || p.shopCategory || d.headline || '').trim()
    || (kind === 'service' ? 'Local service' : 'Professional');
  const place = [p.city, p.state].map((x) => String(x || '').trim()).filter(Boolean).join(', ');
  const price = Number(d.startingPrice);
  return {
    title: kind === 'service' ? 'New service!' : 'New professional!',
    body: `${what}${place ? ` in ${place}` : ''}.${price > 0 ? ` From ${rupees(price)} ${String(d.priceUnit || 'per visit').trim()}.` : ''} Book now.`,
  };
}

/** Announces a new professional or service provider when customers can book them. Never throws: the approval is saved. */
async function announceProvider(pmid) {
  try {
    await ensureOfferNotificationSchema();
    const row = await db.queryOne(
      DB,
      `SELECT ${PROVIDER_KEY} AS key FROM dbo.portal_master pm JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       WHERE pm.pmid = @pmid AND lower(sd.profile_approval_status) = 'approved'`,
      { pmid }
    );
    if (!row) return false;
    const { loadAllProfessionalPersons, loadAllServicePersons } = require('../modules/services-professionals-admin');
    const find = async (load) => (await load()).find((p) => p.pmid === Number(pmid) && isProviderListed(p));
    let kind = 'service';
    let provider = await find(loadAllServicePersons);
    if (!provider) { kind = 'professional'; provider = await find(loadAllProfessionalPersons); }
    if (!provider) return false;
    const id = await db.tx(DB, async (t) => {
      const isNew = await t.exec(
        `INSERT INTO dbo.commerza_offer_notification_items (sprid, offer_key, processed_at) VALUES (0, @key, NOW())
         ON CONFLICT (sprid, offer_key) DO NOTHING`,
        { key: row.key }
      );
      if (!isNew) return 0;
      const saved = await t.queryOne(
        `INSERT INTO dbo.commerza_offer_notifications (pmid, sprid, title, body, provider_kind)
         VALUES (@pmid, 0, @title, @body, @kind) RETURNING id`,
        { pmid: Number(pmid), kind, ...buildProviderNotification(provider, kind) }
      );
      return Number(saved.id);
    });
    if (!id) return false;
    await send([id]);
    return true;
  } catch (e) {
    console.error('[offer-notifications] provider not announced:', e.message);
    return false;
  }
}

let timer = null;
function scheduleProcessing() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    processWaitingOffers().catch((e) => console.error('[offer-notifications] failed:', e.message));
  }, QUIET_MS);
  timer.unref?.();
}

/**
 * Announces the approved variants among `sprids` that have an offer or a bulk price, and with `newProducts` the products
 * the website did not sell before. Never throws: the approval is already saved.
 */
async function announceOffers(sprids, { newProducts = false } = {}) {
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
    const newAdded = newProducts ? await db.exec(DB, QUEUE_NEW_SQL, { ids }) : 0;
    if (newAdded) scheduleProcessing();
    let bulkAdded = 0;
    for (const { r, tier } of await bulkDeals(ids)) {
      bulkAdded += await db.exec(
        DB,
        `INSERT INTO dbo.commerza_offer_notification_items (sprid, offer_key) VALUES (@sprid, @key)
         ON CONFLICT (sprid, offer_key) DO NOTHING`,
        { sprid: Number(r.sprid), key: bulkKey(tier) }
      );
    }
    if (bulkAdded) scheduleProcessing();
    return added + newAdded + bulkAdded;
  } catch (e) {
    console.error('[offer-notifications] not announced:', e.message);
    return 0;
  }
}

module.exports = { ensureOfferNotificationSchema, announceProvider, isProviderListed, announceOffers, buildNotification, buildNewProductNotification, NEW_ROWS_SQL, QUEUE_NEW_SQL, listOfferNotifications, processWaitingOffers };
