'use strict';
// Port of Controllers/WebPanelCntrl/ProfileController.cs
const express = require('express');
const config = require('../config');
const { query, queryOne, scalar, exec, proc, procOne } = require('../db');
const { mapRow, mapRows } = require('../utils/shape');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const UtilityClass = require('../lib/UtilityClass');

const router = express.Router();

const str = (v) => (v === null || v === undefined ? '' : String(v));
const col = (row, name) => {
  if (!row) return undefined;
  const k = Object.keys(row).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : row[k];
};
const nz = (v) => (v === undefined ? null : v);
const toInt = (v) => {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error('Input string was not in a correct format.');
  return n;
};
/** Convert.ToDouble(string) */
const toDouble = (v) => {
  if (v === null || v === undefined) return 0;
  const n = Number(String(v).trim());
  if (Number.isNaN(n) || String(v).trim() === '') throw new Error('Input string was not in a correct format.');
  return n;
};

const PRODUCT_DETAIL_PROPS = ['Breadth_cms', 'CashOnDelivery', 'catid', 'DiscountPercentage', 'FullDesc', 'Height_cms',
  'IsOutOfStock', 'KeyFeatures', 'Length_cms', 'maincatid', 'MPRID', 'PaybleAmount', 'ProcurementSLA', 'ProdImages',
  'ProdTitle', 'ReplacementDay', 'rowNumber', 'SellerRating', 'sellMRP', 'ShippingCharges', 'shortDesc', 'SoldBy',
  'SPRID', 'StockIn', 'StockNet', 'StockOut', 'subcatid', 'Weight_kg', 'BV', 'PV', 'CASHBACK', 'Color', 'Size', 'Plid',
  'Sellercity', 'Specification', 'EXCHANGE', 'RETURN', 'INCLUDINGTAX', 'PrSKUCode', 'isPreview', 'ACTIVATIONPV_PER'];
const ALL_REVIEWS_PROPS = ['TOTALREVIEWS', 'TOTALRATINGS', 'AVERAGESTARS', 'FIVERATINGS', 'FOURRATINGS', 'THREERATINGS',
  'TWORATINGS', 'ONERATINGS', 'REMAININGSTARS'];
const REVIEWS_LIST_PROPS = ['PMID', 'NAME', 'REVIEWTITLE', 'REVIEWDESC', 'STARS', 'Reviewdate'];

/** ProfileController.All_Reviews (static) */
async function All_Reviews(Productid) {
  try {
    const rows = await proc('shopping', 'usp_total_avg_reviews', { productid: Productid });
    return mapRows(rows, ALL_REVIEWS_PROPS);
  } catch (ex) {
    return null;
  }
}

/** ProfileController.All_ReviewsList (static) */
async function All_ReviewsList(Productid) {
  try {
    const rows = await proc('shopping', 'usp_reviewslist', { productid: Productid });
    return mapRows(rows, REVIEWS_LIST_PROPS);
  } catch (ex) {
    return null;
  }
}

// auth
router.post('/api/UpdateimageDetails', auth, asyncHandler(async (req, res) => {
  // legacy read these from Request.Form (NullReference => 500 when missing)
  if (req.p.Plid === undefined || req.p.Plid === null) throw new Error('Object reference not set to an instance of an object.');
  if (req.p.Receiptfile === undefined || req.p.Receiptfile === null) throw new Error('Object reference not set to an instance of an object.');
  const Plid = String(req.p.Plid);
  const ImageName = String(req.p.Receiptfile);
  const responseData = [];
  let ResValue = '';
  try {
    let imgname = '';
    toDouble(Plid);
    const SavePaths = config.app.MemberImagePath;

    if (ImageName.includes('base64,')) {
      const mode = UtilityClass.ImageMode ? UtilityClass.ImageMode.Thumbnail : 'Thumbnail';
      const r = await UtilityClass.ImageUploadMasterMethod(ImageName, SavePaths, SavePaths, mode, 'Member_profile');
      imgname = str(r);
    } else {
      imgname = ImageName;
    }
    const out = await procOne('affiliate', 'usp_editimageprofile', { plid: Plid, imagename: imgname });
    ResValue = str(col(out, 'intresult'));
  } catch (ExpObj) {
    responseData.push({ status: 'false', message: 'Error', data: 'Some Error Occuered Sorry ' + ExpObj.message });
    return res.json(responseData);
  }
  responseData.push({ status: 'true', message: 'success', data: ResValue });
  return res.json(responseData);
}));

// auth
router.post('/api/UpdateUserDetails', auth, asyncHandler(async (req, res) => {
  const responseData = [];
  try {
    const p = req.p;
    const plid = p.plid ?? req.user?.plid;
    const Plid = toDouble(plid);
    if (!Plid || Number.isNaN(Plid)) {
      return res.json([{ status: 'false', message: 'Invalid user session.' }]);
    }

    const s = (v) => (v === undefined || v === null ? '' : String(v).trim());
    const Title = /^\d+$/.test(s(p.Title)) ? Number(p.Title) : 0;
    const Fname = s(p.Fname);
    const Lname = s(p.Lname);
    const HighestQualification = s(p.HighestQualification);
    const Country = /^\d+$/.test(s(p.Country)) ? Number(p.Country) : 96;
    let State = /^\d+$/.test(s(p.State)) ? Number(p.State) : 0;
    const Pincode = s(p.Pincode);
    const DOB = s(p.DOB);
    const FatherOrMotherName = s(p.FatherOrMotherName);
    const Gender = s(p.Gender);
    const Address = s(p.Address);
    const MaritalStatus = s(p.MaritalStatus);
    const NomineeName = s(p.NomineeName);
    const NomineeRelation = s(p.NomineeRelation);
    const NomineeDOB = s(p.NomineeDOB);
    const rawCity = s(p.Cityname);
    let CTName = s(p.CTName);

    if (!Fname || Fname.length < 2) {
      return res.json([{ status: 'false', message: 'Full Name is required (minimum 2 characters).' }]);
    }
    if (!Pincode || (Country === 96 ? !/^\d{6}$/.test(Pincode) : !/^[A-Za-z0-9 -]{4,10}$/.test(Pincode))) {
      return res.json([{ status: 'false', message: Country === 96 ? 'Enter a valid 6-digit Pin Code.' : 'Enter a valid Pin Code.' }]);
    }
    if (!Address || Address.length < 5) {
      return res.json([{ status: 'false', message: 'Address is required (minimum 5 characters).' }]);
    }
    if (DOB && Number.isNaN(Date.parse(DOB))) {
      return res.json([{ status: 'false', message: 'Invalid Date of Birth.' }]);
    }
    if (NomineeDOB && Number.isNaN(Date.parse(NomineeDOB))) {
      return res.json([{ status: 'false', message: 'Invalid Nominee Date of Birth.' }]);
    }

    let ctid = 0;
    if (/^\d+$/.test(rawCity) && Number(rawCity) > 0) {
      ctid = Number(rawCity);
    } else if (!CTName && rawCity && rawCity !== '-1' && rawCity !== '0') {
      CTName = rawCity;
    }

    let stateName = s(p.StateName);
    if (State > 0 && !stateName) {
      const stRow = await queryOne('affiliate', 'SELECT statename FROM dbo.state WHERE sid = @sid LIMIT 1', { sid: State }).catch(() => null);
      if (stRow) stateName = str(stRow.statename);
    }
    if (!State && stateName) {
      const stByName = await queryOne('affiliate', 'SELECT sid FROM dbo.state WHERE lower(statename) = lower(@sn) LIMIT 1', { sn: stateName }).catch(() => null);
      if (stByName) State = Number(stByName.sid || 0);
    }

    await query(
      'affiliate',
      `UPDATE dbo.member_master
       SET title = @title,
           fname = @fname,
           lname = @lname,
           dob = CASE WHEN @dob <> '' THEN @dob::date ELSE dob END,
           gender = CASE WHEN @gender = '1' THEN true WHEN @gender = '2' THEN false ELSE gender END,
           qualification = @qual,
           marital_status = @marital,
           cid = @cid,
           sid = @sid,
           statename = CASE WHEN @statename <> '' THEN @statename ELSE statename END,
           city_id = CASE WHEN @ctid > 0 THEN @ctid ELSE city_id END,
           cityname = CASE WHEN @cityname <> '' THEN @cityname ELSE cityname END,
           pincode = @pincode,
           address = @address,
           nomname = @nomName,
           nomrel = @nomRel,
           nomdob = CASE WHEN @nomDob <> '' THEN @nomDob::timestamp ELSE nomdob END
       WHERE regno = @plid`,
      {
        plid: Math.trunc(Plid),
        title: String(Title || 0),
        fname: Fname,
        lname: Lname,
        dob: DOB,
        gender: Gender,
        qual: HighestQualification,
        marital: MaritalStatus,
        cid: Country,
        sid: State,
        statename: stateName,
        ctid,
        cityname: CTName,
        pincode: Pincode,
        address: Address,
        nomName: NomineeName,
        nomRel: NomineeRelation,
        nomDob: NomineeDOB,
      }
    );

    responseData.push({ status: 'true', message: 'success', data: '1' });
    return res.json(responseData);
  } catch (ExpObj) {
    responseData.push({ status: 'false', message: ExpObj.message, data: ExpObj.message });
    return res.json(responseData);
  }
}));

// auth
router.post('/api/PincodeCheck', auth, asyncHandler(async (req, res) => {
  const PRID = req.p.PRID;
  const RegNo = req.p.RegNo;
  const ReturnValue = new Array(4).fill(null);
  ReturnValue[0] = 'not found';
  const responseData = [];

  const Datacount = await scalar('shopping',
    "select count(1) from IMS_CustomerAddress where ToUserId = @RegNo and ToUserType = 'Customer'", { RegNo });
  if (Number(Datacount) === 1) {
    await exec('shopping',
      "update IMS_CustomerAddress set IsDefault = true where ToUserId = @RegNo and ToUserType = 'Customer'", { RegNo });
  }
  const adrs = await queryOne('shopping',
    "select * from IMS_CustomerAddress where ToUserId = @RegNo and ToUserType = 'Customer' and IsDefault = true limit 1", { RegNo });
  const sprid = toInt(await UtilityClass.Decryptword(PRID));
  // legacy loaded the sub product (pms) here; it is never used afterwards
  await queryOne('shopping', 'select * from IMS_SubProduct where SPRID = @sprid limit 1', { sprid });

  let pg = null;
  if (adrs) {
    pg = await queryOne('shopping', 'select * from TBL_COURIERPINCODES where PINCODE = @pin limit 1', { pin: adrs.pincode });
  }
  if (pg && adrs) {
    ReturnValue[0] = 'found';
    ReturnValue[1] = adrs.pincode;
  } else {
    ReturnValue[1] = '';
  }
  responseData.push({ status: 'true', message: 'success', data: ReturnValue });
  return res.json(responseData);
}));

// public
router.post('/api/PinCodeCheckInDetail', asyncHandler(async (req, res) => {
  const { PRID, PinCode } = req.p;
  const responseData = [];
  const out = await procOne('shopping', 'usp_check_pincode', { prid: nz(PRID), pincode: nz(PinCode) });
  const ReturnValue = str(col(out, 'stroutput'));
  const Cod = str(col(out, 'cod'));
  responseData.push({ status: 'true', message: 'success', data: ReturnValue, Cod });
  return res.json(responseData);
}));

// public
router.post('/api/ProductFeature', asyncHandler(async (req, res) => {
  const PMID = req.p.PMID;
  const responseData = [];
  let objAll_Review = [];
  let All_Review = [];
  let product_detail_cutom = null;
  const listItems = [];

  const DID = 1;
  const row = await procOne('shopping', 'usp_product_detailing', { prcode: nz(PMID), did: DID });
  product_detail_cutom = mapRow(row, PRODUCT_DETAIL_PROPS);
  if (!product_detail_cutom) throw new Error('Object reference not set to an instance of an object.');
  objAll_Review = await All_Reviews(product_detail_cutom.SPRID);
  All_Review = await All_ReviewsList(product_detail_cutom.SPRID);

  const fullDescriptionHtml = product_detail_cutom.FullDesc;
  if (fullDescriptionHtml === null || fullDescriptionHtml === undefined) {
    throw new Error('Value cannot be null.\r\nParameter name: input');
  }
  const re = /<li>(.*?)<\/li>/g;
  let m;
  while ((m = re.exec(fullDescriptionHtml)) !== null) {
    listItems.push(m[1].replace(/<.*?>/g, ''));
  }

  responseData.push({
    status: 'true',
    message: 'success',
    Discription: listItems,
    data: product_detail_cutom,
    AllReview: objAll_Review,
    AllReviewList: All_Review,
  });
  return res.json(responseData);
}));

// public
router.post('/api/PrFeature', asyncHandler(async (req, res) => {
  const PMID = req.p.PMID;
  const responseData = [];
  const DID = 1;
  const row = await procOne('shopping', 'usp_product_detailing', { prcode: nz(PMID), did: DID });
  const product_detail_cutom = mapRow(row, ['SoldBy', 'Sellercity']);
  responseData.push({ status: 'true', message: 'success', data: product_detail_cutom });
  return res.json(responseData);
}));

// auth
router.post('/api/UpdateMobile', auth, asyncHandler(async (req, res) => {
  const Plid = Number(req.p.Plid ?? req.user?.plid);
  const MobileNumber = String(req.p.MobileNumber ?? '').trim();
  if (!Plid || Number.isNaN(Plid)) {
    return res.json([{ status: 'false', message: 'Invalid user session.' }]);
  }
  if (!/^[6-9]\d{9}$/.test(MobileNumber)) {
    return res.json([{ status: 'false', message: 'Enter a valid 10-digit mobile number.' }]);
  }
  const dup = await scalar('affiliate', 'SELECT 1 FROM dbo.member_master WHERE mobile = @m AND regno <> @r LIMIT 1', { m: MobileNumber, r: Plid });
  if (dup) {
    return res.json([{ status: 'false', message: 'Mobile No. Already Exists!', data: 'Mobile No. AllReady Exist !' }]);
  }
  await query('affiliate', 'UPDATE dbo.member_master SET mobile = @m WHERE regno = @r', { m: MobileNumber, r: Plid });
  return res.json([{ status: 'true', message: 'success', data: 'Mobile No. Added!' }]);
}));

// auth
router.post('/api/UpdateEmail', auth, asyncHandler(async (req, res) => {
  const Plid = Number(req.p.Plid ?? req.user?.plid);
  const EmailId = String(req.p.EmailId ?? '').trim().toLowerCase();
  if (!Plid || Number.isNaN(Plid)) {
    return res.json([{ status: 'false', message: 'Invalid user session.' }]);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(EmailId)) {
    return res.json([{ status: 'false', message: 'Enter a valid Email ID.' }]);
  }
  const dup = await scalar('affiliate', 'SELECT 1 FROM dbo.member_master WHERE lower(emailid) = lower(@e) AND regno <> @r LIMIT 1', { e: EmailId, r: Plid });
  if (dup) {
    return res.json([{ status: 'false', message: 'Email ID Already Exists!', data: 'Email ID . AllReady Exist !' }]);
  }
  await query('affiliate', 'UPDATE dbo.member_master SET emailid = @e WHERE regno = @r', { e: EmailId, r: Plid });
  return res.json([{ status: 'true', message: 'success', data: 'Email ID Added!' }]);
}));

module.exports = router;
