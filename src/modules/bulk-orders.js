'use strict';
/**
 * Bulk Orders: a Bulk Seller takes orders from their customers and tracks the cash collected.
 *
 *   source 'listing' - a product from the Bulk Product List (another seller's approved bulk listing); the bulk price
 *                      and unit come from the listing and the quantity must reach its minimum order.
 *   source 'direct'  - a new product not listed in ZzOON; the Bulk Seller types the product, unit and price
 *                      (where it is bought from is optional).
 *
 * Commission (new products only): the Bulk Seller states ZzOON's commission as a percent of the order total or a
 * fixed amount; commissionAmount is what it comes to. ZzOON bulk products carry the listing's own commission and split
 * (listing_commission, listing_split; not shown to the Bulk Seller). Once fully paid, the Bulk Seller sends all the cash to
 * admin, who pays the product's shop and sets the commission: see lib/bulkCommission.js ("Settlement").
 *
 * The customer is the shop the Bulk Seller visits and takes the order from (customer_* columns: shop name, contact
 * person, mobile, address). customer_pmid is set when it is a shop registered on ZzOON (picked from
 * GET /api/partner/bulk-orders/shops); its name, mobile and address then come from that shop's profile. Otherwise the
 * Bulk Seller types the shop.
 *
 * Pending payment: dueDate is when the balance should be paid; required while a balance is left (not paid / part paid).
 * pendingDays = days since the order while a balance is left; overdueDays = days past dueDate while a balance is left.
 *   managed_by_commerza - always true for new and edited orders: every bulk order is managed through ZzOON and
 *                      admin sees it (Admin → Bulk Sellers → Bulk Orders).
 *
 * Payments: an order is paid in one go or in parts (e.g. ₹10,000 order, ₹5,000 now, rest later). Every payment is a
 * row with its amount, mode and the date and time it was paid; paid / balance / payment status are derived from them.
 *
 * Partner (partner token, menu bulk.orders)
 *   GET    /api/partner/bulk-orders                 ?search=&payment=unpaid|partial|paid|pending|overdue&status=&page=&limit=
 *                                                    -> orders, summary { orders, value, collected, pending, pendingOrders,
 *                                                       overdueOrders, oldestPendingDays, commission }
 *   GET    /api/partner/bulk-orders/shops           ?search=  shops registered on ZzOON to take an order from
 *   GET    /api/partner/bulk-orders/:id             order + payments
 *   POST   /api/partner/bulk-orders                 { source, listingId? | supplier*, productName, unitCode, pricePerUnit,
 *                                                    qty, commissionType?, commissionValue?, customer*, dueDate (required while a balance is left), notes, payment?: { amount, mode,
 *                                                    reference, note, paidAt } }
 *                                                    Many products at once: items: [{ source, listingId?, qty, product fields }] (max 30) with the
 *                                                    shop, due date, notes and one payment for all. Each product becomes its own order (its own
 *                                                    seller, commission and settlement), linked by groupNo = the first order's number; the payment
 *                                                    fills the orders one after the other. -> order (the first), orders
 *   PUT    /api/partner/bulk-orders/:id             same body without payment or items
 *   PATCH  /api/partner/bulk-orders/:id/status      { status: open|delivered|cancelled }
 *   PATCH  /api/partner/bulk-orders/:id/due-date    { dueDate: 'YYYY-MM-DD' | '' }  when the pending balance should be paid
 *   POST   /api/partner/bulk-orders/:id/payments    { amount, mode, reference?, note?, paidAt? }
 *   DELETE /api/partner/bulk-orders/:id/payments/:paymentId
 *   POST   /api/partner/bulk-orders/:id/cash-sent   { mode, reference? }  all the cash of a fully paid ZzOON product order
 *                                                    was sent to admin; locks the order
 *   DELETE /api/partner/bulk-orders/:id/cash-sent    not sent after all (until admin confirms it)
 *
 * Listing seller (partner token, menu products.bulk_orders)
 *   GET    /api/partner/bulk-orders/received        orders placed for this shop's bulk products, same filters
 *
 * Admin (backoffice token)
 *   GET    /api/admin/bulk-orders                   all bulk orders,
 *                                                    ?search=&payment=&status=&page=&limit=
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { ensureBulkSchema, hasActiveBulkPackage, bulkItems, posId, text } = require('../lib/bulkListings');
const { bulkViewer } = require('../lib/bulkDeliveryArea');
const { COMMISSION_SCHEMA_SQL, lockSettlement } = require('../lib/bulkCommission');

const router = express.Router();
const DB = 'shopping';
const partnerGuard = [auth, requireType('merchant'), partnerMenuAccess];
const adminGuard = [auth, requireType('admin'), adminAccess];

const ORDER_STATUSES = ['open', 'delivered', 'cancelled'];
const PAY_MODES = ['cash', 'upi', 'bank', 'cheque', 'other'];
const MAX_ITEMS = 30;
const PAY_STATUSES = ['unpaid', 'partial', 'paid'];
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const bad = (res, message) => res.status(400).json({ status: 'false', message });
const notFound = (res) => res.status(404).json({ status: 'false', message: 'Bulk order not found' });

let ready = null;
function ensureOrderSchema() {
  if (!ready) {
    ready = ensureBulkSchema().then(() => db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_bulk_orders (
        id SERIAL PRIMARY KEY,
        order_no VARCHAR(30) NOT NULL DEFAULT '',
        pmid BIGINT NOT NULL,                               -- the Bulk Seller who took the order
        source VARCHAR(10) NOT NULL,                        -- listing | direct
        listing_id INT,                                     -- commerza_bulk_listings.id (source listing)
        supplier_pmid BIGINT,                               -- the listing's seller (source listing)
        supplier_name VARCHAR(200) NOT NULL DEFAULT '',     -- the shop the goods come from
        supplier_mobile VARCHAR(20) NOT NULL DEFAULT '',
        supplier_location VARCHAR(200) NOT NULL DEFAULT '',
        product_name VARCHAR(200) NOT NULL,
        category VARCHAR(120) NOT NULL DEFAULT '',
        unit_code VARCHAR(20) NOT NULL,
        qty NUMERIC(14,3) NOT NULL,
        price_per_unit NUMERIC(12,2) NOT NULL,
        total_amount NUMERIC(14,2) NOT NULL,
        customer_name VARCHAR(200) NOT NULL,
        customer_mobile VARCHAR(20) NOT NULL DEFAULT '',
        customer_address VARCHAR(500) NOT NULL DEFAULT '',
        notes VARCHAR(1000) NOT NULL DEFAULT '',
        managed_by_commerza BOOLEAN NOT NULL DEFAULT false,
        status VARCHAR(20) NOT NULL DEFAULT 'open',         -- open | delivered | cancelled
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_cbo_pmid ON dbo.commerza_bulk_orders (pmid, id DESC);
      CREATE INDEX IF NOT EXISTS ix_cbo_managed ON dbo.commerza_bulk_orders (managed_by_commerza, id DESC);

      CREATE TABLE IF NOT EXISTS dbo.commerza_bulk_order_payments (
        id SERIAL PRIMARY KEY,
        order_id INT NOT NULL REFERENCES dbo.commerza_bulk_orders(id) ON DELETE CASCADE,
        amount NUMERIC(14,2) NOT NULL,
        mode VARCHAR(20) NOT NULL DEFAULT 'cash',           -- cash | upi | bank | cheque | other
        reference VARCHAR(100) NOT NULL DEFAULT '',
        note VARCHAR(300) NOT NULL DEFAULT '',
        paid_at TIMESTAMP NOT NULL DEFAULT NOW(),           -- when the customer paid
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_cbop_order ON dbo.commerza_bulk_order_payments (order_id, paid_at);

      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS customer_contact VARCHAR(200) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS due_date DATE;
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS group_no VARCHAR(30) NOT NULL DEFAULT '';   -- orders taken together: order_no of the first
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS customer_pmid BIGINT;                 -- registered shop, if picked
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS commission_type VARCHAR(10) NOT NULL DEFAULT '';   -- percent | amount | ''
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS commission_value NUMERIC(12,2) NOT NULL DEFAULT 0;
      ALTER TABLE dbo.commerza_bulk_orders ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(14,2) NOT NULL DEFAULT 0;
${COMMISSION_SCHEMA_SQL}
    `)).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** Orders with paid total and last payment time (alias o). */
const ORDER_SQL = `
  SELECT o.*, to_char(o.due_date, 'YYYY-MM-DD') AS due_on, COALESCE(p.paid, 0) AS paid, p.last_paid_at, p.payment_count, spm.companyname AS supplier_now, spm.mobileno AS supplier_mobile_now, cpm.companyname AS customer_now, cpm.mobileno AS customer_mobile_now
  FROM dbo.commerza_bulk_orders o
  LEFT JOIN LATERAL (
    SELECT SUM(amount) AS paid, MAX(paid_at) AS last_paid_at, COUNT(*)::int AS payment_count
    FROM dbo.commerza_bulk_order_payments WHERE order_id = o.id
  ) p ON true
  LEFT JOIN portal_master spm ON spm.pmid = o.supplier_pmid
  LEFT JOIN portal_master cpm ON cpm.pmid = o.customer_pmid`;

/** unpaid | partial | paid from the order total and what was collected. */
const PAY_STATUS_SQL = `CASE WHEN COALESCE(p.paid, 0) <= 0 THEN 'unpaid'
                             WHEN COALESCE(p.paid, 0) >= o.total_amount THEN 'paid' ELSE 'partial' END`;

/** Balance left, not paid by its due date (alias o, p). */
const OVERDUE_SQL = `(o.status <> 'cancelled' AND o.due_date < CURRENT_DATE AND COALESCE(p.paid, 0) < o.total_amount)`;

const DAY = 24 * 60 * 60 * 1000;
/** Local calendar date as a day number, so day counts do not depend on the time of day. */
const dayNo = (d) => Math.floor((d.getTime() - d.getTimezoneOffset() * 60 * 1000) / DAY);
const todayNo = () => dayNo(new Date());

function payStatus(total, paid) {
  if (paid <= 0) return 'unpaid';
  return paid >= total ? 'paid' : 'partial';
}

function orderOut(r) {
  const total = Number(r.total_amount || 0);
  const paid = round2(r.paid);
  const balance = round2(Math.max(0, total - paid));
  const owing = balance > 0 && r.status !== 'cancelled';
  const dueDate = r.due_on || null;
  const dueNo = dueDate ? dayNo(new Date(`${dueDate}T00:00:00`)) : null;
  return {
    id: Number(r.id),
    orderNo: r.order_no,
    /** Number shared by products ordered together; '' for a single product. */
    groupNo: r.group_no || '',
    bulkSellerPmid: Number(r.pmid),
    source: r.source,
    listingId: r.listing_id == null ? null : Number(r.listing_id),
    // Registered shops show their current name and mobile (a shop renamed in Shop Profile shows the new name).
    supplier: {
      pmid: r.supplier_pmid == null ? null : Number(r.supplier_pmid),
      name: r.supplier_now || r.supplier_name || '',
      mobile: r.supplier_mobile_now || r.supplier_mobile || '',
      location: r.supplier_location || '',
    },
    productName: r.product_name,
    category: r.category || '',
    unitCode: r.unit_code,
    qty: Number(r.qty),
    pricePerUnit: Number(r.price_per_unit),
    totalAmount: total,
    paidAmount: paid,
    balance,
    paymentStatus: payStatus(total, paid),
    dueDate,
    pendingDays: owing && r.created_at ? Math.max(0, todayNo() - dayNo(new Date(r.created_at))) : null,
    overdueDays: owing && dueNo != null && todayNo() > dueNo ? todayNo() - dueNo : null,
    paymentCount: Number(r.payment_count || 0),
    lastPaidAt: r.last_paid_at || null,
    commission: { type: r.commission_type || '', value: Number(r.commission_value || 0), amount: Number(r.commission_amount || 0) },
    customer: {
      pmid: r.customer_pmid == null ? null : Number(r.customer_pmid),
      name: r.customer_now || r.customer_name,
      contact: r.customer_contact || '',
      mobile: r.customer_mobile_now || r.customer_mobile || '',
      address: r.customer_address || '',
    },
    notes: r.notes || '',
    managedByCommerza: Boolean(r.managed_by_commerza),
    status: r.status,
    /** Cash of a ZzOON product order sent to admin; once sent, the order is locked. */
    cash: { sentAt: r.cash_sent_at || null, receivedAt: r.cash_received_at || null, mode: r.cash_mode || '', reference: r.cash_reference || '' },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const paymentOut = (p) => ({
  id: Number(p.id),
  amount: Number(p.amount),
  mode: p.mode,
  reference: p.reference || '',
  note: p.note || '',
  paidAt: p.paid_at,
  createdAt: p.created_at,
});

/** 'YYYY-MM-DDTHH:mm' (local, from <input type=datetime-local>) or ISO; missing = now. Not in the future. */
function readPaidAt(v) {
  if (v == null || v === '') return { value: null };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { error: 'Enter a valid payment date and time' };
  if (d.getTime() > Date.now() + 5 * 60 * 1000) return { error: 'Payment date cannot be in the future' };
  return { value: d };
}

/** Validates a payment. `balance` = what is still due. */
function readPayment(b, balance) {
  const amount = round2(b?.amount);
  if (!(amount > 0)) return { error: 'Enter the amount paid' };
  if (amount > round2(balance) + 0.001) return { error: `Amount is more than the pending balance (₹${round2(balance).toLocaleString('en-IN')})` };
  const mode = text(b.mode, 20).toLowerCase() || 'cash';
  if (!PAY_MODES.includes(mode)) return { error: 'Choose how it was paid' };
  const paidAt = readPaidAt(b.paidAt);
  if (paidAt.error) return { error: paidAt.error };
  return { values: { amount, mode, reference: text(b.reference, 100), note: text(b.note, 300), paidAt: paidAt.value } };
}

/** Shops registered on ZzOON (alias pm), with their profile details. */
const SHOP_SQL = `
  SELECT pm.pmid, COALESCE(pm.companyname, '') AS name, COALESCE(pm.mobileno, '') AS mobile,
         COALESCE(pm.address, '') AS address, COALESCE(pm.areaname, '') AS area, COALESCE(pm.pincode::text, '') AS pincode,
         COALESCE(sd.city, '') AS city, COALESCE(sd.state, '') AS state, COALESCE(sd.shop_category, '') AS category
  FROM portal_master pm
  LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid
  WHERE pm.active = true AND COALESCE(pm.companyname, '') <> ''`;

const shopAddress = (r) => [r.address, r.area, r.city, r.state, r.pincode].map((x) => String(x || '').trim()).filter(Boolean)
  .filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i).join(', ');

const shopOut = (r) => ({
  pmid: Number(r.pmid), name: r.name, mobile: r.mobile, address: shopAddress(r), city: r.city, state: r.state, category: r.category,
});

/** Validates the order form. Returns { error } or { values }. */
/** 'YYYY-MM-DD' that is a real calendar day (JS Date would roll 2024-02-31 over to 2 Mar; Postgres rejects it). */
function isRealDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
// Column limits: qty NUMERIC(14,3), prices NUMERIC(12,2), totals NUMERIC(14,2).
const MAX_QTY = 1e9;
const MAX_PRICE = 1e9;
const MAX_TOTAL = 1e11;

/** Locks the order row for the rest of the transaction and returns it with what has been collected so far. */
async function lockOrder(t, id, pmid) {
  const row = await t.queryOne('SELECT id, status, total_amount, listing_id, qty, (cash_sent_at IS NOT NULL OR cash_received_at IS NOT NULL) AS cash_sent FROM dbo.commerza_bulk_orders WHERE id = @id AND pmid = @pmid FOR UPDATE', { id, pmid });
  if (!row) return null;
  const paid = Number(await t.scalar('SELECT COALESCE(SUM(amount), 0) AS paid FROM dbo.commerza_bulk_order_payments WHERE order_id = @id', { id }));
  return { ...row, paid };
}

const CASH_SENT = 'The cash of this order was sent to admin, so it cannot be changed';

async function readOrder(b, req, current = null) {
  b = b || {};
  const source = text(b.source, 10).toLowerCase();
  if (!['listing', 'direct'].includes(source)) return { error: 'Choose where the product comes from' };
  const qty = Number(b.qty);
  if (!(qty > 0)) return { error: 'Enter the quantity' };
  if (qty > MAX_QTY) return { error: 'The quantity is too large' };
  // A shop registered on ZzOON: name, mobile and address come from its profile.
  const customerPmid = posId(b.customerPmid);
  let shop = null;
  if (customerPmid && customerPmid === Number(req.user.pmid)) {
    return { error: 'The shop you take the order from cannot be your own shop' };
  }
  if (customerPmid) {
    shop = await db.queryOne(DB, `${SHOP_SQL} AND pm.pmid = @id`, { id: customerPmid });
    if (!shop) return { error: 'This shop is not registered on ZzOON any more. Choose another shop.' };
  }
  const customerName = shop ? text(shop.name, 200) : text(b.customerName, 200);
  if (!customerName) return { error: 'Choose or enter the shop' };
  const customerMobile = shop ? text(shop.mobile, 20) : text(b.customerMobile, 20);
  if (!shop && customerMobile && !/^[0-9+\-\s]{6,20}$/.test(customerMobile)) return { error: 'Enter a valid shop mobile number' };
  let dueDate = null;
  if (b.dueDate) {
    dueDate = String(b.dueDate).slice(0, 10);
    if (!isRealDate(dueDate)) return { error: 'Enter a valid payment due date' };
  }

  const v = {
    source, qty, customerName, customerMobile, dueDate,
    customerPmid: shop ? customerPmid : null,
    customerContact: text(b.customerContact, 200),
    customerAddress: shop ? text(shopAddress(shop), 500) : text(b.customerAddress, 500),
    notes: text(b.notes, 1000),
    managed: true, // every bulk order is managed through ZzOON
    listingId: null, supplierPmid: null,
    commissionType: '', commissionValue: 0,
    listingCommission: null, listingSplit: null,
  };

  if (source === 'listing' && current && current.source === 'listing'
      && Number(current.listing_id) === posId(b.listingId)) {
    // Editing an order for the same listing: keep the product, unit and price it was taken at, even if the seller
    // has since changed or withdrawn the listing (re-pricing would silently change the total, balance and commission).
    Object.assign(v, {
      listingId: Number(current.listing_id),
      supplierPmid: current.supplier_pmid == null ? null : Number(current.supplier_pmid),
      supplierName: current.supplier_name,
      supplierMobile: current.supplier_mobile,
      supplierLocation: current.supplier_location,
      productName: current.product_name,
      category: current.category || '',
      unitCode: current.unit_code,
      pricePerUnit: Number(current.price_per_unit),
      listingCommission: current.listing_commission,
      listingSplit: current.listing_split ? JSON.stringify(current.listing_split) : null,
    });
  } else if (source === 'listing') {
    const listingId = posId(b.listingId);
    if (!listingId) return { error: 'Choose a product from the Bulk Product List' };
    const l = await db.queryOne(
      DB,
      `SELECT l.*, COALESCE(pm.companyname, '') AS seller_name, COALESCE(pm.mobileno, '') AS seller_mobile,
              COALESCE(sd.city, '') AS city, COALESCE(sd.state, '') AS state
       FROM dbo.commerza_bulk_listings l
       LEFT JOIN portal_master pm ON pm.pmid = l.pmid
       LEFT JOIN commerza_shop_details sd ON sd.pmid = l.pmid
       WHERE l.id = @id AND l.status = 'approved'
         AND NOT EXISTS (SELECT 1 FROM ims_subproduct sp WHERE sp.sprid = l.sprid AND sp.seller_off)`,
      { id: listingId }
    );
    if (!l) return { error: 'This product is no longer in the Bulk Product List' };
    // Without a Bulk Sellers package a shop only sees its own bulk products, so only those can be ordered.
    if (Number(l.pmid) !== Number(req.user.pmid)) {
      const { ok, requestIds } = await hasActiveBulkPackage(req);
      if (!ok) return { error: 'This product is not in your Bulk Product List' };
      const viewer = await bulkViewer(Number(req.user.pmid), requestIds);
      const { total } = await bulkItems({ id: listingId, limit: 1, viewer });
      if (!total) return { error: 'The seller does not deliver this product to your area' };
    }
    if (qty < Number(l.min_qty)) return { error: `Minimum order is ${Number(l.min_qty)} ${l.unit_code}` };
    Object.assign(v, {
      listingId,
      supplierPmid: Number(l.pmid),
      supplierName: l.seller_name,
      supplierMobile: l.seller_mobile,
      supplierLocation: [l.city, l.state].filter(Boolean).join(', '),
      productName: l.product_name,
      category: l.category || '',
      unitCode: l.unit_code,
      pricePerUnit: Number(l.price_per_unit),
      listingCommission: Number(l.commission_per_unit),
      listingSplit: JSON.stringify(l.commission_split || {}),
    });
  } else {
    const supplierName = text(b.supplierName, 200);
    const productName = text(b.productName, 200);
    if (!productName) return { error: 'Enter the product name' };
    const unitCode = text(b.unitCode, 20).toLowerCase();
    if (!unitCode) return { error: 'Choose the unit' };
    const pricePerUnit = round2(b.pricePerUnit);
    if (!(pricePerUnit > 0)) return { error: 'Enter the price per unit' };
    if (pricePerUnit > MAX_PRICE) return { error: 'The price per unit is too large' };
    const commissionType = text(b.commissionType, 10).toLowerCase();
    if (!['percent', 'amount'].includes(commissionType)) return { error: 'Choose the commission as % or ₹' };
    const commissionValue = round2(b.commissionValue);
    if (b.commissionValue === '' || b.commissionValue == null || !(commissionValue >= 0)) return { error: 'Enter the commission (0 if none)' };
    if (commissionType === 'percent' && commissionValue > 100) return { error: 'Commission cannot be more than 100%' };
    v.commissionType = commissionType;
    v.commissionValue = commissionValue;
    Object.assign(v, {
      supplierName,
      supplierMobile: text(b.supplierMobile, 20),
      supplierLocation: text(b.supplierLocation, 200),
      productName,
      category: text(b.category, 120),
      unitCode,
      pricePerUnit,
    });
  }
  v.totalAmount = round2(v.qty * v.pricePerUnit);
  if (v.totalAmount > MAX_TOTAL) return { error: 'The order total is too large' };
  v.commissionAmount = v.commissionType === 'percent' ? round2((v.totalAmount * v.commissionValue) / 100)
    : v.commissionType === 'amount' ? v.commissionValue : 0;
  if (v.commissionAmount > v.totalAmount) return { error: 'Commission cannot be more than the order total' };
  return { values: v };
}

/** WHERE for order lists: base condition + search / payment / status filters. */
function listWhere(base, q, params) {
  const where = [base];
  const search = text(q.search, 100);
  if (search) {
    where.push(`(o.order_no ILIKE @like OR o.group_no ILIKE @like OR o.product_name ILIKE @like OR o.customer_name ILIKE @like OR o.customer_mobile ILIKE @like OR o.customer_contact ILIKE @like
                 OR o.supplier_name ILIKE @like OR o.category ILIKE @like OR spm.companyname ILIKE @like OR cpm.companyname ILIKE @like)`);
    params.like = `%${search}%`;
  }
  const payment = String(q.payment || '').toLowerCase();
  if (payment === 'pending') where.push(`${PAY_STATUS_SQL} <> 'paid'`);
  else if (payment === 'overdue') where.push(OVERDUE_SQL);
  else if (PAY_STATUSES.includes(payment)) { where.push(`${PAY_STATUS_SQL} = @payment`); params.payment = payment; }
  const status = String(q.status || '').toLowerCase();
  if (ORDER_STATUSES.includes(status)) { where.push('o.status = @status'); params.status = status; }
  return where.join(' AND ');
}

/** Paginated list + money summary (summary ignores the payment/status/search filters, cancelled orders excluded). */
async function listOrders(base, baseParams, query) {
  const { page, limit, offset } = parsePagination(query, 25, 100);
  const params = { ...baseParams, limit, offset };
  const where = listWhere(base, query, params);
  const from = `FROM dbo.commerza_bulk_orders o
                LEFT JOIN LATERAL (
                  SELECT SUM(amount) AS paid, MAX(paid_at) AS last_paid_at, COUNT(*)::int AS payment_count
                  FROM dbo.commerza_bulk_order_payments WHERE order_id = o.id
                ) p ON true
                LEFT JOIN portal_master spm ON spm.pmid = o.supplier_pmid
                LEFT JOIN portal_master cpm ON cpm.pmid = o.customer_pmid`;
  const [rows, total, sum] = await Promise.all([
    db.query(DB, `SELECT o.*, to_char(o.due_date, 'YYYY-MM-DD') AS due_on, COALESCE(p.paid, 0) AS paid, p.last_paid_at, p.payment_count, spm.companyname AS supplier_now, spm.mobileno AS supplier_mobile_now, cpm.companyname AS customer_now, cpm.mobileno AS customer_mobile_now ${from} WHERE ${where} ORDER BY o.id DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from} WHERE ${where}`, params),
    db.queryOne(
      DB,
      `SELECT COUNT(*)::int AS orders, COALESCE(SUM(o.total_amount), 0) AS value, COALESCE(SUM(LEAST(COALESCE(p.paid, 0), o.total_amount)), 0) AS collected,
              COUNT(*) FILTER (WHERE ${PAY_STATUS_SQL} <> 'paid')::int AS pending_orders,
              COUNT(*) FILTER (WHERE ${OVERDUE_SQL})::int AS overdue_orders,
              MIN(o.created_at) FILTER (WHERE ${PAY_STATUS_SQL} <> 'paid') AS oldest_pending_at,
              COALESCE(SUM(o.commission_amount), 0) AS commission
       ${from} WHERE ${base} AND o.status <> 'cancelled'`,
      baseParams
    ),
  ]);
  const value = round2(sum?.value);
  const collected = round2(sum?.collected);
  return {
    orders: rows.map(orderOut),
    summary: { orders: Number(sum?.orders || 0), value, collected, pending: round2(value - collected), pendingOrders: Number(sum?.pending_orders || 0),
      overdueOrders: Number(sum?.overdue_orders || 0),
      commission: round2(sum?.commission),
      oldestPendingDays: sum?.oldest_pending_at ? Math.max(0, todayNo() - dayNo(new Date(sum.oldest_pending_at))) : null },
    pagination: buildPagination(page, limit, Number(total || 0)),
  };
}

const ownOrder = (id, pmid) => db.queryOne(DB, `${ORDER_SQL} WHERE o.id = @id AND o.pmid = @pmid`, { id, pmid });
const paymentsOf = (id) => db.query(DB, 'SELECT * FROM dbo.commerza_bulk_order_payments WHERE order_id = @id ORDER BY paid_at, id', { id });

const withSchema = asyncHandler(async (req, res, next) => { await ensureOrderSchema(); next(); });

/** Adds the Bulk Seller who took each order and its payments (one query each for the whole page). */
async function withSellerAndPayments(orders) {
  if (!orders.length) return [];
  const sellerIds = [...new Set(orders.map((o) => o.bulkSellerPmid))];
  const ids = orders.map((o) => o.id);
  const [sellers, pays] = await Promise.all([
    db.query(DB, `SELECT pm.pmid, COALESCE(pm.companyname, '') AS name, COALESCE(pm.mobileno, '') AS mobile, COALESCE(sd.city, '') AS city
                  FROM portal_master pm LEFT JOIN commerza_shop_details sd ON sd.pmid = pm.pmid WHERE pm.pmid = ANY(@ids)`, { ids: sellerIds }),
    db.query(DB, 'SELECT * FROM dbo.commerza_bulk_order_payments WHERE order_id = ANY(@ids) ORDER BY paid_at, id', { ids }),
  ]);
  const sellerOf = new Map(sellers.map((s) => [Number(s.pmid), { pmid: Number(s.pmid), name: s.name, mobile: s.mobile, city: s.city }]));
  return orders.map((o) => ({
    ...o,
    bulkSeller: sellerOf.get(o.bulkSellerPmid) || null,
    payments: pays.filter((p) => Number(p.order_id) === o.id).map(paymentOut),
  }));
}

// ----------------------------------------------------------------------------- Partner

/**
 * Orders Bulk Sellers placed for this shop's own bulk products (source listing, the shop is the supplier). Read only.
 * The end customer's mobile number stays with the Bulk Seller; name and delivery address are shown for delivery.
 * Declared before /:id so "received" is not read as an order id.
 */
router.get('/api/partner/bulk-orders/received', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const out = await listOrders(`o.source = 'listing' AND o.supplier_pmid = @pmid`, { pmid: Number(req.user.pmid) }, req.query);
  const ids = out.orders.map((o) => o.id);
  const [listed, shares] = await Promise.all([
    db.query(DB, `SELECT id, listing_commission AS per_unit, round(qty * listing_commission, 2) AS total, seller_paid_at, seller_paid_amount, seller_paid_mode, seller_paid_reference
                  FROM dbo.commerza_bulk_orders WHERE id = ANY(@ids::int[]) AND listing_commission IS NOT NULL`, { ids }),
    db.query(DB, `SELECT c.order_id, c.level, c.share_percent, c.amount, c.created_at, COALESCE(NULLIF(pm.companyname, ''), c.receiver_name) AS name
                  FROM dbo.commerza_bulk_commissions c LEFT JOIN portal_master pm ON pm.pmid = c.pmid
                  WHERE c.order_id = ANY(@ids::int[]) AND c.status = 'earned' ORDER BY c.id`, { ids }),
  ]);
  /** Commission taken from this order, what admin paid this shop, and who earned the commission once admin set it. */
  const commissionOf = (id) => {
    const l = listed.find((x) => Number(x.id) === id);
    if (!l) return null;
    const own = shares.filter((c) => Number(c.order_id) === id);
    return {
      perUnit: Number(l.per_unit), total: Number(l.total), earnedAt: own[0]?.created_at || null,
      shopPaid: l.seller_paid_at ? { at: l.seller_paid_at, amount: Number(l.seller_paid_amount), mode: l.seller_paid_mode, reference: l.seller_paid_reference } : null,
      shares: own.map((c) => ({ level: c.level, percent: Number(c.share_percent), name: c.name, amount: Number(c.amount) })),
    };
  };
  const orders = (await withSellerAndPayments(out.orders)).map((o) => ({ ...o, cash: undefined, customer: { ...o.customer, mobile: '' }, listingCommission: commissionOf(o.id) }));
  res.json({ status: 'true', ...out, orders });
}));

/** Shops registered on ZzOON that a Bulk Seller can take an order from (not their own). Before /:id. */
router.get('/api/partner/bulk-orders/shops', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const params = { me: Number(req.user.pmid) };
  let where = 'AND pm.pmid <> @me';
  const search = text(req.query.search, 100);
  if (search) {
    where += ` AND (pm.companyname ILIKE @like OR pm.mobileno ILIKE @like OR sd.city ILIKE @like OR pm.areaname ILIKE @like
                    OR pm.pincode::text ILIKE @like OR sd.shop_category ILIKE @like)`;
    params.like = `%${search}%`;
  }
  const rows = await db.query(DB, `${SHOP_SQL} ${where} ORDER BY lower(pm.companyname), pm.pmid LIMIT 50`, params);
  res.json({ status: 'true', shops: rows.map(shopOut) });
}));

router.get('/api/partner/bulk-orders', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const out = await listOrders('o.pmid = @pmid', { pmid: Number(req.user.pmid) }, req.query);
  res.json({ status: 'true', ...out });
}));

router.get('/api/partner/bulk-orders/:id', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const row = await ownOrder(posId(req.params.id), Number(req.user.pmid));
  if (!row) return notFound(res);
  res.json({ status: 'true', order: orderOut(row), payments: (await paymentsOf(row.id)).map(paymentOut) });
}));

/**
 * Takes `delta` of the listing's stock (a negative delta gives it back): the listing's available quantity and the linked
 * product's stock. A listing with a stated quantity cannot be ordered past it (0 = sold out); one without is limited by
 * the linked product's stock. Run inside the order transaction; throws a stock error (rolls the order back) when there is not enough.
 */
async function moveStock(t, listingId, delta) {
  if (!listingId || !delta) return {};
  const l = await t.queryOne('SELECT id, sprid, unit_code, available_qty FROM dbo.commerza_bulk_listings WHERE id = @id FOR UPDATE', { id: listingId });
  if (!l) return {};
  const p = l.sprid ? await t.queryOne('SELECT stocknet FROM ims_subproduct WHERE sprid = @id FOR UPDATE', { id: l.sprid }) : null;
  if (delta > 0) {
    const have = l.available_qty != null ? Number(l.available_qty) : (p && p.stocknet != null ? Number(p.stocknet) : null);
    if (have !== null && delta > have + 1e-9) {
      throw Object.assign(new Error(have <= 0 ? 'This product is out of stock' : `Only ${have} ${l.unit_code} in stock. You cannot order ${delta}.`), { stock: true });
    }
  }
  if (l.available_qty != null) {
    await t.exec('UPDATE dbo.commerza_bulk_listings SET available_qty = GREATEST(0, available_qty - @d) WHERE id = @id', { id: listingId, d: delta });
  }
  if (p) {
    await t.exec(
      `UPDATE ims_subproduct
       SET stocknet = GREATEST(0, COALESCE(stocknet, 0) - @d), qty = GREATEST(0, COALESCE(qty, 0) - @d),
           isoutofstock = (GREATEST(0, COALESCE(stocknet, 0) - @d) <= 0), modifydate = NOW()
       WHERE sprid = @sprid`,
      { sprid: l.sprid, d: delta }
    );
    const before = Number(p.stocknet || 0);
    t.afterCommit(() => { require('../lib/productNotifications').stockChanged({ sprid: Number(l.sprid), before, after: Math.max(0, before - Number(delta)) }); });
  }
  return {};
}

/** Saves one order with its first payment (or null), inside a transaction. Returns its id. */
async function insertOrder(t, pmid, v, pay) {
  const row = await t.queryOne(
    `INSERT INTO dbo.commerza_bulk_orders
       (pmid, source, listing_id, supplier_pmid, supplier_name, supplier_mobile, supplier_location, product_name, category,
        unit_code, qty, price_per_unit, total_amount, customer_pmid, customer_name, customer_contact, customer_mobile, customer_address, due_date,
        notes, managed_by_commerza, commission_type, commission_value, commission_amount, listing_commission, listing_split)
     VALUES (@pmid, @source, @listingId, @supplierPmid, @supplierName, @supplierMobile, @supplierLocation, @productName, @category,
        @unitCode, @qty, @pricePerUnit, @totalAmount, @customerPmid, @customerName, @customerContact, @customerMobile, @customerAddress, @dueDate::date,
        @notes, @managed, @commissionType, @commissionValue, @commissionAmount, @listingCommission, @listingSplit::jsonb)
     RETURNING id`,
    { pmid, ...v }
  );
  await t.exec(`UPDATE dbo.commerza_bulk_orders SET order_no = 'BO' || to_char(NOW(), 'YYMM') || lpad(id::text, 5, '0') WHERE id = @id`, { id: row.id });
  if (pay) {
    await t.exec(
      `INSERT INTO dbo.commerza_bulk_order_payments (order_id, amount, mode, reference, note, paid_at)
       VALUES (@id, @amount, @mode, @reference, @note, COALESCE(@paidAt, NOW()))`,
      { id: row.id, ...pay }
    );
  }
  return Number(row.id);
}

router.post('/api/partner/bulk-orders', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [body];
  if (!items.length) return bad(res, 'Add at least one product');
  if (items.length > MAX_ITEMS) return bad(res, `One order can have up to ${MAX_ITEMS} products`);
  const orders = [];
  for (const item of items) {
    const { error, values } = await readOrder({ ...body, ...(item && typeof item === 'object' ? item : {}) }, req);
    if (error) return bad(res, items.length > 1 && text(item?.productName, 200) ? `${text(item.productName, 200)}: ${error}` : error);
    if (values.listingId && orders.some((o) => o.listingId === values.listingId)) return bad(res, `${values.productName} is added twice. Change its quantity instead.`);
    orders.push(values);
  }
  const grandTotal = round2(orders.reduce((a, o) => a + o.totalAmount, 0));
  let pay = null;
  if (body.payment && Number(body.payment.amount) > 0) {
    const p = readPayment(body.payment, grandTotal);
    if (p.error) return bad(res, p.error);
    pay = p.values;
  }
  if (grandTotal - (pay ? pay.amount : 0) > 0.001 && !orders[0].dueDate) return bad(res, 'Choose the date the pending amount will be paid by');
  let ids;
  try {
  ids = await db.tx(DB, async (t) => {
    const saved = [];
    let left = pay ? pay.amount : 0;
    for (const v of orders) {
      // The payment fills the orders one after the other, so fully paid ones can go on to admin.
      const part = round2(Math.min(left, v.totalAmount));
      left = round2(left - part);
      try { await moveStock(t, v.listingId, v.qty); } catch (e) { if (e.stock) e.message = `${v.productName}: ${e.message}`; throw e; }
      saved.push(await insertOrder(t, pmid, v, pay && part > 0 ? { ...pay, amount: part } : null));
    }
    if (saved.length > 1) {
      await t.exec(
        `UPDATE dbo.commerza_bulk_orders SET group_no = (SELECT order_no FROM dbo.commerza_bulk_orders WHERE id = @first) WHERE id = ANY(@ids::int[])`,
        { first: saved[0], ids: saved }
      );
    }
    return saved;
  });
  } catch (e) { if (e.stock) return bad(res, e.message); throw e; }
  const rows = await Promise.all(ids.map((id) => ownOrder(id, pmid)));
  res.status(201).json({
    status: 'true',
    message: rows.length > 1 ? `${rows.length} products ordered together, number ${rows[0].group_no}` : `Order ${rows[0].order_no} saved`,
    order: orderOut(rows[0]),
    orders: rows.map(orderOut),
    payments: (await paymentsOf(ids[0])).map(paymentOut),
  });
}));

router.put('/api/partner/bulk-orders/:id', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const current = await ownOrder(posId(req.params.id), pmid);
  if (!current) return notFound(res);
  const { error, values: v } = await readOrder(req.body, req, current);
  if (error) return bad(res, error);
  // Checked against what was collected with the order row locked (a payment recorded meanwhile is counted).
  let result;
  try {
  result = await db.tx(DB, async (t) => {
    const locked = await lockOrder(t, current.id, pmid);
    if (!locked) return { notFound: true };
    if (locked.cash_sent) return { error: CASH_SENT };
    if (v.totalAmount + 0.001 < locked.paid) {
      return { error: `The new total (₹${v.totalAmount.toLocaleString('en-IN')}) is less than what was already collected (₹${round2(locked.paid).toLocaleString('en-IN')}). Remove a payment first.` };
    }
    if (locked.status !== 'cancelled' && v.totalAmount - locked.paid > 0.001 && !v.dueDate) {
      return { error: 'Choose the date the pending amount will be paid by' };
    }
    // Stock follows the order: the old quantity goes back, the new one is taken (a cancelled order holds none).
    if (locked.status !== 'cancelled') {
      if (current.listing_id && Number(current.listing_id) === Number(v.listingId)) {
        await moveStock(t, v.listingId, Number(v.qty) - Number(current.qty));
      } else {
        await moveStock(t, current.listing_id ? Number(current.listing_id) : null, -Number(current.qty));
        await moveStock(t, v.listingId, Number(v.qty));
      }
    }
    await t.exec(
    `UPDATE dbo.commerza_bulk_orders
     SET source = @source, listing_id = @listingId, supplier_pmid = @supplierPmid, supplier_name = @supplierName,
         supplier_mobile = @supplierMobile, supplier_location = @supplierLocation, product_name = @productName, category = @category,
         unit_code = @unitCode, qty = @qty, price_per_unit = @pricePerUnit, total_amount = @totalAmount,
         customer_pmid = @customerPmid, customer_name = @customerName, customer_contact = @customerContact, customer_mobile = @customerMobile,
         customer_address = @customerAddress, due_date = @dueDate::date, notes = @notes,
         commission_type = @commissionType, commission_value = @commissionValue, commission_amount = @commissionAmount,
         listing_commission = @listingCommission, listing_split = @listingSplit::jsonb,
         managed_by_commerza = @managed, updated_at = NOW()
     WHERE id = @id AND pmid = @pmid`,
    { id: current.id, pmid, ...v }
    );
    return {};
  });
  } catch (e) { if (e.stock) return bad(res, e.message); throw e; }
  if (result.notFound) return notFound(res);
  if (result.error) return bad(res, result.error);
  const row = await ownOrder(current.id, pmid);
  res.json({ status: 'true', message: 'Order updated', order: orderOut(row) });
}));

router.patch('/api/partner/bulk-orders/:id/status', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const status = text(req.body?.status, 20).toLowerCase();
  if (!ORDER_STATUSES.includes(status)) return bad(res, 'Choose a valid status');
  const pmid = Number(req.user.pmid);
  const id = posId(req.params.id);
  let result;
  try {
  result = await db.tx(DB, async (t) => {
    const locked = await lockOrder(t, id, pmid);
    if (!locked) return { notFound: true };
    if (locked.cash_sent && status !== 'delivered') return { error: CASH_SENT }; // it can still be marked delivered
    const was = locked.status;
    if (locked.listing_id && was !== status && (status === 'cancelled' || was === 'cancelled')) {
      await moveStock(t, Number(locked.listing_id), status === 'cancelled' ? -Number(locked.qty) : Number(locked.qty));
    }
    await t.exec('UPDATE dbo.commerza_bulk_orders SET status = @status, updated_at = NOW() WHERE id = @id', { id, status });
    return {};
  });
  } catch (e) { if (e.stock) return bad(res, e.message); throw e; }
  if (result.notFound) return notFound(res);
  if (result.error) return bad(res, result.error);
  res.json({ status: 'true', message: `Order marked ${status}`, order: orderOut(await ownOrder(posId(req.params.id), pmid)) });
}));

router.patch('/api/partner/bulk-orders/:id/due-date', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const raw = String(req.body?.dueDate ?? '').slice(0, 10);
  if (raw && !isRealDate(raw)) return bad(res, 'Enter a valid payment due date');
  const pmid = Number(req.user.pmid);
  const id = posId(req.params.id);
  const current = await ownOrder(id, pmid);
  if (!current) return notFound(res);
  if (!raw && current.status !== 'cancelled' && Number(current.total_amount) - Number(current.paid) > 0.001) {
    return bad(res, 'A due date is required while payment is pending');
  }
  const n = await db.exec(DB, 'UPDATE dbo.commerza_bulk_orders SET due_date = @dueDate::date, updated_at = NOW() WHERE id = @id AND pmid = @pmid', { id, pmid, dueDate: raw || null });
  if (!n) return notFound(res);
  const o = orderOut(await ownOrder(id, pmid));
  res.json({ status: 'true', message: raw ? `Pending payment due by ${new Date(`${raw}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}` : 'Due date removed', order: o });
}));

router.post('/api/partner/bulk-orders/:id/payments', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  // Checked and saved with the order row locked, so two payments sent together cannot overpay the order.
  const result = await db.tx(DB, async (t) => {
    const locked = await lockOrder(t, posId(req.params.id), pmid);
    if (!locked) return { notFound: true };
    if (locked.status === 'cancelled') return { error: 'This order is cancelled' };
    const balance = round2(Number(locked.total_amount) - locked.paid);
    if (balance <= 0) return { error: 'This order is already fully paid' };
    const { error, values } = readPayment(req.body, balance);
    if (error) return { error };
    await t.exec(
      `INSERT INTO dbo.commerza_bulk_order_payments (order_id, amount, mode, reference, note, paid_at)
       VALUES (@id, @amount, @mode, @reference, @note, COALESCE(@paidAt, NOW()))`,
      { id: locked.id, ...values }
    );
    await t.exec('UPDATE dbo.commerza_bulk_orders SET updated_at = NOW() WHERE id = @id', { id: locked.id });
    return { values, id: Number(locked.id) };
  });
  if (result.notFound) return notFound(res);
  if (result.error) return bad(res, result.error);
  const { values } = result;
  const current = { id: result.id };
  const row = await ownOrder(current.id, pmid);
  const o = orderOut(row);
  res.status(201).json({
    status: 'true',
    message: o.balance > 0 ? `₹${values.amount.toLocaleString('en-IN')} recorded. ₹${o.balance.toLocaleString('en-IN')} still pending.` : 'Payment recorded. Order fully paid.',
    order: o,
    payments: (await paymentsOf(current.id)).map(paymentOut),
  });
}));

router.delete('/api/partner/bulk-orders/:id/payments/:paymentId', ...partnerGuard, withSchema, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const current = await ownOrder(posId(req.params.id), pmid);
  if (!current) return notFound(res);
  const n = await db.tx(DB, async (t) => {
    const locked = await lockOrder(t, current.id, pmid);
    if (!locked) return 0;
    if (locked.cash_sent) return -1;
    return t.exec('DELETE FROM dbo.commerza_bulk_order_payments WHERE id = @pid AND order_id = @id', { pid: posId(req.params.paymentId), id: current.id });
  });
  if (n < 0) return bad(res, CASH_SENT);
  if (!n) return res.status(404).json({ status: 'false', message: 'Payment not found' });
  const row = await ownOrder(current.id, pmid);
  res.json({ status: 'true', message: 'Payment removed', order: orderOut(row), payments: (await paymentsOf(current.id)).map(paymentOut) });
}));

/** The Bulk Marketer sent all the collected cash of a ZzOON product order to admin (or undoes that). */
const cashSent = (sent) => asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const id = posId(req.params.id);
  const mode = text(req.body?.mode, 20).toLowerCase();
  if (sent && !PAY_MODES.includes(mode)) return bad(res, 'Choose how the cash was sent');
  const result = await db.tx(DB, async (t) => {
    if (!(await lockOrder(t, id, pmid))) return { notFound: true };
    const o = await lockSettlement(t, id);
    if (!o) return { error: 'Only orders of ZzOON products that are not cancelled are sent to admin' };
    if (sent && o.step === 'collect') return { error: 'Collect the full payment first' };
    if (o.step !== (sent ? 'send' : 'receive')) return { error: sent ? 'The cash of this order was already sent' : 'Admin has already confirmed this cash' };
    await t.exec(
      `UPDATE dbo.commerza_bulk_orders SET cash_sent_at = CASE WHEN @sent::boolean THEN NOW() END, cash_mode = @mode, cash_reference = @reference, updated_at = NOW()
       WHERE id = @id`,
      { id, sent, mode: sent ? mode : '', reference: sent ? text(req.body?.reference, 100) : '' }
    );
    return {};
  });
  if (result.notFound) return notFound(res);
  if (result.error) return bad(res, result.error);
  res.json({ status: 'true', message: sent ? 'Marked as sent. Admin will confirm the cash.' : 'Marked as not sent', order: orderOut(await ownOrder(id, pmid)) });
});
router.post('/api/partner/bulk-orders/:id/cash-sent', ...partnerGuard, withSchema, cashSent(true));
router.delete('/api/partner/bulk-orders/:id/cash-sent', ...partnerGuard, withSchema, cashSent(false));

// ----------------------------------------------------------------------------- Admin

router.get('/api/admin/bulk-orders', ...adminGuard, withSchema, asyncHandler(async (req, res) => {
  const base = 'true'; // every bulk order is managed through ZzOON
  const out = await listOrders(base, {}, req.query);
  const listed = await db.query(
    DB,
    `SELECT o.id, round(o.qty * o.listing_commission, 2) AS amount,
            EXISTS (SELECT 1 FROM dbo.commerza_bulk_commissions c WHERE c.order_id = o.id AND c.status = 'earned') AS earned
     FROM dbo.commerza_bulk_orders o WHERE o.id = ANY(@ids::int[]) AND o.listing_commission IS NOT NULL`,
    { ids: out.orders.map((o) => o.id) }
  );
  const orders = (await withSellerAndPayments(out.orders)).map((o) => {
    // Commission of a Bulk Product List order; shared out in Admin → Bulk Sellers → Bulk Commission.
    const l = listed.find((x) => Number(x.id) === o.id);
    return { ...o, listingCommission: l ? { amount: Number(l.amount), earned: l.earned } : null };
  });
  res.json({ status: 'true', ...out, orders });
}));

module.exports = router;
// For scripts and tests.
Object.assign(module.exports, { PAY_MODES, __ensure: ensureOrderSchema, __listOrders: listOrders, __orderOut: orderOut, __ORDER_SQL: ORDER_SQL, __SHOP_SQL: SHOP_SQL, __shopOut: shopOut });
