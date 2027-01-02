'use strict';
/**
 * Every page in the backoffice sidebar. All SQL here is fixed text; requests supply bound values only.
 * cols:   [key, label, sql, type?]   type: date | datetime | money | status
 * fields: [column, label, options]   options: type, required, max, options, lookup, upper, pattern, hint, notNull
 * actions: object = SQL actions run by adminBackoffice.js; array = calls to existing /api/admin routes
 * enrich: async (rows) => void, fills in values that cannot come from this database's SQL (list rows only)
 */
const { productOnWebsiteSql } = require('./storeType');

const pages = {};
const page = (slug, def) => { pages[slug] = { slug, ...def }; };
const act = (label, sql, danger = false) => ({ label, sql, danger });
const activeCase = (c) => `CASE WHEN ${c} THEN 'Active' ELSE 'Inactive' END`;
const toggle = (sql) => ({ toggle: act('Enable / Disable', sql) });
const flip = (c) => `${c} = CASE WHEN ${c} = 1 THEN 0 ELSE 1 END`;

// ---- Dashboard cards
page('all-members', {
  title: 'All Customers', group: 'Dashboard', from: 'tbl_customerlogin c', id: 'c.clid', date: 'c.doc',
  cols: [['login', 'Login ID', 'c.loginid'], ['name', 'Name', "concat_ws(' ', c.fname, c.lname)"], ['phone', 'Mobile', 'c.phone'],
  ['email', 'Email', 'c.cper_emailid'], ['doc', 'Joined', 'c.doc', 'date'], ['st', 'Status', activeCase('c.active::int = 1'), 'status']]
});
page('datewise-log', {
  title: 'Visitor Log', group: 'Dashboard', from: 'tbl_visitorhistory v', id: 'v.id', date: 'v.date',
  cols: [['date', 'Date', 'v.date', 'datetime'], ['ip', 'IP Address', 'v.ipaddress'], ['city', 'City', 'v.city'], ['state', 'State', 'v.state'],
  ['country', 'Country', 'v.country'], ['pages', 'Pages', 'v.pagecount'], ['sessions', 'Sessions', 'v.sessioncount']]
});

// ---- Support center. Status: 1 open, 2 answered, 3 closed. accounttype 2 = customer.
page('customer-ticket', {
  title: 'Customer Ticket', group: 'Support Center', ticket: true,
  from: 'tbl_ticketmaster t LEFT JOIN tbl_customerlogin c ON c.clid::text = t.fromplid::text', id: 't.tmid', date: 't.date',
  where: 'COALESCE(t.active,0) = 0 AND COALESCE(t.isdelete,0) = 0 AND t.accounttype = 2',
  status: { sql: 't.status', options: [['1', 'Open'], ['2', 'Answered'], ['3', 'Closed']] },
  cols: [['no', 'Ticket No', 't.ticketno'], ['cust', 'Customer', "COALESCE(NULLIF(concat_ws(' ', c.fname, c.lname), ''), t.fromplid::text)"],
  ['cat', 'Category', 't.categoryname'], ['subj', 'Subject', 't.subject'], ['date', 'Date', 't.date', 'datetime'], ['upd', 'Last Update', 't.lastupdate', 'datetime'],
  ['st', 'Status', "CASE t.status WHEN '1' THEN 'Open' WHEN '2' THEN 'Answered' WHEN '3' THEN 'Closed' ELSE t.status END", 'status']]
});
page('create-ticket', {
  title: 'Create New Ticket', group: 'Support Center', ticketForm: true, list: false,
  fields: [['loginid', 'Customer Login ID', { required: true, max: 100 }], ['categoryname', 'Category', { required: true, max: 50 }],
  ['subject', 'Subject', { required: true, max: 200 }], ['message', 'Message', { required: true, max: 4000, type: 'textarea' }]]
});

// ---- Merchant manager
// Names of the packages running now (admin approved, not expired): the shop's own subscriptions plus every package its
// member holds (Prime Seller, Bulk, Town Franchise, ...). NULL when there is none.
const activePackagesSql = `(SELECT string_agg(x.n, ', ' ORDER BY x.n) FROM (
  SELECT s.package_name AS n FROM commerza_partner_subscriptions s
   WHERE s.pmid = m.pmid AND s.status = 'approved' AND (s.expires_at IS NULL OR s.expires_at > NOW())
  UNION
  SELECT r.package_name FROM commerza_member_package_requests r
   WHERE r.status = 'approved' AND (r.expires_at IS NULL OR r.expires_at > NOW())
     AND (r.pmid = m.pmid OR r.member_regno = (SELECT bt.member_regno FROM commerza_partner_business_type bt WHERE bt.pmid = m.pmid))
) x WHERE x.n <> '')`;
// The KYC column shows the shop's real KYC (its member's, kept in the affiliate database), not the shop row's default 'PENDING'.
const realShopKyc = async (rows) => {
  const statuses = await require('./merchantKyc').shopKycStatuses(rows.map((r) => r._id));
  rows.forEach((r) => { r.kyc = statuses.get(Number(r._id)) || r.kyc; });
};
const shop = (slug, title, where, actions) => page(slug, {
  title, group: 'Merchant Manager', where, actions, id: 'm.pmid', date: 'm.doc', enrich: realShopKyc,
  from: 'portal_master m LEFT JOIN commerza_shop_details d ON d.pmid = m.pmid',
  cols: [['id', 'ID', 'm.pmid'], ['name', 'Company', 'm.companyname'], ['mob', 'Mobile', 'm.mobileno'], ['email', 'Email', 'm.comemailid'], ['city', 'City', 'd.city'],
  ['gst', 'GST No', "COALESCE(NULLIF(d.gst_number,''), m.gstno)"], ['pkg', 'Active Packages', activePackagesSql], ['kyc', 'KYC', "COALESCE(d.kyc_all_status,'PENDING')", 'status'],
  ['doc', 'Registered', 'm.doc', 'date'], ['st', 'Status', activeCase('COALESCE(m.active,true)'), 'status']]
});
shop('approvedmerchnt', 'Active Merchant List', 'm.isverified = 1 AND COALESCE(m.active,true)',
  [{ label: 'Block', api: ['PATCH', '/api/admin/members/:id/block', { active: false }], ask: 'Reason for blocking', askKey: 'remark', danger: true }]);
shop('businesskyc', 'Incomplete Merchant List', 'COALESCE(d.is_profile_completed,false) = false', [
  { label: 'Approve KYC', api: ['PATCH', '/api/admin/members/:id/kyc', { action: 'approve_all' }] },
  { label: 'Verify Shop', api: ['PATCH', '/api/admin/shops/:id/verify', { action: 'approve' }] },
]);
shop('unverified-merchant', 'Unverified Merchant List', 'COALESCE(m.isverified,0) <> 1', [
  { label: 'Verify', api: ['PATCH', '/api/admin/shops/:id/verify', { action: 'approve' }] },
  { label: 'Reject', api: ['PATCH', '/api/admin/shops/:id/verify', { action: 'reject' }], danger: true }]);
shop('blocked-merchant', 'Blocked Merchant List', 'NOT COALESCE(m.active,true) AND COALESCE(m.isverified,0) <> 2',
  [{ label: 'Unblock', api: ['PATCH', '/api/admin/members/:id/block', { active: true }] }]);
page('cppoint-request', {
  title: 'CP Point Request', group: 'Merchant Manager', readOnly: true, from: 'tbl_merchanttranfermember c', id: 'c.mtiwid', date: 'c.date',
  cols: [['m', 'Merchant ID', 'c.mid'], ['reg', 'Member Reg No', 'c.regno'], ['ord', 'Order No', 'c.orderno'], ['tot', 'Total Amount', 'c.totalamount', 'money'],
  ['per', '%', 'c.per'], ['cp', 'CP Point', 'c.cpoint'], ['amt', 'Amount', 'c.amount', 'money'], ['date', 'Date', 'c.date', 'date'], ['st', 'Status', 'c.status']]
});
page('affiliaterequest', {
  title: 'Affiliate Request', group: 'Merchant Manager', id: 'a.abpid', date: 'a.created_on',
  from: 'affiliate_bonus_on_product a LEFT JOIN ims_subproduct s ON s.sprid = a.sprid LEFT JOIN ims_masterproduct p ON p.mprid = s.mprid LEFT JOIN portal_master pm ON pm.pmid = a.merchant_id',
  status: { sql: "lower(TRIM(COALESCE(a.status, '')))", options: [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['p', 'Pending (P)'], ['a', 'Approved (A)'], ['r', 'Rejected (R)']] },
  cols: [['p', 'Product', 'p.producttitle'], ['m', 'Merchant', "COALESCE(NULLIF(pm.companyname, ''), 'Merchant #' || a.merchant_id::text)"], ['t', 'Bonus Type', 'a.bonus_type'], ['v', 'Bonus', 'a.bonus_value'],
  ['days', 'Redeem After (days)', 'a.redeem_after_days'], ['date', 'Requested', 'a.created_on', 'date'], ['st', 'Status', "CASE WHEN lower(TRIM(COALESCE(a.status,''))) IN ('a','approved') THEN 'Approved' WHEN lower(TRIM(COALESCE(a.status,''))) IN ('r','rejected') THEN 'Rejected' ELSE 'Pending' END", 'status'], ['r', 'Remark', 'a.remark']],
  actions: {
    approve: { label: 'Approve', sql: "UPDATE affiliate_bonus_on_product SET status = 'approved', is_active = true, remark = COALESCE(NULLIF(@remark, ''), 'Approved by Admin'), updated_on = NOW() WHERE abpid = @id" },
    reject: { label: 'Reject', sql: "UPDATE affiliate_bonus_on_product SET status = 'rejected', is_active = false, remark = COALESCE(NULLIF(@remark, ''), 'Rejected by Admin'), updated_on = NOW() WHERE abpid = @id", danger: true },
  }
});
page('incomedistribution', {
  title: 'Income Processor', group: 'Merchant Manager', readOnly: true, from: 'tbl_incomedistribution i', id: 'i.tidid', date: 'i.date',
  cols: [['reg', 'Reg No', 'i.regno'], ['pv', 'PV', 'i.pv'], ['price', 'Price', 'i.price', 'money'], ['pay', 'Payout ID', 'i.payid'], ['roi', 'ROI', 'i.roi'],
  ['date', 'Date', 'i.date', 'date'], ['r', 'Remark', 'i.commentorremark']]
});

// ---- Merchant payments (view only)
const pay = (slug, title, def) => page(slug, { title, group: 'Merchant Payments', readOnly: true, ...def });
const plJoin = (a) => `LEFT JOIN portal_login l ON l.plid = ${a}.plid`;
pay('order-transaction', 'Order Transactions', {
  from: `tbl_merchant_ordertransactions o ${plJoin('o')}`, id: 'o.tmorid', date: 'o.invoicedate',
  cols: [['inv', 'Invoice No', 'o.invoiceno'], ['ord', 'Order ID', 'o.orderid'], ['m', 'Merchant', 'l.username'], ['d', 'Invoice Date', 'o.invoicedate', 'date'],
  ['dd', 'Dispatch', 'o.dispatchdate', 'date'], ['del', 'Delivery', 'o.deliverydate', 'date'], ['due', 'Due', 'o.duedate', 'date'], ['a', 'Amount', 'o.invoiceamount', 'money'], ['st', 'Status', 'o.status', 'status']]
});
pay('merchant-settlement', 'Settlement', {
  from: `tbl_merchant_settlement s ${plJoin('s')}`, id: 's.tmsid', date: 's.create_date',
  cols: [['inv', 'Invoice No', 's.invoiceno'], ['ord', 'Order No', 's.orderno'], ['m', 'Merchant', 'l.username'], ['a', 'Product Amount', 's.productactualamount', 'money'],
  ['ac', 'Admin Charge', 's.admincharge', 'money'], ['dc', 'Delivery', 's.delieverycharge', 'money'], ['hc', 'Handling', 's.handlingcharge', 'money'],
  ['ff', 'Fixed Fee', 's.fixedfee', 'money'], ['g', 'GST', 's.totalgst', 'money'], ['mf', 'Marketplace Fee', 's.marketplacefee', 'money'], ['st', 'Status', 's.status', 'status']]
});
pay('merchant-wallet-statement', 'Wallets Summary', {
  id: 'x.pmid',
  from: `(SELECT w.pmid, max(m.companyname) AS companyname, w.wallet_type, sum(CASE WHEN w.tx_type = 'credit' THEN w.amount ELSE 0 END) AS cr,
    sum(CASE WHEN w.tx_type <> 'credit' THEN w.amount ELSE 0 END) AS dr FROM commerza_partner_wallet_tx w
    LEFT JOIN portal_master m ON m.pmid = w.pmid WHERE w.status <> 'rejected' GROUP BY w.pmid, w.wallet_type) x`,
  cols: [['id', 'Merchant ID', 'x.pmid'], ['m', 'Merchant', 'x.companyname'], ['t', 'Wallet', 'x.wallet_type', 'status'], ['cr', 'Credit', 'x.cr', 'money'],
  ['dr', 'Debit', 'x.dr', 'money'], ['b', 'Balance', 'x.cr - x.dr', 'money']]
});
pay('wallet-statement', 'Wallet Statements', {
  from: 'commerza_partner_wallet_tx w LEFT JOIN portal_master m ON m.pmid = w.pmid', id: 'w.id', date: 'w.created_at',
  cols: [['d', 'Date', 'w.created_at', 'datetime'], ['m', 'Merchant', 'm.companyname'], ['w', 'Wallet', 'w.wallet_type'], ['t', 'Type', 'w.tx_type', 'status'],
  ['c', 'Category', 'w.category'], ['p', 'Particular', 'w.description'], ['a', 'Amount', 'w.amount', 'money'], ['st', 'Status', 'w.status', 'status']]
});
pay('payout-summary', 'Payout Report', {
  from: `tbl_merchant_payout p ${plJoin('p')}`, id: 'p.payid', date: 'p.paydate',
  cols: [['id', 'Payout ID', 'p.payid'], ['m', 'Merchant', 'l.username'], ['d', 'Pay Date', 'p.paydate', 'date'], ['f', 'From', 'p.payfrom', 'date'], ['t', 'To', 'p.payto', 'date'],
  ['a', 'Amount', 'p.payoutamount', 'money'], ['tds', 'TDS', 'p.tds', 'money'], ['ac', 'Admin Charge', 'p.admincharge', 'money']]
});
pay('downloaded-bank-excel-history', 'Manual Payouts', {
  from: 'tbl_downloaded_bank_excel_history b', id: 'b.tdbehid', date: 'b.downloadeddate',
  cols: [['r', 'Request ID', 'b.requestid'], ['h', 'Account Holder', 'b.accountholdername'], ['b', 'Bank', 'b.bankname'], ['a', 'Account No', "'XXXX' || right(b.accountno, 4)"],
  ['i', 'IFSC', 'b.ifsccode'], ['br', 'Branch', 'b.branchname'], ['amt', 'Amount', 'b.payoutamount', 'money'], ['d', 'Downloaded', 'b.downloadeddate', 'datetime']]
});
pay('all-history-club', 'Rejected Payouts', {
  from: `tbl_merchant_withdrawals w ${plJoin('w')}`, id: 'w.tmwdid', date: 'w.date', where: 'COALESCE(w.rejectamt,0) > 0',
  cols: [['m', 'Merchant', 'l.username'], ['d', 'Date', 'w.date', 'date'], ['a', 'Withdraw Amount', 'w.withdrawamount', 'money'], ['r', 'Rejected', 'w.rejectamt', 'money'],
  ['st', 'Status', 'w.status', 'status'], ['rm', 'Remark', 'w.admin_remark']]
});

// ---- Franchise manager
const franchise = (slug, title, where, actions) => page(slug, {
  title, group: 'Franchise Manager', from: 'distributor_master f', id: 'f.pmid', where, date: 'f.doc', actions,
  cols: [['id', 'ID', 'f.pmid'], ['n', 'Company', 'f.companyname'], ['mob', 'Mobile', 'f.mobileno'], ['e', 'Email', 'f.comemailid'], ['c', 'City', 'f.pick_city'],
  ['g', 'GST No', 'f.gstno'], ['d', 'Registered', 'f.doc', 'date'], ['st', 'Status', activeCase('COALESCE(f.active,true)'), 'status']]
});
const fBlock = act('Block', 'UPDATE distributor_master SET active = false WHERE pmid = @id', true);
franchise('incompleteseller', 'Active Franchise List', 'f.isverified = 1 AND COALESCE(f.active,true)', { block: fBlock });
franchise('unverifiedseller', 'Unverified Franchise List', 'COALESCE(f.isverified,0) <> 1 AND COALESCE(f.active,true)',
  { verify: act('Verify', 'UPDATE distributor_master SET isverified = 1 WHERE pmid = @id'), block: fBlock });
franchise('blockedseller', 'Blocked Franchise List', 'NOT COALESCE(f.active,true)', { unblock: act('Unblock', 'UPDATE distributor_master SET active = true WHERE pmid = @id') });

// ---- Products. isverified: 0 in progress, 1 approved, 2 failed, 3 deleted by the seller
// Selling price: the NORMAL selling price (actualprice); MRP is sellmrp (see partnerApi insertVariantTx).
// dap is the offer price while an offer runs (lib/productOffers), shown in its own Offer column, not here.
const SELLING = 'COALESCE(NULLIF(s.actualprice, 0), NULLIF(s.dap, 0), s.sellmrp, 0)';
/** Online = on the website; Offline = sold only at the shop (the shop's Store Type and the seller's choice, lib/storeType). */
const SELL_MODE = `CASE WHEN ${productOnWebsiteSql('s', 'm')} THEN 'Online' ELSE 'Offline' END`;
/** Offer columns (live products only; draft _temp rows have no offer). */
const offerCols = (temp) => (temp
  ? [['oft', 'Offer Type', 'NULL::text']]
  : [
    ['oft', 'Offer Type', 's.offer_type'],
    ['ofv', 'Offer Value', 's.offer_value'],
    ['ofp', 'Offer Price', 'CASE WHEN s.offer_type IS NOT NULL THEN s.dap END', 'money'],
    ['ofs', 'Offer Starts', 's.offer_start_at'],
    ['ofe', 'Offer Ends', 's.offer_end_at'],
    ['ods', 'Offer Daily Start', "to_char(s.offer_daily_start, 'HH24:MI')"],
    ['ode', 'Offer Daily End', "to_char(s.offer_daily_end, 'HH24:MI')"],
  ]);

/** Dropdown filters of the product lists. QC / Active only where the page does not already fix them. */
function productFilters(where, temp) {
  const f = [
    { key: 'cat', label: 'Category', sql: 'p.catid',
      lookup: `SELECT DISTINCT c.catid AS value, c.catname AS label FROM ims_masterproduct${temp} p JOIN product_category c ON c.catid = p.catid
               WHERE COALESCE(c.catname, '') <> '' ORDER BY 2` },
    { key: 'shop', label: 'Shop', sql: 'p.companyid',
      lookup: `SELECT DISTINCT m.pmid AS value, m.companyname AS label FROM ims_masterproduct${temp} p JOIN portal_master m ON m.pmid = p.companyid
               WHERE COALESCE(m.companyname, '') <> '' ORDER BY 2` },
  ];
  if (!temp) {
    f.push({ key: 'gst', label: 'GST', sql: "CASE WHEN gm.gst_rate IS NULL THEN 'none' ELSE (gm.gst_rate::float)::text END",
      options: [['none', 'No HSN / GST'], ['0', 'GST 0%'], ['3', 'GST 3%'], ['5', 'GST 5%'], ['18', 'GST 18%'], ['40', 'GST 40%']] });
  }
  if (!/isverified/.test(where) || /<> 3/.test(where)) {
    f.push({ key: 'qc', label: 'QC', sql: 'COALESCE(s.isverified, 0)', options: [['0', 'In Progress'], ['1', 'Approved'], ['2', 'Failed']] });
  }
  if (!/isactive/.test(where)) {
    f.push({ key: 'active', label: 'Status', sql: "CASE WHEN COALESCE(s.isactive, false) THEN 'active' ELSE 'inactive' END",
      options: [['active', 'Active'], ['inactive', 'Inactive']] });
  }
  if (!temp) f.push({ key: 'sell', label: 'Online / Offline', sql: SELL_MODE, options: [['Online', 'Online'], ['Offline', 'Offline']] });
  f.push({ key: 'disc', label: 'Discount', sql: `CASE WHEN COALESCE(s.sellmrp, 0) > ${SELLING} THEN 'yes' ELSE 'no' END`,
    options: [['yes', 'With discount'], ['no', 'No discount']] });
  if (!temp) {
    f.push({ key: 'offer', label: 'Offer',
      sql: `CASE WHEN s.offer_type IS NULL OR (s.offer_end_at IS NOT NULL AND s.offer_end_at < NOW()) THEN 'no'
                 WHEN s.offer_start_at IS NOT NULL AND s.offer_start_at > NOW() THEN 'scheduled' ELSE 'yes' END`,
      options: [['yes', 'On offer now'], ['scheduled', 'Offer scheduled'], ['no', 'No offer']] });
    f.push({ key: 'cp', label: 'CP Points', sql: "CASE WHEN COALESCE(gm.cashback_points, 0) > 0 THEN 'yes' ELSE 'no' END",
      options: [['yes', 'With CP points'], ['no', 'No CP points']] });
  }
  return f;
}
const prod = (group, slug, title, where, actions = [], temp = '', extraCols = []) => page(slug, {
  title, group, where, actions, id: 's.sprid', date: 's.createddate',
  // One row per product (its colours / sizes together), opened in View Details to review each variant. Counted over
  // the variants this page lists: _n variants here, _pending waiting for QC, _q total stock, _pmin / _pmax price range.
  // ?variants=1 lists every variant (CSV export).
  groupBy: {
    key: 's.mprid',
    aggs: [
      ['_n', 'COUNT(*)'],
      ['_pending', 'COUNT(*) FILTER (WHERE COALESCE(s.isverified, 0) = 0)'],
      ['_failed', 'COUNT(*) FILTER (WHERE s.isverified = 2)'],
      ['_active', 'COUNT(*) FILTER (WHERE COALESCE(s.isactive, false))'],
      ['_q', 'SUM(COALESCE(s.stocknet, 0))'],
      ['_pmin', `MIN(${SELLING})`],
      ['_pmax', `MAX(${SELLING})`],
      ['_mrpmax', 'MAX(COALESCE(s.sellmrp, 0))'],
      // latest activity of any size (added / edited / reviewed): the list shows the most recently touched product first
      ['_last', temp ? 'MAX(s.sprid)::numeric' : 'EXTRACT(EPOCH FROM MAX(COALESCE(s.modifydate, s.createddate)))::numeric'],
      ['_colors', "string_agg(DISTINCT NULLIF(trim(s.color), ''), ', ')"],
      ['_sizes', "string_agg(DISTINCT NULLIF(trim(s.size), ''), ', ')"],
      ['_oflive', temp ? '0' : 'COUNT(*) FILTER (WHERE s.offer_type IS NOT NULL)'],
      ['_ofw', temp ? '0' : `COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM dbo.commerza_product_price_requests r
        WHERE r.sprid = s.sprid AND r.kind = 'offer' AND r.status = 'pending'))`],
    ],
  },
  // GST rate and cashback points live in commerza_product_meta (live products only; draft _temp rows have none).
  from: `ims_subproduct${temp} s JOIN ims_masterproduct${temp} p ON p.mprid = s.mprid LEFT JOIN portal_master m ON m.pmid = p.companyid LEFT JOIN product_category c ON c.catid = p.catid
    LEFT JOIN commerza_shop_details sd ON sd.pmid = p.companyid${temp ? '' : ' LEFT JOIN commerza_product_meta gm ON gm.sprid = s.sprid'}`,
  cols: [['id', 'ID', 's.sprid'], ['mprid', 'Product ID', 's.mprid'], ['t', 'Product', 'p.producttitle'], ['code', 'Code', 's.subprcode'],
  ['sku', 'SKU', 's.prskucode'], ['color', 'Color', 's.color'], ['colorHex', 'Color Hex', temp ? "''" : 's.color_hex'], ['size', 'Size', 's.size'],
  ['img', 'Image', 's.productimages'],
  ['variants', 'Variants', temp
    ? `(SELECT COUNT(*)::int FROM ims_subproduct${temp} v WHERE v.mprid = s.mprid)`
    : '(SELECT COUNT(*)::int FROM ims_subproduct v WHERE v.mprid = s.mprid AND COALESCE(v.isverified, 0) <> 3)'],
  ['m', 'Shop', 'm.companyname'], ['gstin', 'Shop GSTIN', "COALESCE(sd.gst_number, '')"], ['c', 'Category', 'c.catname'],
  ['mrp', 'MRP', 'COALESCE(s.sellmrp, 0)', 'money'], ['p', 'Selling Price', SELLING, 'money'],
  ['disc', 'Discount %', `CASE WHEN COALESCE(s.sellmrp, 0) > 0 AND ${SELLING} < s.sellmrp THEN ROUND((s.sellmrp - ${SELLING}) * 100 / s.sellmrp, 2) ELSE 0 END`],
  ['hsn', 'HSN', temp ? "COALESCE(s.hsn, '')" : "COALESCE(NULLIF(s.hsn, ''), gm.hsn_code, '')"],
  ['gst', 'GST %', temp ? 'NULL::numeric' : 'gm.gst_rate'],
  ['cp', 'CP Points', temp ? 'NULL::numeric' : 'COALESCE(gm.cashback_points, 0)'],
  ['q', 'Stock', 's.stocknet'],
  ['sell', 'Online / Offline', temp ? 'NULL::text' : SELL_MODE],
  ['qc', 'QC', "CASE COALESCE(s.isverified,0) WHEN 1 THEN 'Approved' WHEN 2 THEN 'Failed' WHEN 3 THEN 'Deleted' ELSE 'In Progress' END", 'status'],
  ['st', 'Status', activeCase('COALESCE(s.isactive,false)'), 'status'], ...offerCols(temp),
  // Price / offer changes of a live product waiting for admin (Price / Offer Changes page); the live price stays until then.
  ['pc', 'Price change waiting', temp ? '0' : "(SELECT COUNT(*)::int FROM dbo.commerza_product_price_requests r WHERE r.sprid = s.sprid AND r.status = 'pending')"],
  // A new offer the seller asked for, waiting on Price / Offer Changes: { offerType, offerValue, startDate, endDate, ... }.
  ['ofw', 'Offer waiting', temp ? 'NULL::jsonb' : `(SELECT r.offer_json FROM dbo.commerza_product_price_requests r
    WHERE r.sprid = s.sprid AND r.kind = 'offer' AND r.status = 'pending' ORDER BY r.id DESC LIMIT 1)`],
  // The same for any variant of the product (grouped rows).
  ['pcAll', 'Price changes waiting (product)', temp ? '0' : `(SELECT COUNT(*)::int FROM dbo.commerza_product_price_requests r
    JOIN ims_subproduct pv ON pv.sprid = r.sprid WHERE pv.mprid = s.mprid AND r.status = 'pending')`],
  ...extraCols],
  filters: productFilters(where, temp),
  sorts: {
    oldest: { label: 'Oldest first', sql: 's.sprid ASC' },
    name: { label: 'Name A–Z', sql: 'lower(p.producttitle) ASC' },
    price_low: { label: 'Price: low to high', sql: `${SELLING} ASC` },
    price_high: { label: 'Price: high to low', sql: `${SELLING} DESC` },
    disc_high: { label: 'Biggest discount', sql: `CASE WHEN COALESCE(s.sellmrp, 0) > 0 THEN (s.sellmrp - ${SELLING}) / s.sellmrp ELSE 0 END DESC` },
    stock_low: { label: 'Stock: low to high', sql: 'COALESCE(s.stocknet, 0) ASC' },
    stock_high: { label: 'Stock: high to low', sql: 'COALESCE(s.stocknet, 0) DESC' },
    ...(temp ? {} : { cp_high: { label: 'Most CP points', sql: 'COALESCE(gm.cashback_points, 0) DESC' } }),
  },
});
const pApprove = { label: 'Approve', api: ['PATCH', '/api/admin/products/:id/review', { action: 'approve' }] };
const pReject = { label: 'Reject', api: ['PATCH', '/api/admin/products/:id/review', { action: 'reject' }], ask: 'Reason for rejecting', askKey: 'remark', danger: true };
const pActivate = { label: 'Activate', api: ['PATCH', '/api/admin/products/:id/toggle-active', { isactive: true }] };
const pDeactivate = { label: 'Deactivate', api: ['PATCH', '/api/admin/products/:id/toggle-active', { isactive: false }], danger: true };
const RAW = 'Raw Products';
const READY = 'Ready Products';
// Products from a seller's Excel upload (commerza_product_meta.upload_id) are approved at upload and listed on their own
// page; the Raw lists below show only products added one by one.
const SINGLE = 'gm.upload_id IS NULL';
prod(RAW, 'single-listing', 'Single List', `COALESCE(s.isverified,0) <> 3 AND ${SINGLE}`, [pApprove, pReject]);
prod(RAW, 'uploaded-products', 'Excel Uploaded Products', 'COALESCE(s.isverified,0) <> 3 AND gm.upload_id IS NOT NULL',
  [pActivate, pDeactivate, pReject], '',
  [['file', 'Upload File', "COALESCE((SELECT u.file_name FROM commerza_product_file_uploads u WHERE u.id = gm.upload_id), '')"]]);
// Products a seller has put on offer (Add / Edit Product → Offer, or Offer Products); ended offers are reset within minutes.
// Also offers still waiting for admin (approved on Price / Offer Changes), so a new offer shows here at once.
prod(RAW, 'offer-listing', 'Offer Products', `COALESCE(s.isverified,0) <> 3 AND (s.offer_type IS NOT NULL OR EXISTS (
  SELECT 1 FROM dbo.commerza_product_price_requests r WHERE r.sprid = s.sprid AND r.kind = 'offer' AND r.status = 'pending'))`);
page('bulk-listing', {
  title: 'Bulk List', group: RAW, from: 'excel_product e LEFT JOIN portal_master m ON m.pmid = e.branchid', id: 'e.id', date: 'e.createddate',
  cols: [['id', 'ID', 'e.id'], ['code', 'Code', 'e.code'], ['t', 'Product', 'e.producttitle'], ['m', 'Merchant', 'm.companyname'], ['p', 'Price', 'e.sellmrp', 'money'],
  ['s', 'Stock', 'e.stockin'], ['err', 'Error', 'e.errorreason'], ['d', 'Uploaded', 'e.createddate', 'date']]
});
prod(RAW, 'draft-listing', 'Draft List', '1=1', [], '_temp');
prod(RAW, 'unapproved-product', 'QC In-Progress List', `COALESCE(s.isverified,0) = 0 AND ${SINGLE}`, [pApprove, pReject]);
prod(RAW, 'qcfailed-listing', 'QC Failed List', `s.isverified = 2 AND ${SINGLE}`, [pApprove]);
// Deleted by the seller (Product List / Upload History / file delete or replace): read only, kept for the record.
prod(RAW, 'deleted-products', 'Deleted Products', 's.isverified = 3', [], '', [['del', 'Deleted On', 's.modifydate', 'datetime']]);
prod(READY, 'ready-listing', 'Ready List', 's.isverified = 1', [pActivate, pDeactivate, pReject]);
prod(READY, 'manage-products', 'Active List', 's.isverified = 1 AND s.isactive', [pDeactivate]);
prod(READY, 'deactive-product-list', 'Incomplete List', "s.isverified = 1 AND (COALESCE(s.productimages,'') = '' OR COALESCE(s.sellmrp,0) <= 0)", [pDeactivate, pReject]);
prod(READY, 'deactive-products', 'Block List', 's.isverified = 1 AND NOT COALESCE(s.isactive,false)', [pActivate]);
page('review-master', {
  title: 'Review Master', group: READY, from: 'tbl_reviewmaster r', id: 'r.rwid', date: 'r.date',
  status: { sql: 'r.status::text', options: [['1', 'Approved'], ['2', 'Pending'], ['0', 'Rejected']] },
  actions: { approve: act('Approve', 'UPDATE tbl_reviewmaster SET status = 1 WHERE rwid = @id'), reject: act('Reject', 'UPDATE tbl_reviewmaster SET status = 0 WHERE rwid = @id', true) },
  cols: [['n', 'Name', 'r.name'], ['e', 'Email', 'r.emailid'], ['t', 'Title', 'r.reviewtitle'], ['x', 'Review', 'r.reviewdesc'], ['s', 'Stars', 'r.stars'], ['d', 'Date', 'r.date', 'date'],
  ['st', 'Status', "CASE r.status WHEN 1 THEN 'Approved' WHEN 0 THEN 'Rejected' ELSE 'Pending' END", 'status']]
});

// ---- Courier
const COURIER = 'Courier Managemant';
const YES_NO = [['1', 'Yes'], ['0', 'No']];
const yn = (c) => `CASE WHEN ${c} = 1 THEN 'Yes' ELSE 'No' END`;
const pin = {
  group: COURIER, table: 'tbl_courierpincodes', pk: 'tcpid', from: 'tbl_courierpincodes p', id: 'p.tcpid', defaults: { tlpid: 0, active: 1 }, stamp: 'createddate', unique: ['pincode'],
  fields: [['pincode', 'Pincode', { required: true, pattern: '^[1-9][0-9]{5}$', hint: '6 digits' }], ['city', 'City', { required: true, max: 100 }], ['state', 'State', { required: true, max: 100 }],
  ['region', 'Region', { max: 100 }], ['deliverytype', 'Delivery Type', { max: 50 }],
  ...[['prepaid', 'Prepaid'], ['cod', 'COD'], ['reversepickup', 'Reverse Pickup'], ['pickup', 'Pickup']].map(([k, l]) => [k, l, { type: 'int', options: YES_NO, required: true }])]
};
page('add-courier-pincode', { ...pin, title: 'Add Courier Pincode', list: false });
page('courier-pincode-list', {
  ...pin, title: 'Courier Pincode List', noCreate: true, date: 'p.createddate', actions: toggle(`UPDATE tbl_courierpincodes SET ${flip('active')} WHERE tcpid = @id`),
  cols: [['pincode', 'Pincode', 'p.pincode'], ['city', 'City', 'p.city'], ['state', 'State', 'p.state'], ['region', 'Region', 'p.region'], ['prepaid', 'Prepaid', yn('p.prepaid')],
  ['cod', 'COD', yn('p.cod')], ['rp', 'Reverse Pickup', yn('p.reversepickup')], ['pk', 'Pickup', yn('p.pickup')], ['st', 'Status', activeCase('p.active = 1'), 'status']]
});
page('bulk-upload-pincode', { ...pin, title: 'Bulk Upload Pincode', bulk: true, list: false });
const uploadLog = (slug, title, group, table, id) => page(slug, {
  title, group, from: `${table} l`, id: `l.${id}`, date: 'l.activitydate',
  cols: [['r', 'Request ID', 'l.requestid'], ['f', 'File', 'l.excelfile'], ['t', 'Uploaded', 'l.totaluploadedrecords'], ['e', 'Errors', 'l.totalerrorrecords'], ['d', 'Date', 'l.activitydate', 'datetime']]
});
uploadLog('bulk-upload-pincode-history', 'Bulk Pincode History', COURIER, 'tbl_uploadedpincodeexcellog', 'tupelid');
page('courier-services', {
  title: 'Courier Services', group: COURIER, table: 'tbl_courierservices', pk: 'tcsid', from: 'tbl_courierservices s', id: 's.tcsid', date: 's.createddate',
  defaults: { active: 1 }, stamp: 'createddate', unique: ['courierservice'], fields: [['courierservice', 'Courier Service', { required: true, max: 100 }]],
  cols: [['n', 'Courier Service', 's.courierservice'], ['d', 'Created', 's.createddate', 'date'], ['st', 'Status', activeCase('s.active = 1'), 'status']],
  actions: toggle(`UPDATE tbl_courierservices SET ${flip('active')} WHERE tcsid = @id`)
});

// ---- Orders
const ORDERS = 'Orders Management';
const setStatus = (label, status, danger = false) => ({ label, api: ['PATCH', '/api/admin/orders/:id/status', { status }], danger });
const cancel = setStatus('Cancel', 'cancelled', true);
const order = (slug, title, statuses, actions = []) => page(slug, {
  title, group: ORDERS, from: 'commerza_orders o LEFT JOIN portal_master m ON m.pmid = o.pmid', id: 'o.id', date: 'o.created_at', actions,
  where: `o.fulfillment_status IN (${statuses.map((s) => `'${s}'`).join(',')})`,
  cols: [['no', 'Order ID', 'o.order_number'], ['c', 'Customer', 'o.customer_name'], ['p', 'Mobile', 'o.customer_phone'], ['m', 'Merchant', 'm.companyname'],
  ['d', 'Order Date', 'o.created_at', 'datetime'], ['pay', 'Payment', 'o.payment_status', 'status'], ['t', 'Total', 'o.total_amount', 'money'], ['st', 'Status', 'o.fulfillment_status', 'status']]
});
order('new-order', 'New Orders', ['pending'], [setStatus('Accept', 'accepted'), cancel]);
order('pack-order', 'Pack Orders', ['accepted'], [setStatus('Mark packed', 'preparing'), cancel]);
order('handover-order', 'Handover Orders', ['preparing'], [setStatus('Hand over', 'shipped'), cancel]);
order('intransit-order', 'In Transit Orders', ['shipped', 'out_for_delivery'], [setStatus('Mark delivered', 'delivered')]);
order('completed-order', 'Completed Orders', ['delivered']);
order('cancel-order', 'Cancellations', ['cancelled'],
  [{ label: 'Mark refunded', api: ['PATCH', '/api/admin/orders/:id/refund', {}], ask: 'Reference of the refund you already paid (bank or gateway)', askKey: 'reference' }]);
order('hold-order', 'Hold Orders', ['on_hold', 'hold']);
page('downloadedorderexcel', {
  title: 'D/W Order Excel', group: ORDERS, from: 'tbl_downloaded_courierpartner_excel e', id: 'e.cpdeh', date: 'e.uploaded_date',
  cols: [['o', 'Order ID', 'e.orderid'], ['i', 'Item', 'e.item_name'], ['q', 'Pieces', 'e.no_of_piece'], ['c', 'Customer', 'e.customer_name'], ['ci', 'City', 'e.shipping_city'],
  ['pin', 'Pincode', 'e.shipping_pincode'], ['v', 'Invoice Value', 'e.invoice_value', 'money'], ['dk', 'Docket', 'e.docketno'], ['st', 'Status', 'e.status', 'status'], ['d', 'Date', 'e.uploaded_date', 'date']]
});
uploadLog('uploadedorderexcel', 'Uploaded Order Excel', ORDERS, 'tbl_uploaded_courier_excellog', 'id');

// ---- Utility recharges (view only)
[['prepaid-recharge', 'Mobile Prepaid', 'prepaid', 'tcprid'], ['postpaid-recharge', 'Mobile Postpaid', 'postpaid', 'tcprid'], ['dth-recharge', 'DTH', 'dth', 'tcdrid'],
['data-card', 'Data Card', 'datacard', 'tcdcrid'], ['land-line', 'Landline', 'landline', 'tclrid'], ['broadband', 'Broadband', 'broadband', 'tcbrid'],
['electricity-recharge', 'Electricity', 'electricity', 'tcerid'], ['gas-recharge', 'Gas', 'gas', 'tcgrid'], ['water', 'Water', 'water', 'tcwrid'],
].forEach(([slug, title, t, pk]) => page(slug, {
  title, group: 'Utility Management', readOnly: true, id: `r.${pk}`, date: 'r.rechargedate',
  from: `tbl_customer_${t}_recharges r LEFT JOIN tbl_customerlogin c ON c.clid = r.clid`,
  cols: [['c', 'Customer', 'c.loginid'], ['n', 'Mobile / Account No', 'r.mobileno'], ['o', 'Operator', 'r.operatorname'], ['a', 'Amount', 'r.rechargeamount', 'money'],
  ['d', 'Date', 'r.rechargedate', 'datetime'], ['tx', 'Transaction ID', 'r.transactionid'], ['api', 'API Txn ID', 'r.apitransactionid'],
  ['st', 'Status', 'r.rechargestatus', 'status'], ['rm', 'Remark', 'r.responseremarks']]
}));

// ---- Location. The legacy "city" table was not migrated, so cities live in commerza_cities.
const LOC = 'Location Master';
const states = { type: 'int', required: true, lookup: 'SELECT sid AS value, statename AS label FROM state ORDER BY statename' };
page('addstate', {
  title: 'Add State', group: LOC, table: 'state', pk: 'sid', maxId: true, from: 'state s', id: 's.sid', defaults: { cid: 96, sactive: true }, unique: ['statename'],
  fields: [['statename', 'State Name', { required: true, max: 100 }], ['scode', 'State Code', { max: 2, upper: true }]],
  cols: [['sid', 'ID', 's.sid'], ['n', 'State', 's.statename'], ['c', 'Code', 's.scode'], ['st', 'Status', activeCase('s.sactive'), 'status']],
  actions: toggle('UPDATE state SET sactive = NOT COALESCE(sactive,false) WHERE sid = @id')
});
page('addcity', {
  title: 'Add City', group: LOC, table: 'commerza_cities', pk: 'ctid_col', from: 'commerza_cities c LEFT JOIN state s ON s.sid = c.sid', id: 'c.ctid_col', unique: ['sid', 'cityname'],
  fields: [['sid', 'State', states], ['cityname', 'City Name', { required: true, max: 100 }]],
  cols: [['n', 'City', 'c.cityname'], ['s', 'State', 's.statename'], ['st', 'Status', activeCase('c.active'), 'status']],
  actions: toggle('UPDATE commerza_cities SET active = NOT active WHERE ctid_col = @id')
});
page('add-area', {
  title: 'Add Area', group: LOC, table: 'area_master', pk: 'aid', id: 'a.aid', defaults: { cid: 96, cactive: 1 }, unique: ['ctid_col', 'areaname'],
  from: 'area_master a LEFT JOIN state s ON s.sid = a.sid LEFT JOIN commerza_cities c ON c.ctid_col = a.ctid_col',
  fields: [['sid', 'State', states], ['ctid_col', 'City', { type: 'int', required: true, lookup: "SELECT c.ctid_col AS value, c.cityname || COALESCE(', ' || s.statename, '') AS label FROM commerza_cities c LEFT JOIN state s ON s.sid = c.sid WHERE c.active ORDER BY 2" }],
  ['areaname', 'Area Name', { required: true, max: 100 }], ['pincode', 'Pincode', { required: true, pattern: '^[1-9][0-9]{5}$', hint: '6 digits' }]],
  check: ['SELECT 1 FROM commerza_cities WHERE ctid_col = @ctid_col AND sid = @sid', 'That city is not in the selected state'],
  cols: [['n', 'Area', 'a.areaname'], ['c', 'City', 'c.cityname'], ['s', 'State', 's.statename'], ['p', 'Pincode', 'a.pincode'], ['st', 'Status', activeCase('a.cactive = 1'), 'status']],
  actions: toggle(`UPDATE area_master SET ${flip('cactive')} WHERE aid = @id`)
});

// ---- Master settings
const SET = 'Master Settings';
page('admin-bank-details', {
  title: 'Admin Bank Details', group: SET, table: 'tbl_admin_bankdetails', pk: 'tabdid', from: 'tbl_admin_bankdetails b', id: 'b.tabdid',
  defaults: { active: 1, status: 1 }, stamp: 'date', unique: ['accountno'],
  fields: [['accountholdername', 'Account Holder', { required: true, max: 100 }], ['accountno', 'Account No', { required: true, pattern: '^[0-9]{6,20}$', hint: '6-20 digits' }],
  ['bankname', 'Bank', { required: true, max: 100 }], ['branchname', 'Branch', { required: true, max: 100 }], ['ifsccode', 'IFSC', { required: true, upper: true, pattern: '^[A-Z]{4}0[A-Z0-9]{6}$', hint: 'e.g. SBIN0001234' }]],
  cols: [['h', 'Account Holder', 'b.accountholdername'], ['a', 'Account No', 'b.accountno'], ['b', 'Bank', 'b.bankname'], ['br', 'Branch', 'b.branchname'], ['i', 'IFSC', 'b.ifsccode'],
  ['st', 'Status', activeCase('b.active = 1'), 'status']],
  actions: toggle(`UPDATE tbl_admin_bankdetails SET ${flip('active')} WHERE tabdid = @id`)
});
page('tax-management', {
  title: 'Tax Management', group: SET, table: 'tbl_vat_categories', pk: 'vcid', from: 'tbl_vat_categories v', id: 'v.vcid',
  defaults: { active: true }, stamp: 'activitydatetime', unique: ['vattitle'],
  fields: [['vattitle', 'Tax Title', { required: true, max: 100 }], ['vatpercvalue', 'Tax %', { type: 'number', required: true, maxValue: 100 }]],
  cols: [['t', 'Tax Title', 'v.vattitle'], ['p', 'Tax %', 'v.vatpercvalue'], ['st', 'Status', activeCase('v.active'), 'status']],
  actions: toggle('UPDATE tbl_vat_categories SET active = NOT COALESCE(active,false) WHERE vcid = @id')
});

// ---- Product settings
const PS = 'Product Settings';
const look = (lookup) => ({ type: 'int', required: true, lookup });
const groups = look('SELECT gmid AS value, groupname AS label FROM tbl_categorygroupmaster ORDER BY groupname');
const cats = look('SELECT catid AS value, catname AS label FROM product_category ORDER BY catname');
const subs = look("SELECT s.scatid AS value, c.catname || ' / ' || s.scatname AS label FROM product_subcategory s JOIN product_category c ON c.catid = s.catid ORDER BY 2");
const image = ['image_url', 'Image URL', { max: 500, notNull: true }];
const cat = {
  group: PS, table: 'product_category', pk: 'catid', maxId: true, from: 'product_category c LEFT JOIN tbl_categorygroupmaster g ON g.gmid = c.gmid', id: 'c.catid',
  defaults: { catactive: true }, unique: ['catname'], fields: [['gmid', 'Category Group', groups], ['catname', 'Category Name', { required: true, max: 100 }], image],
  cols: [['id', 'ID', 'c.catid'], ['n', 'Category', 'c.catname'], ['g', 'Group', 'g.groupname'], ['st', 'Status', activeCase('c.catactive'), 'status']],
  actions: toggle('UPDATE product_category SET catactive = NOT COALESCE(catactive,false) WHERE catid = @id')
};
page('add-product', { ...cat, title: 'Add Category', list: false });
page('category-list', { ...cat, title: 'Category List', noCreate: true });
const sub = {
  group: PS, table: 'product_subcategory', pk: 'scatid', maxId: true, from: 'product_subcategory s LEFT JOIN product_category c ON c.catid = s.catid', id: 's.scatid',
  defaults: { scatactive: true }, unique: ['catid', 'scatname'], fields: [['catid', 'Category', cats], ['scatname', 'Subcategory Name', { required: true, max: 100 }], image],
  cols: [['id', 'ID', 's.scatid'], ['n', 'Subcategory', 's.scatname'], ['c', 'Category', 'c.catname'], ['st', 'Status', activeCase('s.scatactive'), 'status']],
  actions: toggle('UPDATE product_subcategory SET scatactive = NOT COALESCE(scatactive,false) WHERE scatid = @id')
};
page('subcatmaster', { ...sub, title: 'Add Subcategory', list: false });
page('subcategory-list', { ...sub, title: 'SubCategory List', noCreate: true });
const ssub = {
  group: PS, table: 'keyword_master', pk: 'kmid', maxId: true, id: 'k.kmid', defaults: { kactive: true }, unique: ['scatid', 'keywordname'],
  from: 'keyword_master k LEFT JOIN product_subcategory s ON s.scatid = k.scatid LEFT JOIN product_category c ON c.catid = k.catid',
  fields: [['catid', 'Category', cats], ['scatid', 'Subcategory', subs], ['keywordname', 'Sub Sub Category Name', { required: true, max: 100 }]],
  check: ['SELECT 1 FROM product_subcategory WHERE scatid = @scatid AND catid = @catid', 'That subcategory is not in the selected category'],
  cols: [['n', 'Sub Sub Category', 'k.keywordname'], ['s', 'Subcategory', 's.scatname'], ['c', 'Category', 'c.catname'], ['st', 'Status', activeCase('k.kactive'), 'status']],
  actions: toggle('UPDATE keyword_master SET kactive = NOT COALESCE(kactive,false) WHERE kmid = @id')
};
page('keyword-add', { ...ssub, title: 'Add Sub Sub Category', list: false });
page('subsubcategory-list', { ...ssub, title: 'Sub-Sub Category List', noCreate: true });
const attr = (slug, title, on) => page(slug, {
  title, group: PS, noEdit: true, id: 'a.id', where: on ? 'a.is_active' : 'NOT a.is_active',
  from: 'commerza_category_attributes a LEFT JOIN product_category c ON c.catid = a.catid',
  ...(on ? {
    table: 'commerza_category_attributes', pk: 'id', unique: ['catid', 'attr_name'], fields: [['catid', 'Category', cats], ['attr_name', 'Attribute Name', { required: true, max: 80 }],
    ['input_type', 'Input Type', { required: true, options: [['text', 'Text'], ['number', 'Number']] }]]
  } : {}),
  cols: [['n', 'Attribute', 'a.attr_name'], ['c', 'Category', 'c.catname'], ['t', 'Input Type', 'a.input_type'], ['r', 'Required', "CASE WHEN a.is_required THEN 'Yes' ELSE 'No' END"],
  ['st', 'Status', activeCase('a.is_active'), 'status']],
  actions: { toggle: act(on ? 'Deactivate' : 'Activate', `UPDATE commerza_category_attributes SET is_active = ${!on} WHERE id = @id`, on) }
});
attr('manage-dropdown-list', 'Manage Attribute', true);
attr('deactivated-attribute-list', 'Deactive Attribute List', false);
const link = { max: 500, pattern: '^(https?://|/)', hint: 'starts with http://, https:// or /' };
page('home-page-banners', {
  title: 'Web Banner', group: PS, table: 'tbl_homepagebanners', pk: 'brid', from: 'tbl_homepagebanners b', id: 'b.brid', defaults: { status: 1 }, stamp: 'createdate',
  fields: [['title', 'Title', { required: true, max: 200 }], ['url', 'Image URL', { ...link, required: true }], ['target_source', 'Target', { max: 20 }]],
  cols: [['t', 'Title', 'b.title'], ['u', 'Image URL', 'b.url'], ['l', 'Target', 'b.target_source'], ['d', 'Created', 'b.createdate', 'date'], ['st', 'Status', activeCase('b.status = 1'), 'status']],
  actions: toggle(`UPDATE tbl_homepagebanners SET ${flip('status')} WHERE brid = @id`)
});

// ---- Who may use which page. super_admin may use all; a page not listed here is super_admin only.
// Roles follow ROUTE_ROLES in adminAccess.js. "write" covers add, edit, ticket replies and SQL actions;
// actions that call other /api/admin routes are checked by those routes.
const grant = (slugs, read, write = []) => slugs.forEach((slug) => {
  if (!pages[slug]) throw new Error(`Unknown backoffice page ${slug}`);
  pages[slug].access = { read, write };
});
const inGroup = (group) => Object.values(pages).filter((p) => p.group === group).map((p) => p.slug);
grant(inGroup('Support Center'), ['support'], ['support']);
grant(['approvedmerchnt', 'businesskyc', 'unverified-merchant', 'blocked-merchant'], ['moderator', 'support']);
grant(inGroup('Merchant Payments'), ['finance']);
grant([...inGroup(RAW), ...inGroup(READY)], ['moderator', 'support']);
grant(['review-master'], ['moderator', 'support'], ['moderator']);
grant(inGroup(ORDERS), ['moderator', 'finance', 'support']);
grant(['downloadedorderexcel', 'uploadedorderexcel'], ['support']);
grant(['category-list', 'subcategory-list', 'subsubcategory-list', 'manage-dropdown-list', 'deactivated-attribute-list'], ['moderator']);

const canWrite = (def, role) => role === 'super_admin' || Boolean(def.access && def.access.write.includes(role));
/** Form-only pages are useful only to someone who may submit them. */
const canRead = (def, role) => canWrite(def, role) || Boolean(def.list !== false && def.access && def.access.read.includes(role));

module.exports = { pages, canRead, canWrite };
