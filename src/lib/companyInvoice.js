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
const { findState, finYear, rupeesInWords } = require('./orderInvoice');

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
  logoUrl: env('COMPANY_INVOICE_LOGO_URL', ''),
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
      CREATE TABLE IF NOT EXISTS dbo.commerza_company_invoice_counters (
        fin_year VARCHAR(4) PRIMARY KEY,
        last_no INTEGER NOT NULL DEFAULT 0
      );
    `).catch((e) => { schemaReady = null; throw e; });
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

/** Saves the invoice with the next number of its financial year. Returns the stored row. */
async function createInvoice(body, createdBy = '') {
  await ensureCompanyInvoiceSchema();
  const inv = computeInvoice(body);
  return db.tx(DB, async (t) => {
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
         pmid, items, taxable_total, cgst, sgst, igst, round_off, grand_total, notes, created_by)
      VALUES (@number, @fy, @seq, @date, @customerId, @customerName, @address, @email, @phone, @gstin, @stateCode,
         @pmid, @items::jsonb, @taxable, @cgst, @sgst, @igst, @roundOff, @grand, @notes, @createdBy)
      RETURNING *`, {
      number, fy: inv.finYear, seq, date: inv.invoiceDate, customerId: inv.customerId, customerName: inv.customerName,
      address: inv.address, email: inv.email, phone: inv.phone, gstin: inv.gstin, stateCode: inv.stateCode,
      pmid: inv.pmid, items: JSON.stringify(inv.items), taxable: inv.taxableTotal, cgst: inv.cgst, sgst: inv.sgst,
      igst: inv.igst, roundOff: inv.roundOff, grand: inv.grandTotal, notes: inv.notes, createdBy: text(createdBy, 150),
    });
  });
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

// ---- Printable page -----------------------------------------------------------------------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => {
  const v = round2(n);
  return Number.isInteger(v) ? v.toLocaleString('en-IN') : v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const ddmmyyyy = (d) => { const [y, m, day] = isoDay(d).split('-'); return `${day}-${m}-${y}`; };
const pct = (r) => `${round2(r)}%`;

/** "Rupees Seven Thousand Eighty Only" → "Seven thousand eighty rupees only". */
function amountInWords(n) {
  const m = rupeesInWords(n).match(/^Rupees (.+?)(?: and (.+) Paise)? Only$/);
  if (!m) return rupeesInWords(n);
  const s = `${m[1].toLowerCase()} rupees${m[2] ? ` and ${m[2].toLowerCase()} paise` : ''} only`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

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

function renderCompanyInvoiceHtml(row, { preview = false } = {}) {
  const inv = normalize(row);
  const c = COMPANY;
  const rates = [...new Set(inv.items.map((it) => Number(it.gstRate)))];
  const oneRate = rates.length === 1 ? rates[0] : null;
  const label = (kind, share) => (oneRate === null ? kind : `${kind} @ ${pct(oneRate * share)}`);
  const taxLines = inv.interState
    ? [[label('IGST', 1), inv.igst]]
    : [[label('CGST', 0.5), inv.cgst], [label('SGST', 0.5), inv.sgst]];
  const totalGst = round2(inv.cgst + inv.sgst + inv.igst);
  const rows = inv.items.map((it) => `
        <tr>
          <td>${esc(it.description)}${oneRate === null ? `<div class="m">GST ${pct(it.gstRate)}</div>` : ''}</td>
          <td class="c">${esc(it.sac)}</td>
          <td class="c">${num(it.qty)}</td>
          <td class="c">${num(it.rate)}</td>
          <td class="c">${num(it.taxable)}</td>
        </tr>`).join('');
  const line = (k, v, cls = '') => `<tr class="${cls}"><td colspan="3"></td><td class="c">${k}</td><td class="c">${v}</td></tr>`;
  const watermark = inv.status === 'cancelled' ? '<div class="wm">CANCELLED</div>' : preview ? '<div class="wm">PREVIEW</div>' : '';
  const logo = c.logoUrl
    ? `<img src="${esc(c.logoUrl)}" alt="" class="sq">`
    : `<div class="sq"><span>${esc(c.brand.charAt(0))}</span></div>`;
  const info = (k, v) => (v ? `<div><b>${k}:</b> ${esc(v)}</div>` : '');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Tax Invoice ${esc(inv.number)}</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:#111;font-size:13px}
  .page{position:relative;width:210mm;min-height:297mm;margin:16px auto;background:#fff;padding:14mm 14mm 12mm;overflow:hidden}
  .top{display:flex;justify-content:space-between;align-items:center}
  .brand{font-size:44px;font-weight:900;letter-spacing:1px;color:#1d4fd8;line-height:1}
  .tag{font-size:12px;font-weight:700;letter-spacing:.5px;color:#1d4fd8;margin-top:6px}
  .sq{width:64px;height:64px;border-radius:12px;background:#1d4fd8;display:flex;align-items:center;justify-content:center;object-fit:contain}
  .sq span{color:#fff;font-size:38px;font-weight:900}
  .head{display:flex;justify-content:space-between;gap:24px;margin-top:22px;line-height:1.55}
  .co b.n{display:block;font-size:14px}
  .co{max-width:62%}
  .ti{text-align:right}
  .ti h2{margin:0 0 6px;font-size:22px;letter-spacing:.5px}
  .to{background:#eceef1;padding:12px 14px;margin-top:20px;line-height:1.65}
  .to .h{font-weight:700;letter-spacing:.5px;margin-bottom:2px}
  .sd{display:flex;justify-content:space-between;font-weight:700;margin:22px 0 8px;letter-spacing:.3px}
  table{width:100%;border-collapse:collapse}
  thead th{background:#1d4fd8;color:#fff;padding:9px 8px;font-size:12px;letter-spacing:.3px;text-align:center}
  thead th:first-child{text-align:left}
  tbody td{padding:9px 8px;border-bottom:1px solid #e3e5ea;vertical-align:top}
  td.c{text-align:center} .m{font-size:11px;color:#666;margin-top:2px}
  tr.sum td{border-bottom:none;padding:6px 8px}
  tr.gst td{font-weight:700}
  tr.grand td{font-weight:800;font-size:14px;border-top:2px solid #111;border-bottom:2px solid #111}
  .tot{text-align:right;font-weight:800;font-size:15px;margin-top:14px}
  .words{margin-top:10px;font-style:italic}
  .note{margin-top:16px;padding:8px 10px;border-left:3px solid #1d4fd8;background:#f6f8fc}
  .foot{margin-top:40px;text-align:center;color:#333;line-height:1.8;font-size:12px}
  .wm{position:absolute;top:42%;left:0;right:0;text-align:center;font-size:110px;font-weight:900;color:rgba(220,38,38,.12);transform:rotate(-24deg);pointer-events:none}
  .bar{width:210mm;margin:16px auto 0;text-align:right}
  .bar button{background:#1d4fd8;color:#fff;border:0;border-radius:6px;padding:8px 16px;font-size:13px;cursor:pointer}
  @media print{body{background:#fff}.page{margin:0;width:auto;min-height:auto}.bar{display:none}@page{size:A4;margin:0}}
</style></head>
<body>
<div class="bar"><button onclick="window.print()">Print / Save PDF</button></div>
<div class="page">
  ${watermark}
  <div class="top">
    <div><div class="brand">${esc(c.brand)}</div><div class="tag">${esc(c.tagline)}</div></div>
    ${logo}
  </div>
  <div class="head">
    <div class="co">
      <b class="n">${esc(c.name)}</b>
      <div>${esc(c.address)}</div>
      ${info('Contact', c.phone)}
      ${info('GST', c.gstin)}
      ${info('CIN', c.cin)}
      ${info('E MAIL', c.email)}
    </div>
    <div class="ti">
      <h2>TAX INVOICE</h2>
      <div><b>INVOICE NO:</b> ${esc(inv.number)}</div>
      <div><b>DATE:</b> ${ddmmyyyy(inv.invoiceDate)}</div>
      ${info('WEBSITE', c.website)}
    </div>
  </div>
  <div class="to">
    <div class="h">ISSUED TO</div>
    ${info('CUSTOMER ID', inv.customerId)}
    <div><b>${esc(inv.customerName)}</b></div>
    ${info('Address', inv.address)}
    ${info('Email', inv.email)}
    ${info('Contact', inv.phone)}
    ${info('GST', inv.gstin)}
  </div>
  <div class="sd"><span>SERVICE DETAILS</span><span>STATE CODE - ${esc(inv.stateCode)}</span></div>
  <table>
    <thead><tr><th>DESCRIPTION</th><th>SAC CODE</th><th>QTY</th><th>RATE</th><th>TAXABLE AMOUNT</th></tr></thead>
    <tbody>
      ${rows}
      ${taxLines.map(([k, v]) => line(k, num(v), 'sum')).join('')}
      ${line('Total GST', num(totalGst), 'sum gst')}
      ${inv.roundOff ? line('Round off', num(inv.roundOff), 'sum') : ''}
      ${line('GRAND TOTAL', num(inv.grandTotal), 'grand')}
    </tbody>
  </table>
  <div class="tot">TOTAL ${num(inv.grandTotal)}/-</div>
  <div class="words">${esc(amountInWords(inv.grandTotal))}</div>
  ${inv.notes ? `<div class="note">${esc(inv.notes)}</div>` : ''}
  <div class="foot">
    <div>This is computer generated invoice and do not require any stamp or signature</div>
    <div>Thank you for giving us the opportunity to provide you the services</div>
  </div>
</div>
</body></html>`;
}

module.exports = {
  COMPANY,
  DEFAULT_SAC,
  RATES,
  ensureCompanyInvoiceSchema,
  formatNumber,
  computeInvoice,
  createInvoice,
  nextNumber,
  normalize,
  amountInWords,
  renderCompanyInvoiceHtml,
};
