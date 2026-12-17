'use strict';

/**
 * Commerzaa's own tax invoices (Commerza Global Pvt Ltd billing a business, e.g. a package or service).
 * Not the shop-to-customer order invoices; those are in orderInvoice.js.
 *
 * Numbering: CGPL/26-27/01, CGPL/26-27/02, ... Restarts at 01 every financial year (1 April, IST),
 * so the first invoice dated on or after 1 April 2027 is CGPL/27-28/01. The financial year comes from the
 * invoice date, not from today. Numbers are taken from a locked counter row (no gaps, no duplicates: GST rule 46).
 * A cancelled invoice keeps its number (it is not reused).
 *
 * Tax: the customer's state code (from their GSTIN, else the chosen state) is the place of supply.
 * Same state as the company (32 Kerala) → CGST + SGST, otherwise IGST.
 */

const db = require('../db');
const { findState, finYear, amountInWords } = require('./orderInvoice');

const DB = 'shopping';

const env = (k, d) => (process.env[k] && String(process.env[k]).trim()) || d;
const COMPANY = {
  brand: env('COMPANY_INVOICE_BRAND', 'COMMERZAA'),
  tagline: env('COMPANY_INVOICE_TAGLINE', 'CONNECTING STORES & INSTANT DELIVERY'),
  name: env('COMPANY_INVOICE_NAME', 'COMMERZA GLOBAL PRIVATE LIMITED'),
  address: env('COMPANY_INVOICE_ADDRESS', 'Pee Vees Building,18/448, Opp: Bharat Pump, Thrissur Road, Valanchery, Malappuram, Kerala - 676552'),
  phone: env('COMPANY_INVOICE_PHONE', '9846420005'),
  gstin: env('COMPANY_INVOICE_GSTIN', '32AANCC4493P1Z0'),
  cin: env('COMPANY_INVOICE_CIN', 'U82990KL2026PTC100052'),
  email: env('COMPANY_INVOICE_EMAIL', 'support@commerzaa.com'),
  website: env('COMPANY_INVOICE_WEBSITE', 'www.commerzaa.com'),
  prefix: env('COMPANY_INVOICE_PREFIX', 'CGPL'),
};
COMPANY.stateCode = COMPANY.gstin.slice(0, 2);

const DEFAULT_SAC = '998599';
const RATES = [0, 5, 12, 18, 28, 40];
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

let schemaReady = null;
function ensureCompanyInvoiceSchema() {
  if (!schemaReady) {
    schemaReady = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_company_invoices (
        id SERIAL PRIMARY KEY,
        invoice_number VARCHAR(40) NOT NULL UNIQUE,
        fin_year VARCHAR(4) NOT NULL,
        seq INTEGER NOT NULL,
        invoice_date DATE NOT NULL,
        customer_id VARCHAR(60) NOT NULL DEFAULT '',
        customer_name VARCHAR(200) NOT NULL,
        address TEXT NOT NULL DEFAULT '',
        email VARCHAR(150) NOT NULL DEFAULT '',
        phone VARCHAR(30) NOT NULL DEFAULT '',
        gstin VARCHAR(20) NOT NULL DEFAULT '',
        state_code VARCHAR(2) NOT NULL DEFAULT '32',
        pmid BIGINT,
        items JSONB NOT NULL DEFAULT '[]',
        taxable_total NUMERIC(14,2) NOT NULL DEFAULT 0,
        cgst NUMERIC(14,2) NOT NULL DEFAULT 0,
        sgst NUMERIC(14,2) NOT NULL DEFAULT 0,
        igst NUMERIC(14,2) NOT NULL DEFAULT 0,
        round_off NUMERIC(8,2) NOT NULL DEFAULT 0,
        grand_total NUMERIC(14,2) NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        cancel_reason TEXT NOT NULL DEFAULT '',
        created_by VARCHAR(150) NOT NULL DEFAULT '',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        cancelled_at TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_company_invoices_fy_seq
        ON dbo.commerza_company_invoices (fin_year, seq);
      -- Where an automatic invoice came from ('package_request' + commerza_member_package_requests.id); manual = ''.
      ALTER TABLE dbo.commerza_company_invoices ADD COLUMN IF NOT EXISTS source VARCHAR(30) NOT NULL DEFAULT '';
      ALTER TABLE dbo.commerza_company_invoices ADD COLUMN IF NOT EXISTS source_id INTEGER;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_commerza_company_invoices_source
        ON dbo.commerza_company_invoices (source, source_id) WHERE source_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS dbo.commerza_company_invoice_counters (
        fin_year VARCHAR(4) PRIMARY KEY,
        last_no INTEGER NOT NULL DEFAULT 0
      );
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

/** "2627" + 1 → "CGPL/26-27/01". Two digits at least; 100 and on print in full. */
function formatNumber(fy, seq, prefix = COMPANY.prefix) {
  return `${prefix}/${fy.slice(0, 2)}-${fy.slice(2)}/${String(seq).padStart(2, '0')}`;
}

/** "2026-04-02" (or a Date) → Date at IST midnight-safe noon, so the day never shifts. */
function parseInvoiceDate(v) {
  if (!v) return new Date();
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 6, 30)); // 12:00 IST
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
const isoDay = (d) => new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 10);

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Checks the form and works out every amount. Throws (status 400) on bad input.
 * body: { invoiceDate, customerId, customerName, address, email, phone, gstin, stateCode, pmid,
 *         pricesIncludeGst, notes, items: [{ description, sac, qty, rate, gstRate }] }
 */
function computeInvoice(body = {}) {
  const date = parseInvoiceDate(body.invoiceDate);
  if (!date) throw bad('Enter a valid invoice date');
  if (date.getTime() > Date.now() + 86400000) throw bad('Invoice date cannot be in the future');

  const customerName = text(body.customerName, 200);
  if (!customerName) throw bad('Customer name is required');
  const gstin = text(body.gstin, 20).toUpperCase().replace(/\s/g, '');
  if (gstin && !GSTIN_RE.test(gstin)) throw bad('GSTIN is not valid (15 characters, e.g. 32AANCC4493P1Z0)');
  const state = gstin ? findState(gstin.slice(0, 2)) : findState(body.stateCode || COMPANY.stateCode);
  if (!state) throw bad('Choose the customer\'s state');
  const email = text(body.email, 150);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Email is not valid');

  const inclusive = body.pricesIncludeGst === true || body.pricesIncludeGst === 'true';
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) throw bad('Add at least one item');
  if (rawItems.length > 50) throw bad('At most 50 items');

  const interState = state.code !== COMPANY.stateCode;
  const items = rawItems.map((it, i) => {
    const n = i + 1;
    const description = text(it.description, 300);
    if (!description) throw bad(`Item ${n}: description is required`);
    const sac = text(it.sac, 10).replace(/\s/g, '') || DEFAULT_SAC;
    if (!/^\d{4,8}$/.test(sac)) throw bad(`Item ${n}: SAC/HSN code must be 4 to 8 digits`);
    const qty = Number(it.qty ?? 1);
    if (!(qty > 0) || qty > 100000) throw bad(`Item ${n}: quantity must be more than 0`);
    const rate = Number(it.rate);
    if (!(rate >= 0) || rate > 1e9) throw bad(`Item ${n}: enter the rate`);
    const gstRate = Number(it.gstRate ?? 18);
    if (!RATES.includes(gstRate)) throw bad(`Item ${n}: GST rate must be one of ${RATES.join(', ')}%`);

    const gross = rate * qty;
    const taxable = round2(inclusive ? (gross * 100) / (100 + gstRate) : gross);
    const unitRate = round2(taxable / qty);
    const tax = round2((taxable * gstRate) / 100);
    const cgst = interState ? 0 : round2(tax / 2);
    const sgst = interState ? 0 : round2(tax - cgst);
    const igst = interState ? tax : 0;
    return { description, sac, qty, rate: unitRate, gstRate, taxable, cgst, sgst, igst };
  });
  if (items.every((it) => it.taxable === 0)) throw bad('The invoice total cannot be zero');

  const sum = (k) => round2(items.reduce((s, it) => s + it[k], 0));
  const taxableTotal = sum('taxable');
  const cgst = sum('cgst');
  const sgst = sum('sgst');
  const igst = sum('igst');
  const exact = round2(taxableTotal + cgst + sgst + igst);
  const grandTotal = Math.round(exact);
  const roundOff = round2(grandTotal - exact);

  const pmid = Number(body.pmid) > 0 ? Number(body.pmid) : null;
  return {
    invoiceDate: isoDay(date),
    finYear: finYear(date),
    customerId: text(body.customerId, 60),
    customerName,
    address: String(body.address ?? '').trim().slice(0, 600),
    email,
    phone: text(body.phone, 30),
    gstin,
    stateCode: state.code,
    stateName: state.name,
    interState,
    pmid,
    items,
    taxableTotal, cgst, sgst, igst, roundOff, grandTotal,
    notes: String(body.notes ?? '').trim().slice(0, 500),
  };
}

/**
 * Saves a computed invoice with the next number of its financial year, inside transaction `t`.
 * The counter row is locked, so two invoices never get the same number and none is skipped.
 */
async function insertInvoice(t, inv, createdBy = '', source = { type: '', id: null }) {
  await t.exec('INSERT INTO dbo.commerza_company_invoice_counters (fin_year, last_no) VALUES (@fy, 0) ON CONFLICT (fin_year) DO NOTHING', { fy: inv.finYear });
  const last = await t.scalar('SELECT last_no FROM dbo.commerza_company_invoice_counters WHERE fin_year = @fy FOR UPDATE', { fy: inv.finYear });
  // Never behind the highest number already used (e.g. rows added by hand).
  const used = await t.scalar('SELECT COALESCE(MAX(seq), 0)::int FROM dbo.commerza_company_invoices WHERE fin_year = @fy', { fy: inv.finYear });
  const seq = Math.max(Number(last) || 0, Number(used) || 0) + 1;
  await t.exec('UPDATE dbo.commerza_company_invoice_counters SET last_no = @seq WHERE fin_year = @fy', { fy: inv.finYear, seq });
  const number = formatNumber(inv.finYear, seq);
  return t.queryOne(`
    INSERT INTO dbo.commerza_company_invoices
      (invoice_number, fin_year, seq, invoice_date, customer_id, customer_name, address, email, phone, gstin, state_code,
       pmid, items, taxable_total, cgst, sgst, igst, round_off, grand_total, notes, created_by, source, source_id)
    VALUES (@number, @fy, @seq, @date, @customerId, @customerName, @address, @email, @phone, @gstin, @stateCode,
       @pmid, @items::jsonb, @taxable, @cgst, @sgst, @igst, @roundOff, @grand, @notes, @createdBy, @source, @sourceId)
    RETURNING *`, {
    number, fy: inv.finYear, seq, date: inv.invoiceDate, customerId: inv.customerId, customerName: inv.customerName,
    address: inv.address, email: inv.email, phone: inv.phone, gstin: inv.gstin, stateCode: inv.stateCode,
    pmid: inv.pmid, items: JSON.stringify(inv.items), taxable: inv.taxableTotal, cgst: inv.cgst, sgst: inv.sgst,
    igst: inv.igst, roundOff: inv.roundOff, grand: inv.grandTotal, notes: inv.notes, createdBy: text(createdBy, 150),
    source: source.type || '', sourceId: source.id || null,
  });
}

/** Saves the invoice with the next number of its financial year. Returns the stored row. */
async function createInvoice(body, createdBy = '') {
  await ensureCompanyInvoiceSchema();
  const inv = computeInvoice(body);
  return db.tx(DB, (t) => insertInvoice(t, inv, createdBy));
}

const PACKAGE_GST_RATE = RATES.includes(Number(env('PACKAGE_INVOICE_GST_RATE', '18'))) ? Number(env('PACKAGE_INVOICE_GST_RATE', '18')) : 18;

/**
 * Tax invoice for an approved Member Portal business package (commerza_member_package_requests row), issued inside
 * the approval transaction `t` so the package and its invoice are saved together. `amountPaid` is what the member
 * actually paid; package prices include GST, so the taxable value is backed out of it (6000 paid → 5084.75 + 18% GST).
 * Returns the existing invoice if this request already has one, null when nothing was paid.
 * Customer details come from the shop the package opened (pmid), falling back to the member.
 */
async function createPackageInvoice(t, request, member, amountPaid, createdBy = '') {
  const amount = round2(amountPaid);
  if (!(amount > 0)) return null;
  const existing = await t.queryOne(
    "SELECT * FROM dbo.commerza_company_invoices WHERE source = 'package_request' AND source_id = @id", { id: Number(request.id) }
  );
  if (existing) return existing;

  const shop = (request.pmid && await t.queryOne(
    `SELECT pm.companyname, pm.address, pm.pincode, pm.mobileno, pm.comemailid, sd.city, sd.state, sd.gst_number
     FROM dbo.portal_master pm LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     WHERE pm.pmid = @pmid`, { pmid: Number(request.pmid) }
  )) || {};
  const m = member || {};
  const memberName = [m.fname, m.lname].filter(Boolean).join(' ').trim();
  const gstin = String(shop.gst_number || '').trim().toUpperCase().replace(/\s/g, '');
  const state = findState(shop.state) || findState(m.statename) || findState(COMPANY.stateCode);
  const city = shop.city || m.cityname || '';
  const pincode = shop.pincode || m.pincode || '';
  const street = String(shop.address || m.address || '').trim();
  const address = [street, street.toLowerCase().includes(String(city).toLowerCase()) ? '' : city, state?.name, pincode]
    .filter(Boolean).join(', ');
  const email = String(shop.comemailid || request.member_email || m.emailid || '').trim();

  const inv = computeInvoice({
    invoiceDate: isoDay(new Date()),
    customerId: request.member_login || String(request.member_regno || ''),
    customerName: String(shop.companyname || request.member_name || memberName || request.member_login || 'Customer').trim(),
    address,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '',
    phone: shop.mobileno || request.member_mobile || m.mobile || '',
    gstin: GSTIN_RE.test(gstin) ? gstin : '',
    stateCode: state?.code || COMPANY.stateCode,
    pmid: request.pmid,
    pricesIncludeGst: true,
    notes: '',
    items: [{
      description: request.package_name || `${request.business_type} package`,
      // HSN / SAC and GST saved on the package (Package Plans), as they were when the member bought it.
      sac: String(request.hsn_code || '').trim() || DEFAULT_SAC,
      qty: 1,
      rate: amount,
      gstRate: request.gst_rate == null ? PACKAGE_GST_RATE : Number(request.gst_rate),
    }],
  });
  return insertInvoice(t, inv, createdBy, { type: 'package_request', id: Number(request.id) });
}

/** The number the next invoice dated `date` would get (for the form preview). */
async function nextNumber(date) {
  await ensureCompanyInvoiceSchema();
  const fy = finYear(parseInvoiceDate(date) || new Date());
  const [last, used] = await Promise.all([
    db.scalar(DB, 'SELECT last_no FROM dbo.commerza_company_invoice_counters WHERE fin_year = @fy', { fy }),
    db.scalar(DB, 'SELECT COALESCE(MAX(seq), 0)::int FROM dbo.commerza_company_invoices WHERE fin_year = @fy', { fy }),
  ]);
  return { finYear: fy, number: formatNumber(fy, Math.max(Number(last) || 0, Number(used) || 0) + 1) };
}

// ---- Printable page (look shared with the shop order invoices: invoiceLayout.js) -------------
const L = require('./invoiceLayout');
const { esc, num, ddmmyyyy, pct } = L;

/** Row from commerza_company_invoices (or computeInvoice output) → the same shape. */
function normalize(row) {
  const items = typeof row.items === 'string' ? JSON.parse(row.items) : row.items || [];
  const state = findState(row.state_code ?? row.stateCode);
  return {
    id: row.id,
    number: row.invoice_number ?? row.number ?? '',
    invoiceDate: row.invoice_date ?? row.invoiceDate,
    customerId: row.customer_id ?? row.customerId ?? '',
    customerName: row.customer_name ?? row.customerName ?? '',
    address: row.address ?? '',
    email: row.email ?? '',
    phone: row.phone ?? '',
    gstin: row.gstin ?? '',
    stateCode: state?.code || '',
    stateName: state?.name || '',
    interState: state ? state.code !== COMPANY.stateCode : false,
    items,
    taxableTotal: Number(row.taxable_total ?? row.taxableTotal ?? 0),
    cgst: Number(row.cgst ?? 0),
    sgst: Number(row.sgst ?? 0),
    igst: Number(row.igst ?? 0),
    roundOff: Number(row.round_off ?? row.roundOff ?? 0),
    grandTotal: Number(row.grand_total ?? row.grandTotal ?? 0),
    notes: row.notes ?? '',
    status: row.status || 'active',
  };
}

/** The company address as printed, one line each (COMPANY_INVOICE_ADDRESS_LINES, "|" between lines). */
const ADDRESS_LINES = env('COMPANY_INVOICE_ADDRESS_LINES', 'Pee Vees Building,18/448|Opp: Bharat Pump, Thrissur Road|Valanchery, Malappuram,|Kerala - 676552')
  .split('|').map((l) => l.trim()).filter(Boolean);

/** Printable A4 page laid out like Commerzaa's tax invoice PDF (CGPL/26-27/01). */
function renderCompanyInvoiceHtml(row, { preview = false, compact = false } = {}) {
  const inv = normalize(row);
  const c = COMPANY;
  const rates = [...new Set(inv.items.map((it) => Number(it.gstRate)))];
  const oneRate = rates.length === 1 ? rates[0] : null;
  const label = (kind, share) => (oneRate === null ? kind : `${kind} @ ${pct(oneRate * share)}`);
  const taxLines = inv.interState
    ? [[label('IGST', 1), inv.igst]]
    : [[label('CGST', 0.5), inv.cgst], [label('SGST', 0.5), inv.sgst]];
  const totalGst = round2(inv.cgst + inv.sgst + inv.igst);
  const itemRows = inv.items.map((it) => `
      <tr>
        <td>${esc(it.description)}${it.ref ? `<div class="m">${esc(it.ref)}</div>` : ''}${oneRate === null ? `<div class="m">GST ${pct(it.gstRate)}</div>` : ''}</td>
        <td>${esc(it.sac)}</td>
        <td>${num(it.qty)}</td>
        <td>${num(it.rate)}</td>
        <td class="r">${num(it.taxable)}</td>
      </tr>`).join('');
  const taxRow = (k, v, cls = '') => `<tr class="tx ${cls}"><td></td><td></td><td colspan="2">${k}</td><td class="r">${v}</td></tr>`;
  const watermark = inv.status === 'cancelled' ? '<div class="wm">CANCELLED</div>' : preview ? '<div class="wm">PREVIEW</div>' : '';
  const to = (k, v) => `<div>${k} : ${esc(v)}</div>`;

  return `<!DOCTYPE html>
<html lang="en"><head>${L.head(`Tax Invoice ${inv.number}`)}</head>
<body>
${L.PRINT_BAR}
<div class="page${compact ? ' compact' : ''}">
  ${watermark}
  ${L.logoBlock()}
  <div class="head">
    <div class="co">
      <div class="n">${esc(c.name)}</div>
      ${ADDRESS_LINES.map((l) => `<div>${esc(l)}</div>`).join('')}
      ${c.phone ? `<div>Contact: ${esc(c.phone)}</div>` : ''}
      ${c.gstin ? `<div class="b">GST : ${esc(c.gstin)}</div>` : ''}
      ${c.cin ? `<div class="b">CIN : ${esc(c.cin)}</div>` : ''}
      ${c.email ? `<div class="e">E MAIL : ${esc(c.email)}</div>` : ''}
    </div>
    <div class="ti">
      <h1>TAX<br>INVOICE</h1>
      <div class="no">${compact && row.numberLabel ? esc(row.numberLabel) : `INVOICE NO: ${esc(inv.number)}`}</div>
      <div class="dt">DATE:<span>${ddmmyyyy(inv.invoiceDate)}</span></div>
      ${c.website ? `<div class="ws">WEBSITE : ${esc(c.website)}</div>` : ''}
    </div>
  </div>
  <div class="to">
    <div class="h">ISSUED TO:</div>
    ${inv.customerId ? `<div class="h">CUSTOMER ID : ${esc(inv.customerId)}</div>` : ''}
    <div class="nm">${esc(inv.customerName)}</div>
    ${to('Address', inv.address)}
    ${to('Email', inv.email)}
    ${to('Contact', inv.phone)}
    ${inv.gstin ? `<div class="g">GST : ${esc(inv.gstin)}</div>` : ''}
  </div>
  <div class="sd"><div class="s">SERVICE DETAILS</div><div class="c">STATE<br>CODE - ${esc(inv.stateCode)}</div></div>
  <table>
    <thead><tr><th>DESCRIPTION</th><th>SAC CODE</th><th>QTY</th><th>RATE</th><th class="r">TAXABLE<br>AMOUNT</th></tr></thead>
    <tbody>
      ${itemRows}
      ${taxLines.map(([k, v]) => taxRow(k, num(v))).join('')}
      ${taxRow('Total GST', num(totalGst), 'gt')}
      ${inv.roundOff ? taxRow('Round off', num(inv.roundOff), 'ro') : ''}
      <tr class="grand"><td colspan="4">GRAND TOTAL</td><td class="r">${num(inv.grandTotal)}-</td></tr>
    </tbody>
  </table>
  <div class="tot">TOTAL&nbsp;&nbsp;${num(inv.grandTotal)}/-</div>
  <div class="words">${esc(amountInWords(inv.grandTotal))}</div>
  <div class="cg">This is computer generated invoice and do not require any stamp or signature</div>
  ${inv.notes ? `<div class="note">${esc(inv.notes)}</div>` : ''}
  <div class="foot">Thank you for giving us the opportunity to provide you the<br>services</div>
</div>
</body></html>`;
}

/**
 * Several package invoices of one customer on one page, laid out like a tax invoice: every invoice's items as
 * numbered rows (1, 2, ...) under SERVICE DETAILS with that invoice's number and date under each, GST and totals
 * added up. Each invoice keeps its own number (CGPL/26-27/NN); this page lists them all. Rows newest first in,
 * printed oldest first. Customer details come from the latest invoice.
 */
function renderCombinedInvoiceHtml(rows) {
  const invs = rows.map(normalize).sort((a, b) => String(a.invoiceDate).localeCompare(String(b.invoiceDate)) || Number(a.id) - Number(b.id));
  if (invs.length === 1) return renderCompanyInvoiceHtml(rows.find((r) => Number(r.id) === Number(invs[0].id)) || rows[0]);
  const latest = invs[invs.length - 1];
  let n = 0;
  const items = invs.flatMap((inv) => inv.items.map((it) => ({
    ...it,
    description: `${++n}. ${it.description}`,
    ref: `Invoice No. ${inv.number} · ${ddmmyyyy(inv.invoiceDate)}`,
  })));
  const sum = (k) => round2(invs.reduce((s, inv) => s + Number(inv[k] || 0), 0));
  return renderCompanyInvoiceHtml({
    ...latest,
    number: invs.map((inv) => inv.number).join(', '),
    numberLabel: `${invs.length} INVOICES (NO. UNDER EACH ITEM)`,
    items,
    taxableTotal: sum('taxableTotal'),
    cgst: sum('cgst'),
    sgst: sum('sgst'),
    igst: sum('igst'),
    roundOff: sum('roundOff'),
    grandTotal: sum('grandTotal'),
    notes: '',
    status: 'active',
  }, { compact: true });
}

module.exports = {
  COMPANY,
  DEFAULT_SAC,
  RATES,
  ensureCompanyInvoiceSchema,
  formatNumber,
  computeInvoice,
  createInvoice,
  createPackageInvoice,
  nextNumber,
  normalize,
  amountInWords,
  renderCompanyInvoiceHtml,
  renderCombinedInvoiceHtml,
};
