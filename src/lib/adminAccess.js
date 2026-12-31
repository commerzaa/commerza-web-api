'use strict';
/**
 * Who may call which backoffice route (src/modules/adminApi.js).
 * super_admin may call everything. Every other role may call only the routes listed here, so a new route is
 * super_admin-only until it is added. Keys are "METHOD <route path exactly as declared>".
 */
const db = require('../db');

const DB = 'shopping';
const ADMIN_ROLES = ['super_admin', 'moderator', 'finance', 'support'];
const STAFF = ['moderator', 'finance', 'support'];

const ROUTE_ROLES = {
  // Everyone: own session, dashboard, order list
  'POST /api/admin/logout': STAFF,
  'GET /api/admin/stats': STAFF,
  'GET /api/admin/orders': STAFF,
  // Same staff as the order list: its filter dropdowns and each order's GST invoice.
  'GET /api/admin/orders/filter-options': STAFF,
  'GET /api/admin/orders/:id/invoice': STAFF,
  // ZzOON company tax invoices (finance; super_admin can call every route)
  'GET /api/admin/company-invoices/meta': ['finance'],
  'GET /api/admin/company-invoices/customers': ['finance'],
  'GET /api/admin/company-invoices': ['finance'],
  'POST /api/admin/company-invoices/preview': ['finance'],
  'POST /api/admin/company-invoices': ['finance'],
  'GET /api/admin/company-invoices/:id': ['finance'],
  'POST /api/admin/company-invoices/:id/cancel': ['finance'],

  // Bell in the top bar: products, bulk requests and stock (the staff who can open those pages)
  'GET /api/admin/notifications': ['moderator', 'support'],
  'POST /api/admin/notifications/read': ['moderator', 'support'],

  // Moderator: review shops and products, read the catalog
  'GET /api/admin/shops': ['moderator', 'support'],
  'GET /api/admin/shop-classifications': ['moderator', 'support'],
  'PATCH /api/admin/shops/:pmid/verify': ['moderator'],
  'GET /api/admin/products': ['moderator', 'support'],
  'PATCH /api/admin/products/:sprid/review': ['moderator'],
  // Price / offer changes of live products (same reviewers as products)
  'GET /api/admin/product-price-requests': ['moderator', 'support'],
  'POST /api/admin/product-price-requests/:id/approve': ['moderator'],
  'POST /api/admin/product-price-requests/:id/reject': ['moderator'],
  'PATCH /api/admin/products/:sprid/toggle-active': ['moderator'],
  // Product File Uploads: files sellers imported through File Upload Product (read only)
  'GET /api/admin/product-file-uploads': ['moderator', 'support'],
  'GET /api/admin/product-file-uploads/:id/products': ['moderator', 'support'],
  // Brands: review brands created by sellers' file uploads (inactive until approved)
  'GET /api/admin/brands': ['moderator', 'support'],
  'POST /api/admin/brands/:id/approve': ['moderator'],
  'POST /api/admin/brands/:id/hide': ['moderator'],
  'GET /api/admin/categories': ['moderator'],
  'GET /api/admin/categories/:catid/catalog-rules': ['moderator'],
  'GET /api/admin/units': ['moderator'],
  'GET /api/admin/bulk-listings': ['moderator', 'support'],
  'GET /api/admin/bulk-listings/:id/marketers': ['moderator', 'support'],
  'POST /api/admin/bulk-listings/:id/approve': ['moderator'],
  'POST /api/admin/bulk-listings/:id/reject': ['moderator'],
  'PATCH /api/admin/bulk-listings/:id/commission': ['moderator'],
  'GET /api/admin/bulk-products': ['moderator', 'support'],
  // Bulk Seller registrations are Bulk Sellers package requests (same roles as member-package-requests)
  'GET /api/admin/bulk-sellers': ['finance', 'moderator', 'support'],
  'POST /api/admin/bulk-sellers/:id/approve': ['finance'],
  'POST /api/admin/bulk-sellers/:id/reject': ['finance'],
  // Bulk Orders the seller chose to manage through ZzOON (read only)
  'GET /api/admin/bulk-orders': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-commissions': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-area': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-area/marketers': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-settlements': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-settlements/attention': ['finance', 'moderator', 'support'],
  'GET /api/admin/bulk-settlements/:id/commission': ['finance', 'moderator', 'support'],
  'POST /api/admin/bulk-settlements/:id': ['finance'],
  'GET /api/admin/sizes': ['moderator'],

  // Finance: packages (read), subscription and top-up payments
  'GET /api/admin/packages': ['finance'],
  'GET /api/admin/gst': ['finance'],
  'GET /api/admin/package-types': ['finance'],
  'GET /api/admin/partner-menus': ['finance'],
  'GET /api/admin/franchise-packages': ['finance'],
  'GET /api/admin/prime-packages': ['finance'],
  'GET /api/admin/subscriptions': ['finance'],
  'GET /api/admin/offer-purchases': ['finance'],
  // Package coupons: finance reads them; creating and editing stays with super_admin (src/modules/coupons.js)
  'GET /api/admin/package-coupons': ['finance'],
  'GET /api/admin/package-coupon-usages': ['finance'],
  'GET /api/admin/renewals': ['finance'],
  'PATCH /api/admin/subscriptions/:id/review': ['finance'],
  'GET /api/admin/member-package-requests': ['finance'],
  'POST /api/admin/member-package-requests/:id/approve': ['finance'],
  'POST /api/admin/member-package-requests/:id/reject': ['finance'],
  'GET /api/admin/member-package-requests/:id/level-options': ['finance'],
  'PUT /api/admin/member-package-requests/:id/extra-levels': ['finance'],
  'GET /api/admin/bulk-marketers': ['finance'],
  'GET /api/admin/topups': ['finance'],
  'PATCH /api/admin/topups/:id/review': ['finance'],

  // Backoffice pages: any staff role reaches the route, then boAccess (adminBackoffice.js) checks the page
  'GET /api/admin/bo-summary': STAFF,
  'GET /api/admin/bo/:page': STAFF,
  'GET /api/admin/bo/:page/:id': STAFF,
  'POST /api/admin/bo/:page': STAFF,
  'POST /api/admin/bo/:page/bulk': STAFF,
  'PUT /api/admin/bo/:page/:id': STAFF,
  'POST /api/admin/bo/:page/:id/action/:name': STAFF,
  'POST /api/admin/bo/:page/:id/reply': STAFF,

  // Franchise meetings and Prime Seller attendance (src/modules/prime-meetings.js)
  'GET /api/admin/meeting-types': ['moderator', 'support'],
  'GET /api/admin/franchise-meetings': ['moderator', 'support'],
  'GET /api/admin/meeting-attendance': ['moderator', 'support'],

  // Finance: record a refund that was paid out
  'PATCH /api/admin/orders/:id/refund': ['finance'],

  // Cashback & QR C-Point Reporting and Top-Up Management
  'GET /api/admin/cashback/cp-requests': ['finance', 'moderator', 'support'],
  'POST /api/admin/cashback/cp-requests/:id/review': ['finance'],
  'GET /api/admin/cashback/report': ['finance', 'moderator', 'support'],
  'GET /api/admin/cashback/report/:id': ['finance', 'moderator', 'support'],
  'GET /api/admin/cashback/partner-wallets': ['finance', 'moderator'],

  // Support: order status and disputes
  'PATCH /api/admin/orders/:id/status': ['support'],
  'GET /api/admin/disputes': ['moderator', 'support'],
  'POST /api/admin/disputes': ['support'],
  'PATCH /api/admin/disputes/:id': ['support'],

  // Service & Professionals (src/modules/services-professionals-admin.js)
  'POST /api/admin/service-professional-media/upload': ['moderator'],
  'GET /api/admin/service-categories': ['moderator', 'support'],
  'GET /api/admin/service-categories/:id': ['moderator', 'support'],
  'POST /api/admin/service-categories': ['moderator'],
  'PUT /api/admin/service-categories/:id': ['moderator'],
  'PATCH /api/admin/service-categories/:id/status': ['moderator'],
  'DELETE /api/admin/service-categories/:id': ['moderator'],
  'GET /api/admin/professional-categories': ['moderator', 'support'],
  'GET /api/admin/professional-categories/:id': ['moderator', 'support'],
  'POST /api/admin/professional-categories': ['moderator'],
  'PUT /api/admin/professional-categories/:id': ['moderator'],
  'PATCH /api/admin/professional-categories/:id/status': ['moderator'],
  'DELETE /api/admin/professional-categories/:id': ['moderator'],
  'GET /api/admin/professional-persons': ['moderator', 'support'],
  'GET /api/admin/professional-persons/:key': ['moderator', 'support'],
  'PATCH /api/admin/professional-persons/:key/category': ['moderator'],
  'GET /api/admin/bookings': ['moderator', 'support'],
  'GET /api/admin/bookings/:id': ['moderator', 'support'],
  'PATCH /api/admin/bookings/:id/status': ['moderator', 'support'],
  'PATCH /api/admin/bookings/:id/assign': ['moderator', 'support'],
};

const anyParam = (path) => path.replace(/:[a-z]+/gi, ':x');
/** True when the role may call the route; parameter names in the path do not matter. */
function roleMayCall(role, method, path) {
  if (role === 'super_admin') return true;
  const key = `${method} ${anyParam(path)}`;
  return Object.entries(ROUTE_ROLES).some(([k, roles]) => anyParam(k) === key && roles.includes(role));
}

const normEmail = (v) => String(v || '').trim().toLowerCase();

/** Current role of the account behind a token/session payload, or null when it may no longer sign in. */
async function currentAdminRole(payload, runner) {
  if (!payload || payload.userType !== 'admin' || !Number.isInteger(payload.staffId)) return null;
  const email = normEmail(payload.userName);
  if (payload.staffId === 0) { // the ADMIN_EMAIL / ADMIN_PASSWORD account
    const adminEmail = normEmail(process.env.ADMIN_EMAIL);
    return adminEmail && process.env.ADMIN_PASSWORD && email === adminEmail ? 'super_admin' : null;
  }
  const sql = 'SELECT role FROM commerza_admin_users WHERE id = @id AND lower(email) = @email AND is_active = true LIMIT 1';
  const params = { id: payload.staffId, email };
  const row = runner ? await runner.queryOne(sql, params) : await db.queryOne(DB, sql, params);
  return row && ADMIN_ROLES.includes(row.role) ? row.role : null;
}

/** Runs after `auth`. Uses the role stored now, not the one in the token, so changes apply at once. */
async function adminAccess(req, res, next) {
  try {
    const role = req.user && req.user.sid ? await currentAdminRole(req.user) : null;
    if (!role) {
      return res.status(401).json({ status: 'false', message: 'Your session is no longer valid. Please sign in again.', code: 'SESSION_ENDED' });
    }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const allowed = role === 'super_admin' || (ROUTE_ROLES[`${method} ${req.route.path}`] || []).includes(role);
    if (!allowed) {
      return res.status(403).json({ status: 'false', message: 'You do not have permission to do this', code: 'ROLE_FORBIDDEN' });
    }
    req.user.role = role;
    return next();
  } catch (e) {
    return next(e);
  }
}

module.exports = { ADMIN_ROLES, ROUTE_ROLES, roleMayCall, currentAdminRole, adminAccess };
