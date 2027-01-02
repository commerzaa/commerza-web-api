'use strict';
const express = require('express');
const db = require('../db');
const asyncHandler = require('../middleware/asyncHandler');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { readLimiter, writeLimiter } = require('../lib/rateLimiters');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { ensureServiceProfessionalSchema } = require('../lib/serviceProfessionalSchema');
const { getCategoryGroupImage, getMatchingProductImage } = require('../utils/imageMappings');
const { lookupPincode, calculateStoreDeliveryQuotes } = require('../lib/deliveryPricing');
const { sellingPrice } = require('../lib/productPrice');
const { shopLogoSql } = require('../lib/shopLogo');
const { storefrontOffer } = require('../lib/productOffers');
const { isProviderListed, listOfferNotifications } = require('../lib/offerNotifications');
const { bulkPricesOf, publicTiers } = require('../lib/bulkPrice');
const webPush = require('../lib/webPush');
const { primeCategoriesForPincode } = require('../lib/primeMeetings');
const { auth, optionalAuth, requireType } = require('../middleware/auth');
const orderEmails = require('../lib/orderEmails');
const sms = require('../lib/sms');

const { LINKS, linksOf } = require('../lib/shopLinks');
const { shopOnWebsiteSql, productOnWebsiteSql } = require('../lib/storeType');

const router = express.Router();
const DB = 'shopping';
const FALLBACK_IMAGE = '/images/no-image.svg'; // neutral placeholder served by the website

const slugify = (v) =>
  String(v || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const decodeText = (v) =>
  String(v || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim();

/** Accepts only http(s) or root-relative URLs; rejects base64 data URIs. */
function safeImageUrl(raw, fallback = FALLBACK_IMAGE) {
  const s = String(raw || '').trim();
  if (!s || /^data:/i.test(s)) return fallback;
  if (/^https?:\/\//i.test(s) || s.startsWith('/')) return s;
  return fallback;
}

/**
 * Image for a product with no photo of its own: what Admin set on its subcategory, else on its category.
 * Most subcategories still carry seed stock photos (images.unsplash.com) in image_url; those are skipped so the
 * category image Admin uploaded wins over an unrelated stock picture.
 */
const PRODUCT_FALLBACK_IMAGE_SQL = `COALESCE(
                NULLIF(sc.web_image, ''),
                CASE WHEN sc.image_url ILIKE '%images.unsplash.com%' THEN NULL ELSE NULLIF(sc.image_url, '') END,
                NULLIF(pc.web_image, ''), NULLIF(pc.image_url, ''), NULLIF(pc.catimgname, ''),
                NULLIF(sc.web_icon, ''), NULLIF(pc.web_icon, ''), '')`;

function parseGalleryUrls(raw) {
  const parts = String(raw || '')
    .split(/[;,|^]/) // partner products join photos with "^"
    .map((p) => p.trim())
    .filter((p) => p && !/^data:/i.test(p) && (/^https?:\/\//i.test(p) || p.startsWith('/')));
  return parts;
}

function groupIcon(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('electron') || n.includes('mobile') || n.includes('computer')) return 'bi-laptop';
  if (n.includes('fashion') || n.includes('cloth') || n.includes('apparel') || n.includes('shoe')) return 'bi-handbag';
  if (n.includes('home') || n.includes('kitchen') || n.includes('furniture')) return 'bi-house-heart';
  if (n.includes('grocery') || n.includes('food') || n.includes('fruit') || n.includes('beverage')) return 'bi-basket';
  if (n.includes('beauty') || n.includes('health') || n.includes('personal')) return 'bi-heart-pulse';
  if (n.includes('sport') || n.includes('fitness')) return 'bi-trophy';
  if (n.includes('book') || n.includes('stationery')) return 'bi-book';
  return 'bi-grid';
}

function mapProductRow(r, attrs = [], bulkTiers = []) {
  // Same rule as order pricing (lib/productPrice), so the order total matches what the storefront shows.
  const { mrp, price } = sellingPrice(r);
  const originalPrice = mrp > price ? mrp : price;
  // Only a real difference between MRP and the price being charged. The stored discountpercentage is not used when
  // the two are equal: it can hold a stale value (e.g. 1) from creation or an ended offer and showed as "-1% OFF".
  const discountPercent =
    originalPrice > price ? Math.round(((originalPrice - price) / originalPrice) * 100) : 0;
  // A product without its own photo shows the image Admin set on its subcategory / category, then the placeholder.
  const ownImages = parseGalleryUrls(r.productimages);
  const galleryImages = ownImages.length > 0 ? ownImages : [safeImageUrl(r.fallback_image)];
  const rating = Number(r.ratingstar || 4.4);
  const inStock = !r.isoutofstock && Number(r.stocknet ?? 1) > 0;
  const brandName = String(r.brandname || r.manufacturerdetails || '').trim();
  const extraSpecs = {};
  if (Array.isArray(attrs)) {
    for (const a of attrs) {
      if (a?.title && a?.value) extraSpecs[String(a.title)] = String(a.value);
    }
  }
  const highlights = String(r.keyfeatures || '')
    .split(/[|\n]+/)
    .map((x) => x.trim())
    .filter(Boolean);

  return {
    id: String(r.sprid),
    sprid: Number(r.sprid),
    mprid: Number(r.mprid),
    pmid: Number(r.pmid || 0),
    name: decodeText(r.producttitle || r.subprcode || 'Product'),
    variantName: decodeText(r.variant_name || ''),
    category: decodeText(r.catname || 'General'),
    catid: r.catid ? Number(r.catid) : null,
    parentCategory: decodeText(r.groupname || ''),
    gmid: r.gmid ? Number(r.gmid) : null,
    subCategory: decodeText(r.scatname || ''),
    subcatid: r.subcategoryid ? Number(r.subcategoryid) : null,
    brandid: r.brandid ? Number(r.brandid) : null,
    price,
    originalPrice,
    discountPercent,
    image: galleryImages[0],
    galleryImages,
    rating,
    reviewsCount: 0,
    unit: String(r.unit || 'pcs'),
    color: String(r.color || ''),
    colorHex: String(r.color_hex || ''),
    size: String(r.size || ''),
    highlights,
    specificationSummary: String(r.specification || ''),
    replacementDay: Number(r.replacementday ?? 7),
    cashOnDelivery: Boolean(r.cashondelivery ?? true),
    specifications: {
      ...(r.color ? { Color: String(r.color) } : {}),
      ...(r.size ? { Size: String(r.size) } : {}),
      ...(brandName ? { Brand: brandName } : {}),
      ...(r.model_name ? { 'Model Name': String(r.model_name) } : {}),
      ...(r.model_number ? { 'Model Number': String(r.model_number) } : {}),
      ...(r.manufacture_date ? { 'Manufacture Date': String(r.manufacture_date) } : {}),
      ...(r.expiry_date ? { 'Expiry Date': String(r.expiry_date) } : {}),
      ...(r.batch_no ? { 'Batch No.': String(r.batch_no) } : {}),
      ...(r.shelf_life ? { 'Shelf Life': String(r.shelf_life) } : {}),
      ...(r.country_of_origin ? { 'Country of Origin': String(r.country_of_origin) } : {}),
      ...(r.warranty_period ? { Warranty: String(r.warranty_period) } : {}),
      ...(r.whats_in_box ? { "What's In The Box": String(r.whats_in_box) } : {}),
      ...extraSpecs,
    },
    inStock,
    stockNet: Number(r.stocknet || 0),
    isFeatured: discountPercent >= 15,
    isPopular: rating >= 4.5,
    isBestSeller: discountPercent >= 20,
    description: String(r.fulldescription || r.shotdescription || ''),
    shortDescription: String(r.shotdescription || ''),
    brand: brandName,
    cardStyle: String(r.card_style || 'normal').toLowerCase() === 'long' ? 'long' : 'normal',
    storeName: String(r.companyname || ''),
    storeLogo: String(r.shop_logo || ''),
    shippingCharges: Number(r.shippingcharges || 0),
    cashbackPoints: Number(r.cashback_points || 0),
    isAffiliate: Boolean(r.is_affiliate),
    offerStartAt: r.offer_start_at || null,
    offerEndAt: r.offer_end_at || null,
    // Running seller offer (live now, or later today / soon): price, normal price, label and timing for the card.
    offer: storefrontOffer(r),
    // Lower price per unit from a minimum quantity on: [{ minQty, maxQty, price }] (lib/bulkPrice).
    bulkPrices: publicTiers(bulkTiers),
    tags: [r.productcode, r.groupname, r.catname, r.scatname, brandName, r.color, r.size]
      .filter((t) => typeof t === 'string' && t.trim().length > 0),
  };
}

router.get('/api/storefront/categories', readLimiter, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const [groups, cats, subs, counts] = await Promise.all([
    db.query(
      DB,
      `SELECT gmid, groupname, COALESCE(show_in_nav, true) AS show_in_nav, COALESCE(nav_order, 0) AS nav_order,
              COALESCE(NULLIF(card_style, ''), 'normal') AS card_style,
              COALESCE(web_icon, '') AS web_icon,
              COALESCE(web_image, '') AS web_image,
              COALESCE(app_icon, '') AS app_icon,
              COALESCE(app_image, '') AS app_image
       FROM dbo.tbl_categorygroupmaster
       WHERE COALESCE(status, 1) = 1
       ORDER BY COALESCE(nav_order, 0) ASC, gmid ASC`
    ),
    db.query(
      DB,
      `SELECT c.catid, c.catname, c.gmid, COALESCE(NULLIF(c.image_url, ''), c.catimgname, '') AS image_url,
              CASE
                WHEN LOWER(COALESCE(c.card_style, '')) = 'long' OR LOWER(COALESCE(gm.card_style, '')) = 'long' THEN 'long'
                ELSE 'normal'
              END AS card_style,
              COALESCE(c.web_icon, '') AS web_icon,
              COALESCE(NULLIF(c.web_image, ''), NULLIF(c.image_url, ''), c.catimgname, '') AS web_image,
              COALESCE(c.app_icon, '') AS app_icon,
              COALESCE(NULLIF(c.app_image, ''), NULLIF(c.image_url, ''), c.catimgname, '') AS app_image
       FROM dbo.product_category c
       LEFT JOIN dbo.tbl_categorygroupmaster gm ON gm.gmid = c.gmid
       WHERE COALESCE(c.catactive, true) = true
       ORDER BY c.catid ASC`
    ),
    db.query(
      DB,
      `SELECT sc.scatid, sc.scatname, sc.catid, COALESCE(sc.image_url, '') AS image_url,
              COALESCE(NULLIF(sc.card_style, ''), 'normal') AS card_style,
              COALESCE(sc.web_icon, '') AS web_icon,
              COALESCE(NULLIF(sc.web_image, ''), sc.image_url, '') AS web_image,
              COALESCE(sc.app_icon, '') AS app_icon,
              COALESCE(NULLIF(sc.app_image, ''), sc.image_url, '') AS app_image
       FROM dbo.product_subcategory sc
       WHERE COALESCE(sc.scatactive, true) = true
       ORDER BY sc.scatid ASC`
    ),
    db.query(
      DB,
      `SELECT mp.catid, COUNT(*)::int AS cnt
       FROM dbo.ims_subproduct sp
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
       WHERE COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1 AND ${productOnWebsiteSql()}
       GROUP BY mp.catid`
    ),
  ]);

  const countByCat = new Map(counts.map((r) => [Number(r.catid), Number(r.cnt || 0)]));
  const subsByCat = new Map();
  for (const sc of subs) {
    const cid = Number(sc.catid || 0);
    if (!subsByCat.has(cid)) subsByCat.set(cid, []);
    subsByCat.get(cid).push(decodeText(sc.scatname));
  }

  const groupMap = new Map(groups.map((g) => [Number(g.gmid), g]));
  const catsByGroup = new Map();
  const categories = cats.map((c) => {
    const cid = Number(c.catid);
    const gid = Number(c.gmid || 0);
    const parent = groupMap.get(gid);
    const itemCount = countByCat.get(cid) || 0;
    const catName = decodeText(c.catname);
    const parentName = parent ? decodeText(parent.groupname) : '';
    const webIcon = safeImageUrl(c.web_icon, '');
    const webImage = safeImageUrl(c.web_image, '');
    const appIcon = safeImageUrl(c.app_icon, '');
    const appImage = safeImageUrl(c.app_image, '');
    const legacyImage = safeImageUrl(c.image_url, '');
    // Website category cards must use the media configured in Admin.  Only
    // fall back to a category-aware stock image when no category media exists.
    const categoryImage = webImage || webIcon || legacyImage || getMatchingProductImage(catName, catName, parentName);
    const cardStyle = String(c.card_style || 'normal').toLowerCase() === 'long' ? 'long' : 'normal';
    const item = {
      id: String(cid),
      catid: cid,
      gmid: gid || null,
      parentName,
      name: catName,
      slug: slugify(catName) || `cat-${cid}`,
      itemCount,
      icon: webIcon,
      image: categoryImage,
      webIcon,
      webImage,
      appIcon,
      appImage,
      cardStyle,
    };
    if (!catsByGroup.has(gid)) catsByGroup.set(gid, []);
    catsByGroup.get(gid).push({
      name: item.name,
      slug: item.slug,
      catid: cid,
      itemCount,
      icon: item.icon,
      image: item.image,
      webIcon: item.webIcon,
      webImage: item.webImage,
      appIcon: item.appIcon,
      appImage: item.appImage,
      cardStyle: item.cardStyle,
      subcategories: subsByCat.get(cid) || [],
    });
    return item;
  }).sort((a, b) => b.itemCount - a.itemCount || a.catid - b.catid);

  const parentCategories = groups.map((g) => {
    const gid = Number(g.gmid);
    const gName = decodeText(g.groupname);
    const gCats = (catsByGroup.get(gid) || []).sort((a, b) => b.itemCount - a.itemCount);
    const totalCount = gCats.reduce((sum, c) => sum + Number(c.itemCount || 0), 0);
    const groupWebIcon = safeImageUrl(g.web_icon, '');
    const groupWebImage = safeImageUrl(g.web_image, '');
    const groupAppIcon = safeImageUrl(g.app_icon, '');
    const groupAppImage = safeImageUrl(g.app_image, '');
    const fallbackImg = getCategoryGroupImage(gName);
    const validCustomImage = gCats.find((c) => c.image && c.image !== FALLBACK_IMAGE && !c.image.includes('photo-1523275335684-37898b6baf30'))?.image;
    const groupImage = groupWebImage || groupWebIcon || fallbackImg || validCustomImage || gCats[0]?.image || FALLBACK_IMAGE;
    return {
      id: `parent-${gid}`,
      gmid: gid,
      name: gName,
      slug: slugify(gName) || `group-${gid}`,
      icon: groupIcon(gName),
      image: groupImage,
      mediaIcon: groupWebIcon,
      webImage: groupWebImage,
      appIcon: groupAppIcon,
      appImage: groupAppImage,
      cardStyle: String(g.card_style || 'normal').toLowerCase() === 'long' ? 'long' : 'normal',
      showInNav: g.show_in_nav !== false,
      navOrder: Number(g.nav_order || 0),
      itemCount: totalCount,
      categories: gCats,
    };
  }).sort((a, b) => {
    const aOrd = a.navOrder > 0 ? a.navOrder : 999999;
    const bOrd = b.navOrder > 0 ? b.navOrder : 999999;
    return aOrd - bOrd || b.itemCount - a.itemCount || a.gmid - b.gmid;
  });

  res.json({ status: 'true', parentCategories, categories });
}));

/** Newly approved offers, newest first (the bell in the website header; open pages also get 'offer.new' live). */
router.get('/api/storefront/offer-notifications', readLimiter, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  res.json({ status: 'true', notifications: await listOfferNotifications() });
}));

/** Browser notifications while the website is closed: key '' = switched off on this server. */
router.get('/api/storefront/web-push/key', readLimiter, (_req, res) => {
  res.json({ status: 'true', publicKey: webPush.isConfigured() ? webPush.publicKey() : '' });
});

router.post('/api/storefront/web-push/subscribe', writeLimiter, asyncHandler(async (req, res) => {
  const sub = webPush.readSubscription(req.body);
  if (!sub) return res.status(400).json({ status: 'false', message: 'This browser cannot receive notifications.' });
  await webPush.subscribe(sub);
  res.json({ status: 'true', message: 'Notifications are on.' });
}));

router.post('/api/storefront/web-push/unsubscribe', writeLimiter, asyncHandler(async (req, res) => {
  await webPush.unsubscribe(req.body?.endpoint);
  res.json({ status: 'true', message: 'Notifications are off.' });
}));

router.get('/api/storefront/brands', readLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const brands = await db.query(
    DB,
    `SELECT br.id, br.catid, br.name, br.slug, br.logo_url,
            COALESCE(pc.catname, 'All Categories') AS categoryname,
            COUNT(DISTINCT sp.sprid)::int AS product_count
     FROM dbo.commerza_brands br
     LEFT JOIN dbo.product_category pc ON pc.catid = br.catid
     LEFT JOIN dbo.ims_masterproduct mp ON mp.brandid = br.id
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN dbo.ims_subproduct sp
       ON sp.mprid = mp.mprid
      AND COALESCE(sp.isactive, true) = true
      AND COALESCE(sp.isverified, 0) = 1
      AND ${productOnWebsiteSql()}
     WHERE br.is_active = true
       AND (@catid = 0 OR br.catid = 0 OR br.catid = @catid)
     GROUP BY br.id, br.catid, br.name, br.slug, br.logo_url, pc.catname
     ORDER BY product_count DESC, br.name ASC`,
    { catid }
  );
  res.json({ status: 'true', brands });
}));

router.get('/api/storefront/products', readLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { page, limit, offset } = parsePagination(req.query, 50, 500);
  const search = String(req.query.search || req.query.q || '').trim();
  const parent = String(req.query.parent || '').trim();
  const cat = String(req.query.cat || '').trim();
  const sub = String(req.query.sub || '').trim();
  const gmid = parseInt(req.query.gmid || 0, 10) || 0;
  const catid = parseInt(req.query.catid || 0, 10) || 0;
  const subcatid = parseInt(req.query.subcatid || 0, 10) || 0;
  const pmid = parseInt(req.query.pmid || req.query.storeid || 0, 10) || 0;
  const minPrice = req.query.minPrice !== undefined && req.query.minPrice !== '' ? Number(req.query.minPrice) : null;
  const maxPrice = req.query.maxPrice !== undefined && req.query.maxPrice !== '' ? Number(req.query.maxPrice) : null;
  const minDiscount = req.query.minDiscount !== undefined && req.query.minDiscount !== '' ? Number(req.query.minDiscount) : null;
  const maxDiscount = req.query.maxDiscount !== undefined && req.query.maxDiscount !== '' ? Number(req.query.maxDiscount) : null;
  const productIds = String(req.query.productIds || '')
    .split(',')
    .map((x) => parseInt(x.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  const inStock = String(req.query.inStock || '').toLowerCase() === 'true';
  const brand = String(req.query.brand || '').trim();
  const sortBy = String(req.query.sortBy || 'relevance').toLowerCase();

  const conds = [
    'COALESCE(sp.isactive, true) = true',
    'COALESCE(sp.isverified, 0) = 1',
    'COALESCE(pm.active, true) = true',
    'COALESCE(pm.isverified, 0) = 1',
    productOnWebsiteSql(),
  ];
  const params = { limit, offset };

  if (search) {
    conds.push(`(
      mp.producttitle ILIKE @q
      OR COALESCE(pc.catname, '') ILIKE @q
      OR COALESCE(sc.scatname, '') ILIKE @q
      OR COALESCE(gm.groupname, '') ILIKE @q
      OR COALESCE(sp.manufacturerdetails, '') ILIKE @q
      OR COALESCE(sp.color, '') ILIKE @q
      OR COALESCE(pm_meta.variant_name, '') ILIKE @q
    )`);
    params.q = `%${search}%`;
  }
  if (gmid > 0) { conds.push('pc.gmid = @gmid'); params.gmid = gmid; }
  else if (parent) { conds.push('lower(gm.groupname) = lower(@parent)'); params.parent = parent; }

  if (catid > 0) { conds.push('mp.catid = @catid'); params.catid = catid; }
  else if (cat && cat.toLowerCase() !== 'all') { conds.push('lower(pc.catname) = lower(@cat)'); params.cat = cat; }

  if (subcatid > 0) { conds.push('mp.subcategoryid = @subcatid'); params.subcatid = subcatid; }
  else if (sub) { conds.push('lower(sc.scatname) = lower(@sub)'); params.sub = sub; }

  if (pmid > 0) { conds.push('mp.companyid = @pmid'); params.pmid = pmid; }
  if (minPrice !== null && Number.isFinite(minPrice)) {
    conds.push('COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) >= @minPrice');
    params.minPrice = minPrice;
  }
  if (maxPrice !== null && Number.isFinite(maxPrice)) {
    conds.push('COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) <= @maxPrice');
    params.maxPrice = maxPrice;
  }
  if (minDiscount !== null && Number.isFinite(minDiscount)) {
    conds.push('COALESCE(sp.discountpercentage, 0) >= @minDiscount');
    params.minDiscount = minDiscount;
  }
  if (maxDiscount !== null && Number.isFinite(maxDiscount)) {
    conds.push('COALESCE(sp.discountpercentage, 0) > 0 AND COALESCE(sp.discountpercentage, 0) <= @maxDiscount');
    params.maxDiscount = maxDiscount;
  }
  if (productIds.length > 0) {
    conds.push('sp.sprid = ANY(@productIds::bigint[])');
    params.productIds = productIds;
  }
  if (inStock) {
    conds.push('COALESCE(sp.isoutofstock, false) = false AND COALESCE(sp.stocknet, 1) > 0');
  }
  if (brand && brand.toLowerCase() !== 'all') {
    conds.push(`(
      lower(COALESCE(NULLIF(br.name, ''), sp.manufacturerdetails, '')) = lower(@brand)
      OR lower(COALESCE(br.slug, '')) = lower(@brand)
    )`);
    params.brand = brand;
  }
  const brandid = parseInt(req.query.brandid || 0, 10) || 0;
  if (brandid > 0) {
    conds.push('mp.brandid = @brandid');
    params.brandid = brandid;
  }

  // Default: latest activity first: added, approved, edited, MRP / price changed, offer added or ended, bulk price approved
  // (all set modifydate). The website keeps this order. A sale is not an update: it must not set modifydate.
  let orderBy = 'GREATEST(sp.createddate, sp.modifydate, mp.modifydate) DESC NULLS LAST, sp.sprid DESC';
  if (sortBy === 'price_asc' || sortBy === 'price-low') orderBy = 'COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) ASC, sp.sprid DESC';
  else if (sortBy === 'price_desc' || sortBy === 'price-high') orderBy = 'COALESCE(NULLIF(sp.dap, 0), sp.sellmrp, 0) DESC, sp.sprid DESC';
  else if (sortBy === 'discount') orderBy = 'COALESCE(sp.discountpercentage, 0) DESC, sp.sprid DESC';
  else if (sortBy === 'rating') orderBy = 'COALESCE(sp.discountpercentage, 0) DESC, sp.sprid DESC';

  const where = conds.join(' AND ');
  const fromClause = `
    FROM dbo.ims_subproduct sp
    JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
    LEFT JOIN dbo.product_category pc ON pc.catid = mp.catid
    LEFT JOIN dbo.tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
    LEFT JOIN dbo.product_subcategory sc ON sc.scatid = mp.subcategoryid
    LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
    LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
    LEFT JOIN dbo.commerza_product_meta pm_meta ON pm_meta.sprid = sp.sprid
    LEFT JOIN LATERAL (
      SELECT abpid, bonus_type, bonus_value, member_share_percent
      FROM dbo.affiliate_bonus_on_product a
      WHERE a.sprid = sp.sprid AND UPPER(TRIM(COALESCE(a.status, ''))) = 'A' AND COALESCE(a.is_active, false) = true AND (a.starts_on IS NULL OR a.starts_on <= NOW()) AND (a.expires_on IS NULL OR a.expires_on > NOW())
      ORDER BY a.abpid DESC LIMIT 1
    ) ab ON TRUE
  `;

  const [total, rows] = await Promise.all([
    db.scalar(DB, `SELECT COUNT(*)::int ${fromClause} WHERE ${where}`, params),
    db.query(
      DB,
      `SELECT sp.sprid, sp.subprcode, sp.mprid, mp.producttitle, mp.productcode,
              mp.catid, mp.subcategoryid, mp.brandid, COALESCE(br.name, '') AS brandname,
              pc.gmid, gm.groupname, pc.catname, sc.scatname,
              ${PRODUCT_FALLBACK_IMAGE_SQL} AS fallback_image,
              CASE
                WHEN LOWER(COALESCE(pc.card_style, '')) = 'long' OR LOWER(COALESCE(gm.card_style, '')) = 'long' THEN 'long'
                ELSE 'normal'
              END AS card_style,
              mp.shotdescription, mp.fulldescription, mp.keyfeatures, mp.companyid AS pmid, pm.companyname, ${shopLogoSql('mp.companyid')} AS shop_logo,
              sp.unit, sp.color, sp.color_hex, sp.size, sp.stocknet, sp.isoutofstock,
              sp.productimages, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
              sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end, sp.offer_type, sp.shippingcharges, sp.manufacturerdetails,
              sp.specification, sp.replacementday, sp.cashondelivery,
              pm_meta.manufacture_date, pm_meta.expiry_date, pm_meta.batch_no, pm_meta.shelf_life,
              pm_meta.country_of_origin, pm_meta.warranty_period, pm_meta.model_name, pm_meta.model_number, pm_meta.whats_in_box, pm_meta.variant_name,
              COALESCE(
                CASE
                  WHEN ab.abpid IS NOT NULL THEN
                    ((CASE WHEN UPPER(TRIM(COALESCE(ab.bonus_type, 'F'))) = 'P' THEN (COALESCE(sp.actualprice, sp.sellmrp, 0) * COALESCE(ab.bonus_value, 0)) / 100.0 ELSE COALESCE(ab.bonus_value, 0) END) * COALESCE(ab.member_share_percent, 50)) / 100.0
                  ELSE pm_meta.cashback_points
                END,
                0
              )::float AS cashback_points,
              (ab.abpid IS NOT NULL OR COALESCE(pm_meta.cashback_points, 0) > 0) AS is_affiliate
       ${fromClause}
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT @limit OFFSET @offset`,
      params
    ),
  ]);

  const bulkPrices = await bulkPricesOf(rows.map((r) => r.sprid));
  res.json({
    status: 'true',
    products: rows.map((r) => mapProductRow(r, [], bulkPrices.get(Number(r.sprid)))),
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/storefront/products/validate-cart', readLimiter, asyncHandler(async (req, res) => {
  const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0))];
  const items = {};
  if (ids.length === 0) return res.json({ status: 'true', items });
  await ensureCommerzaSchema();

  const rows = await db.query(
    DB,
    `SELECT sp.sprid, sp.isactive, sp.isverified, sp.isoutofstock, sp.stocknet,
            mp.companyid AS pmid, pm.companyname AS store_name,
            pm.active AS store_active, pm.isverified AS store_verified, ${productOnWebsiteSql()} AS on_website
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     WHERE sp.sprid = ANY(@ids::bigint[])`,
    { ids }
  );

  const byId = new Map(rows.map((r) => [Number(r.sprid), r]));
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) {
      items[String(id)] = { available: false, reason: 'Product no longer exists' };
    } else if (Number(r.isverified) === 2) {
      items[String(id)] = { available: false, reason: 'Rejected' };
    } else if (Number(r.isverified) !== 1) {
      items[String(id)] = { available: false, reason: 'Pending verification' };
    } else if (r.isactive === false) {
      items[String(id)] = { available: false, reason: 'Inactive' };
    } else if (r.store_active === false || Number(r.store_verified) !== 1) {
      items[String(id)] = { available: false, reason: 'Store inactive' };
    } else if (r.on_website === false) {
      items[String(id)] = { available: false, reason: 'Sold only at the shop, not online' };
    } else {
      items[String(id)] = {
        available: true,
        reason: '',
        pmid: Number(r.pmid || 0),
        storeName: String(r.store_name || ''),
      };
    }
  }

  res.json({ status: 'true', items });
}));

router.get('/api/storefront/products/:id', readLimiter, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const sprid = parseInt(req.params.id, 10) || 0;
  if (!sprid) return res.status(400).json({ status: 'false', message: 'Invalid product id' });

  const row = await db.queryOne(
    DB,
    `SELECT sp.sprid, sp.subprcode, sp.mprid, mp.producttitle, mp.productcode,
            mp.catid, mp.subcategoryid, mp.brandid, COALESCE(br.name, '') AS brandname,
            pc.gmid, gm.groupname, pc.catname, sc.scatname,
              ${PRODUCT_FALLBACK_IMAGE_SQL} AS fallback_image,
            mp.shotdescription, mp.fulldescription, mp.keyfeatures, mp.companyid AS pmid, pm.companyname, ${shopLogoSql('mp.companyid')} AS shop_logo,
            sp.unit, sp.color, sp.color_hex, sp.size, sp.stocknet, sp.isoutofstock,
            sp.productimages, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
            sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end, sp.offer_type, sp.shippingcharges, sp.manufacturerdetails,
            sp.specification, sp.replacementday, sp.cashondelivery,
            pm_meta.manufacture_date, pm_meta.expiry_date, pm_meta.batch_no, pm_meta.shelf_life,
            pm_meta.country_of_origin, pm_meta.warranty_period, pm_meta.model_name, pm_meta.model_number, pm_meta.whats_in_box, pm_meta.variant_name,
            COALESCE(
              CASE
                WHEN ab.abpid IS NOT NULL THEN
                  ((CASE WHEN UPPER(TRIM(COALESCE(ab.bonus_type, 'F'))) = 'P' THEN (COALESCE(sp.actualprice, sp.sellmrp, 0) * COALESCE(ab.bonus_value, 0)) / 100.0 ELSE COALESCE(ab.bonus_value, 0) END) * COALESCE(ab.member_share_percent, 50)) / 100.0
                ELSE pm_meta.cashback_points
              END,
              0
            )::float AS cashback_points,
            (ab.abpid IS NOT NULL OR COALESCE(pm_meta.cashback_points, 0) > 0) AS is_affiliate
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN dbo.product_category pc ON pc.catid = mp.catid
     LEFT JOIN dbo.tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
     LEFT JOIN dbo.product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
     LEFT JOIN dbo.commerza_product_meta pm_meta ON pm_meta.sprid = sp.sprid
     LEFT JOIN LATERAL (
       SELECT abpid, bonus_type, bonus_value, member_share_percent
       FROM dbo.affiliate_bonus_on_product a
       WHERE a.sprid = sp.sprid AND UPPER(TRIM(COALESCE(a.status, ''))) = 'A' AND COALESCE(a.is_active, false) = true AND (a.starts_on IS NULL OR a.starts_on <= NOW()) AND (a.expires_on IS NULL OR a.expires_on > NOW())
       ORDER BY a.abpid DESC LIMIT 1
     ) ab ON TRUE
     WHERE sp.sprid = @sprid
       AND COALESCE(sp.isactive, true) = true
       AND COALESCE(sp.isverified, 0) = 1
       AND COALESCE(pm.active, true) = true
       AND COALESCE(pm.isverified, 0) = 1
       AND ${productOnWebsiteSql()}
     LIMIT 1`,
    { sprid }
  );
  if (!row) return res.status(404).json({ status: 'false', message: 'Product not found' });

  const variants = await db.query(
    DB,
    `SELECT sp.sprid, sp.subprcode, sp.mprid, mp.producttitle, mp.productcode,
            mp.catid, mp.subcategoryid, mp.brandid, COALESCE(br.name, '') AS brandname,
            pc.gmid, gm.groupname, pc.catname, sc.scatname,
              ${PRODUCT_FALLBACK_IMAGE_SQL} AS fallback_image,
            mp.shotdescription, mp.fulldescription, mp.keyfeatures, mp.companyid AS pmid, pm.companyname, ${shopLogoSql('mp.companyid')} AS shop_logo,
            sp.unit, sp.color, sp.color_hex, sp.size, sp.stocknet, sp.isoutofstock,
            sp.productimages, sp.actualprice, sp.sellmrp, sp.dap, sp.discountpercentage,
            sp.offer_start_at, sp.offer_end_at, sp.offer_daily_start, sp.offer_daily_end, sp.offer_type, sp.shippingcharges, sp.manufacturerdetails,
            sp.specification, sp.replacementday, sp.cashondelivery,
            pm_meta.manufacture_date, pm_meta.expiry_date, pm_meta.batch_no, pm_meta.shelf_life,
            pm_meta.country_of_origin, pm_meta.warranty_period, pm_meta.model_name, pm_meta.model_number, pm_meta.whats_in_box, pm_meta.variant_name,
            COALESCE(
              CASE
                WHEN ab.abpid IS NOT NULL THEN
                  ((CASE WHEN UPPER(TRIM(COALESCE(ab.bonus_type, 'F'))) = 'P' THEN (COALESCE(sp.actualprice, sp.sellmrp, 0) * COALESCE(ab.bonus_value, 0)) / 100.0 ELSE COALESCE(ab.bonus_value, 0) END) * COALESCE(ab.member_share_percent, 50)) / 100.0
                ELSE pm_meta.cashback_points
              END,
              0
            )::float AS cashback_points,
            (ab.abpid IS NOT NULL OR COALESCE(pm_meta.cashback_points, 0) > 0) AS is_affiliate
     FROM dbo.ims_subproduct sp
     JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
     LEFT JOIN dbo.product_category pc ON pc.catid = mp.catid
     LEFT JOIN dbo.tbl_categorygroupmaster gm ON gm.gmid = pc.gmid
     LEFT JOIN dbo.product_subcategory sc ON sc.scatid = mp.subcategoryid
     LEFT JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
     LEFT JOIN dbo.commerza_brands br ON br.id = mp.brandid
     LEFT JOIN dbo.commerza_product_meta pm_meta ON pm_meta.sprid = sp.sprid
     LEFT JOIN LATERAL (
       SELECT abpid, bonus_type, bonus_value, member_share_percent
       FROM dbo.affiliate_bonus_on_product a
       WHERE a.sprid = sp.sprid AND UPPER(TRIM(COALESCE(a.status, ''))) = 'A' AND COALESCE(a.is_active, false) = true AND (a.starts_on IS NULL OR a.starts_on <= NOW()) AND (a.expires_on IS NULL OR a.expires_on > NOW())
       ORDER BY a.abpid DESC LIMIT 1
     ) ab ON TRUE
     WHERE sp.mprid = @mprid AND COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1 AND ${productOnWebsiteSql()}
     ORDER BY sp.sprid ASC`,
    { mprid: row.mprid }
  );

  const allSprids = [...new Set([row.sprid, ...variants.map((v) => v.sprid)])];
  const attrRows = allSprids.length > 0
    ? await db.query(
      DB,
      'SELECT sprid, title, value FROM dbo.ims_masterproductattribute WHERE sprid = ANY(@sprids::bigint[]) ORDER BY position ASC, mpaid ASC',
      { sprids: allSprids }
    )
    : [];
  const attrsBySprid = {};
  for (const a of attrRows) {
    if (!attrsBySprid[a.sprid]) attrsBySprid[a.sprid] = [];
    attrsBySprid[a.sprid].push(a);
  }

  const bulkPrices = await bulkPricesOf(allSprids);
  const out = (r) => mapProductRow(r, attrsBySprid[r.sprid] || [], bulkPrices.get(Number(r.sprid)));
  res.json({
    status: 'true',
    product: out(row),
    variants: variants.map(out),
  });
}));

router.get('/api/storefront/stores', readLimiter, asyncHandler(async (_req, res) => {
  await ensureCommerzaSchema();
  const [rows, catRows] = await Promise.all([
    db.query(
      DB,
      `SELECT pm.pmid, pm.companyname, pm.mobileno, pm.comemailid, pm.address, pm.pincode,
              pm.areaname, pm.active, pm.isverified,
              ${LINKS.map((l) => `pm.${l.column}`).join(', ')},
              sd.city, sd.state, sd.landmark, sd.shop_category,
              sd.shop_logo_url, sd.shop_banner_url, sd.opening_time, sd.closing_time, sd.working_days,
              COALESCE(w.latitude, sd.latitude) AS store_lat,
              COALESCE(w.longitude, sd.longitude) AS store_lng,
              ds.local_delivery_enabled, ds.local_pincodes, ds.local_eta_text, ds.shiprocket_enabled,
              LEAST(COALESCE(ds.local_radius_km, 5), 5) AS local_radius_km,
              COALESCE(pcnt.cnt, 0)::int AS product_count
       FROM dbo.portal_master pm
       LEFT JOIN dbo.commerza_shop_details sd ON sd.pmid = pm.pmid
       LEFT JOIN dbo.commerza_shop_delivery_settings ds ON ds.pmid = pm.pmid
       LEFT JOIN LATERAL (
         SELECT wh.latitude, wh.longitude
         FROM dbo.commerza_warehouses wh
         WHERE wh.pmid = pm.pmid AND wh.is_active = TRUE
         ORDER BY wh.is_primary DESC, wh.id ASC
         LIMIT 1
       ) w ON TRUE
       LEFT JOIN (
         SELECT mp.companyid AS pmid, COUNT(sp.sprid)::int AS cnt
         FROM dbo.ims_subproduct sp
         JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
         JOIN dbo.portal_master sh ON sh.pmid = mp.companyid
         WHERE COALESCE(sp.isactive, true) = true AND COALESCE(sp.isverified, 0) = 1 AND ${productOnWebsiteSql('sp', 'sh')}
         GROUP BY mp.companyid
       ) pcnt ON pcnt.pmid = pm.pmid
       WHERE COALESCE(pm.active, true) = true AND COALESCE(pm.isverified, 0) = 1 AND ${shopOnWebsiteSql()}
       ORDER BY COALESCE(pcnt.cnt, 0) DESC, pm.pmid DESC`
    ),
    db.query(
      DB,
      `SELECT DISTINCT mp.companyid AS pmid, pc.catname
       FROM dbo.ims_subproduct sp
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       JOIN dbo.product_category pc ON pc.catid = mp.catid
       JOIN dbo.portal_master sh ON sh.pmid = mp.companyid
       WHERE COALESCE(sp.isactive, true) = true
         AND COALESCE(sp.isverified, 0) = 1
         AND ${productOnWebsiteSql('sp', 'sh')}
         AND COALESCE(pc.catactive, true) = true
       ORDER BY mp.companyid, pc.catname`
    ),
  ]);

  const catsByStore = new Map();
  for (const r of catRows) {
    const pid = Number(r.pmid || 0);
    if (!pid) continue;
    const catName = decodeText(r.catname);
    if (!catName) continue;
    if (!catsByStore.has(pid)) catsByStore.set(pid, []);
    catsByStore.get(pid).push(catName);
  }

  const stores = rows.map((r) => {
    const pmid = Number(r.pmid);
    const storeCats = catsByStore.get(pmid) || [];
    const primaryCat = decodeText(r.shop_category || storeCats[0] || 'General Store');
    const locationParts = [r.areaname, r.city, r.state, r.pincode].filter((v) => String(v || '').trim().length > 0);
    const location = locationParts.join(', ') || String(r.address || '').trim() || 'India';
    const opening = String(r.opening_time || '').trim();
    const closing = String(r.closing_time || '').trim();
    return {
      id: String(pmid),
      pmid,
      name: decodeText(r.companyname || `Store #${pmid}`),
      category: primaryCat,
      categories: storeCats.length > 0 ? storeCats : [primaryCat],
      location,
      address: String(r.address || r.landmark || location).trim(),
      pincode: String(r.pincode || '').trim(),
      city: String(r.city || r.areaname || '').trim(),
      phone: String(r.mobileno || '').trim(),
      email: String(r.comemailid || '').trim(),
      image: safeImageUrl(r.shop_logo_url, FALLBACK_IMAGE),
      bannerImage: safeImageUrl(r.shop_banner_url, FALLBACK_IMAGE),
      productCount: Number(r.product_count || 0),
      verified: Number(r.isverified || 0) === 1,
      localDelivery: Boolean(r.local_delivery_enabled),
      deliveryEta: String(r.local_eta_text || 'Same day / Next day').trim(),
      localRadiusKm: Number.isFinite(Number(r.local_radius_km)) && Number(r.local_radius_km) > 0
        ? Math.min(Number(r.local_radius_km), 200)
        : 10,
      latitude: r.store_lat != null && Number.isFinite(Number(r.store_lat)) ? Number(r.store_lat) : null,
      longitude: r.store_lng != null && Number.isFinite(Number(r.store_lng)) ? Number(r.store_lng) : null,
      shiprocketEnabled: Boolean(r.shiprocket_enabled),
      hours: opening && closing ? `${opening} - ${closing}` : '9:00 AM - 9:00 PM',
      workingDays: String(r.working_days || 'Mon - Sun').trim(),
      socialLinks: linksOf(r),
    };
  });

  res.json({ status: 'true', stores });
}));

// ?prime=1 also returns the Prime Seller categories with whether each is still free in this pincode
// (partners website signup). Customers' location lookups leave it off and get the plain postal details.
router.get('/api/storefront/pincode/:pincode', readLimiter, asyncHandler(async (req, res) => {
  const info = await lookupPincode(req.params.pincode);
  const withPrime = req.query.prime === '1' && /^[1-9]\d{5}$/.test(info.pincode);
  const primeCategories = withPrime ? await primeCategoriesForPincode(info.pincode) : undefined;
  if (!info.valid) {
    return res.status(400).json({ status: 'false', ...info, primeCategories });
  }
  res.json({ status: 'true', ...info, primeCategories });
}));

router.post('/api/storefront/delivery-quote', asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (items.length === 0) {
    return res.status(400).json({ status: 'false', message: 'Cart items are required' });
  }
  const quote = await calculateStoreDeliveryQuotes({
    items,
    pincode: b.pincode,
    city: b.city,
    state: b.state,
    latitude: b.latitude,
    longitude: b.longitude,
    deliveryMethod: b.deliveryMethod || 'auto',
    cod: String(b.paymentMethod || '').toUpperCase() === 'COD',
  });
  res.json({ status: 'true', ...quote });
}));

// ---- Customer Service Categories & Professional Categories (Public active lists, status = 1) ----
router.get('/api/storefront/service-categories', readLimiter, asyncHandler(async (_req, res) => {
  await ensureServiceProfessionalSchema();
  const categories = await db.query(
    DB,
    `SELECT id, name, slug, description, icon_url, image_url, sort_order, status::int AS status
     FROM dbo.commerza_service_categories
     WHERE status = 1
     ORDER BY sort_order ASC, id ASC`
  );
  res.json({ status: 'true', categories });
}));

router.get('/api/storefront/professional-categories', readLimiter, asyncHandler(async (_req, res) => {
  await ensureServiceProfessionalSchema();
  const categories = await db.query(
    DB,
    `SELECT id, name, slug, description, icon_url, image_url, sort_order, status::int AS status
     FROM dbo.commerza_professional_categories
     WHERE status = 1
     ORDER BY sort_order ASC, id ASC`
  );
  res.json({ status: 'true', categories });
}));

function mapStorefrontProvider(p, defaultBadge) {
  const details = p.serviceDetails && typeof p.serviceDetails === 'object' ? p.serviceDetails : {};
  const catName = p.professionalCategoryName || p.categoryName || p.shopCategory || 'General Services';
  const catId = p.professionalCategoryId || p.categoryId || null;
  const displayName = p.companyName || p.name || p.fullName || 'Verified Provider';
  const servicesProvided = Array.isArray(details.servicesProvided) && details.servicesProvided.length > 0
    ? details.servicesProvided.map(String)
    : [catName, ...(p.workingDays ? [p.workingDays] : [])];

  return {
    id: String(p.pmid || p.personKey || p.key || ''),
    assignedPmid: p.pmid ? Number(p.pmid) : null,
    name: displayName,
    category: catName,
    categoryId: catId,
    title: details.headline || p.packageName || p.businessType || defaultBadge,
    experience: details.experience || 'Verified Partner',
    rating: 4.8,
    reviewsCount: Number(p.bookingCount || 0),
    startingPrice: Number(details.startingPrice || p.packageOfferPrice || p.packagePrice || 299) || 299,
    priceUnit: details.priceUnit || 'per visit / inspection',
    image: p.shopLogoUrl || p.professionalCategoryImage || p.categoryImage || p.professionalCategoryIcon || p.categoryIcon || '',
    phone: p.phone || '',
    city: p.city || '',
    state: p.state || '',
    pincode: p.pincode || '',
    availability: details.availability || (p.openingTime && p.closingTime ? `${p.openingTime} - ${p.closingTime}` : 'Available Today'),
    badges: [
      defaultBadge,
      ...(p.isVerified ? ['Background Checked'] : []),
      ...(Number(p.bookingCount || 0) > 5 ? ['Top Rated'] : []),
    ],
    description: p.bio || p.mapAddress || p.landmark || (p.city ? `Serving ${p.city}${p.state ? `, ${p.state}` : ''}` : 'Certified provider.'),
    servicesProvided,
    serviceDetails: details,
  };
}

router.get('/api/storefront/professionals', readLimiter, asyncHandler(async (req, res) => {
  const { loadAllProfessionalPersons } = require('./services-professionals-admin');
  const categoryId = parseInt(req.query.categoryId || '0', 10) || 0;
  const search = String(req.query.search || '').trim().toLowerCase();

  const allPersons = await loadAllProfessionalPersons();
  let active = allPersons.filter(isProviderListed);

  if (categoryId > 0) {
    active = active.filter((p) => Number(p.professionalCategoryId || p.categoryId) === categoryId);
  }
  if (search) {
    active = active.filter((p) =>
      String(p.companyName || p.name || '').toLowerCase().includes(search) ||
      String(p.fullName || '').toLowerCase().includes(search) ||
      String(p.professionalCategoryName || p.categoryName || '').toLowerCase().includes(search) ||
      String(p.city || '').toLowerCase().includes(search)
    );
  }

  const professionals = active.map((p) => mapStorefrontProvider(p, 'Verified Pro'));
  res.json({ status: 'true', professionals });
}));

router.get('/api/storefront/services', readLimiter, asyncHandler(async (req, res) => {
  const { loadAllServicePersons } = require('./services-professionals-admin');
  const categoryId = parseInt(req.query.categoryId || '0', 10) || 0;
  const search = String(req.query.search || '').trim().toLowerCase();

  const allPersons = await loadAllServicePersons();
  let active = allPersons.filter(isProviderListed);

  if (categoryId > 0) {
    active = active.filter((p) => Number(p.categoryId) === categoryId);
  }
  if (search) {
    active = active.filter((p) =>
      String(p.companyName || '').toLowerCase().includes(search) ||
      String(p.fullName || '').toLowerCase().includes(search) ||
      String(p.categoryName || '').toLowerCase().includes(search) ||
      String(p.city || '').toLowerCase().includes(search)
    );
  }

  const services = active.map((p) => mapStorefrontProvider(p, 'Verified Service'));
  res.json({ status: 'true', services });
}));

// ---- Customer Service Bookings (Public submission + authenticated listing) -----------------
router.post('/api/storefront/bookings', optionalAuth, asyncHandler(async (req, res) => {
  await ensureServiceProfessionalSchema();
  await orderEmails.ensureOrderEmailColumns();
  const b = req.body || {};

  const customerName = String(b.customerName || b.name || '').trim().replace(/\s+/g, ' ');
  const rawPhone = String(b.phone || b.customerPhone || '').trim();
  const phone = sms.normaliseMobile(rawPhone) || rawPhone.replace(/\D/g, '').slice(-10);
  const email = String(b.email || b.customerEmail || '').trim().toLowerCase();
  const serviceAddress = String(b.serviceAddress || b.address || '').trim().replace(/\s+/g, ' ');
  const preferredDate = String(b.preferredDate || b.date || '').trim();
  const timeSlot = String(b.timeSlot || b.slot || '').trim();
  const providerName = String(b.providerName || b.serviceName || '').trim();
  const subService = String(b.subService || b.selectedSubService || '').trim();
  const category = String(b.category || '').trim();
  const notes = String(b.notes || '').trim();

  if (!customerName || customerName.length < 2) {
    return res.status(400).json({ status: 'false', message: 'Please enter your full name.' });
  }
  if (!/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ status: 'false', message: 'Please enter a valid 10-digit Indian mobile number.' });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(email)) {
    return res.status(400).json({ status: 'false', message: 'Please enter a valid email address.' });
  }
  if (!serviceAddress || serviceAddress.length < 10) {
    return res.status(400).json({ status: 'false', message: 'Please enter your complete service address (at least 10 characters).' });
  }
  if (!providerName || !preferredDate || !timeSlot) {
    return res.status(400).json({ status: 'false', message: 'Service provider, preferred date, and time slot are required.' });
  }

  const customerClid = req.user && (req.user.userType === 'customer' || req.user.userType === 'member') && Number.isInteger(Number(req.user.clid))
    ? Number(req.user.clid)
    : null;
  const bookingNumber = String(b.bookingNumber || `BK-${Date.now().toString(36).toUpperCase()}`).slice(0, 60);
  const serviceCatId = b.serviceCategoryId ? parseInt(b.serviceCategoryId, 10) || null : null;
  const matchedCategory = serviceCatId
    ? await db.queryOne(DB, 'SELECT id FROM dbo.commerza_service_categories WHERE id = @id', { id: serviceCatId })
    : (category
      ? await db.queryOne(DB, 'SELECT id FROM dbo.commerza_service_categories WHERE lower(name) = lower(@name) LIMIT 1', { name: category })
      : null);

  const assignedPmid = b.assignedPmid && Number.isInteger(Number(b.assignedPmid))
    ? Number(b.assignedPmid)
    : (/^\d+$/.test(String(b.serviceId || '')) ? Number(b.serviceId) : null);

  const row = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_service_bookings (
       booking_number, service_id, assigned_pmid, provider_name, provider_phone, category, service_category_id, sub_service,
       starting_price, price_unit, customer_clid, customer_name, customer_phone, customer_email,
       service_address, preferred_date, time_slot, notes, status
     ) VALUES (
       @bookingNumber, @serviceId, @assignedPmid, @providerName, @providerPhone, @category, @serviceCategoryId, @subService,
       @startingPrice, @priceUnit, @customerClid, @customerName, @phone, @email,
       @serviceAddress, @preferredDate, @timeSlot, @notes, 'requested'
     ) RETURNING *`,
    {
      bookingNumber,
      serviceId: String(b.serviceId || '').slice(0, 60),
      assignedPmid,
      providerName: providerName.slice(0, 150),
      providerPhone: String(b.providerPhone || '').slice(0, 40),
      category: category.slice(0, 100),
      serviceCategoryId: matchedCategory ? Number(matchedCategory.id) : null,
      subService: subService.slice(0, 200),
      startingPrice: Number(b.startingPrice || 0) || 0,
      priceUnit: String(b.priceUnit || '').slice(0, 60),
      customerClid,
      customerName: customerName.slice(0, 150),
      phone,
      email: email.slice(0, 150),
      serviceAddress,
      preferredDate: preferredDate.slice(0, 40),
      timeSlot: timeSlot.slice(0, 80),
      notes,
    }
  );

  const emailed = await orderEmails.notifyBookingCreated(row);

  res.status(201).json({
    status: 'true',
    message: emailed
      ? 'Booking confirmed! A copy has been sent to your email.'
      : 'Booking confirmed!',
    booking: row,
    emailed,
  });
}));

router.get('/api/storefront/bookings', auth, requireType('customer', 'member'), asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const clid = Number(req.user.clid);
  const customer = await db.queryOne(
    DB,
    'SELECT phone FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1',
    { clid }
  );
  const phone = sms.normaliseMobile(customer?.phone || '') || String(customer?.phone || '');
  const bookings = await db.query(
    DB,
    `SELECT * FROM dbo.commerza_service_bookings
     WHERE customer_clid = @clid OR (@phone <> '' AND customer_phone = @phone)
     ORDER BY id DESC
     LIMIT 100`,
    { clid, phone }
  );
  res.json({ status: 'true', bookings });
}));

router.post('/api/share-click', optionalAuth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const { parseShareCode, revokeExpiredAffiliateBonuses } = require('../lib/sharePoints');
  await revokeExpiredAffiliateBonuses();
  const sprid = parseInt(String(req.body?.sprid || 0), 10) || 0;
  const sref = String(req.body?.sref || '').trim();
  const parsed = parseShareCode(sref);
  if (!sprid || !parsed) return res.json({ status: 'false', ignored: true });

  const activeAff = await db.queryOne(
    DB,
    `SELECT abpid FROM dbo.affiliate_bonus_on_product
     WHERE sprid = @sprid AND UPPER(TRIM(COALESCE(status,''))) = 'A'
       AND COALESCE(is_active, false) = true
       AND (starts_on IS NULL OR starts_on <= NOW())
       AND (expires_on IS NULL OR expires_on > NOW())
     LIMIT 1`,
    { sprid }
  );
  if (!activeAff) return res.json({ status: 'false', expired: true });

  const visitorKey = String(req.body?.visitorKey || '').trim().slice(0, 80);
  const ipAddress = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64);
  let clid = req.user?.clid ? Number(req.user.clid) : null;
  let vname = 'Unknown Visit';
  if (clid) {
    const cust = await db.queryOne(DB, "SELECT COALESCE(NULLIF(fname,''), NULLIF(loginid,''), '') AS name FROM dbo.tbl_customerlogin WHERE clid = @clid LIMIT 1", { clid });
    if (cust?.name) vname = cust.name;
    else if (req.user?.fullName || req.user?.name) vname = String(req.user.fullName || req.user.name);
    else vname = `Customer #${clid}`;
  } else if (req.user?.plid) {
    vname = String(req.user.fullName || req.user.userName || `Member #${req.user.plid}`);
  }

  await db.exec(
    DB,
    `INSERT INTO dbo.commerza_share_clicks (sprid, sharer_regno, sharer_pmid, visitor_clid, visitor_name, visitor_key, ip_address, sref)
     VALUES (@sprid, @regno, @pmid, @clid, @vname, @vkey, @ip, @sref)`,
    {
      sprid,
      regno: parsed.kind === 'member' ? parsed.id : null,
      pmid: parsed.kind === 'partner' ? parsed.id : null,
      clid,
      vname: vname.slice(0, 150),
      vkey: visitorKey,
      ip: ipAddress,
      sref: sref.slice(0, 120),
    }
  );
  res.json({ status: 'true' });
}));

module.exports = router;
