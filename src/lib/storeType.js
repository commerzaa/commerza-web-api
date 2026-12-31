'use strict';
/**
 * Store type of a shop (Shop Profile -> Store Type), kept in portal_master.storetypeid:
 *   0 not selected, 1 Online Store: every product is on the website.
 *   2 Offline Store: products can be added, but the shop and its products are not on the website.
 *   3 Online & Offline Store: the seller chooses for each product; only the online ones are on the website.
 * The choice for a product is commerza_product_meta.sell_online (the same on all its variants). It only counts for type 3.
 */
const STORE_TYPE = { NONE: 0, ONLINE: 1, OFFLINE: 2, BOTH: 3 };
const STORE_TYPE_NAMES = { 0: '', 1: 'Online Store', 2: 'Offline Store', 3: 'Online & Offline Store' };

/** SQL: the shop may be shown on the website. pm = alias of portal_master (may be a LEFT JOIN). */
const shopOnWebsiteSql = (pm = 'pm') => `COALESCE(${pm}.storetypeid, 0) <> ${STORE_TYPE.OFFLINE}`;

/** SQL: the variant may be shown and sold on the website. sp = ims_subproduct, pm = portal_master. */
const productOnWebsiteSql = (sp = 'sp', pm = 'pm') => `(${shopOnWebsiteSql(pm)} AND (COALESCE(${pm}.storetypeid, 0) <> ${STORE_TYPE.BOTH}
       OR NOT EXISTS (SELECT 1 FROM dbo.commerza_product_meta wm WHERE wm.sprid = ${sp}.sprid AND wm.sell_online = false)))`;

/** Y / Yes / Online -> true, N / No / Offline -> false, anything else -> null (not chosen). */
function parseSellOnline(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (['y', 'yes', 'online', 'true', '1'].includes(v)) return true;
  if (['n', 'no', 'offline', 'false', '0'].includes(v)) return false;
  return null;
}

/** sell_online of a new product: { online }, or { error } when an Online & Offline shop did not choose. */
function sellOnlineOfNew(storeType, value) {
  if (storeType === STORE_TYPE.OFFLINE) return { online: false };
  if (storeType !== STORE_TYPE.BOTH) return { online: true };
  const online = parseSellOnline(value);
  return online === null ? { error: 'Choose Online or Offline for this product' } : { online };
}

module.exports = { STORE_TYPE, STORE_TYPE_NAMES, shopOnWebsiteSql, productOnWebsiteSql, parseSellOnline, sellOnlineOfNew };
