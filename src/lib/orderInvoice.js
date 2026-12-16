'use strict';
/**
 * GST tax invoice for a storefront / shop order (dbo.commerza_orders).
 *
 * - Prices on Commerza include GST, so each line's taxable value is backed out of the price:
 *   taxable = amount × 100 / (100 + rate).
 * - The GST rate is the one kept on the order item when it was placed (items_json[].gstRate, from the product's HSN);
 *   older orders fall back to the product's current HSN / rate.
 * - Within the seller's state the tax is split CGST + SGST; to another state it is IGST. The seller's state comes
 *   from the first two digits of its GSTIN (else the shop's state), the buyer's from the delivery address.
 * - The delivery charge is part of the same supply, so it takes the GST rate of the main item (highest value).
 * - Every order invoice is a TAX INVOICE with CGST + SGST (or IGST) lines, in Commerzaa's invoice format.
 * - Invoice numbers are given the first time the invoice is opened, in order per shop and financial year:
 *   <shop id>/<FY e.g. 26-27>/<0001>, e.g. 14/26-27/0002. Restarts at 0001 every 1 April.
 * - Printed in the same layout as Commerzaa's own tax invoice (invoiceLayout.js): CGST @ x% / SGST @ x% lines (or IGST)
 *   under the items.
 *
 * Shown to the shop (partner panel → Orders) and to the customer (website → My Orders) as the same printable page.
 */
const db = require('../db');
const gstRates = require('./gstRates');

const DB = 'shopping';

/** GST state codes. */
const STATES = [
  ['01', 'Jammu and Kashmir'], ['02', 'Himachal Pradesh'], ['03', 'Punjab'], ['04', 'Chandigarh'], ['05', 'Uttarakhand'],
  ['06', 'Haryana'], ['07', 'Delhi'], ['08', 'Rajasthan'], ['09', 'Uttar Pradesh'], ['10', 'Bihar'], ['11', 'Sikkim'],
  ['12', 'Arunachal Pradesh'], ['13', 'Nagaland'], ['14', 'Manipur'], ['15', 'Mizoram'], ['16', 'Tripura'], ['17', 'Meghalaya'],
  ['18', 'Assam'], ['19', 'West Bengal'], ['20', 'Jharkhand'], ['21', 'Odisha'], ['22', 'Chhattisgarh'], ['23', 'Madhya Pradesh'],
  ['24', 'Gujarat'], ['26', 'Dadra and Nagar Haveli and Daman and Diu'], ['27', 'Maharashtra'], ['29', 'Karnataka'], ['30', 'Goa'],
  ['31', 'Lakshadweep'], ['32', 'Kerala'], ['33', 'Tamil Nadu'], ['34', 'Puducherry'], ['35', 'Andaman and Nicobar Islands'],
  ['36', 'Telangana'], ['37', 'Andhra Pradesh'], ['38', 'Ladakh'],
];
const ALIASES = {
  'jammu & kashmir': '01', 'j&k': '01', uttaranchal: '05', 'nct of delhi': '07', 'new delhi': '07', orissa: '21',
  pondicherry: '34', 'andaman & nicobar': '35', 'andaman & nicobar islands': '35', 'andaman and nicobar': '35',
  'dadra and nagar haveli': '26', 'daman and diu': '26', 'dadra & nagar haveli': '26', 'daman & diu': '26',
};
const BY_CODE = new Map(STATES.map(([code, name]) => [code, { code, name }]));
const key = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const BY_NAME = new Map(STATES.map(([code, name]) => [key(name), BY_CODE.get(code)]));
for (const [alias, code] of Object.entries(ALIASES)) BY_NAME.set(alias, BY_CODE.get(code));

/** { code, name } for a state name or GST code, or null. */
function findState(s) {
  const k = key(s);
  if (!k) return null;
  if (/^\d{1,2}$/.test(k)) return BY_CODE.get(k.padStart(2, '0')) || null;
  return BY_NAME.get(k) || BY_NAME.get(k.replace(/&/g, 'and')) || null;
}

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Indian financial year of a date as 4 digits: Apr 2026 – Mar 2027 → "2627". */
function finYear(date) {
  const ist = new Date(new Date(date).getTime() + 330 * 60000); // IST
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start).slice(-2)}${String(start + 1).slice(-2)}`;
}

/** The order's state: the stored delivery_state, else the last part of the address ("..., City, State"). */
function buyerStateOf(order) {
  if (order.delivery_state) return findState(order.delivery_state);
  const parts = String(order.delivery_address || '').split(',').map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= Math.max(0, parts.length - 3); i--) {
    const st = findState(parts[i].replace(/\b\d{6}\b/, '').trim());
    if (st) return st;
  }
  return null;
}

function itemsOf(order) {
  const raw = order.items_json;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { return JSON.parse(raw); } catch { return []; }
  }
  return [];
}

/** Current HSN / GST rate of products, for orders placed before the rate was kept on the item. */
async function currentGst(sprids) {
  const map = new Map();
  if (!sprids.length) return map;
  const rows = await db.query(
    DB,
    `SELECT sp.sprid, COALESCE(NULLIF(sp.hsn, ''), m.hsn_code, '') AS hsn, m.gst_rate
     FROM dbo.ims_subproduct sp LEFT JOIN dbo.commerza_product_meta m ON m.sprid = sp.sprid
     WHERE sp.sprid = ANY(@sprids::bigint[])`,
    { sprids }
  );
  for (const r of rows) map.set(Number(r.sprid), r);
  return map;
}

/** A line's GST: taxable value and tax out of a GST-inclusive amount. */
function taxLine(amount, rate, interState) {
  const taxable = round2((amount * 100) / (100 + rate));
  const tax = round2(amount - taxable);
  const cgst = interState ? 0 : round2(tax / 2);
  const sgst = interState ? 0 : round2(tax - cgst);
  return { taxable, tax, cgst, sgst, igst: interState ? tax : 0 };
}

/**
 * The invoice data for an order (no number is given here; see assignInvoiceNumber).
 * @param order  commerza_orders row
 * @param shop   { companyname, address, pincode, mobileno, comemailid, city, state, gst_number, pan_number }
 */
async function buildInvoice(order, shop) {
  const gstin = String(shop.gst_number || '').trim().toUpperCase();
  const registered = GSTIN_RE.test(gstin);
  const sellerState = (registered && BY_CODE.get(gstin.slice(0, 2))) || findState(shop.state);
  const buyerState = buyerStateOf(order);
  // Unknown buyer state: treated as within the seller's state.
  const interState = Boolean(sellerState && buyerState && sellerState.code !== buyerState.code);

  const items = itemsOf(order);
  const missing = items.filter((it) => it.gstRate === undefined || it.gstRate === null).map((it) => Number(it.sprid || it.id)).filter((n) => n > 0);
  const fallback = await currentGst([...new Set(missing)]);

  const lines = items.map((it, i) => {
    const qty = Number(it.qty || it.quantity || 1);
    const price = Number(it.price || 0);
    const amount = round2(price * qty);
    let hsn = String(it.hsn || '');
    let rate = it.gstRate === undefined || it.gstRate === null ? null : Number(it.gstRate);
    if (rate === null) {
      const cur = fallback.get(Number(it.sprid || it.id)) || {};
      const check = gstRates.checkHsn(hsn || cur.hsn);
      if (check.hsn) { hsn = check.hsn; rate = gstRates.rateAt(check.rule, price); }
      else if (cur.gst_rate !== null && cur.gst_rate !== undefined) { hsn = hsn || String(cur.hsn || ''); rate = Number(cur.gst_rate); }
    }
    const known = rate !== null;
    const r = known ? rate : 0;
    return {
      no: i + 1,
      sprid: Number(it.sprid || it.id || 0),
      name: String(it.title || it.name || 'Item'),
      unit: String(it.unit || 'pcs'),
      hsn,
      qty,
      price,
      amount,
      rate: known ? rate : null,
      ...taxLine(amount, r, interState),
    };
  });

  // Delivery charge: same supply, rate of the main item.
  const deliveryFee = round2(order.delivery_fee || 0);
  if (deliveryFee > 0) {
    const main = lines.reduce((best, l) => (!best || l.amount > best.amount ? l : best), null);
    const rate = main && main.rate !== null ? main.rate : 0;
    lines.push({
      no: lines.length + 1,
      sprid: 0,
      name: 'Delivery charges',
      unit: '',
      hsn: main ? main.hsn : '',
      qty: 1,
      price: deliveryFee,
      amount: deliveryFee,
      rate,
      isDelivery: true,
      ...taxLine(deliveryFee, rate, interState),
    });
  }

  const sum = (f) => round2(lines.reduce((s, l) => s + l[f], 0));
  const totals = { taxable: sum('taxable'), cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), tax: sum('tax'), amount: sum('amount') };
  const orderTotal = round2(order.total_amount || totals.amount);
  totals.roundOff = round2(orderTotal - totals.amount);
  totals.grandTotal = orderTotal;

  // HSN / rate-wise summary (needed on a tax invoice).
  const summary = new Map();
  for (const l of lines) {
    const k = `${l.hsn}|${l.rate}`;
    const s = summary.get(k) || { hsn: l.hsn, rate: l.rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0 };
    for (const f of ['taxable', 'cgst', 'sgst', 'igst', 'tax']) s[f] = round2(s[f] + l[f]);
    summary.set(k, s);
  }

  return {
    // Always a tax invoice in Commerzaa's format: GST (from each product's HSN) shown inside the GST-inclusive price.
    type: 'TAX INVOICE',
    registered,
    invoiceNumber: order.invoice_number || null,
    invoiceDate: order.invoice_date || null,
    orderNumber: order.order_number,
    orderDate: order.created_at,
    paymentStatus: order.payment_status,
    seller: {
      name: String(shop.companyname || 'Commerzaa Store'),
      address: [shop.address, shop.city, shop.state, shop.pincode].map((v) => String(v || '').trim()).filter(Boolean).join(', '),
      phone: String(shop.mobileno || ''),
      email: String(shop.comemailid || ''),
      gstin: registered ? gstin : '',
      pan: String(shop.pan_number || ''),
      state: sellerState,
    },
    buyer: {
      name: String(order.customer_name || ''),
      address: [order.delivery_address, order.delivery_pincode].map((v) => String(v || '').trim()).filter(Boolean).join(' - '),
      phone: String(order.customer_phone || ''),
      email: String(order.customer_email || ''),
      state: buyerState,
    },
    placeOfSupply: buyerState || sellerState,
    interState,
    unknownRates: lines.some((l) => l.rate === null),
    lines,
    hsnSummary: [...summary.values()],
    totals,
    amountInWords: rupeesInWords(totals.grandTotal),
  };
}

/** Orders that can have an invoice: accepted by the shop and not cancelled. */
function invoiceAllowed(order) {
  const st = String(order.fulfillment_status || '').toLowerCase();
  if (st === 'pending') return 'The invoice is available once the shop accepts the order.';
  if (st === 'cancelled' || st === 'rejected') return 'This order was cancelled, so it has no invoice.';
  return '';
}

/** (14, "2627", 2) → "14/26-27/0002". */
function formatInvoiceNumber(pmid, fy, seq) {
  return `${pmid}/${fy.slice(0, 2)}-${fy.slice(2)}/${String(seq).padStart(4, '0')}`;
}

/** Gives the order its invoice number (once): the shop's next number in the financial year. Returns the order. */
async function assignInvoiceNumber(orderId) {
  return db.tx(DB, async (t) => {
    const order = await t.queryOne('SELECT * FROM dbo.commerza_orders WHERE id = @id FOR UPDATE', { id: orderId });
    if (!order || order.invoice_number) return order;
    const now = new Date();
    const fy = finYear(now);
    const counter = await t.queryOne(
      `INSERT INTO dbo.commerza_invoice_counters (pmid, fin_year, last_no) VALUES (@pmid, @fy, 1)
       ON CONFLICT (pmid, fin_year) DO UPDATE SET last_no = dbo.commerza_invoice_counters.last_no + 1
       RETURNING last_no`,
      { pmid: order.pmid, fy }
    );
    const invoiceNumber = formatInvoiceNumber(order.pmid, fy, counter.last_no);
    return t.queryOne(
      'UPDATE dbo.commerza_orders SET invoice_number = @no, invoice_date = @now WHERE id = @id RETURNING *',
      { id: orderId, no: invoiceNumber, now }
    );
  });
}

async function shopFor(pmid) {
  return (await db.queryOne(
    DB,
    `SELECT pm.companyname, pm.address, pm.pincode, pm.mobileno, pm.comemailid,
            sd.city, sd.state, sd.gst_number, sd.pan_number
     FROM dbo.portal_master pm LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
     WHERE pm.pmid = @pmid`,
    { pmid }
  )) || {};
}

/**
 * The invoice of an order the caller may see: { invoice, html } or { error, status }.
 * `where` limits the order (e.g. 'pmid = @pmid' for the shop, the customer's own orders for the customer).
 */
async function invoiceForOrder(orderId, where, params) {
  const order = await db.queryOne(DB, `SELECT * FROM dbo.commerza_orders WHERE id = @orderId AND (${where})`, { ...params, orderId });
  if (!order) return { status: 404, error: 'Order not found' };
  const notYet = invoiceAllowed(order);
  if (notYet) return { status: 400, error: notYet };
  const numbered = await assignInvoiceNumber(order.id);
  const invoice = await buildInvoice(numbered, await shopFor(numbered.pmid));
  return { invoice, html: renderInvoiceHtml(invoice) };
}

// ---- Amount in words (Indian numbering) ---------------------------------------------------
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function below100(n) { return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`; }
function below1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? below100(r) : ''].filter(Boolean).join(' ');
}
function intWords(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(`${intWords(crore)} Crore`);
  if (lakh) parts.push(`${below100(lakh)} Lakh`);
  if (thousand) parts.push(`${below100(thousand)} Thousand`);
  if (n) parts.push(below1000(n));
  return parts.join(' ');
}
function rupeesInWords(amount) {
  const a = round2(Math.abs(amount));
  const rupees = Math.floor(a);
  const paise = Math.round((a - rupees) * 100);
  return `Rupees ${intWords(rupees)}${paise ? ` and ${below100(paise)} Paise` : ''} Only`;
}

/** "Rupees Seven Thousand Eighty Only" → "Seven thousand eighty rupees only" (as printed on the invoices). */
function amountInWords(n) {
  const m = rupeesInWords(n).match(/^Rupees (.+?)(?: and (.+) Paise)? Only$/);
  if (!m) return rupeesInWords(n);
  const s = `${m[1].toLowerCase()} rupees${m[2] ? ` and ${m[2].toLowerCase()} paise` : ''} only`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---- Printable page (same look as Commerzaa's tax invoice: invoiceLayout.js) ----------------
const L = require('./invoiceLayout');

const stateText = (s) => (s ? `${s.name} (${s.code})` : '-');

function renderInvoiceHtml(inv) {
  const { esc, num, ddmmyyyy, pct } = L;
  const tax = inv.type === 'TAX INVOICE';
  const rates = [...new Set(inv.lines.map((l) => l.rate).filter((r) => r !== null && r !== undefined))];
  const manyRates = tax && (rates.length > 1 || inv.lines.some((l) => l.rate === null));
  const rows = inv.lines.map((l) => {
    const notes = [l.unit, manyRates ? (l.rate === null ? 'GST rate not on record' : `GST ${pct(l.rate)}`) : ''].filter(Boolean).join(' · ');
    // Tax invoice: rate and amount before GST, like the PDF. Bill of supply: the price paid.
    const value = tax ? l.taxable : l.amount;
    return `
      <tr>
        <td>${esc(l.name)}${notes ? `<div class="m">${esc(notes)}</div>` : ''}</td>
        <td>${esc(l.hsn) || '-'}</td>
        <td>${num(l.qty)}</td>
        <td>${num(value / (l.qty || 1))}</td>
        <td class="r">${num(value)}</td>
      </tr>`;
  }).join('');
  const taxRow = (k, v, cls = '') => `<tr class="tx ${cls}"><td></td><td></td><td colspan="2">${k}</td><td class="r">${v}</td></tr>`;
  const taxRows = tax
    ? `${L.taxLinesByRate(inv.lines, inv.interState).map(([k, v]) => taxRow(k, num(v))).join('')}
      ${taxRow('Total GST', num(inv.totals.tax), 'gt')}`
    : '';
  const roundRow = inv.totals.roundOff ? taxRow('Round off', num(inv.totals.roundOff), tax ? 'ro' : '') : '';
  const title = tax ? 'TAX<br>INVOICE' : 'BILL OF<br>SUPPLY';
  const s = inv.seller;
  const b = inv.buyer;
  const pos = inv.placeOfSupply;

  return `<!DOCTYPE html>
<html lang="en"><head>${L.head(`${tax ? 'Tax Invoice' : 'Bill of Supply'} ${inv.invoiceNumber || ''}`)}</head>
<body>
${L.PRINT_BAR}
<div class="page">
  ${L.logoBlock()}
  <div class="head">
    <div class="co">
      <div class="n">${esc(s.name)}</div>
      ${s.address ? `<div>${esc(s.address)}</div>` : ''}
      ${s.phone ? `<div>Contact: ${esc(s.phone)}</div>` : ''}
      ${s.gstin ? `<div class="b">GST : ${esc(s.gstin)}</div>` : ''}
      ${s.pan ? `<div class="b">PAN : ${esc(s.pan)}</div>` : ''}
      ${s.email ? `<div class="e">E MAIL : ${esc(s.email)}</div>` : ''}
    </div>
    <div class="ti">
      <h1>${title}</h1>
      ${tax ? '' : '<div class="sub">Seller not registered under GST: no GST charged</div>'}
      <div class="no">INVOICE NO: ${esc(inv.invoiceNumber || '-')}</div>
      <div class="dt">DATE:<span>${ddmmyyyy(inv.invoiceDate)}</span></div>
      <div class="dt">ORDER NO:<span>${esc(inv.orderNumber)}</span></div>
      <div class="dt">ORDER DATE:<span>${ddmmyyyy(inv.orderDate)}</span></div>
    </div>
  </div>
  <div class="to">
    <div class="h">ISSUED TO:</div>
    <div class="nm">${esc(b.name)}</div>
    <div>Address : ${esc(b.address)}</div>
    ${b.email ? `<div>Email : ${esc(b.email)}</div>` : ''}
    <div>Contact : ${esc(b.phone)}</div>
    <div>Place of supply : ${esc(stateText(pos))}</div>
  </div>
  <div class="sd"><div class="s">PRODUCT DETAILS</div><div class="c">STATE<br>CODE - ${esc(pos ? pos.code : '-')}</div></div>
  <table>
    <thead><tr><th>DESCRIPTION</th><th>HSN CODE</th><th>QTY</th><th>RATE</th><th class="r">${tax ? 'TAXABLE<br>AMOUNT' : 'AMOUNT'}</th></tr></thead>
    <tbody>
      ${rows}
      ${taxRows}
      ${roundRow}
      ${tax ? '' : '<tr><td colspan="5" style="padding-top:28px"></td></tr>'}
      <tr class="grand"><td colspan="4">GRAND TOTAL</td><td class="r">${num(inv.totals.grandTotal)}-</td></tr>
    </tbody>
  </table>
  <div class="tot">TOTAL&nbsp;&nbsp;${num(inv.totals.grandTotal)}/-</div>
  <div class="words">${esc(amountInWords(inv.totals.grandTotal))}</div>
  <div class="cg">This is computer generated invoice and do not require any stamp or signature</div>
  <div class="note">Payment: ${esc(String(inv.paymentStatus || '').replace(/_/g, ' ') || '-')}.${
    tax ? ` Prices include GST. ${inv.interState ? 'Supply to another state: IGST.' : 'Supply within the state: CGST + SGST.'}${
      inv.lines.some((l) => l.isDelivery) ? ' Delivery charges are taxed at the rate of the main item.' : ''}` : ''}</div>
  <div class="foot">Thank you for giving us the opportunity to provide you the<br>services</div>
</div>
</body></html>`;
}

module.exports = {
  buildInvoice, renderInvoiceHtml, invoiceForOrder, invoiceAllowed, assignInvoiceNumber, findState, finYear, rupeesInWords,
  amountInWords, formatInvoiceNumber,
};
