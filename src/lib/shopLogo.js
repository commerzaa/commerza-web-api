'use strict';
/**
 * The logo a seller uploaded in Shop Profile (commerza_shop_details.shop_logo_url), for every place that shows a shop:
 * website product cards, bulk products and admin lists.
 */

/**
 * SQL expression for the logo of the shop with this pmid; '' when it has none. Only uploaded files and web addresses
 * count: older shops carry placeholders (LOGO-FOR-LISTING.PNG, a jdmagicbox.com gif) that show as a broken picture.
 * `pmidSql` must be a column of the query, never user input.
 */
const shopLogoSql = (pmidSql) => `COALESCE((
    SELECT lg.shop_logo_url FROM dbo.commerza_shop_details lg
    WHERE lg.pmid = ${pmidSql}
      AND (lg.shop_logo_url LIKE '/uploads/%' OR lg.shop_logo_url ILIKE 'http%')
      AND lg.shop_logo_url NOT ILIKE '%jdmagicbox.com%'
    LIMIT 1), '')`;

module.exports = { shopLogoSql };
