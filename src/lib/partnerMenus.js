'use strict';
/**
 * Partner panel menus, per shop type (commerza_package_types).
 *
 * The catalogue below is the single list of partner-panel menus. Admin picks which of them each shop type sees
 * (Package Plans → Partner Menu Access); the partner panel builds its sidebar and route guards from the result.
 *
 * Storage: commerza_package_types.menu_keys JSONB
 *   NULL                       → the type uses its defaults (defaultMenuKeys), so it follows catalogue changes.
 *   { enabled: [], seen: [] }  → admin's choice. `seen` is the catalogue at save time: a menu added to the catalogue
 *                                later is not in `seen`, so the type gets that menu's default until admin decides.
 * Required menus are always on.
 */

/** feature: which package unlocks the group ('shop' | 'prime' | 'bulk' | 'franchise'); none = every shop type. */
const PARTNER_MENU_GROUPS = [
  {
    key: 'general', label: 'General', items: [
      { key: 'dashboard', label: 'Dashboard', required: true },
      { key: 'my_packages', label: 'My Packages', required: true },
    ],
  },
  {
    key: 'products', label: 'Product Management', feature: 'shop', items: [
      { key: 'products.add', label: 'Add Product' },
      { key: 'products.file_upload', label: 'File Upload Product' },
      { key: 'products.list', label: 'Product List' },
      { key: 'products.history', label: 'Product Upload History' },
      { key: 'products.stock', label: 'Stock Management' },
      { key: 'products.affiliate', label: 'Affiliate Products' },
      { key: 'products.offers', label: 'Offer Products' },
      { key: 'products.bulk', label: 'Bulk Requests' },
      { key: 'products.bulk_orders', label: 'Bulk Orders Received' },
    ],
  },
  {
    key: 'orders', label: 'Orders', feature: 'shop', items: [
      { key: 'orders.list', label: 'Local & Shiprocket Orders' },
      { key: 'orders.delivery', label: 'Area & Delivery Settings' },
    ],
  },
  {
    key: 'cashback', label: 'Cashback Management', feature: 'seller', items: [
      { key: 'cashback.config', label: 'Configuration Setting' },
      { key: 'cashback.cp_request', label: 'C Point Request' },
      { key: 'cashback.cp_request_list', label: 'C Point Request List' },
      { key: 'cashback.transfer', label: 'Transfer Cashback' },
      { key: 'cashback.statement', label: 'C Point Statement' },
      { key: 'cashback.share_points', label: 'Share CP Points' },
      { key: 'cashback.qr', label: 'Generate QR' },
      { key: 'cashback.qr_requests', label: 'QR C Point Request' },
    ],
  },
  {
    key: 'services', label: 'Profession & Services', feature: 'service', items: [
      { key: 'services.setup', label: 'Profession / Service Setup', required: true },
      { key: 'services.bookings', label: 'My Bookings' },
    ],
  },
  {
    key: 'payments', label: 'Payments', items: [
      { key: 'payments.wallet', label: 'Wallet & Payouts' },
      { key: 'payments.coupons', label: 'Coupons & Offers' },
    ],
  },
  {
    key: 'team', label: 'Shop & Team', items: [
      { key: 'team.referrals', label: 'Referrals' },
      { key: 'team.users', label: 'Staff & Delivery Boys' },
      { key: 'team.profile', label: 'Shop Profile & KYC', required: true },
      { key: 'team.member_portal', label: 'Member Portal link' },
    ],
  },
  {
    key: 'prime', label: 'Prime Seller', feature: 'prime', items: [
      { key: 'prime.meetings', label: 'Meetings' },
      { key: 'prime.attend', label: 'Attend Meeting' },
    ],
  },
  {
    key: 'bulk', label: 'Bulk Sellers', feature: 'bulk', items: [
      { key: 'bulk.home', label: 'Bulk Seller Home' },
      { key: 'bulk.products', label: 'Bulk Product List' },
      { key: 'bulk.orders', label: 'Bulk Orders & Payments' },
    ],
  },
  {
    key: 'franchise', label: 'Town Franchise', feature: 'franchise', items: [
      { key: 'franchise.panel', label: 'Town Franchise Panel' },
    ],
  },
];

const ALL_ITEMS = PARTNER_MENU_GROUPS.flatMap((g) => g.items.map((i) => ({ ...i, group: g })));
const ALL_KEYS = ALL_ITEMS.map((i) => i.key);
const REQUIRED_KEYS = ALL_ITEMS.filter((i) => i.required).map((i) => i.key);

/** Same mapping the partner panel uses (MyPackagesPage featureOfType). */
function featureOfType(type) {
  if (type.area === 'prime_seller') return 'prime';
  if (type.area === 'town_franchise') return 'franchise';
  const low = String(type.name || '').trim().toLowerCase();
  if (low.startsWith('bulk')) return 'bulk';
  if (low === 'professional' || low === 'service' || low === 'services') return 'service';
  return 'shop';
}

/**
 * Defaults = shared groups + the type's own feature groups. Every type except Professional / Service has a
 * "Maximum products" limit on its packages, so it also gets the shop menus (Product Management, Orders); they show
 * Locked until a package of that type is approved and active.
 */
function defaultMenuKeys(type) {
  const feature = featureOfType(type);
  const own = feature === 'service' ? ['service'] : feature === 'shop' ? ['shop'] : [feature, 'shop'];
  const isSeller = String(type.name || '').trim().toLowerCase() === 'seller' || String(type.area || '').trim().toLowerCase() === 'seller';
  if (isSeller || feature === 'service') own.push('seller');
  return ALL_ITEMS.filter((i) => !i.group.feature || own.includes(i.group.feature)).map((i) => i.key);
}

function parseStored(value) {
  if (!value) return null;
  const v = typeof value === 'string' ? (() => { try { return JSON.parse(value); } catch { return null; } })() : value;
  if (!v || !Array.isArray(v.enabled)) return null;
  return { enabled: v.enabled.map(String), seen: Array.isArray(v.seen) ? v.seen.map(String) : ALL_KEYS };
}

/** Menu keys a shop of this type sees, in catalogue order. `type` is a commerza_package_types row. */
function resolveMenuKeys(type) {
  const defaults = defaultMenuKeys(type);
  const stored = parseStored(type.menu_keys);
  if (!stored) return defaults;
  const on = new Set(stored.enabled);
  const seen = new Set(stored.seen);
  return ALL_KEYS.filter((k) => REQUIRED_KEYS.includes(k) || on.has(k) || (!seen.has(k) && defaults.includes(k)));
}

/**
 * Validates admin input. Returns { value } to store (null = back to defaults) or { error }.
 * Saving exactly the defaults stores NULL, so the type keeps following future catalogue defaults.
 */
function menuKeysForStorage(type, input) {
  if (input === null) return { value: null };
  if (!Array.isArray(input)) return { error: 'menuKeys must be a list of menu keys, or null to use the defaults' };
  const unknown = input.filter((k) => !ALL_KEYS.includes(String(k)));
  if (unknown.length) return { error: `Unknown menu: ${unknown.join(', ')}` };
  const enabled = ALL_KEYS.filter((k) => REQUIRED_KEYS.includes(k) || input.map(String).includes(k));
  const defaults = defaultMenuKeys(type);
  const same = enabled.length === defaults.length && enabled.every((k) => defaults.includes(k));
  return { value: same ? null : { enabled, seen: ALL_KEYS } };
}

/** Catalogue for the admin screen (labels and grouping live here, not in each client). */
function menuCatalogue() {
  return PARTNER_MENU_GROUPS.map((g) => ({
    key: g.key,
    label: g.label,
    feature: g.feature || null,
    items: g.items.map((i) => ({ key: i.key, label: i.label, required: Boolean(i.required) })),
  }));
}

module.exports = {
  PARTNER_MENU_GROUPS, ALL_KEYS, REQUIRED_KEYS,
  featureOfType, defaultMenuKeys, resolveMenuKeys, menuKeysForStorage, menuCatalogue,
};
