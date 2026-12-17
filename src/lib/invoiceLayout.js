'use strict';
/**
 * The printed look shared by every invoice: Commerzaa's own tax invoices (companyInvoice.js, CGPL/26-27/01) and the
 * shop order invoices (orderInvoice.js, 14/26-27/0002). Laid out like Commerzaa's tax invoice PDF.
 */

const env = (k, d) => (process.env[k] && String(process.env[k]).trim()) || d;
const BRAND = {
  brand: env('COMPANY_INVOICE_BRAND', 'COMMERZAA'),
  tagline: env('COMPANY_INVOICE_TAGLINE', 'CONNECTING STORES & INSTANT DELIVERY'),
  logoUrl: env('COMPANY_INVOICE_LOGO_URL', ''),
};

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** As on the printed invoice: 7080, 5084.75 (no thousands separators). */
const num = (n) => {
  const v = round2(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
};
/** "02-04-2026" in IST. */
const ddmmyyyy = (d) => {
  if (!d) return '';
  const [y, m, day] = new Date(new Date(d).getTime() + 330 * 60000).toISOString().slice(0, 10).split('-');
  return `${day}-${m}-${y}`;
};
const pct = (r) => `${round2(r)}%`;

/** Navy square "C" mark, drawn inline so the page needs no image file. */
const MARK_SVG = `<svg class="mark" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <rect width="64" height="64" fill="#0b1d4a"/>
  <path d="M44 20.5A16 16 0 1 0 44 43.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/>
  <path d="M22 26l9 5 8-8M31 31l2 11M22 38l11 4 9-7" fill="none" stroke="#fff" stroke-width="1.1" opacity=".85"/>
  <g fill="#fff"><circle cx="22" cy="26" r="1.8"/><circle cx="31" cy="31" r="1.8"/><circle cx="39" cy="23" r="1.8"/>
  <circle cx="33" cy="42" r="1.8"/><circle cx="22" cy="38" r="1.8"/><circle cx="42" cy="35" r="1.8"/></g>
</svg>`;

const CSS = `
  *{box-sizing:border-box}
  body{margin:0;background:#eef0f4;font-family:'Open Sans',Arial,Helvetica,sans-serif;color:#3a3a3a;font-size:14px}
  .page{position:relative;width:210mm;min-height:297mm;margin:16px auto;background:#fff;padding:12mm 13mm 12mm;overflow:hidden}
  .logo{display:flex;justify-content:center;align-items:center;gap:26px}
  .brand{text-align:center}
  .brand .w{font-family:Montserrat,'Arial Black',Arial,sans-serif;font-weight:900;font-size:56px;line-height:.95;color:#38b6ff;letter-spacing:-1px}
  .brand .t{font-family:Montserrat,Arial,sans-serif;font-weight:800;font-size:12.5px;color:#111;margin-top:4px}
  .mark{width:60px;height:60px;display:block;object-fit:contain}
  .head{display:flex;justify-content:space-between;gap:24px;margin-top:30px}
  .co{letter-spacing:2px;line-height:1.3;font-size:14px;max-width:60%}
  .co .n{font-weight:700;letter-spacing:3.5px;font-size:15px;color:#333;text-transform:uppercase}
  .co .b{font-family:Montserrat,Arial,sans-serif;font-weight:700;letter-spacing:0;color:#333;margin-top:4px;font-size:15px}
  .co .b + .b{margin-top:6px}
  .co .e{margin-top:16px;letter-spacing:1px}
  .ti{text-align:right;white-space:nowrap}
  .ti h1{margin:0;font-size:35px;line-height:1.2;font-weight:700;color:#444;letter-spacing:.5px}
  .ti .sub{font-size:11px;letter-spacing:.5px;color:#777;margin-top:2px}
  .ti .no{margin-top:18px;font-weight:700;letter-spacing:1.5px}
  .ti .dt{margin-top:12px;letter-spacing:1.5px}
  .ti .dt span{display:inline-block;margin-left:26px}
  .ti .ws{margin-top:14px;letter-spacing:1px}
  .to{background:#f0f0f0;margin:40px 0 0 40px;padding:22px 26px 32px;line-height:1.55;letter-spacing:1.4px}
  .to .h{font-weight:700;letter-spacing:1px;color:#333}
  .to .nm{font-weight:700;margin-top:14px;letter-spacing:1px}
  .to .g{font-family:Montserrat,Arial,sans-serif;font-weight:700;letter-spacing:0;color:#222;margin-top:6px;font-size:15px}
  .sd{display:flex;align-items:flex-end;margin-top:52px;padding-left:220px}
  .sd .s{flex:1;font-weight:700;letter-spacing:3.5px;text-decoration:underline;text-underline-offset:3px;font-size:15px}
  .sd .c{text-align:right;font-weight:700;letter-spacing:1.5px;line-height:1.25}
  table{width:100%;border-collapse:collapse;margin-top:32px}
  th{font-weight:700;letter-spacing:1.5px;text-align:left;padding:0 10px 12px;vertical-align:bottom;color:#333}
  th.r{text-align:right;line-height:1.25}
  thead tr{border-bottom:1.5px solid #333}
  td{padding:20px 10px 0;vertical-align:top;letter-spacing:1px}
  td.r{text-align:right;padding-right:22px}
  .m{font-size:11px;color:#777;margin-top:2px;letter-spacing:.5px}
  tr.tx td{padding-top:16px}
  tr.gt td{padding-top:36px;padding-bottom:28px}
  tr.ro td{padding:0 10px 20px}
  tr.ro td.r{padding-right:22px}
  tr.grand{border-top:1.5px solid #333}
  tr.grand td{padding:26px 10px 0;font-weight:700;letter-spacing:1.5px}
  .tot{text-align:right;font-weight:700;font-size:18px;letter-spacing:1.5px;margin:42px 22px 0 0}
  .words{margin-top:26px;font-weight:700;letter-spacing:1px;padding-left:10px}
  .cg{margin-top:4px;letter-spacing:1px;padding-left:10px}
  .note{margin:10px 0 0 10px;letter-spacing:.5px;font-size:12px;color:#555}
  .foot{border-top:1.5px solid #333;margin:44px 0 0 10px;padding-top:12px;text-align:center;letter-spacing:1.5px;line-height:1.3}
  .page.compact .head{margin-top:14px}
  .page.compact .brand .w{font-size:46px}
  .page.compact{padding-top:9mm;padding-bottom:8mm}
  .page.compact .sd{margin-top:22px}
  .page.compact .tot,.page.compact .words,.page.compact .cg,.page.compact .foot{break-inside:avoid}
  .page.compact td{padding-top:10px}
  .page.compact .to{margin-top:22px;padding:16px 22px 20px}
  .page.compact table{margin-top:18px}
  .page.compact tr.tx td{padding-top:10px}
  .page.compact tr.gt td{padding-top:18px;padding-bottom:16px}
  .page.compact tr.grand td{padding-top:16px}
  .page.compact .tot{margin-top:22px}
  .page.compact .words{margin-top:14px}
  .page.compact .foot{margin-top:22px}
  .wm{position:absolute;top:42%;left:0;right:0;text-align:center;font-size:110px;font-weight:900;color:rgba(220,38,38,.12);transform:rotate(-24deg);pointer-events:none}
  .bar{width:210mm;margin:16px auto 0;text-align:right}
  .bar button{background:#0b1d4a;color:#fff;border:0;border-radius:6px;padding:8px 16px;font-size:13px;cursor:pointer}
  @media print{body{background:#fff}.page{margin:0;width:auto;min-height:auto}.bar{display:none}@page{size:A4;margin:0}
    .to{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
  @media screen and (max-width:820px){.page,.bar{width:auto;margin:8px}.page{padding:16px;min-height:0}
    .brand .w{font-size:34px}.head{flex-direction:column}.co{max-width:none}.ti{text-align:left}.to{margin-left:0}
    .sd{padding-left:0}table{font-size:12px}th,td{padding-left:4px;padding-right:4px}td.r{padding-right:4px}}
`;

/** <head> contents: title, fonts and the shared styles. */
function head(title) {
  return `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@500;700;800;900&family=Open+Sans:wght@400;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>`;
}

/** The COMMERZAA word mark, tagline and square mark at the top of the page. */
function logoBlock() {
  const mark = BRAND.logoUrl ? `<img src="${esc(BRAND.logoUrl)}" alt="" class="mark">` : MARK_SVG;
  return `<div class="logo">
    <div class="brand"><div class="w">${esc(BRAND.brand)}</div><div class="t">${esc(BRAND.tagline)}</div></div>
    ${mark}
  </div>`;
}

const PRINT_BAR = '<div class="bar"><button onclick="window.print()">Print / Save PDF</button></div>';

/**
 * Tax lines like "CGST @ 9%" / "SGST @ 9%" (or "IGST @ 18%"), one set per GST rate.
 * lines: [{ rate, cgst, sgst, igst }] (rate null = unknown, left out).
 */
function taxLinesByRate(lines, interState) {
  const byRate = new Map();
  for (const l of lines) {
    if (l.rate === null || l.rate === undefined || !(Number(l.rate) > 0)) continue;
    const r = Number(l.rate);
    const s = byRate.get(r) || { cgst: 0, sgst: 0, igst: 0 };
    s.cgst = round2(s.cgst + Number(l.cgst || 0));
    s.sgst = round2(s.sgst + Number(l.sgst || 0));
    s.igst = round2(s.igst + Number(l.igst || 0));
    byRate.set(r, s);
  }
  const out = [];
  for (const [r, s] of [...byRate.entries()].sort((a, b) => a[0] - b[0])) {
    if (interState) out.push([`IGST @ ${pct(r)}`, s.igst]);
    else out.push([`CGST @ ${pct(r / 2)}`, s.cgst], [`SGST @ ${pct(r / 2)}`, s.sgst]);
  }
  return out;
}

module.exports = { BRAND, round2, esc, num, ddmmyyyy, pct, head, logoBlock, PRINT_BAR, taxLinesByRate };
