'use strict';
/**
 * Selling price and availability of a product variant (ims_subproduct row), shared by the storefront product API and
 * order pricing (deliveryPricing.calculateStoreDeliveryQuotes), so an order is always charged the price the
 * storefront shows: never a price sent by the browser.
 *
 * Row fields used: sellmrp, actualprice, dap, offer_start_at, offer_end_at, isverified, isactive, isoutofstock,
 * stocknet, and (when joined) store_active, store_verified, on_website (lib/storeType productOnWebsiteSql).
 */
const { inDailyWindow } = require('./productOffers');

/**
 * { mrp, price, offerWindowActive }. The offer price (dap) applies only inside its dates and daily time window
 * (lib/productOffers) and when <= MRP; otherwise the normal selling price (actualprice), not the MRP.
 * Also reads offer_type, offer_daily_start, offer_daily_end when selected.
 */
function sellingPrice(r, nowMs = Date.now()) {
  const mrp = Number(r.sellmrp || r.actualprice || 0);
  const actual = Number(r.actualprice || 0);
  const normal = actual > 0 && actual <= mrp ? actual : mrp;
  const dap = Number(r.dap || 0);
  const offerStartMs = r.offer_start_at ? new Date(r.offer_start_at).getTime() : null;
  const offerEndMs = r.offer_end_at ? new Date(r.offer_end_at).getTime() : null;
  const offerWindowActive =
    (!offerStartMs || Number.isNaN(offerStartMs) || nowMs >= offerStartMs) &&
    (!offerEndMs || Number.isNaN(offerEndMs) || nowMs <= offerEndMs) &&
    inDailyWindow(r, nowMs);
  const price = offerWindowActive && dap > 0 && dap <= mrp ? dap : normal;
  return { mrp, price: Number(price.toFixed(2)), offerWindowActive };
}

/** Why the variant cannot be ordered in `qty` units, or '' when it can. */
function unavailableReason(r, qty = 1) {
  if (!r) return 'Product no longer exists';
  if (Number(r.isverified) === 2) return 'Rejected';
  if (Number(r.isverified) !== 1) return 'Pending verification';
  if (r.isactive === false) return 'Inactive';
  if (r.store_active === false || (r.store_verified !== undefined && Number(r.store_verified) !== 1)) return 'Store inactive';
  if (r.on_website === false) return 'Sold only at the shop, not online';
  if (r.isoutofstock || Number(r.stocknet ?? 1) <= 0) return 'Out of stock';
  if (r.stocknet != null && qty > Number(r.stocknet)) return `Only ${Number(r.stocknet)} in stock`;
  if (!(sellingPrice(r).price > 0)) return 'No price set';
  return '';
}

module.exports = { sellingPrice, unavailableReason };
