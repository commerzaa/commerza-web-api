'use strict';
/**
 * Admin -> Merchant Manager -> Classification & Links (backoffice MerchantClassificationPage).
 *   GET /api/admin/shop-classifications ?classification=<name>|none&scope=products|all&search=&page=&limit=
 *   -> shops [{ pmid, name, logo, mobile, packages, classification, description, storeType, links }], counts, classifications, pagination
 * scope products (default) = shops whose active package can add products, and shops that already filled in a classification.
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');
const { ensureBusinessPackageSchema } = require('../lib/businessPackages');
const { typeAllowsProducts } = require('../lib/partnerMenus');
const { shopLogoSql } = require('../lib/shopLogo');
const { CLASSIFICATIONS, LINKS, linksOf } = require('../lib/shopLinks');
const { STORE_TYPE_NAMES } = require('../lib/storeType');

const router = express.Router();
const DB = 'shopping';

/** Active packages per shop. Prime Seller and Town Franchise packages are only in the package requests. */
const SHOPS = `(
  SELECT pm.pmid, COALESCE(pm.companyname, '') AS name, COALESCE(pm.mobileno, '') AS mobile,
         COALESCE(pm.classificationtypeid, '') AS classificationtypeid, COALESCE(pm.classificationdescription, '') AS classificationdescription,
         COALESCE(pm.storetypeid, 0) AS storetypeid,
         ${LINKS.map((l) => `pm.${l.column}`).join(', ')}, pk.packages, COALESCE(pk.sells, FALSE) AS sells
  FROM dbo.portal_master pm
  LEFT JOIN (
    SELECT a.pmid, array_agg(DISTINCT a.name) AS packages, bool_or(a.can_add AND lower(a.type) <> ALL(@noProductTypes::text[])) AS sells
    FROM (
      SELECT s.pmid, COALESCE(NULLIF(s.package_name, ''), p.name, 'Package') AS name, COALESCE(p.package_type, '') AS type,
             COALESCE(p.can_add_products, TRUE) AS can_add
      FROM dbo.commerza_partner_subscriptions s
      LEFT JOIN dbo.commerza_packages p ON p.id = s.package_id
      WHERE s.status = 'approved' AND (s.expires_at IS NULL OR s.expires_at > NOW())
      UNION ALL
      SELECT r.pmid, COALESCE(NULLIF(r.package_name, ''), r.business_type), COALESCE(r.business_type, ''), COALESCE(f.can_add_products, TRUE)
      FROM dbo.commerza_member_package_requests r
      LEFT JOIN dbo.commerza_franchise_packages f ON r.area = 'town_franchise' AND f.id = r.package_id
      WHERE r.area IN ('prime_seller', 'town_franchise') AND r.status = 'approved' AND r.pmid IS NOT NULL
        AND (r.expires_at IS NULL OR r.expires_at > NOW())
    ) a GROUP BY a.pmid
  ) pk ON pk.pmid = pm.pmid
) x`;

router.get('/api/admin/shop-classifications', auth, requireType('admin'), adminAccess, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await ensureBusinessPackageSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const types = await db.query(DB, 'SELECT name, area, menu_keys FROM dbo.commerza_package_types');
  const params = { noProductTypes: types.filter((t) => !typeAllowsProducts(t)).map((t) => String(t.name).trim().toLowerCase()) };
  const where = ['TRUE'];
  if (req.query.scope !== 'all') where.push("(x.sells OR x.classificationtypeid <> '')");
  const search = String(req.query.search || '').trim().slice(0, 100);
  if (search) {
    where.push("(x.name ILIKE @like OR x.mobile ILIKE @like OR array_to_string(x.packages, ' ') ILIKE @like)");
    params.like = `%${search}%`;
  }
  const base = where.join(' AND ');
  const chosen = String(req.query.classification || '');
  let only = '';
  if (chosen === 'none') only = " AND x.classificationtypeid = ''";
  else if (CLASSIFICATIONS.includes(chosen)) { only = ' AND x.classificationtypeid = @chosen'; }
  const listParams = { ...params, limit, offset, ...(only.includes('@chosen') ? { chosen } : {}) };
  // The counts follow the search and scope, not the chosen classification.
  const [rows, counts] = await Promise.all([
    db.query(DB, `SELECT x.*, ${shopLogoSql('x.pmid')} AS logo FROM ${SHOPS} WHERE ${base}${only} ORDER BY x.pmid DESC LIMIT @limit OFFSET @offset`, listParams),
    db.query(DB, `SELECT x.classificationtypeid AS c, COUNT(*)::int AS n FROM ${SHOPS} WHERE ${base} GROUP BY 1`, params),
  ]);
  const of = (c) => Number(counts.find((r) => r.c === c)?.n || 0);
  const all = counts.reduce((a, r) => a + Number(r.n), 0);
  const total = !only ? all : of(chosen === 'none' ? '' : chosen);
  res.json({
    status: 'true',
    classifications: CLASSIFICATIONS,
    counts: { all, none: of(''), ...Object.fromEntries(CLASSIFICATIONS.map((c) => [c, of(c)])) },
    shops: rows.map((r) => ({
      pmid: Number(r.pmid),
      name: r.name || `Shop #${r.pmid}`,
      logo: r.logo || '',
      mobile: r.mobile,
      packages: r.packages || [],
      classification: r.classificationtypeid,
      description: r.classificationdescription,
      storeType: STORE_TYPE_NAMES[Number(r.storetypeid)] || '',
      links: linksOf(r),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

module.exports = router;
