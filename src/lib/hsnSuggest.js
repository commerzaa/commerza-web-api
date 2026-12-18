'use strict';
/**
 * Suggests an HSN code from a product name (and the file's category text) for File Upload Product rows that have
 * no HSN code. Only a suggestion: the seller sees it marked "auto" and can change it; the GST rate is still worked
 * out from the code by gstRates.js.
 *
 * Rules are checked in order and the first match wins, so specific phrases come before general words
 * ("rice cooker" before "rice", "coconut oil" before "coconut", "noodles" / "masala" before "chicken").
 * A keyword matches at word starts and allows a plural ("biscuit" matches "Biscuits").
 * Have the accountant check the codes; add keywords here as sellers upload new kinds of goods.
 */
const { checkHsn } = require('./gstRates');

/** [HSN, keywords...] */
const RULES = [
  // Appliances & electronics (before food words: "rice cooker", "induction cook top")
  ['8516', 'rice cooker', 'induction', 'electric kettle', 'kettle', 'iron box', 'hair dryer', 'hair straightener', 'water heater', 'geyser', 'toaster', 'oven', 'room heater', 'sandwich maker'],
  ['8509', 'mixer grinder', 'mixer', 'grinder', 'juicer', 'blender', 'hand blender'],
  ['8414', 'ceiling fan', 'table fan', 'exhaust fan', 'fan'],
  ['8418', 'refrigerator', 'fridge', 'freezer'],
  ['8450', 'washing machine'],
  ['8517', 'smartphone', 'mobile phone', 'mobile', 'phone'],
  ['8471', 'laptop', 'computer', 'keyboard', 'mouse'],
  ['8528', 'television', 'led tv', 'smart tv', 'monitor'],
  ['8518', 'earphone', 'headphone', 'earbud', 'bluetooth speaker', 'speaker', 'neckband'],
  ['8504', 'charger', 'adapter', 'power bank'],
  ['8539', 'led bulb', 'bulb', 'tube light', 'led light'],
  ['8513', 'torch', 'flashlight', 'emergency light'],
  ['8544', 'cable', 'wire'],

  // Kitchenware
  ['7323', 'pressure cooker', 'kadai', 'kadhai', 'tawa', 'steel plate', 'steel', 'tiffin', 'lunch box', 'utensil'],
  ['3924', 'plastic container', 'container', 'bucket', 'mug', 'water bottle'],

  // Personal care & home care
  ['330710', 'shaving cream', 'shaving foam', 'shaving gel'],
  ['3306', 'toothpaste', 'tooth paste', 'tooth powder', 'mouthwash'],
  ['960321', 'toothbrush', 'tooth brush'],
  ['3305', 'shampoo', 'conditioner', 'hair oil', 'hair colour', 'hair color', 'hair dye'],
  ['33049110', 'talcum', 'talc'],
  ['3304', 'face wash', 'facewash', 'face cream', 'cream', 'lotion', 'aloe vera gel', 'gel', 'lipstick', 'kajal', 'sunscreen', 'moisturiser', 'moisturizer', 'serum', 'face pack'],
  ['3303', 'perfume', 'attar', 'eau de'],
  ['3307', 'deodorant', 'deo', 'agarbatti', 'incense', 'room freshener', 'air freshener'],
  ['3401', 'bathing bar', 'soap', 'hand wash', 'handwash'],
  ['3402', 'dishwash', 'dish wash', 'detergent', 'washing powder', 'washing liquid', 'floor cleaner', 'toilet cleaner', 'bathroom cleaner', 'glass cleaner', 'cleaner'],
  ['96190010', 'sanitary pad', 'sanitary napkin', 'napkin'],
  ['9619', 'diaper', 'wipes'],
  ['4818', 'tissue', 'toilet paper', 'toilet roll', 'paper napkin'],
  ['3605', 'matchbox', 'matches'],
  ['3406', 'candle'],

  // Packaged food: prepared foods before spice and meat words ("masala noodles", "chicken masala")
  ['1902', 'noodles', 'noodle', 'pasta', 'macaroni', 'vermicelli', 'semiya', 'seviyan'],
  ['1904', 'cornflakes', 'corn flakes', 'muesli', 'poha', 'aval', 'flakes'],
  ['1905', 'biscuit', 'cookie', 'bread', 'rusk', 'cake', 'wafer', 'khari'],
  ['2106', 'namkeen', 'mixture', 'bhujia', 'chips'],
  ['2103', 'ketchup', 'sauce', 'mayonnaise', 'vinegar'],
  ['2001', 'pickle', 'achar'],
  ['2007', 'jam'],
  ['1806', 'chocolate', 'cocoa'],
  ['1704', 'candy', 'toffee', 'lollipop'],
  ['0910', 'masala', 'turmeric', 'haldi', 'curry powder', 'ginger', 'sambar powder', 'rasam powder'],
  ['0904', 'chilli', 'chilly', 'chili', 'pepper', 'mulaku'],
  ['0909', 'cumin', 'jeera', 'coriander', 'dhaniya', 'fennel', 'saunf'],
  ['0908', 'cardamom', 'elaichi', 'nutmeg'],
  ['0907', 'clove'],
  ['0906', 'cinnamon'],
  ['0902', 'tea'],
  ['0901', 'coffee'],

  // Edible oils (before "coconut", "groundnut")
  ['1513', 'coconut oil'],
  ['1508', 'groundnut oil', 'peanut oil'],
  ['1514', 'mustard oil'],
  ['1509', 'olive oil'],
  ['1511', 'palm oil', 'palmolein'],
  ['1515', 'gingelly oil', 'sesame oil', 'til oil', 'rice bran oil'],
  ['1516', 'vanaspati'],
  ['1512', 'sunflower oil', 'sunflower', 'refined oil', 'cooking oil', 'edible oil'],

  // Dairy (milk powder before milk)
  ['0402', 'milk powder', 'condensed milk', 'milkmaid'],
  ['04061000', 'paneer'],
  ['0405', 'ghee', 'butter'],
  ['0406', 'cheese'],
  ['0403', 'curd', 'yogurt', 'yoghurt', 'buttermilk', 'lassi'],
  ['0401', 'milk'],
  ['0407', 'egg'],
  ['0409', 'honey'],

  // Flour, grains, pulses (flours before "rice" / "wheat")
  ['1102', 'rice flour', 'rice powder', 'puttu podi', 'puttupodi', 'puttpodi', 'putt podi', 'appam podi', 'idiyappam', 'corn flour', 'ragi flour', 'ragi'],
  ['1103', 'rava', 'sooji', 'suji', 'semolina', 'dalia'],
  ['1104', 'oats'],
  ['1101', 'atta', 'wheat flour', 'maida'],
  ['1006', 'rice', 'basmati', 'matta', 'jeerakasala', 'sona masoori', 'ponni'],
  ['1001', 'wheat'],
  ['0713', 'dal', 'dhal', 'pulses', 'toor', 'tur', 'moong', 'chana', 'urad', 'masoor', 'rajma', 'lentil', 'green gram', 'black gram', 'bengal gram', 'cowpea', 'peas'],
  ['1701', 'sugar', 'jaggery', 'sharkara', 'gur'],
  ['2501', 'salt'],

  // Nuts, fruits, vegetables
  ['0801', 'cashew', 'coconut'],
  ['0802', 'almond', 'badam', 'walnut', 'pista', 'pistachio'],
  ['0804', 'dates'],
  ['0806', 'raisin', 'kismis', 'grapes'],
  ['0813', 'dry fruit', 'dried fruit'],
  ['0803', 'banana'],
  ['0808', 'apple'],
  ['0805', 'orange', 'lemon'],
  ['0701', 'potato'],
  ['0702', 'tomato'],
  ['0703', 'onion', 'garlic'],

  // Beverages
  ['2201', 'drinking water', 'mineral water', 'packaged water'],
  ['2202', 'soft drink', 'cola', 'soda', 'energy drink', 'cold drink'],
  ['2009', 'fruit juice', 'juice'],

  // Meat & fish (after masala / noodles so "chicken masala" is a spice)
  ['0207', 'chicken'],
  ['0302', 'fish'],
  ['0201', 'beef', 'mutton'],

  // Pet food, medicine
  ['2309', 'dog food', 'cat food', 'pet food', 'cattle feed'],
  ['3004', 'medicine', 'tablet', 'syrup', 'capsule'],
  ['3005', 'bandage', 'cotton roll'],

  // Clothing & footwear
  ['6109', 't shirt', 'tshirt', 'tee'],
  ['6205', 'shirt'],
  ['6203', 'trouser', 'pant', 'jeans', 'shorts'],
  ['6204', 'kurti', 'churidar', 'salwar', 'nighty', 'leggings'],
  ['6302', 'bedsheet', 'bed sheet', 'towel', 'pillow cover'],
  ['6402', 'slipper', 'chappal', 'flip flop'],
  ['6403', 'shoe', 'sandal'],

  // Stationery, toys
  ['482020', 'notebook', 'note book'],
  ['9608', 'pen'],
  ['9609', 'pencil', 'crayon', 'chalk'],
  ['9503', 'toy'],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Compiled once; a rule whose code fails the GST check is dropped, so a suggestion is always a valid code. */
const COMPILED = RULES
  .filter(([hsn]) => !checkHsn(hsn).error)
  .map(([hsn, ...words]) => ({
    hsn,
    patterns: words.map((w) => new RegExp(`\\b${escape(w).replace(/\s+/g, '[\\s-]*')}(s|es)?\\b`, 'i')),
  }));

const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** HSN code suggested from the product name, else from the file's category text; '' when nothing matches. */
function suggestHsn(name, categoryText = '') {
  for (const text of [clean(name), clean(categoryText)]) {
    if (!text) continue;
    const rule = COMPILED.find((r) => r.patterns.some((p) => p.test(text)));
    if (rule) return rule.hsn;
  }
  return '';
}

module.exports = { suggestHsn };
