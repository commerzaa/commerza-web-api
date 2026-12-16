'use strict';
/**
 * File Upload Product: reads a seller's price list (Excel .xlsx / .xls only) into product rows the partner panel
 * shows for review before they are saved (Product Management → File Upload Product).
 *
 * Every file becomes a grid (rows of cells). A row whose cells look like column titles (Item / Product Name, MRP,
 * Rate / Offer Price, Stock, ...) starts a table; the rows under it become products until the next header. A row
 * with a single text cell between tables (e.g. "Rice & Grains") is kept as the section name, used to suggest a category.
 */
const XLSX = require('xlsx');

const MAX_ROWS = 1000;

/** Column titles, checked in this order (first match wins), against the header cell text in lower case. */
const HEADER_FIELDS = [
  ['skip', /^(s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|#|no\.?)$/],
  ['mrp', /\bm\.?r\.?p\b|max(imum)?\s*retail/],
  // Before 'code': "HSN Code" / "HSN/SAC" is the HSN, not the product code.
  ['hsn', /\bhsn\b/],
  ['price', /offer|selling|our\s*rate|our\s*price|sale\s*price|special|net\s*(rate|price)|discount(ed)?\s*price|\bsp\b|\brate\b|\bprice\b/],
  ['code', /\b(code|sku|item\s*no|product\s*id|item\s*id)\b/],
  ['brand', /\b(brand|make|company|manufacturer)\b/],
  ['pack', /\b(pack|size|variant|weight|net\s*(wt|qty|quantity)|unit|uom|volume)\b/],
  ['stock', /\b(stock|available|availability|inventory|qty|quantity)\b/],
  ['category', /\b(category|type|section|group|department)\b/],
  ['description', /\b(description|details|remarks)\b/],
  ['name', /\b(item|product|name|particulars|article|goods)\b/],
];

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

function fieldOfHeader(text) {
  const t = clean(text).toLowerCase();
  if (!t || t.length > 40) return null;
  for (const [field, re] of HEADER_FIELDS) if (re.test(t)) return field;
  return null;
}

/** { colIndex: field } when the row is a table header (has a name column and a price / MRP column), else null. */
function headerMap(cells) {
  const map = {};
  const used = new Set();
  cells.forEach((c, i) => {
    const f = fieldOfHeader(c);
    if (f && (f === 'skip' || !used.has(f))) { map[i] = f; used.add(f); }
  });
  if (!used.has('name') && used.has('description')) {
    const i = Object.keys(map).find((k) => map[k] === 'description');
    map[i] = 'name'; used.add('name');
  }
  return used.has('name') && (used.has('price') || used.has('mrp')) ? map : null;
}

/** "₹ 1,299.00", "Rs. 340/-", "340" → 1299 / 340; not a number → null. */
function money(v) {
  const s = clean(v).replace(/₹|rs\.?|inr|\/-|,/gi, '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Number(Number(s).toFixed(2));
}

/** HSN from a cell. Excel stores 04011000 as the number 4011000: put the lost leading zero back. */
function hsnCell(v) {
  const s = clean(v).replace(/[\s.-]/g, '');
  return /^\d{3}$|^\d{5}$|^\d{7}$/.test(s) ? `0${s}` : s;
}

function wholeNumber(v) {
  const s = clean(v).replace(/,/g, '').replace(/\s*(pcs|nos|units?)$/i, '');
  return /^\d+$/.test(s) ? parseInt(s, 10) : null;
}

const UNIT_WORDS = [
  [/^(kg|kgs|kilo|kilos|kilograms?)$/, 'kg'],
  [/^(g|gm|gms|gram|grams|gr)$/, 'g'],
  [/^(l|ltr|ltrs|litre|litres|liter|liters|lt)$/, 'l'],
  [/^(ml|mls|millilitre|millilitres|milliliter|milliliters)$/, 'ml'],
  [/^(pc|pcs|piece|pieces|nos|no|unit|units)$/, 'pcs'],
  [/^(dozen|dz|doz)$/, 'dozen'],
  [/^(pack|packs|pkt|pkts|packet|packets)$/, 'pack'],
  [/^(box|boxes)$/, 'box'],
  [/^(pair|pairs)$/, 'pair'],
  [/^(set|sets)$/, 'set'],
  [/^(m|mtr|mtrs|metre|metres|meter|meters)$/, 'm'],
];

/**
 * Pack text → { unit, size }. "5 kg" → kg / "5kg"; "4 x 100 g" → pack; "750 ml" → ml / "750ml".
 * size is the compact form, matched later against Admin → Sizes (only kept when it exists there).
 */
function parsePack(text) {
  const t = clean(text).toLowerCase();
  if (!t) return { unit: '', size: '' };
  if (/\d\s*[x×*]\s*\d/.test(t)) return { unit: 'pack', size: '' };
  const m = t.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)\.?$/);
  if (m) {
    const unit = (UNIT_WORDS.find(([re]) => re.test(m[2])) || [])[1] || '';
    const sym = unit === 'l' ? 'L' : unit;
    return { unit, size: unit ? `${m[1]}${sym}` : '' };
  }
  const word = (UNIT_WORDS.find(([re]) => re.test(t)) || [])[1] || '';
  return { unit: word, size: '' };
}

/** Grid → product rows. */
function rowsFromGrid(grid, source) {
  const rows = [];
  let map = null;
  let section = '';
  let line = 0;
  for (const raw of grid) {
    line += 1;
    const cells = raw.map(clean);
    const filled = cells.filter(Boolean);
    if (!filled.length) continue;

    const header = headerMap(cells);
    if (header) { map = header; continue; }

    if (filled.length === 1 && money(filled[0]) === null && filled[0].length <= 60) {
      // A heading between tables ("Rice & Grains"), or a title / note above the first table.
      section = filled[0];
      continue;
    }
    if (!map) continue;

    const r = {};
    for (const [i, f] of Object.entries(map)) if (f !== 'skip' && cells[i]) r[f] = cells[i];
    if (!r.name || money(r.name) !== null) continue;
    const mrp = money(r.mrp);
    const price = money(r.price);
    if (mrp === null && price === null) continue; // totals, notes, wrapped text

    const pack = r.pack || '';
    const { unit, size } = parsePack(pack);
    rows.push({
      line: source === 'pdf' ? rows.length + 1 : line,
      code: r.code || '',
      name: r.name,
      brand: r.brand || '',
      pack,
      unit,
      size,
      mrp: mrp ?? price,
      sellingPrice: price ?? mrp,
      stock: wholeNumber(r.stock),
      categoryText: r.category || section || '',
      description: r.description || '',
      hsn: hsnCell(r.hsn),
    });
    if (rows.length >= MAX_ROWS) break;
  }
  return rows;
}

// ---- Excel ----------------------------------------------------------------------------------

function gridFromSheet(buffer) {
  // sheetRows: read at most this many rows of each sheet (a small zipped file can hold millions of rows and would
  // block the server while it is expanded); extra rows are over the import limit anyway.
  const wb = XLSX.read(buffer, { type: 'buffer', raw: false, sheetRows: MAX_ROWS + 100 });
  const grid = [];
  for (const name of wb.SheetNames.slice(0, 20)) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: false, blankrows: false });
    grid.push(...rows.map((r) => r.map((c) => String(c ?? ''))));
    grid.push([]);
  }
  return grid;
}

/** Kind of file from its name / first bytes: 'sheet' (Excel) | null. Only Excel is accepted (no PDF / CSV). */
function fileKind(name, buffer) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  // The content must match the extension: .xlsx is a zip (PK..), .xls an OLE file (D0 CF 11 E0).
  const head = buffer.slice(0, 4).toString('hex');
  if (ext === 'xlsx' && head === '504b0304') return 'sheet';
  if (ext === 'xls' && (head === 'd0cf11e0' || head === '504b0304')) return 'sheet';
  return null;
}

/** { kind, rows } from an uploaded file; throws { status: 400 } for unreadable files. */
async function readProductFile(name, buffer) {
  const kind = fileKind(name, buffer);
  if (!kind) throw Object.assign(new Error('Upload an Excel file (.xlsx or .xls)'), { status: 400 });
  let grid;
  try {
    grid = gridFromSheet(buffer);
  } catch (e) {
    throw Object.assign(new Error(`Could not read the file: ${e.message || 'unsupported or damaged file'}`), { status: 400 });
  }
  return { kind, rows: rowsFromGrid(grid, kind) };
}

// ---- Category suggestion -----------------------------------------------------------------------

const STOP = new Set(['and', 'the', 'for', 'items', 'item', 'products', 'product', 'other', 'others', 'more']);
const words = (s) => clean(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
const wordsMatch = (a, b) => {
  const n = Math.min(a.length, b.length);
  return n >= 4 ? (a.startsWith(b.slice(0, Math.max(4, n - 1))) || b.startsWith(a.slice(0, Math.max(4, n - 1)))) : a === b;
};

/**
 * Best category / subcategory for a section or "Type" text, or null. Subcategory names are tried first
 * ("Snacks & Beverages" → Beverages & Snacks), then category names.
 */
function suggestCategory(text, categories, subcategories) {
  const w = words(text);
  if (!w.length) return null;
  const score = (name) => words(name).filter((x) => w.some((y) => wordsMatch(x, y))).length;
  let best = null;
  for (const s of subcategories) {
    const n = score(s.scatname);
    if (n > 0 && (!best || n > best.n)) best = { n, catid: Number(s.catid), subcatid: Number(s.scatid) };
  }
  if (best) return { catid: best.catid, subcatid: best.subcatid };
  for (const c of categories) {
    const n = score(c.catname);
    if (n > 0 && (!best || n > best.n)) best = { n, catid: Number(c.catid), subcatid: 0 };
  }
  return best ? { catid: best.catid, subcatid: 0 } : null;
}

module.exports = { readProductFile, rowsFromGrid, parsePack, money, suggestCategory, MAX_ROWS };
