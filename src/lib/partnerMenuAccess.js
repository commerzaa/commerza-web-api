'use strict';
/**
 * Server-side half of Partner Menu Access: a partner API call for a menu admin switched off for the shop's type is
 * refused with 403, so hiding a menu in the panel is not just cosmetic. Runs after auth (needs req.user.pmid).
 *
 * Rules are per API area, not per page, because pages share data (the dashboard reads orders and staff, the orders
 * page reads delivery boys, coupons read products):
 *   read  = GET is allowed when ANY of these menus is on
 *   write = POST / PUT / PATCH / DELETE is allowed when ANY of these menus is on
 * Routes not listed (login, profile, KYC, my-packages, stats, status / badge polling, ...) are never blocked.
 *
 * Menus of another type's package (e.g. Prime menus for a Seller shop) are left to that package's own checks, the
 * same way the panel shows them once that package is bought.
 */
const db = require('../db');
const { PARTNER_MENU_GROUPS, featureOfType, resolveMenuKeys } = require('./partnerMenus');

const DB = 'shopping';
const PRODUCT_MENUS = ['products.add', 'products.list', 'products.history', 'products.stock', 'products.affiliate'];

/** Longest matching prefix wins; `skip` lists paths under the prefix that stay open. */
const RULES = [
  { prefix: '/api/partner/products', read: [...PRODUCT_MENUS, 'payments.coupons'], write: PRODUCT_MENUS },
  // File Upload Product: read a PDF / Excel / CSV price list and save its rows as products.
  { prefix: '/api/partner/products/file-upload', read: ['products.file_upload'], write: ['products.file_upload'] },
  { prefix: '/api/partner/offer-products', read: ['products.offers', 'products.affiliate'], write: ['products.offers', 'products.affiliate'] },
  {
    prefix: '/api/partner/orders', read: ['orders.list'], write: ['orders.list'],
    // Sidebar badge and live updates run on every page; they only carry a count / a refresh nudge.
    skip: ['/api/partner/orders/pending-count', '/api/partner/orders/stream'],
  },
  { prefix: '/api/partner/delivery-settings', read: ['orders.delivery'], write: ['orders.delivery'] },
  { prefix: '/api/partner/coupons', read: ['payments.coupons'], write: ['payments.coupons'] },
  { prefix: '/api/partner/wallet', read: ['payments.wallet'], write: ['payments.wallet'] },
  { prefix: '/api/partner/withdrawals', read: ['payments.wallet'], write: ['payments.wallet'] },
  { prefix: '/api/partner/referrals', read: ['team.referrals'], write: ['team.referrals'] },
  // The orders page lists delivery boys to assign them.
  { prefix: '/api/partner/users', read: ['team.users', 'orders.list'], write: ['team.users'] },
  { prefix: '/api/partner/prime', read: ['prime.meetings', 'prime.attend'], write: ['prime.meetings', 'prime.attend'], skip: ['/api/partner/prime/status'] },
  {
    prefix: '/api/partner/cashback',
    read: ['cashback.config', 'cashback.cp_request', 'cashback.cp_request_list', 'cashback.transfer', 'cashback.statement', 'cashback.qr', 'cashback.qr_requests'],
    write: ['cashback.config', 'cashback.cp_request', 'cashback.transfer', 'cashback.qr', 'cashback.qr_requests'],
  },
  // Share CP Points page; the Product List also reads the seller's share code from it for its Copy link button.
  { prefix: '/api/partner/share-points', read: ['cashback.share_points', 'products.list'], write: [] },
  // Bulk requests: any seller sends them (Add Product section 3, Bulk Requests); the approved list is for Bulk Sellers.
  { prefix: '/api/partner/bulk', read: ['products.add', 'products.bulk'], write: ['products.add', 'products.bulk'] },
  // Bulk Product List: Bulk Sellers see everyone's approved list; a seller sees its own approved bulk products.
  { prefix: '/api/partner/bulk/catalogue', read: ['bulk.products', 'products.bulk'], write: ['bulk.products', 'products.bulk'] },
  // Bulk Orders: orders a Bulk Seller takes (from the Bulk Product List or straight from any shop) and cash collected.
  { prefix: '/api/partner/bulk-orders', read: ['bulk.orders'], write: ['bulk.orders'] },
  // Bulk Commission: what the shop itself earned from completed bulk orders.
  { prefix: '/api/partner/bulk-commissions', read: ['bulk.commission'], write: [] },
  // Area Network: orders and commission of the Bulk Marketers inside this marketer's State / Zone / District / Taluk / Pincode.
  { prefix: '/api/partner/bulk-area', read: ['bulk.area'], write: [] },
  // Orders placed for the shop's own bulk products (the listing seller's view).
  { prefix: '/api/partner/bulk-orders/received', read: ['products.bulk_orders'], write: ['products.bulk_orders'] },
  { prefix: '/api/partner/franchise-session', read: ['franchise.panel'], write: ['franchise.panel'] },
].sort((a, b) => b.prefix.length - a.prefix.length);

const GROUP_OF = new Map(PARTNER_MENU_GROUPS.flatMap((g) => g.items.map((i) => [i.key, g])));

function ruleFor(path) {
  const rule = RULES.find((r) => path === r.prefix || path.startsWith(`${r.prefix}/`));
  if (!rule || (rule.skip || []).some((s) => path === s || path.startsWith(`${s}/`))) return null;
  return rule;
}

// Shop type + its menus per partner, cached briefly: admin changes reach the API within CACHE_MS.
const CACHE_MS = 30 * 1000;
const cache = new Map();

async function shopMenus(pmid) {
  const hit = cache.get(pmid);
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.value;
  const reg = await db.queryOne(
    DB,
    `SELECT COALESCE(t.name, b.business_type) AS name, COALESCE(t.area, 'partner') AS area, t.menu_keys
     FROM dbo.commerza_partner_business_type b
     LEFT JOIN dbo.commerza_package_types t
       ON t.id = b.business_type_id OR (b.business_type_id IS NULL AND lower(t.name) = lower(b.business_type))
     WHERE b.pmid = @pmid`,
    { pmid }
  );
  // No recorded type: the panel shows everything, so the API allows everything.
  const value = reg ? { menus: new Set(resolveMenuKeys(reg)), feature: featureOfType(reg) } : null;
  if (cache.size > 5000) cache.clear();
  cache.set(pmid, { at: Date.now(), value });
  return value;
}

/** A menu is open for the shop if admin enabled it, or it belongs to another type's package (checked elsewhere). */
function menuOpen(shop, key) {
  if (shop.menus.has(key)) return true;
  const feature = GROUP_OF.get(key)?.feature;
  const own = shop.feature === 'bulk' ? ['bulk', 'shop'] : [shop.feature];
  return Boolean(feature && !own.includes(feature));
}

async function partnerMenuAccess(req, res, next) {
  try {
    const path = String(req.originalUrl || req.url).split('?')[0].replace(/\/+$/, '');
    const rule = ruleFor(path);
    const pmid = Number(req.user?.pmid);
    if (!rule || !pmid) return next();
    const shop = await shopMenus(pmid);
    if (!shop) return next();
    const needed = req.method === 'GET' || req.method === 'HEAD' ? rule.read : rule.write;
    if (needed.some((k) => menuOpen(shop, k))) return next();
    return res.status(403).json({ status: 'false', code: 'MENU_DISABLED', message: 'This section is not available for your shop type.' });
  } catch (err) {
    return next(err);
  }
}

/** Drop cached menus (all partners), e.g. right after admin saves Partner Menu Access. */
function clearPartnerMenuCache() { cache.clear(); }

module.exports = { partnerMenuAccess, clearPartnerMenuCache, ruleFor };
