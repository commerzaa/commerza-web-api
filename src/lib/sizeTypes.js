'use strict';
/**
 * Size types: the tabs of the seller's Add Product → "Sizes & prices" (partner panel SizePriceTable.tsx) and of the
 * admin's Product Sizes page. A size's type is commerza_sizes.size_group; rows saved before these types existed use
 * older names (apparel, numeric, general, pack), read through ALIASES so no stored row has to change.
 */

const TYPES = [
  { key: 'clothing', label: 'Clothing (S, M, L)' },
  { key: 'kids', label: 'Kids (age)' },
  { key: 'waist', label: 'Waist (28–42)' },
  { key: 'footwear', label: 'Footwear (UK)' },
  { key: 'weight', label: 'Weight (g, kg)' },
  { key: 'volume', label: 'Volume (ml, L)' },
  { key: 'count', label: 'Count (pcs, tablets)' },
  { key: 'other', label: 'Other' },
];
const KEYS = TYPES.map((t) => t.key);

const ALIASES = { apparel: 'clothing', numeric: 'waist', general: 'other', pack: 'other' };

/** A stored size_group as one of KEYS ('apparel' → 'clothing'); unknown groups are 'other'. */
function typeOf(group) {
  const g = String(group || '').trim().toLowerCase();
  if (KEYS.includes(g)) return g;
  return ALIASES[g] || 'other';
}

/** The size_group values stored for a type, old names included (for WHERE size_group IN (...)). */
function groupsOf(type) {
  return [type, ...Object.keys(ALIASES).filter((a) => ALIASES[a] === type)];
}

/**
 * Standard sizes admin can load into a type in one click (only the missing ones are added). The partner panel
 * offers the same list while a type has no sizes in the database yet.
 */
const STANDARD = {
  clothing: ['Free Size', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'],
  kids: ['0-3 Months', '3-6 Months', '6-12 Months', '12-18 Months', '18-24 Months', '2-3 Years', '3-4 Years', '4-5 Years', '5-6 Years',
    '6-7 Years', '7-8 Years', '8-9 Years', '9-10 Years', '10-11 Years', '11-12 Years', '12-13 Years', '13-14 Years', '14-15 Years', '15-16 Years'],
  waist: ['26', '28', '30', '32', '34', '36', '38', '40', '42', '44'],
  footwear: ['UK 3', 'UK 4', 'UK 5', 'UK 6', 'UK 7', 'UK 8', 'UK 9', 'UK 10', 'UK 11', 'UK 12'],
  weight: ['5g', '10g', '15g', '20g', '25g', '30g', '50g', '75g', '100g', '150g', '200g', '250g', '400g', '500g', '1kg', '2kg', '5kg'],
  volume: ['10ml', '15ml', '20ml', '30ml', '50ml', '60ml', '75ml', '100ml', '150ml', '200ml', '250ml', '300ml', '400ml', '500ml', '1L', '2L', '5L'],
  count: ['2 pcs', '3 pcs', '4 pcs', '6 pcs', '10 pcs', '12 pcs', '10 tablets', '30 tablets', '60 tablets', '10 capsules', '30 capsules'],
  other: ['Standard'],
};

module.exports = { TYPES, KEYS, typeOf, groupsOf, STANDARD };
