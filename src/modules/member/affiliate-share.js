'use strict';
/**
 * Port of Member/Common/Controllers/CustomerPanel/AffiliateShareController.cs (AffiliateShareController)
 * Prefix: /member   DB: affiliate (DataBaseContext => Db_Affiliate)
 */
const express = require('express');
const { query, scalar, proc } = require('../../db');
const { mapRows } = require('../../utils/shape');
const config = require('../../config');
const { auth } = require('../../middleware/auth');
const asyncHandler = require('../../middleware/asyncHandler');
const UtilityClass = require('../../lib/member/UtilityClass');
const { findShoppingCustomer } = require('../../lib/member/shoppingAccount');

const router = express.Router();
const DB = 'affiliate';

const SHARE_PROPS = ['SHARE_BY_ID', 'SHARE_TO_ID', 'SHARE_TO_NAME', 'BONUS_VALUE', 'SPRID', 'CREATED_ON', 'LAST_UPDATED_ON', 'COMPLETE_FLAG', 'REMARK', 'REDEEM_FLAG',
  'PRODUCTTITLE', 'FNAME', 'LINK', 'READY_FOR_REDEEM_ON', 'ADMIN_RECEIVE_AMT', 'USER_RECEIVE_AMT'];
const PRODUCT_PROPS = ['PRODUCT_TITLE', 'SPRID', 'SellMRP', 'PRODUCTCODE', 'MPRID', 'Bonus_type', 'redeem_days', 'User_bonus', 'bonus_value', 'EncSPRID', 'Share_Link', 'TOTALRECORD'];
const toInt = (v, d) => { const n = parseInt(v, 10); return Number.isNaN(n) ? d : n; };
/** yyyy-mm-dd that is a real calendar day, otherwise '' */
const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + 'T00:00:00Z').toJSON()?.startsWith(v) ? v : '');
const isEmpty = (v) => v === undefined || v === null || v === '';

// PORT-NOTE: AFFILIATE_SHARE_REPORT and USP_GET_AFFILIATE_PRODUCTS (Db_Affiliate) read only DB_SHOPPING tables through
// cross-database names, which PostgreSQL cannot do. Both are plain queries against the shopping database here; the member is
// matched to their shopping customer by lib/member/shoppingAccount.js (user name, then mobile, then e-mail; T-SQL: user name).
async function shoppingCustomerId(plid) {
  const customer = await findShoppingCustomer(plid);
  return customer ? customer.clid : 0;
}

/** AFFILIATE_SHARE_REPORT: links this member shared and what each earned. status '' = all, otherwise COMPLETE_FLAG. */
async function affiliateShareReport({ page, maxrow, plid, searchtext, clickedDate, status, fromDate = '', toDate = '', dateBy = '' }) {
  const clid = await shoppingCustomerId(plid);
  return query('shopping', `
    select asl.share_by_id, asl.share_to_id, asl.share_to_name, coalesce(asl.bonus_value, 0) as bonus_value,
           coalesce(asl.admin_receive_amt, 0) as admin_receive_amt, coalesce(asl.user_receive_amt, 0) as user_receive_amt, asl.sprid,
           to_char(asl.created_on, 'DD-Mon-YY HH12:MI:SS AM') as created_on, to_char(asl.last_updated_on, 'DD-Mon-YY HH12:MI:SS AM') as last_updated_on,
           asl.complete_flag, asl.remark, (case when coalesce(asl.redeem_flag, false) then 1 else 0 end) as redeem_flag, mp.producttitle,
           cl.fname, '' as link, to_char(asl.ready_for_redeem_on, 'DD-Mon-YY HH12:MI:SS AM') as ready_for_redeem_on
    from dbo.affiliate_share_link_info asl
    join dbo.ims_subproduct sp on sp.sprid = asl.sprid
    join dbo.ims_masterproduct mp on mp.mprid = sp.mprid
    join dbo.tbl_customerlogin cl on cl.clid = asl.share_to_id
    where asl.share_by_id = @clid::int
      and (@searchtext::text = '' or asl.share_to_name ilike '%' || @searchtext || '%' or mp.producttitle ilike '%' || @searchtext || '%')
      and (@clicked::text = '' or asl.created_on::date = nullif(@clicked::text, '')::date)
      and (@fromdate::text = '' or (case when @dateby::text = 'last' then asl.last_updated_on else asl.created_on end)::date >= nullif(@fromdate::text, '')::date)
      and (@todate::text = '' or (case when @dateby::text = 'last' then asl.last_updated_on else asl.created_on end)::date <= nullif(@todate::text, '')::date)
      and (@status::text = '' or asl.complete_flag::text = @status::text)
    order by asl.last_updated_on desc nulls last
    offset @skip::int limit @take::int`,
  { clid, searchtext, clicked: isoDay(clickedDate), status: /^\d+$/.test(status) ? status : '',
    fromdate: isoDay(fromDate), todate: isoDay(toDate), dateby: dateBy,
    skip: (page - 1) * maxrow, take: maxrow });
}

/** USP_GET_AFFILIATE_PRODUCTS: active products with an affiliate bonus. searchBy 1 = price up to ProductPrice, 2 = at least. */
async function affiliateProducts({ page, maxrow, productprice, productname, searchby }) {
  const adminPer = Number(await scalar('shopping', "select config_value from dbo.configuration_master where config_name = 'ADMIN_AFFILIATE_CHARGE' limit 1")) || 0;
  return query('shopping', `
    with rows as (
      select mp.producttitle, mp.productcode, mp.mprid, sp.sellmrp, sp.sprid, abp.bonus_type, abp.redeem_after_days, abp.bonus_value
      from dbo.affiliate_bonus_on_product abp
      join dbo.ims_subproduct sp on sp.sprid = abp.sprid
      join dbo.ims_masterproduct mp on mp.mprid = sp.mprid
      where abp.status = 'A' and abp.is_active is true
        and (@name::text = '' or mp.producttitle ilike '%' || @name || '%')
        and (@price::numeric <= 0 or (@searchby::int = 2 and sp.sellmrp >= @price::numeric) or (@searchby::int <> 2 and sp.sellmrp <= @price::numeric))
    )
    select regexp_replace(replace(replace(replace(r.producttitle, ' ', '_'), '/', '_'), '|', '_'), '[:.%]', '', 'g') as product_title,
           r.sellmrp, r.sprid, r.productcode, r.mprid, r.bonus_type, r.redeem_after_days as redeem_days,
           round(case when r.bonus_type = 'F' then r.bonus_value - (r.bonus_value * @adminper::numeric / 100) else r.bonus_value end, 2) as user_bonus,
           r.bonus_value, count(*) over () as totalrecord
    from rows r
    order by r.sprid desc
    offset @skip::int limit @take::int`,
  { name: productname, price: productprice, searchby, adminper: adminPer, skip: (page - 1) * maxrow, take: maxrow });
}

// ---- ShareReport ---------------------------------------------------------------------------------------
// auth
router.all('/member/AffiliateShare/ShareReport{/:id}', auth, asyncHandler(async (req, res) => {
  const { ClickDate, SearchBy, SearchText } = req.p;
  const ddlcustpage = toInt(req.p.ddlcustpage, null); // int? ddlcustpage
  let page = toInt(req.p.page, null);
  let MaxRows = ddlcustpage === null ? 0 : ddlcustpage; // Convert.ToInt32(int?) => 0 when null
  if (page === null) page = 1;
  if (MaxRows === 0) MaxRows = 50;
  const rows = await affiliateShareReport({
    page, maxrow: MaxRows, plid: Number(req.user.plid), searchtext: SearchText === undefined || SearchText === null ? '' : String(SearchText).trim(),
    clickedDate: ClickDate === undefined || ClickDate === null ? '' : String(ClickDate).trim(), status: SearchBy === undefined || SearchBy === null ? '' : String(SearchBy),
    fromDate: String(req.p.fromdate ?? '').trim(), toDate: String(req.p.todate ?? '').trim(), dateBy: String(req.p.DateBy ?? ''),
  });
  const AllFreeEpinList = mapRows(rows, SHARE_PROPS);
  const TotalRecord = 0;
  const ViewBag = {
    CurrentPage: page, GridPageSize: MaxRows, TotalRecord, NoPerPage: await UtilityClass.GridNumbersPerPage(), SearchText: SearchText === undefined ? null : SearchText,
    ClickedDate: ClickDate === undefined ? null : ClickDate, status: SearchBy === undefined ? null : SearchBy, ddlcustpage,
  };
  return res.json({ view: '~/Views/AffiliateShare/ShareReport.cshtml', Model: AllFreeEpinList, ViewBag });
}));

// ---- Products ------------------------------------------------------------------------------------------
// auth
router.all('/member/AffiliateShare/Products{/:id}', auth, asyncHandler(async (req, res) => {
  const { ProductPrice, ProductName, SearchBy } = req.p;
  const ddlcustpage = toInt(req.p.ddlcustpage, null);
  let page = toInt(req.p.page, null);
  let MaxRows = ddlcustpage === null ? 0 : ddlcustpage;
  if (page === null) page = 1;
  if (MaxRows === 0) MaxRows = 50;
  const Plid = Number(req.user.plid);
  const encPlid = await UtilityClass.Encryptword(String(Plid));
  let price = 0.0;
  if (!isEmpty(ProductPrice)) {
    price = Number(ProductPrice);
    if (Number.isNaN(price)) throw new Error('Input string was not in a correct format.');
  }
  let searchBy = 0;
  if (!isEmpty(SearchBy)) {
    searchBy = parseInt(SearchBy, 10);
    if (Number.isNaN(searchBy)) throw new Error('Input string was not in a correct format.');
  }
  let rows = [];
  try {
    rows = await proc(DB, 'usp_get_affiliate_products', {
      page, maxrow: MaxRows, plid: Plid, productprice: price, productname: isEmpty(ProductName) ? '' : String(ProductName).trim(), searchby: searchBy,
    });
  } catch {
    const pName = isEmpty(ProductName) ? '' : String(ProductName).trim();
    rows = await query(
      'shopping',
      `SELECT
         COALESCE(m.producttitle, s.subprcode, 'Product') AS product_title,
         s.sprid,
         COALESCE(s.sellmrp, s.actualprice, 0) AS sellmrp,
         COALESCE(m.productcode, s.subprcode, '') AS productcode,
         s.mprid,
         'F'::text AS bonus_type,
         15::int AS redeem_days,
         COALESCE(s.directamount, ROUND(COALESCE(s.sellmrp, 0) * 0.10, 2)) AS user_bonus,
         COALESCE(s.directamount, ROUND(COALESCE(s.sellmrp, 0) * 0.10, 2)) AS bonus_value,
         ''::text AS encsprid,
         ''::text AS share_link,
         COUNT(*) OVER()::int AS totalrecord
       FROM dbo.ims_subproduct s
       JOIN dbo.ims_masterproduct m ON m.mprid = s.mprid
       WHERE COALESCE(s.isactive::int, 1) = 1
         AND (@pname = '' OR lower(COALESCE(m.producttitle, '')) LIKE '%' || lower(@pname) || '%')
       ORDER BY s.sprid DESC
       LIMIT @limit OFFSET @offset`,
      { pname: pName, limit: MaxRows, offset: Math.max(0, page - 1) * MaxRows }
    );
  }
  let AllFreeEpinList = mapRows(rows, PRODUCT_PROPS);
  const baseUrl = String(config.app.ShoppingSite || '');
  const list = [];
  for (const x of AllFreeEpinList) {
    x.EncSPRID = await UtilityClass.Encryptword(String(x.SPRID));
    x.Share_Link = `${baseUrl}/p/${x.PRODUCT_TITLE}/${x.EncSPRID}/${encPlid}`;
    list.push(x);
  }
  AllFreeEpinList = list;
  let TotalRecord = 0;
  if (AllFreeEpinList.length > 0) {
    TotalRecord = parseInt(AllFreeEpinList[0].TOTALRECORD, 10);
    if (Number.isNaN(TotalRecord)) TotalRecord = 0;
  }
  const ViewBag = {
    CurrentPage: page, GridPageSize: MaxRows, TotalRecord, NoPerPage: await UtilityClass.GridNumbersPerPage(),
    ProductPrice: ProductPrice === undefined ? null : ProductPrice, ProductName: ProductName === undefined ? null : ProductName,
    SearchBy: SearchBy === undefined ? null : SearchBy, ddlcustpage,
  };
  return res.json({ view: '~/Views/AffiliateShare/Products.cshtml', Model: AllFreeEpinList, ViewBag });
}));

module.exports = router;
