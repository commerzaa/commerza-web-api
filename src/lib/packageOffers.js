'use strict';

function packageOfferProjection(alias) {
  const active = `${alias}.offer_price IS NOT NULL
    AND ${alias}.offer_starts_at <= NOW()
    AND ${alias}.offer_ends_at > NOW()`;
  return `CASE WHEN ${active} THEN ${alias}.offer_price ELSE ${alias}.price END AS current_price,
          (${active}) AS offer_active`;
}

function resolveOfferChange(body, regularPrice) {
  if (!Object.prototype.hasOwnProperty.call(body, 'offerPrice')) {
    return { changed: false, offerPrice: null, offerDays: null };
  }
  if (body.offerPrice === null || String(body.offerPrice).trim() === '') {
    return { changed: true, offerPrice: null, offerDays: null };
  }

  const offerPrice = Number(body.offerPrice);
  const offerDays = Number(body.offerDays);
  if (!Number.isFinite(offerPrice) || offerPrice < 0 || offerPrice >= Number(regularPrice)) {
    return { error: 'Offer price must be less than the regular package price' };
  }
  if (!Number.isInteger(offerDays) || offerDays < 1 || offerDays > 3650) {
    return { error: 'Offer validity must be between 1 and 3650 whole days' };
  }
  return { changed: true, offerPrice, offerDays };
}

module.exports = { packageOfferProjection, resolveOfferChange };
