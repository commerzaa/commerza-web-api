'use strict';
/** Port of Controllers/MemberPanelCntrl/MyAccountController.cs (7 routes). */
const fs = require('fs');
const { ensureGstColumns, gstStatusWord } = require('../lib/member/kycGst');
const path = require('path');
const express = require('express');
const multer = require('multer');
const config = require('../config');
const { auth } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { query, queryOne, proc, procOne } = require('../db');
const { mapRow, mapRows, netDate } = require('../utils/shape');
const { Encryptword } = require('../utils/crypto');
const UtilityClass = require('../lib/UtilityClass');
const DataUtility = require('../lib/DataUtility');
const QuickoKYCAPI = require('../lib/QuickoKYCAPI');

const router = express.Router();
const formOnly = multer({ storage: multer.memoryStorage() }).none(); // legacy read HttpContext.Request.Form

const npe = () => new TypeError('Object reference not set to an instance of an object.');
const badFormat = () => new Error('Input string was not in a correct format.');
const isNull = (v) => v === undefined || v === null;
const str = (v) => (v === undefined ? null : v);
const form = (req, k) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const key = Object.keys(b).find((x) => x.toLowerCase() === k.toLowerCase());
  return key === undefined || b[key] === undefined ? null : String(b[key]);
};
const toInt = (s) => { // Convert.ToInt32 / ToInt64 (string)
  if (isNull(s)) return 0;
  const t = String(s).trim();
  if (!/^[+-]?\d+$/.test(t)) throw badFormat();
  return Number(t);
};
const toDouble = (s) => { // Convert.ToDouble (string)
  if (isNull(s)) return 0;
  const t = String(s).trim();
  if (t === '' || Number.isNaN(Number(t))) throw badFormat();
  return Number(t);
};
const col = (row, name) => { if (!row) return undefined; const k = Object.keys(row).find((x) => x.toLowerCase() === name.toLowerCase()); return k === undefined ? undefined : row[k]; };
const firstCol = (row) => (row ? row[Object.keys(row)[0]] : undefined);
// OUT parameter value as .Value.ToString() (DBNull => "")
const outStr = (row, name) => {
  let v = col(row, name);
  if (v === undefined && row && Object.keys(row).length === 1) v = firstCol(row);
  return v === null || v === undefined ? '' : String(v);
};

const MemberProfileProps = ['PMID', 'plid', 'Title', 'Fname', 'Lname', 'Phone', 'Designation', 'CPer_EmailID', 'LoginId', 'Password', 'ImageName',
  'USERNAME', 'PhoneWithCode', 'CountryName', 'INTRO_PLID', 'DOB', 'FatherOrMotherName', 'Gender', 'HighestQualification', 'CID', 'SID', 'CTID',
  'Atc_WalletAddress', 'CityName', 'MarriageAnniversary', 'SponserName', 'ACTIVE', 'PINCODE', 'NOMINEEMNAME', 'NOMINEEMREL', 'NOMINEEDOB',
  'NOMINEECONTACT', 'FACEBOOKLINK', 'maritalstatus', 'Address', 'SponsorUsername', 'STATENAME'];
const MemberKycProps = ['PHOTOIMAGE', 'IDFRUNTIMGTYPE', 'IDFRUNTIMGNO', 'FRUNTIMG', 'BACKIMG', 'PCIDTYPE', 'PCIDNO', 'DOB', 'PANCARDIMG',
  'ACCOUNTHOLDERNAME', 'ACCOUNTNO', 'IFSCCODE', 'BANKNAME', 'BRANCHNAME', 'BANKIMG', 'PHOTOSTATUS', 'IDFRUNTIMGSTATUS', 'PANSTATUS', 'BANKSTATUS',
  'ALLSTATUS', 'PHOTOREMARK', 'IDFRUNTIMGREMARK', 'PANREMARK', 'BANKREMARK', 'KycMode', 'ISPROFILESTATUS'];

// legacy MyAccountController.SaveImage (base64 images => UtilityClass.ImageUploadMasterMethodECommNew, otherwise keep file name)
async function SaveImage(imgecode) {
  if (isNull(imgecode)) throw npe();
  const OriginalImageFolder = config.app.kycimage;
  let returnfilename = '';
  for (const items of String(imgecode).split('^')) {
    const IdForAppend = 'KYC_Images';
    if (items.trim() !== '' && items.includes('base64,')) {
      const getnewfilename = await UtilityClass.ImageUploadMasterMethodECommNew(items, OriginalImageFolder, IdForAppend);
      if (getnewfilename.trim() !== '') {
        returnfilename = returnfilename.trim() === '' ? getnewfilename : returnfilename + '^' + getnewfilename;
      }
    } else if (items.trim() !== '' && !items.includes('base64,')) {
      const fn = items.split(/[\\/]/).pop();
      returnfilename = returnfilename.trim() === '' ? fn : returnfilename + '^' + fn;
    }
  }
  return returnfilename;
}

// Shared USP_MEMBER_KYC_DETAILS call. p = already-computed per-parameter values (OUT @RESULT returned as column).
// p.MODE is not sent: the installed function (database/fix_kyc_procs.sql) has no @MODE and works out the section from the
// fields that are filled in (MODE already decided which image field below is set).
async function callMemberKycDetails(p) {
  const row = await procOne('affiliate', 'usp_member_kyc_details', {
    regno: p.REGNO, photoimage: p.PHOTOIMAGE, fruntimg: p.FRUNTIMG, backimg: p.BACKIMG, pancardimg: p.PANCARDIMG,
    bankimg: p.BANKIMG, idno: p.IDNO, idtype: p.IDTYPE, pcidtype: p.PCIDTYPE, pcidno: p.PCIDNO, dob: p.DOB, accountno: p.ACCOUNTNO,
    accountholdername: p.ACCOUNTHOLDERNAME, ifsccode: p.IFSCCODE, branchname: p.BRANCHNAME, bankname: p.BANKNAME, kyctype: 'OFFLINE',
  });
  return outStr(row, 'result');
}

// auth
router.post('/api/ReferralIndex', auth, asyncHandler(async (req, res) => {
  const profile_type = str(req.p.profile_type);
  const plid = str(req.p.plid ?? req.user?.plid);
  let responseData = [];
  let PROCEDURENAME = '';
  try {
    if (plid === null) return res.json({ status: 'false', message: 'Invalid user' }); // Ok(...)
    const Plid = toDouble(plid);
    let regno = 0;
    PROCEDURENAME = 'Usp_check_kyc';
    await procOne('affiliate', 'usp_check_kyc', { plid: Plid }); // @strResult OUT (result unused)

    const row = await queryOne('affiliate', 'select * from member_master where regno = @plid limit 1', { plid: Plid });
    if (row) regno = Number(row.regno);
    // bank details were read into locals only (never returned)
    await queryOne('affiliate', "select * from bank_accounts where regno = @regno and active = '1' limit 1", { regno });

    PROCEDURENAME = 'USP_GETCONTACTDETAILS';
    const rawContact = await procOne('affiliate', 'usp_getcontactdetails', { plid: Plid });
    const memdetails = mapRow(rawContact, MemberProfileProps) || {};
    // ProfileDetails (unused in response)
    await query('affiliate', "SELECT coalesce(FIELDNAME,'') AS FIELDNAME FROM TBL_DETAILSPAGEMASTERFORPROFILEUPDATION ORDER BY DISPLAYSHOW ASC");

    // Member_Master.Get_member_details
    const memberdata = await queryOne('affiliate', 'select * from member_master where regno = @plid limit 1', { plid: Math.trunc(Plid) });
    // SendSMSStatus (unused)
    await queryOne('affiliate', 'Select Sms_Send_Status from TBL_SMSACTION Where ID=21 limit 1');

    if (memberdata) {
      const sp = memberdata.introregno
        ? await queryOne('affiliate', 'select loginid, username, fname, lname from member_master where regno = @sp limit 1', { sp: Number(memberdata.introregno) })
        : null;
      const co = memberdata.cid
        ? await queryOne('affiliate', 'select countryname from country where cid = @cid limit 1', { cid: Number(memberdata.cid) })
        : null;

      Object.assign(memdetails, {
        plid: Number(memberdata.regno),
        Title: memberdata.title ?? '0',
        Fname: memberdata.fname ?? '',
        Lname: memberdata.lname ?? '',
        Phone: memberdata.mobile ?? memdetails.Phone ?? '',
        CPer_EmailID: memberdata.emailid ?? memdetails.CPer_EmailID ?? '',
        LoginId: memberdata.loginid ?? '',
        USERNAME: memberdata.username ?? memberdata.loginid ?? '',
        DOB: memberdata.dob ? new Date(memberdata.dob).toISOString().slice(0, 10) : '',
        Gender: memberdata.gender === false ? '2' : '1',
        FatherOrMotherName: memberdata.cityname ?? '',
        maritalstatus: memberdata.marital_status ?? '',
        Address: memberdata.address ?? '',
        CityName: memberdata.cityname ?? '',
        STATENAME: memberdata.statename ?? '',
        PINCODE: memberdata.pincode ?? '',
        CID: memberdata.cid != null ? String(memberdata.cid) : '96',
        SID: memberdata.sid != null ? String(memberdata.sid) : '',
        CountryName: co?.countryname ?? 'India',
        HighestQualification: memberdata.qualification ?? '',
        NOMINEEMNAME: memberdata.nomname ?? '',
        NOMINEEMREL: memberdata.nomrel ?? '',
        NOMINEEDOB: memberdata.nomdob ? new Date(memberdata.nomdob).toISOString().slice(0, 10) : '',
        SponsorUsername: sp ? ([sp.fname, sp.lname].filter(Boolean).join(' ') || sp.loginid) : '',
        SponserName: sp ? (sp.loginid || '') : '',
      });

      responseData.push({
        status: 'true',
        message: 'Success',
        memberdata: memdetails,
        ismobileverified: memberdata.ismobileselfverified === undefined ? null : memberdata.ismobileselfverified,
        sendsms: memberdata.isemailselfverified === undefined ? null : memberdata.isemailselfverified,
      });
    } else {
      responseData.push({ status: 'false', message: 'data no found', memberdata: null });
    }
    return res.json(responseData);
  } catch (ExpObj) {
    const code = 0; // no Win32Exception equivalent
    const line = 0;
    await new DataUtility().ErrorInsert(code, ExpObj.message, PROCEDURENAME, line, req.path);
    responseData = [{ status: 'false', message: 'error found', _error: ExpObj.message }];
    return res.json(responseData);
  }
}));

// first line of a legacy ".txt" KYC image file (File.OpenText + ReadLine; throws when the file is missing, like legacy)
function readFirstLine(file) {
  const content = fs.readFileSync(file, 'utf8');
  const nl = content.search(/\r?\n/);
  return content.length === 0 ? null : (nl === -1 ? content : content.slice(0, nl));
}

// auth
router.post('/api/KYC', auth, asyncHandler(async (req, res) => {
  const plid = str(req.p.plid ?? req.user?.plid);
  const responsedata = [];
  if (plid === null) return res.json({ status: 'false', message: 'Invalid user' }); // Ok(...)
  const Plid = toInt(plid);
  Encryptword('KYC_UploadWithDetail'); // legacy: variable `kyc` (unused)
  // PORT-NOTE: legacy AppSettings["MemberKYCURL"] (directory prefix of the .txt image files). Falls back to <uploadDir>/<kycimage>/.
  const MemberURL = config.app.MemberKYCURL || (path.join(config.uploadDir, config.app.kycimage) + path.sep);

  // Check Self Verification Status For Admin Side
  let Status = true;
  const kt5 = await queryOne('affiliate', 'select * from tbl_kyctype where ktid = 5 limit 1');
  if (kt5) Status = kt5.status === true || Number(kt5.status) === 1;
  if (Status === false) {
    await proc('affiliate', 'usp_memberkyc_statusimg', { mode: 8, regno: Plid });
  }
  // Offline KYC status (SqlQuery<int>().FirstOrDefault())
  await procOne('affiliate', 'usp_memberkyc_statusimg', { mode: 10, regno: 0 });

  // Online KYC check
  const okRow = await procOne('affiliate', 'usp_master_onlinekyc', {
    mode: 4, mokid: 0, apikey: '', secretkey: '', verificationtype: '', status: 0,
  });
  const OnlineKycResponce = toInt(outStr(okRow, 'outstrresult') === '' ? '0' : outStr(okRow, 'outstrresult'));
  if (OnlineKycResponce === 1) {
    try {
      const ApiResponse = await QuickoKYCAPI.Authenticate();
      if (ApiResponse && ApiResponse !== 'Unauthorized') {
        const obj = JSON.parse(ApiResponse);
        const tokenVal = obj ? obj.access_token : undefined;
        const access_token = tokenVal === undefined || tokenVal === null ? '' : String(tokenVal);
        await procOne('affiliate', 'usp_generateaccesstoken', { access_token, apiresponse: ApiResponse }); // @STRESULT OUT
      }
    } catch (expobj) { /* swallowed, as legacy */ }
  }

  let ObjKycDetatls = mapRow(await procOne('affiliate', 'usp_memberkyc_statusimg', { mode: 6, regno: Plid }), MemberKycProps);
  await ensureGstColumns().catch(() => {});
  const kycRow = await queryOne('affiliate', 'SELECT * FROM dbo.tbl_member_kyc_details WHERE regno = @plid LIMIT 1', { plid: Plid });
  const mmRow = await queryOne('affiliate', 'SELECT kycstatus, panno, kycidtype, kycidnumber, dob FROM dbo.member_master WHERE regno = @plid LIMIT 1', { plid: Plid });
  const statusWord = (n, fallbackApproved) => {
    const v = Number(n);
    if (v === 1 || (v === 0 && fallbackApproved)) return 'APPROVED';
    if (v === 2) return 'INPROCESS';
    if (v === 3) return 'REJECTED';
    if (v === 4) return 'SAVED';
    return 'PENDING';
  };
  const mmApproved = Boolean(mmRow && mmRow.kycstatus === true);
  if (!ObjKycDetatls || !ObjKycDetatls.PHOTOSTATUS) {
    ObjKycDetatls = {
      PHOTOIMAGE: kycRow?.photoimage || '',
      IDFRUNTIMGTYPE: kycRow?.idfruntimgtype ? (String(kycRow.idfruntimgtype) === '1' ? '2' : String(kycRow.idfruntimgtype)) : (mmRow?.kycidnumber ? '2' : ''),
      IDFRUNTIMGNO: kycRow?.idfruntimgno || mmRow?.kycidnumber || '',
      FRUNTIMG: kycRow?.fruntimg || '',
      BACKIMG: kycRow?.backimg || '',
      PCIDTYPE: kycRow?.pcidtype ? String(kycRow.pcidtype) : (mmRow?.panno ? '1' : ''),
      PCIDNO: kycRow?.pcidno || mmRow?.panno || '',
      DOB: kycRow?.dob ? netDate(kycRow.dob) : (mmRow?.dob ? netDate(mmRow.dob) : null),
      PANCARDIMG: kycRow?.pancardimg || '',
      ACCOUNTHOLDERNAME: kycRow?.accountholdername || '',
      ACCOUNTNO: kycRow?.accountno || '',
      IFSCCODE: kycRow?.ifsccode || '',
      BANKNAME: kycRow?.bankname || '',
      BRANCHNAME: kycRow?.branchname || '',
      BANKIMG: kycRow?.bankimg || '',
      PHOTOSTATUS: statusWord(kycRow?.photostatus, mmApproved),
      IDFRUNTIMGSTATUS: statusWord(kycRow?.idfruntimgstatus, mmApproved && Boolean(mmRow?.kycidnumber)),
      PANSTATUS: statusWord(kycRow?.panstatus, mmApproved && Boolean(mmRow?.panno)),
      BANKSTATUS: statusWord(kycRow?.bankstatus, mmApproved),
      ALLSTATUS: statusWord(kycRow?.allstatus, mmApproved),
      PHOTOREMARK: kycRow?.photoremark || '',
      IDFRUNTIMGREMARK: kycRow?.idfruntimgremark || '',
      PANREMARK: kycRow?.panremark || '',
      BANKREMARK: kycRow?.bankremark || '',
      KycMode: 'OFFLINE',
      ISPROFILESTATUS: 1,
    };
  }
  // Admin approval (PATCH /api/admin/member-kyc) sets member_master.kycstatus and writes status 2, which statusWord reads as
  // INPROCESS, so the approved flag decides: every document shows APPROVED once Admin has approved the member.
  if (ObjKycDetatls) {
    // back photos of the PAN card and bank proof (database/kyc_back_images.sql); FSSAI's back is BACKIMG
    ObjKycDetatls.PANCARDBACKIMG = kycRow?.pancardbackimg || '';
    ObjKycDetatls.BANKBACKIMG = kycRow?.bankbackimg || '';
    // optional GST (member/kyc-check.js SaveGST); not part of the KYC status or approval
    ObjKycDetatls.GSTNO = kycRow?.gstno || '';
    ObjKycDetatls.GSTIMG = kycRow?.gstimg || '';
    // GST goes to Admin with the KYC (lib/member/kycGst.js): '' not added, SAVED, INPROCESS, APPROVED, REJECTED
    ObjKycDetatls.GSTSTATUS = gstStatusWord(kycRow, mmApproved);
    ObjKycDetatls.GSTREMARK = kycRow?.gstremark || '';
  }
  if (ObjKycDetatls && mmApproved) {
    // An approved member's changed documents (member/kyc-check.js): 4 saved, 5 sent to Admin, 3 change rejected by Admin.
    // The KYC itself (ALLSTATUS) stays APPROVED meanwhile.
    const changed = { 3: 'REJECTED', 4: 'SAVED', 5: 'INPROCESS' };
    const cols = { PHOTOSTATUS: 'photostatus', IDFRUNTIMGSTATUS: 'idfruntimgstatus', PANSTATUS: 'panstatus', BANKSTATUS: 'bankstatus' };
    for (const [f, c] of Object.entries(cols)) ObjKycDetatls[f] = changed[Number(kycRow?.[c])] || 'APPROVED';
    ObjKycDetatls.ALLSTATUS = 'APPROVED';
  }
  if (ObjKycDetatls) {
    const ext = (s) => (isNull(s) ? null : path.extname(s));
    for (const f of ['PHOTOIMAGE', 'FRUNTIMG', 'BACKIMG', 'PANCARDIMG', 'PANCARDBACKIMG', 'BANKIMG', 'BANKBACKIMG']) {
      if (!isNull(ObjKycDetatls[f]) && ext(ObjKycDetatls[f]) === '.txt') readFirstLine(MemberURL + ObjKycDetatls[f]);
    }
  }
  // Remaining lookups (results were unused in the response)
  await queryOne('affiliate', 'SELECT KycMode FROM MEMBER_MASTER WHERE REGNO = @plid limit 1', { plid: Plid });
  await queryOne('affiliate', 'Select PANNO From MEMBER_MASTER Where REGNO = @plid limit 1', { plid: Plid });
  await queryOne('affiliate', 'Select 1 from TBL_MEMBER_KYC_DETAILS where REGNO = @plid limit 1', { plid: Plid });
  for (const k of [1, 2, 3, 4]) await queryOne('affiliate', "SELECT STATUS FROM TBL_KYCTYPE WHERE STATUS = '1' AND KTID = @k limit 1", { k });
  for (const k of [1, 2, 3, 4]) await queryOne('affiliate', "SELECT TITLE FROM TBL_KYCTYPE WHERE STATUS = '1' AND KTID = @k limit 1", { k });

  if (ObjKycDetatls) ObjKycDetatls.DOB = netDate(ObjKycDetatls.DOB); // .NET DateTime JSON style
  responsedata.push({ status: 'true', message: 'success', data: ObjKycDetatls });
  return res.json(responsedata);
}));

// auth
router.post('/api/InsertKYC', auth, asyncHandler(async (req, res) => {
  const g = (k) => str(req.p.get(k));
  let MODE = g('MODE');
  const plid = g('plid');
  let bankname = g('bankname'), branchname = g('branchname'), Accountholdername = g('Accountholdername'), AccountNo = g('AccountNo'),
    IFSC = g('IFSC'), ddl_Taxdocument = g('ddl_Taxdocument'), Txt_TaxIdnumber = g('Txt_TaxIdnumber'), Id_Resno = g('Id_Resno'),
    Residential_ProofType = g('Residential_ProofType'), DOB = g('DOB');
  const res_ = [];
  if (bankname === null && Residential_ProofType === null && ddl_Taxdocument === null) MODE = '1'; // ID PROOF
  if (bankname === null && Residential_ProofType !== null && ddl_Taxdocument === null) MODE = '2'; // Residential Proof
  if (bankname === null && Residential_ProofType === null && ddl_Taxdocument !== null) MODE = '3'; // Taxation Document
  if (bankname !== null && Residential_ProofType === null && ddl_Taxdocument === null) MODE = '4'; // Bank
  // ExistFileName / ExistBackName only fed the (commented-out) file handling
  if (bankname === null) bankname = '';
  if (branchname === null) branchname = '';
  if (Accountholdername === null) Accountholdername = '';
  if (AccountNo === null) AccountNo = '';
  if (IFSC === null) IFSC = '';
  if (ddl_Taxdocument === null) ddl_Taxdocument = '0';
  if (Residential_ProofType === null) Residential_ProofType = '0';
  if (Id_Resno === null) Id_Resno = '';
  if (Txt_TaxIdnumber === null) Txt_TaxIdnumber = '';
  if (DOB === null) DOB = '';

  const Plid = toDouble(plid);
  // File handling is commented out in legacy => files / filesbackid are always ""
  const files = '';
  const filesbackid = '';
  const p = {};
  p.MODE = toInt(MODE);
  p.REGNO = Math.round(Plid);
  p.PHOTOIMAGE = MODE === '1' ? files : '';
  if (MODE === '2') { p.FRUNTIMG = files; p.BACKIMG = filesbackid; } else { p.FRUNTIMG = ''; p.BACKIMG = ''; }
  p.PANCARDIMG = MODE === '3' ? files : '';
  p.BANKIMG = MODE === '4' ? files : '';
  p.IDNO = Id_Resno;
  p.IDTYPE = toInt(Residential_ProofType);
  p.PCIDTYPE = toInt(ddl_Taxdocument);
  p.PCIDNO = Txt_TaxIdnumber;
  p.DOB = DOB;
  p.ACCOUNTNO = AccountNo;
  p.ACCOUNTHOLDERNAME = Accountholdername;
  p.IFSCCODE = IFSC;
  p.BRANCHNAME = branchname;
  p.BANKNAME = bankname;
  const result = await callMemberKycDetails(p);
  if (result === 'Failed') res_.push({ status: 'false', message: result });
  else res_.push({ status: 'true', message: result });
  return res.json(res_);
}));

// auth
router.post('/api/KycPhoto', auth, formOnly, asyncHandler(async (req, res) => {
  const res_ = [];
  try {
    // LoginID is read but only used by legacy's dead FileUploader branch (FileUploader is always null)
    const plid = form(req, 'plid');
    const upload = form(req, 'upload');
    const MODE = form(req, 'Mode');
    const Plid = toDouble(plid);
    const files = await SaveImage(upload);
    const p = {};
    p.MODE = toInt(MODE);
    p.REGNO = Math.round(Plid);
    p.PHOTOIMAGE = MODE === '1' ? files : '';
    p.FRUNTIMG = MODE === '2' ? files : '';
    p.BACKIMG = MODE === '5' ? files : '';
    p.PANCARDIMG = MODE === '3' ? files : '';
    p.BANKIMG = MODE === '4' ? files : '';
    p.IDNO = ''; p.IDTYPE = 0; p.PCIDTYPE = 0; p.PCIDNO = ''; p.DOB = ''; p.ACCOUNTNO = ''; p.ACCOUNTHOLDERNAME = '';
    p.IFSCCODE = ''; p.BRANCHNAME = ''; p.BANKNAME = '';
    const result = await callMemberKycDetails(p);
    if (result === 'Failed') res_.push({ status: 'false', message: result });
    else res_.push({ status: 'true', message: result });
  } catch (ex) {
    res_.push({ status: 'false', message: ex.message });
  }
  return res.json(res_);
}));

// auth
router.post('/api/KycIDProof', auth, formOnly, asyncHandler(async (req, res) => {
  const plid = form(req, 'plid');
  const upload1 = form(req, 'FrontImg');
  const upload2 = form(req, 'BackImg');
  const Id_Resno = '';
  const Residential_ProofType = '';
  const MODE = '2';
  const res_ = [];
  const Plid = toDouble(plid);
  const files = await SaveImage(upload1);
  const filesbackid = await SaveImage(upload2);
  const p = {};
  p.MODE = toInt(MODE);
  p.REGNO = Math.round(Plid);
  p.PHOTOIMAGE = '';
  p.FRUNTIMG = files;
  p.BACKIMG = filesbackid;
  p.PANCARDIMG = '';
  p.BANKIMG = '';
  p.IDNO = Id_Resno;
  // PORT-NOTE: legacy does Convert.ToInt32("") here => FormatException (uncaught, HTTP 500) after the images were saved. Reproduced as-is.
  p.IDTYPE = toInt(Residential_ProofType);
  p.PCIDTYPE = 0; p.PCIDNO = ''; p.DOB = ''; p.ACCOUNTNO = ''; p.ACCOUNTHOLDERNAME = ''; p.IFSCCODE = ''; p.BRANCHNAME = ''; p.BANKNAME = '';
  const result = await callMemberKycDetails(p);
  if (result === 'Failed') res_.push({ status: 'false', message: result });
  else res_.push({ status: 'true', message: result });
  return res.json(res_);
}));

// public (master data)
router.get('/api/getTaxationDocumentList', asyncHandler(async (req, res) => {
  const res_ = [];
  try {
    const rows = await query('affiliate', "select * from Tbl_PANCARDMASTER where Status = '1'");
    const data = mapRows(rows, ['PID', 'TITLE', 'Status', 'Active', 'CreadteOn']).map((r) => ({ ...r, CreadteOn: netDate(r.CreadteOn) }));
    res_.push({ status: 'true', message: 'Taxation Document type list', data });
  } catch (ex) {
    res_.push({ status: 'false', message: ex.message });
  }
  return res.json(res_);
}));

// public (master data)
router.get('/api/getResidentialProofList', asyncHandler(async (req, res) => {
  const res_ = [];
  try {
    const rows = await query('affiliate', "select * from TBL_IDTYPE where STATUS = '1'");
    const data = mapRows(rows, ['IDTID', 'TITLE', 'IMAGE_TYPE', 'STATUS']);
    res_.push({ status: 'true', message: 'Taxation Document type list', data });
  } catch (ex) {
    res_.push({ status: 'false', message: ex.message });
  }
  return res.json(res_);
}));

// ---------------------------------------------------------------- IFSC Lookup (Razorpay Open API)
async function lookupIfsc(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(code)) {
    return { status: 'false', valid: false, message: 'Enter a valid 11-character IFSC code (e.g. SBIN0000143).' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(code)}`, { signal: ctrl.signal });
    if (r.status === 404) {
      return { status: 'false', valid: false, message: `IFSC code "${code}" not found.` };
    }
    if (!r.ok) {
      return { status: 'false', valid: false, message: 'IFSC verification service unavailable.' };
    }
    const d = await r.json();
    return {
      status: 'true',
      valid: true,
      ifsc: d.IFSC || code,
      bank: d.BANK || '',
      branch: d.BRANCH || '',
      city: d.CITY || '',
      state: d.STATE || '',
      address: d.ADDRESS || '',
    };
  } catch {
    return { status: 'false', valid: false, message: 'Could not verify IFSC code right now.' };
  } finally {
    clearTimeout(timer);
  }
}

router.get('/api/ifsc/:code', asyncHandler(async (req, res) => {
  const result = await lookupIfsc(req.params.code);
  return res.status(result.valid ? 200 : 404).json(result);
}));

router.post('/api/CheckIFSC', auth, asyncHandler(async (req, res) => {
  const result = await lookupIfsc(req.p.ifsc || req.p.IFSC || req.p.code);
  return res.json(result);
}));

router.get('/api/member/notifications', auth, asyncHandler(async (req, res) => {
  const regno = Number(req.user?.plid || 0);
  if (!regno) return res.json({ status: 'true', notifications: [] });

  const [mm, kyc, deposits, bulk, cashbackCredits] = await Promise.all([
    queryOne('affiliate', 'SELECT kycstatus, panno, kycidnumber FROM dbo.member_master WHERE regno = @r LIMIT 1', { r: regno }).catch(() => null),
    queryOne('affiliate', 'SELECT allstatus, photoremark, idfruntimgremark, panremark, bankremark, updateddate FROM dbo.tbl_member_kyc_details WHERE regno = @r LIMIT 1', { r: regno }).catch(() => null),
    query('affiliate', 'SELECT tfhid, amount, status, paymentmodename, referencenumber, remark, created_on FROM dbo.tbl_deposit_request WHERE regno = @r ORDER BY tfhid DESC LIMIT 5', { r: regno }).catch(() => []),
    // The table is created on the first use of bulk orders.
    query('shopping', `SELECT o.id, o.order_no, o.product_name, SUM(c.amount) AS amount, MAX(c.created_at) AS created_at
                       FROM dbo.commerza_bulk_commissions c JOIN dbo.commerza_bulk_orders o ON o.id = c.order_id
                       WHERE c.member_regno = @r AND c.status = 'earned' GROUP BY o.id HAVING SUM(c.amount) > 0
                       ORDER BY MAX(c.id) DESC LIMIT 5`, { r: regno }).catch(() => []),
    query('affiliate', `SELECT processid, cr_amount, remarks, traceno, processdate
                        FROM dbo.money_statements
                        WHERE regno = @r AND COALESCE(cr_amount, 0) > 0
                          AND (remarks ILIKE '%Cashback%' OR remarks ILIKE '%Generation%' OR remarks ILIKE '%Direct Referral%' OR traceno LIKE 'MPAY-%' OR traceno LIKE 'SQR-%')
                        ORDER BY processid DESC LIMIT 10`, { r: regno }).catch(() => []),
  ]);

  const notifications = [];
  const kycAll = Number(kyc?.allstatus || 0);
  const kycRemark = kyc?.idfruntimgremark || kyc?.panremark || kyc?.bankremark || kyc?.photoremark || '';
  if (mm?.kycstatus === true || kycAll === 1) {
    notifications.push({
      id: 'kyc-approved',
      type: 'kyc',
      status: 'approved',
      title: 'KYC Approved',
      reason: kycRemark || 'Your KYC has been approved by Admin. You can now create a Partner login.',
      href: '/merchant-signup',
      date: kyc?.updateddate || null,
    });
  } else if (kycAll === 3) {
    // Same rule as the admin list: rejected = allstatus 3. allstatus 2 means the member's KYC was sent to Admin
    // (usp_member_kyc_details), so it is still under review, not rejected.
    notifications.push({
      id: 'kyc-rejected',
      type: 'kyc',
      status: 'rejected',
      title: 'KYC Rejected by Admin',
      reason: kycRemark || 'Please review your KYC documents and resubmit.',
      href: '/member/kyc',
      date: kyc?.updateddate || null,
    });
  } else if (kyc || mm?.panno || mm?.kycidnumber) {
    notifications.push({
      id: 'kyc-pending',
      type: 'kyc',
      status: 'pending',
      title: 'KYC Pending Admin Approval',
      reason: 'Your KYC documents are under review by Admin.',
      href: '/member/kyc',
      date: kyc?.updateddate || null,
    });
  }

  for (const d of deposits || []) {
    const st = String(d.status || 'Pending').toLowerCase();
    if (st === 'rejected') {
      notifications.push({
        id: `topup-${d.tfhid}`,
        type: 'topup',
        status: 'rejected',
        title: `Wallet Deposit Rejected (₹${Number(d.amount || 0).toLocaleString('en-IN')})`,
        reason: d.remark || 'Payment verification failed. Please check UTR & receipt and resubmit.',
        href: '/member/wallet/deposit',
        date: d.created_on || null,
      });
    } else if (st === 'approved') {
      notifications.push({
        id: `topup-${d.tfhid}`,
        type: 'topup',
        status: 'approved',
        title: `Wallet Deposit Approved (₹${Number(d.amount || 0).toLocaleString('en-IN')})`,
        reason: d.remark || 'Credited to your Top-up Wallet.',
        href: '/member/wallet/deposit-history',
        date: d.created_on || null,
      });
    } else {
      notifications.push({
        id: `topup-${d.tfhid}`,
        type: 'topup',
        status: 'pending',
        title: `Wallet Deposit Pending (₹${Number(d.amount || 0).toLocaleString('en-IN')})`,
        reason: d.referencenumber ? `UTR: ${d.referencenumber} — awaiting Admin approval.` : 'Awaiting Admin approval.',
        href: '/member/wallet/deposit-history',
        date: d.created_on || null,
      });
    }
  }

  for (const c of cashbackCredits || []) {
    const isGen = /generation/i.test(String(c.remarks || ''));
    const isDir = /direct referral/i.test(String(c.remarks || ''));
    const isQr = String(c.traceno || '').startsWith('MPAY-');
    notifications.push({
      id: `cashback-${c.processid}`,
      type: isQr ? 'qr_pay' : isGen ? 'cashback_generation' : isDir ? 'cashback_direct' : 'cashback',
      status: 'approved',
      title: isQr
        ? `QR Payment Received (₹${Number(c.cr_amount || 0).toFixed(2)})`
        : isGen
          ? `Generation Cashback (₹${Number(c.cr_amount || 0).toFixed(2)})`
          : isDir
            ? `Direct Referral Cashback (₹${Number(c.cr_amount || 0).toFixed(2)})`
            : `Cashback Credited (₹${Number(c.cr_amount || 0).toFixed(2)})`,
      reason: String(c.remarks || 'Credited to your Income Wallet.'),
      href: '/member/reports',
      date: c.processdate || null,
    });
  }

  for (const b of bulk) {
    notifications.push({
      id: `bulk-commission-${b.id}`,
      type: 'bulk_commission',
      status: 'approved',
      title: `Bulk Commission (₹${Number(b.amount).toLocaleString('en-IN')})`,
      reason: `${b.product_name}, order ${b.order_no}. Added to your Income Wallet; you can withdraw it.`,
      href: '/member/wallet/income',
      date: b.created_at,
    });
  }

  res.json({ status: 'true', notifications });
}));

const sharePointsLib = require('../lib/sharePoints');
const { productOnWebsiteSql } = require('../lib/storeType');
const { ensureCommerzaSchema } = require('../lib/commerzaSchema');

router.post('/api/member/AffiliateShare/Products', auth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  await sharePointsLib.revokeExpiredAffiliateBonuses();
  const regno = Number(req.user.plid || 0);
  const search = String(req.p?.ProductName || '').trim();
  const page = Math.max(1, parseInt(String(req.p?.page || '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.p?.ddlcustpage || '24'), 10) || 24));
  const offset = (page - 1) * limit;

  const where = [
    'COALESCE(sp.isactive, true) = true',
    'COALESCE(sp.isverified, 0) = 1',
    'COALESCE(pm.active, true) = true',
    'COALESCE(pm.isverified, 0) = 1',
    productOnWebsiteSql(),
    "(COALESCE(meta.cashback_points, 0) > 0 OR ab.abpid IS NOT NULL)",
  ];
  const params = { limit, offset };
  if (search) {
    where.push('(mp.producttitle ILIKE @like OR COALESCE(pm.companyname, \'\') ILIKE @like)');
    params.like = `%${search}%`;
  }

  const rows = await query(
    'shopping',
    `SELECT sp.sprid,
            mp.producttitle,
            COALESCE(sp.actualprice, sp.sellmrp, 0) AS sell_mrp,
            COALESCE(meta.cashback_points, 0) AS cashback_points,
            ab.bonus_type, ab.bonus_value, ab.redeem_after_days, COALESCE(ab.member_share_percent, 50) AS member_share_percent,
            COALESCE(pm.companyname, '') AS store_name
       FROM dbo.ims_subproduct sp
       JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
       JOIN dbo.portal_master pm ON pm.pmid = mp.companyid
       LEFT JOIN dbo.commerza_product_meta meta ON meta.sprid = sp.sprid
       LEFT JOIN LATERAL (
         SELECT abpid, bonus_type, bonus_value, redeem_after_days, member_share_percent, updated_on
         FROM dbo.affiliate_bonus_on_product a
         WHERE a.sprid = sp.sprid AND UPPER(TRIM(COALESCE(a.status, ''))) = 'A' AND COALESCE(a.is_active, false) = true AND (a.starts_on IS NULL OR a.starts_on <= NOW()) AND (a.expires_on IS NULL OR a.expires_on > NOW())
         ORDER BY a.abpid DESC LIMIT 1
       ) ab ON TRUE
      WHERE ${where.join(' AND ')}
      ORDER BY ab.updated_on DESC NULLS LAST, ab.abpid DESC NULLS LAST, COALESCE(ab.bonus_value, meta.cashback_points, 0) DESC, sp.sprid DESC
      LIMIT @limit OFFSET @offset`,
    params
  );

  const memberCode = sharePointsLib.makeMemberShareCode(regno);
  const data = rows.map((r) => {
    const mrp = Number(r.sell_mrp || 0);
    let userBonus = Number(r.cashback_points || 0);
    if (r.bonus_value != null) {
      const offered = String(r.bonus_type || '').toUpperCase() === 'P'
        ? (mrp * Number(r.bonus_value)) / 100
        : Number(r.bonus_value);
      userBonus = Number(((offered * Number(r.member_share_percent ?? 50)) / 100).toFixed(2));
    }
    return {
      SPRID: Number(r.sprid),
      PRODUCT_TITLE: r.store_name ? `${r.producttitle} (${r.store_name})` : r.producttitle,
      ProductTitle: r.producttitle,
      Bonus_type: r.bonus_type ? String(r.bonus_type).toUpperCase() : 'F',
      User_bonus: userBonus,
      redeem_days: Number(r.redeem_after_days || 0),
      SellMRP: mrp,
      Share_Link: sharePointsLib.productShareUrl(Number(r.sprid), memberCode),
    };
  });

  res.json([{ status: 'true', message: 'success', data }]);
}));

router.post('/api/member/AffiliateShare/ShareReport', auth, asyncHandler(async (req, res) => {
  await ensureCommerzaSchema();
  const regno = Number(req.user.plid || 0);
  const search = String(req.p?.SearchText || '').trim().toLowerCase();
  const statusFilter = String(req.p?.SearchBy || '').trim();
  const memberCode = sharePointsLib.makeMemberShareCode(regno);

  const where = ['sp.sharer_regno = @regno'];
  const params = { regno };
  if (statusFilter === '3') where.push("sp.status = 'credited'");
  else if (statusFilter === '1') where.push("sp.status = 'pending'");
  if (search) {
    where.push('(lower(sp.product_title) LIKE @like OR lower(COALESCE(cl.fname, \'\')) LIKE @like)');
    params.like = `%${search}%`;
  }

  const [rows, clickRows, clickStats] = await Promise.all([
    query(
      'shopping',
      `SELECT sp.id, sp.order_id, sp.sprid, sp.product_title, sp.quantity, sp.points_per_unit, sp.points,
              sp.status, sp.created_at, sp.credited_at,
              COALESCE(o.order_number, '') AS order_number,
              COALESCE(o.fulfillment_status, '') AS fulfillment_status,
              COALESCE(h.status, '') AS hold_status,
              h.release_at,
              COALESCE(NULLIF(cl.fname, ''), cl.loginid, '') AS buyer_name
         FROM dbo.commerza_share_points sp
         LEFT JOIN dbo.commerza_orders o ON o.id = sp.order_id
         LEFT JOIN dbo.commerza_order_cp_holds h ON h.share_point_id = sp.id
         LEFT JOIN dbo.tbl_customerlogin cl ON cl.clid = sp.buyer_clid
        WHERE ${where.join(' AND ')}
        ORDER BY sp.id DESC
        LIMIT 200`,
      params
    ),
    (statusFilter === '1' || statusFilter === '3' || statusFilter === '4') ? Promise.resolve([]) : query(
      'shopping',
      `SELECT c.id, c.sprid, c.visitor_name, c.clicked_at,
              COALESCE(mp.producttitle, 'Product') AS product_title,
              ROW_NUMBER() OVER (
                PARTITION BY c.sprid, COALESCE(NULLIF(c.visitor_clid::text, ''), NULLIF(c.visitor_key, ''), NULLIF(c.ip_address, ''), c.id::text)
                ORDER BY c.id ASC
              )::int AS visit_no
         FROM dbo.commerza_share_clicks c
         LEFT JOIN dbo.ims_subproduct sp ON sp.sprid = c.sprid
         LEFT JOIN dbo.ims_masterproduct mp ON mp.mprid = sp.mprid
        WHERE c.sharer_regno = @regno
          ${search ? "AND (lower(COALESCE(mp.producttitle, '')) LIKE @like OR lower(COALESCE(c.visitor_name, '')) LIKE @like)" : ''}
        ORDER BY c.id DESC
        LIMIT 200`,
      params
    ),
    query(
      'shopping',
      `SELECT COUNT(*)::int AS total_visits,
              COUNT(DISTINCT COALESCE(NULLIF(visitor_clid::text, ''), NULLIF(visitor_key, ''), NULLIF(ip_address, ''), id::text))::int AS unique_visitors
         FROM dbo.commerza_share_clicks
        WHERE sharer_regno = @regno`,
      { regno }
    ),
  ]);

  const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  const orderData = rows.map((r) => {
    const gross = Number(r.points || 0);
    const net = round2(gross * 0.9025);
    const tax = round2(gross - net);
    const isReversed = r.status === 'reversed' || r.fulfillment_status === 'cancelled';
    const isCredited = !isReversed && r.status === 'credited';
    const releaseStr = r.release_at ? new Date(r.release_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
    return {
      PRODUCTTITLE: `${r.product_title} (${r.order_number || `#${r.order_id}`} · ${r.quantity} × ₹${Number(r.points_per_unit || 0)})`,
      LINK: sharePointsLib.productShareUrl(Number(r.sprid), memberCode),
      SHARE_TO_NAME: r.buyer_name || `Order #${r.order_id}`,
      CREATED_ON: r.created_at,
      LAST_UPDATED_ON: r.credited_at || r.created_at,
      COMPLETE_FLAG: isCredited ? 3 : isReversed ? 4 : 1,
      STATUS_KEY: isCredited ? 'credited' : isReversed ? 'reversed' : 'pending',
      REMARK: isReversed ? 'Order cancelled / returned' : isCredited ? 'Credited to wallet' : 'Pending delivery / hold',
      READY_FOR_REDEEM_ON: isCredited ? 'Credited' : isReversed ? 'Reversed' : (releaseStr ? `Hold until ${releaseStr}` : 'On delivery'),
      USER_RECEIVE_AMT: gross,
      NET_AMT: net,
      TAX_AMT: tax,
      QTY: Number(r.quantity || 1),
    };
  });

  const clickData = clickRows.map((c) => ({
    PRODUCTTITLE: c.product_title || `Product #${c.sprid}`,
    LINK: sharePointsLib.productShareUrl(Number(c.sprid), memberCode),
    SHARE_TO_NAME: (c.visitor_name && c.visitor_name !== 'Visitor') ? c.visitor_name : 'Unknown Visit',
    CREATED_ON: c.clicked_at,
    LAST_UPDATED_ON: c.clicked_at,
    COMPLETE_FLAG: 0,
    STATUS_KEY: 'visited',
    VISIT_NO: Number(c.visit_no || 1),
    REMARK: Number(c.visit_no || 1) > 1 ? `Repeat visit (#${c.visit_no})` : 'Link clicked / visited',
    READY_FOR_REDEEM_ON: `Visit #${c.visit_no || 1}`,
    USER_RECEIVE_AMT: 0,
    NET_AMT: 0,
    TAX_AMT: 0,
    QTY: 0,
  }));

  const data = [...orderData, ...clickData].sort(
    (a, b) => new Date(b.CREATED_ON || 0).getTime() - new Date(a.CREATED_ON || 0).getTime()
  );

  const activeOrders = orderData.filter((o) => o.STATUS_KEY !== 'reversed');
  const pendingGross = round2(activeOrders.filter((o) => o.STATUS_KEY === 'pending').reduce((s, o) => s + o.USER_RECEIVE_AMT, 0));
  const creditedNet = round2(activeOrders.filter((o) => o.STATUS_KEY === 'credited').reduce((s, o) => s + o.NET_AMT, 0));
  const taxDeducted = round2(activeOrders.filter((o) => o.STATUS_KEY === 'credited').reduce((s, o) => s + o.TAX_AMT, 0));
  const totalVisits = Number(clickStats?.[0]?.total_visits || 0);
  const uniqueVisitors = Number(clickStats?.[0]?.unique_visitors || 0);
  const totalOrders = activeOrders.length;
  const totalQty = activeOrders.reduce((s, o) => s + Number(o.QTY || 0), 0);

  res.json([{
    status: 'true',
    message: 'success',
    summary: { total_visits: totalVisits, unique_visitors: uniqueVisitors, total_orders: totalOrders, total_qty: totalQty, pending_gross: pendingGross, credited_net: creditedNet, tax_deducted: taxDeducted },
    data,
  }]);
}));

module.exports = router;
