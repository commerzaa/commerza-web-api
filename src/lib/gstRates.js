'use strict';
/**
 * GST rate of a product from its HSN code.
 *
 * Sellers must give an HSN code (4, 6 or 8 digits) for every product; the GST rate is worked out here and saved with
 * the product (commerza_product_meta.gst_rate). The seller never types the rate, so it cannot be edited.
 *
 * Rates follow the GST slabs in force from 22 Sep 2025 (0 / 5 / 18 / 40 %, 3 % for gold and jewellery). The table is
 * looked up by the longest matching HSN prefix: an 8-digit or 4-digit entry wins over the 2-digit chapter default.
 * Apparel, made-up textiles and footwear depend on the price of one piece: 5 % up to ₹2,500, 18 % above.
 *
 * The table covers the common goods sold on Commerza. Have the accountant check it; to change a rate, change the
 * entry here (products already saved keep their rate until they are edited and saved again).
 */

/** Price-based slab: selling price per piece up to `upTo` → `low` %, above → `high` %. */
const APPAREL = { upTo: 2500, low: 5, high: 18 };

/** [HSN prefix, rate %, short description]; rate may be the APPAREL slab. */
const RULES = [
  // Chapter defaults (2 digits)
  ['01', 0, 'Live animals'],
  ['02', 5, 'Meat (pre-packaged)'],
  ['03', 5, 'Fish & seafood (pre-packaged)'],
  ['04', 5, 'Dairy products, eggs, honey'],
  ['05', 5, 'Animal products'],
  ['06', 0, 'Live plants & flowers'],
  ['07', 0, 'Fresh vegetables'],
  ['08', 0, 'Fresh fruits'],
  ['09', 5, 'Tea, coffee & spices'],
  ['10', 5, 'Cereals (pre-packaged)'],
  ['11', 5, 'Flour & milling products'],
  ['12', 5, 'Oil seeds & grains'],
  ['13', 5, 'Lac, gums & resins'],
  ['14', 5, 'Vegetable plaiting materials'],
  ['15', 5, 'Edible oils & fats'],
  ['16', 5, 'Meat & fish preparations'],
  ['17', 5, 'Sugar & confectionery'],
  ['18', 5, 'Cocoa & chocolate'],
  ['19', 5, 'Bakery, pasta & cereal preparations'],
  ['20', 5, 'Fruit & vegetable preparations'],
  ['21', 5, 'Food preparations (sauces, namkeen, etc.)'],
  ['22', 18, 'Beverages'],
  ['23', 5, 'Animal feed & food residues'],
  ['24', 40, 'Tobacco products'],
  ['25', 5, 'Salt, stone, lime & cement materials'],
  ['26', 18, 'Ores'],
  ['27', 18, 'Mineral fuels'],
  ['28', 18, 'Inorganic chemicals'],
  ['29', 18, 'Organic chemicals'],
  ['30', 5, 'Pharmaceutical products'],
  ['31', 5, 'Fertilisers'],
  ['32', 18, 'Paints, inks & dyes'],
  ['33', 18, 'Perfumes & cosmetics'],
  ['34', 18, 'Detergents, waxes & polishes'],
  ['35', 18, 'Glues & enzymes'],
  ['36', 18, 'Explosives & fireworks'],
  ['37', 18, 'Photographic goods'],
  ['38', 18, 'Chemical products'],
  ['39', 18, 'Plastics & plastic articles'],
  ['40', 18, 'Rubber & rubber articles'],
  ['41', 5, 'Raw hides & leather'],
  ['42', 18, 'Leather goods & bags'],
  ['43', 18, 'Furskins'],
  ['44', 18, 'Wood & wooden articles'],
  ['45', 18, 'Cork articles'],
  ['46', 5, 'Basketware & wickerwork'],
  ['47', 18, 'Pulp of wood'],
  ['48', 18, 'Paper & paperboard articles'],
  ['49', 18, 'Printed matter'],
  ['50', 5, 'Silk'],
  ['51', 5, 'Wool'],
  ['52', 5, 'Cotton'],
  ['53', 5, 'Vegetable textile fibres'],
  ['54', 5, 'Man-made filaments'],
  ['55', 5, 'Man-made staple fibres'],
  ['56', 5, 'Wadding, felt, twine & ropes'],
  ['57', 5, 'Carpets & floor coverings'],
  ['58', 5, 'Special woven fabrics'],
  ['59', 5, 'Coated textile fabrics'],
  ['60', 5, 'Knitted fabrics'],
  ['61', APPAREL, 'Knitted apparel'],
  ['62', APPAREL, 'Woven apparel'],
  ['63', APPAREL, 'Made-up textiles (bed linen, towels, etc.)'],
  ['64', APPAREL, 'Footwear'],
  ['65', 18, 'Headgear'],
  ['66', 5, 'Umbrellas & walking sticks'],
  ['67', 18, 'Artificial flowers & wigs'],
  ['68', 18, 'Stone, plaster & cement articles'],
  ['69', 18, 'Ceramic products'],
  ['70', 18, 'Glass & glassware'],
  ['71', 3, 'Gold, silver, jewellery & precious stones'],
  ['72', 18, 'Iron & steel'],
  ['73', 18, 'Articles of iron & steel'],
  ['74', 18, 'Copper & copper articles'],
  ['75', 18, 'Nickel'],
  ['76', 18, 'Aluminium & aluminium articles'],
  ['78', 18, 'Lead'],
  ['79', 18, 'Zinc'],
  ['80', 18, 'Tin'],
  ['81', 18, 'Other base metals'],
  ['82', 18, 'Tools & cutlery'],
  ['83', 18, 'Miscellaneous base-metal articles'],
  ['84', 18, 'Machinery & appliances'],
  ['85', 18, 'Electrical & electronic goods'],
  ['86', 18, 'Railway equipment'],
  ['87', 18, 'Vehicles & parts'],
  ['88', 18, 'Aircraft'],
  ['89', 5, 'Ships & boats'],
  ['90', 18, 'Optical, medical & measuring instruments'],
  ['91', 18, 'Clocks & watches'],
  ['92', 18, 'Musical instruments'],
  ['93', 18, 'Arms & ammunition'],
  ['94', 18, 'Furniture, mattresses & lighting'],
  ['95', 5, 'Toys, games & sports goods'],
  ['96', 18, 'Miscellaneous manufactured articles'],
  ['97', 5, 'Works of art & antiques'],

  // Headings / sub-headings that differ from their chapter
  ['0401', 0, 'Milk (incl. UHT milk)'],
  ['04061000', 0, 'Paneer / chena'],
  ['0710', 5, 'Frozen vegetables'],
  ['0711', 5, 'Preserved vegetables'],
  ['0712', 5, 'Dried vegetables'],
  ['0713', 5, 'Pulses (pre-packaged)'],
  ['0801', 5, 'Cashew, coconut & brazil nuts'],
  ['0802', 5, 'Almonds, walnuts, pistachios & other nuts'],
  ['0813', 5, 'Dried fruits'],
  ['2201', 5, 'Packaged drinking water'],
  ['2202', 40, 'Aerated / sweetened beverages'],
  ['2301', 5, 'Flours & meals of meat or fish (feed)'],
  ['2501', 0, 'Salt'],
  ['2523', 18, 'Cement'],
  ['2711', 5, 'LPG (domestic)'],
  ['330499', 18, 'Beauty & make-up preparations'],
  ['33049110', 5, 'Talcum powder'],
  ['3305', 5, 'Hair oil & shampoo'],
  ['3306', 5, 'Toothpaste & oral care'],
  ['330710', 5, 'Shaving preparations'],
  ['3401', 5, 'Soap (toilet soap bars)'],
  ['3605', 5, 'Matches'],
  ['4419', 5, 'Wooden tableware & kitchenware'],
  ['482020', 0, 'Exercise books & notebooks'],
  ['4901', 0, 'Printed books'],
  ['4902', 0, 'Newspapers & periodicals'],
  ['4903', 0, "Children's picture & drawing books"],
  ['4905', 0, 'Maps, atlases & globes'],
  ['7319', 5, 'Sewing needles'],
  ['7323', 5, 'Steel kitchenware & utensils'],
  ['7418', 5, 'Copper kitchenware & utensils'],
  ['7615', 5, 'Aluminium kitchenware & utensils'],
  ['8215', 5, 'Spoons, forks & kitchen cutlery'],
  ['8432', 5, 'Agricultural machinery (soil preparation)'],
  ['8433', 5, 'Harvesting machinery'],
  ['8452', 5, 'Sewing machines'],
  ['8541', 5, 'Solar cells & modules'],
  ['8701', 5, 'Tractors'],
  ['8712', 5, 'Bicycles'],
  ['8713', 5, 'Wheelchairs & carriages for the disabled'],
  ['9001', 5, 'Contact lenses & spectacle lenses'],
  ['9003', 5, 'Spectacle frames'],
  ['9004', 5, 'Spectacles & goggles'],
  ['9018', 5, 'Medical & surgical instruments'],
  ['9019', 5, 'Therapy & respiration apparatus'],
  ['9021', 5, 'Orthopaedic appliances & hearing aids'],
  ['9025', 5, 'Thermometers'],
  ['950450', 18, 'Video game consoles'],
  ['9505', 18, 'Festive & party articles'],
  ['960321', 5, 'Toothbrushes'],
  ['9609', 0, 'Pencils, crayons & chalk'],
  ['9619', 5, 'Diapers & similar hygiene articles'],
  ['96190010', 0, 'Sanitary napkins'],
];

/**
 * Last 4-digit heading of each HSN chapter (HS 2022, as used by India's GST). A heading past it, or 00, does not
 * exist: "8777" is refused because chapter 87 ends at 8716. Chapter 77 is reserved (no goods).
 */
const LAST_HEADING = {
  '01': 6, '02': 10, '03': 9, '04': 10, '05': 11, '06': 4, '07': 14, '08': 14, '09': 10, 10: 8, 11: 9, 12: 14, 13: 2,
  14: 4, 15: 22, 16: 5, 17: 4, 18: 6, 19: 5, 20: 9, 21: 6, 22: 9, 23: 9, 24: 4, 25: 30, 26: 21, 27: 16, 28: 53, 29: 42,
  30: 6, 31: 5, 32: 15, 33: 7, 34: 7, 35: 7, 36: 6, 37: 7, 38: 27, 39: 26, 40: 17, 41: 15, 42: 6, 43: 4, 44: 21, 45: 4,
  46: 2, 47: 7, 48: 23, 49: 11, 50: 7, 51: 13, 52: 12, 53: 11, 54: 8, 55: 16, 56: 9, 57: 5, 58: 11, 59: 11, 60: 6,
  61: 17, 62: 17, 63: 10, 64: 6, 65: 7, 66: 3, 67: 4, 68: 15, 69: 14, 70: 20, 71: 18, 72: 29, 73: 26, 74: 19, 75: 8,
  76: 16, 78: 6, 79: 7, 80: 7, 81: 13, 82: 15, 83: 11, 84: 87, 85: 49, 86: 9, 87: 16, 88: 7, 89: 8, 90: 33, 91: 14,
  92: 9, 93: 7, 94: 6, 95: 8, 96: 20, 97: 6,
};

const BY_PREFIX = new Map(RULES.map(([prefix, rate, description]) => [prefix, { prefix, rate, description }]));

/** Digits of an HSN code ("0401 10 00" → "04011000"), or '' when it has anything else. */
function normalizeHsn(code) {
  const s = String(code ?? '').replace(/[\s.-]/g, '');
  return /^\d+$/.test(s) ? s : '';
}

/** The table entry for an HSN code (longest matching prefix), or null when the chapter is unknown. */
function ruleFor(hsn) {
  for (let len = Math.min(hsn.length, 8); len >= 2; len--) {
    const rule = BY_PREFIX.get(hsn.slice(0, len));
    if (rule) return rule;
  }
  return null;
}

/**
 * Checks an HSN code.
 * @returns {{ hsn: string, rule: object } | { error: string }}
 */
function checkHsn(code, label = 'HSN code') {
  const raw = String(code ?? '').trim();
  if (!raw) return { error: `${label} is required` };
  const hsn = normalizeHsn(raw);
  if (!hsn || ![4, 6, 8].includes(hsn.length)) return { error: `${label} must be 4, 6 or 8 digits` };
  if (hsn.startsWith('99')) return { error: `${label} ${hsn} is a service code (SAC); enter the HSN code of the goods` };
  const rule = ruleFor(hsn);
  const last = LAST_HEADING[hsn.slice(0, 2)];
  if (!rule || !last) return { error: `${label} ${hsn} is not a known HSN chapter` };
  const heading = Number(hsn.slice(2, 4));
  if (heading < 1 || heading > last) {
    return { error: `${label} ${hsn} does not exist: chapter ${hsn.slice(0, 2)} (${rule.description}) has headings ${hsn.slice(0, 2)}01 to ${hsn.slice(0, 2)}${String(last).padStart(2, '0')}` };
  }
  return { hsn, rule };
}

/** GST rate % for a rule at a selling price per piece (only apparel / footwear depend on the price). */
function rateAt(rule, price) {
  if (typeof rule.rate === 'number') return rule.rate;
  return Number(price) > rule.rate.upTo ? rule.rate.high : rule.rate.low;
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * GST inside a GST-inclusive price.
 * Within a state the tax is split half CGST, half SGST; between states it is all IGST.
 */
function gstBreakup(price, rate) {
  const p = Number(price) || 0;
  const r = Number(rate) || 0;
  const taxable = round2((p * 100) / (100 + r));
  const gst = round2(p - taxable);
  return { price: round2(p), rate: r, taxable, gst, cgstRate: r / 2, sgstRate: r / 2, cgst: round2(gst / 2), sgst: round2(gst - round2(gst / 2)), igstRate: r, igst: gst };
}

/**
 * Everything the forms show for an HSN code, or { error }.
 * `price` is optional: without it, apparel shows its slab ("5% up to ₹2,500, 18% above").
 */
function gstForHsn(code, price) {
  const c = checkHsn(code);
  if (c.error) return c;
  const { hsn, rule } = c;
  const slab = typeof rule.rate === 'number' ? null : { ...rule.rate };
  const out = { hsn, description: rule.description, matchedPrefix: rule.prefix, slab };
  if (price !== undefined && price !== null && price !== '') {
    out.rate = rateAt(rule, price);
    out.breakup = gstBreakup(price, out.rate);
  } else {
    out.rate = slab ? null : rule.rate;
  }
  return out;
}

/**
 * The GST rate to save for a variant: checks the HSN and returns { hsn, rate } or throws a 400 error.
 */
function resolveGst(code, price, label = 'HSN code') {
  const c = checkHsn(code, label);
  if (c.error) throw Object.assign(new Error(c.error), { status: 400 });
  return { hsn: c.hsn, rate: rateAt(c.rule, price) };
}

/** The table, for the partner panel (it looks codes up as the seller types). */
function rulesForClient() {
  return RULES.map(([prefix, rate, description]) => ({ prefix, rate, description }));
}

/** { chapter: last heading number } for the panel's checks. */
function lastHeadingsForClient() {
  return Object.fromEntries(Object.entries(LAST_HEADING).map(([ch, n]) => [String(ch).padStart(2, '0'), n]));
}

module.exports = { normalizeHsn, checkHsn, rateAt, gstBreakup, gstForHsn, resolveGst, rulesForClient, lastHeadingsForClient, APPAREL };
