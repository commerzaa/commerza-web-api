'use strict';
/**
 * Bulk price for customers of the website: a product with an approved bulk listing (commerza_bulk_listings) costs the
 * listing's price per unit once the cart has its minimum quantity. Used by order pricing (deliveryPricing), the
 * storefront products and the "Best choice" notification (offerNotifications), so all three show the same price.
 *
 * A listing counts only when it is linked to the variant (sprid), of the same shop, and in the same unit: a price per kg
 * says nothing about a product sold per box. The seller's available quantity is the most one order gets at that price.
 * The normal price stays when it is lower (e.g. during an offer). Commission of the listing is never part of it.
 */
const db = require('../db');

const DB = 'shopping';

/** 'Pieces (pcs)', 'piece', 'nos' and an empty unit are all pcs. */
function unitKey(raw) {
  const u = String(raw || '').trim().toLowerCase();
  return /^(|pc|pcs|piece|pieces|pieces \(pcs\)|nos|no|unit|units)$/.test(u) ? 'pcs' : u;
}

/** Map sprid -> [{ listingId, minQty, maxQty (null = no limit), price, unit }], lowest minimum quantity first. */
async function bulkPricesOf(sprids) {
  const out = new Map();
  const ids = [...new Set((sprids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return out;
  await require('./bulkListings').ensureBulkSchema(); // here: bulkListings itself loads deliveryPricing, which loads this file
  const rows = await db.query(
    DB,
    `SELECT l.id, l.sprid, l.unit_code, l.unit_label, l.min_qty, l.price_per_unit, l.available_qty, sp.unit, sp.stocknet
     FROM dbo.commerza_bulk_listings l
     JOIN dbo.ims_subproduct sp ON sp.sprid = l.sprid
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid AND mp.companyid = l.pmid
     WHERE l.sprid = ANY(@ids::bigint[]) AND l.status = 'approved'
     ORDER BY l.min_qty, l.id`,
    { ids }
  );
  for (const r of rows) {
    const unit = unitKey(r.unit);
    if (unit !== unitKey(r.unit_code) && unit !== unitKey(r.unit_label)) continue;
    const minQty = Math.max(1, Math.ceil(Number(r.min_qty))); // customers buy whole units
    const maxQty = r.available_qty == null ? null : Math.floor(Number(r.available_qty));
    const price = Number(r.price_per_unit);
    if (!(price > 0) || (maxQty !== null && maxQty < minQty)) continue;
    if (r.stocknet != null && Number(r.stocknet) < minQty) continue; // the minimum cannot be bought now
    const sprid = Number(r.sprid);
    if (!out.has(sprid)) out.set(sprid, []);
    out.get(sprid).push({ listingId: Number(r.id), minQty, maxQty, price, unit });
  }
  return out;
}

/** The lowest bulk price `qty` units get, or null when none beats the normal price. */
function bulkPriceFor(tiers, qty, normalPrice) {
  let best = null;
  for (const t of tiers || []) {
    if (qty < t.minQty || (t.maxQty !== null && qty > t.maxQty) || t.price >= (best ? best.price : normalPrice)) continue;
    best = t;
  }
  return best;
}

/** What the website gets: no listing id. */
const publicTiers = (tiers) => (tiers || []).map(({ minQty, maxQty, price }) => ({ minQty, maxQty, price }));

module.exports = { bulkPricesOf, bulkPriceFor, publicTiers };
