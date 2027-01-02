import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = 3099;
const BASE = `http://127.0.0.1:${PORT}`;
const API_DIR = 'e:\\sourag projects\\commerza-web-api';
const SCRATCH_DIR = 'C:\\Users\\LIKELY\\.gemini\\antigravity\\brain\\118f4f7a-9312-4eba-a543-12638c5b9d59\\scratch';
const LOG_PATH = path.join(SCRATCH_DIR, 'e2e_670101_log.json');

const RUN_TAG = String(Date.now()).slice(-6);
const PINCODE = '670101';
const MEMBER_PASS = '1111';
const PORTAL_PASS = 'Seller@1111';
const FRANCHISE_PASS = 'Franch@1111';
const RIDER_PASS = 'Rider@1111';

const report = {
  startedAt: new Date().toISOString(),
  runTag: RUN_TAG,
  pincode: PINCODE,
  accounts: {},
  products: [],
  orders: {},
  steps: [],
  histories: {},
};

let stepCounter = 0;

async function callApi(phase, title, pageLink, method, apiPath, { token = null, body = null, form = null } = {}) {
  stepCounter += 1;
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  let payload;
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else if (form !== null) {
    payload = form;
  }

  const res = await fetch(`${BASE}${apiPath}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }

  const ok = res.ok && (json?.status === undefined || String(json.status) === 'true' || json.status === true);
  const entry = {
    step: stepCounter,
    phase,
    title,
    pageLink,
    method,
    endpoint: apiPath,
    httpStatus: res.status,
    ok,
    requestSummary: body ? summarizeObj(body) : (form ? '[FormData]' : null),
    responseSummary: summarizeResponse(json),
    timestamp: new Date().toISOString(),
  };
  report.steps.push(entry);
  console.log(`[${String(stepCounter).padStart(2, '0')}] ${ok ? 'PASS' : 'FAIL'} (${res.status}) ${method} ${apiPath} — ${title}`);
  if (!ok) {
    console.error('   -> Response:', JSON.stringify(json).slice(0, 400));
  }
  return { res, json, ok };
}

function summarizeObj(obj) {
  const copy = { ...obj };
  for (const k of ['password', 'Password', 'confirmPassword']) {
    if (k in copy) copy[k] = '****';
  }
  return copy;
}

function summarizeResponse(json) {
  if (!json || typeof json !== 'object') return json;
  const out = {};
  for (const k of ['status', 'message', 'id', 'pmid', 'plid', 'sprid', 'mprid', 'orderId', 'orderNumber', 'franchiseId']) {
    if (json[k] !== undefined) out[k] = json[k];
  }
  if (json.caredential?.[0]) out.caredential = json.caredential[0];
  if (json.user?.id) out.userId = json.user.id;
  if (json.warehouse?.id) out.warehouseId = json.warehouse.id;
  if (json.product?.sprid) out.sprid = json.product.sprid;
  if (json.order?.id) out.order = { id: json.order.id, orderNumber: json.order.order_number || json.order.orderNumber };
  if (Object.keys(out).length === 0) return { keys: Object.keys(json).slice(0, 8) };
  return out;
}

function mustOk(r, label) {
  if (!r.ok) throw new Error(`${label} failed (${r.res.status}): ${JSON.stringify(r.json)}`);
  return r.json;
}

async function startTempServer() {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: API_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      MEMBER_SIGNUP_EMAIL_VERIFY: 'false',
      SHOW_DEV_OTP: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => {
    const s = String(d);
    if (s.includes('Error')) process.stderr.write(`[API-ERR] ${s}`);
  });

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/storefront/pincode/670101`);
      if (r.ok) return child;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error('Temp API server did not start in time');
}

async function registerMember(roleLabel, idx) {
  const mobile = `98${RUN_TAG.slice(-4)}${String(1000 + idx).slice(-4)}`;
  const email = `kerala_${roleLabel.toLowerCase()}_${RUN_TAG}@example.com`;
  const username = `KL${RUN_TAG}${idx}`;
  const fullName = `Kerala ${roleLabel} ${RUN_TAG}`;

  const reg = mustOk(await callApi(
    '1. Members',
    `Register ${roleLabel} Member (${PINCODE})`,
    'https://partners.commerzaa.com/member/visitor_signup/SignUpNow',
    'POST',
    '/api/SignUpNow',
    {
      body: {
        email,
        password: MEMBER_PASS,
        username,
        MobileNo: mobile,
        Sponser: 'CG100243',
        Cityname: 'Thalassery',
        FullName: fullName,
        Lastname: 'Kerala',
        StateName: 'Kerala',
        Pincode: PINCODE,
        Address: 'MG Road, Thalassery, Kannur, Kerala',
        Country: 96,
      },
    }
  ), `SignUpNow ${roleLabel}`);

  const cred = reg.caredential?.[0] || {};
  const login = mustOk(await callApi(
    '1. Members',
    `Member Sign In — ${roleLabel}`,
    'https://partners.commerzaa.com/member/login',
    'POST',
    '/api/MemberSignIn',
    { body: { LoginID: cred.username || username, Password: MEMBER_PASS } }
  ), `MemberSignIn ${roleLabel}`);

  return {
    role: roleLabel,
    regno: Number(cred.REGNO || login.data?.Plid),
    username: cred.username || username,
    email,
    mobile,
    password: MEMBER_PASS,
    pincode: PINCODE,
    memberToken: login.token,
  };
}

async function run() {
  const server = await startTempServer();
  console.log(`Temp commerza-web-api listening on ${BASE}`);
  try {
    // 0. Admin Login
    const adminLogin = mustOk(await callApi(
      '0. Admin Auth',
      'Super Admin Login',
      'https://backoffice.commerzaa.com/AdminPanel/login',
      'POST',
      '/api/admin/login',
      { body: { email: 'admin@commerzaa.com', password: 'erouHz4J2JauhXPN1AUC' } }
    ), 'Admin Login');
    const adminToken = adminLogin.token;

    // 1. Register 3 New Member Accounts in 670101 (password: 1111)
    const sellerMember = await registerMember('Seller', 1);
    const franchiseMember = await registerMember('Franchise', 2);
    const customerMember = await registerMember('Customer', 3);
    report.accounts = { sellerMember, franchiseMember, customerMember };

    // 2. Seller Setup
    // 2.1 Activate Partner Account from Member 1
    const otpRes = mustOk(await callApi(
      '2. Seller Setup',
      'Send Partner Activation OTP',
      'https://partners.commerzaa.com/member/partner-login',
      'POST',
      '/api/partner/send-activation-otp',
      { body: { affiliateId: sellerMember.username } }
    ), 'send-activation-otp');
    const actOtp = otpRes.devOtp || '1234';

    await callApi(
      '2. Seller Setup',
      'Verify Partner Activation OTP',
      'https://partners.commerzaa.com/member/partner-login',
      'POST',
      '/api/partner/verify-activation-otp',
      { body: { affiliateId: sellerMember.username, otp: actOtp } }
    );

    const bTypes = mustOk(await callApi(
      '2. Seller Setup',
      'Fetch Partner Business Types',
      'https://partners.commerzaa.com/member/partner-login',
      'GET',
      '/api/partner/business-types'
    ), 'business-types');
    const typesList = bTypes.types || bTypes.businessTypes || bTypes.data || [];
    const shopType = (typesList.find((t) => !/professional|service/i.test(String(t.name || ''))) || typesList[0])?.name || 'Seller';

    const actRes = mustOk(await callApi(
      '2. Seller Setup',
      'Activate Partner Merchant Account',
      'https://partners.commerzaa.com/member/partner-login',
      'POST',
      '/api/partner/activate-merchant',
      {
        body: {
          affiliateId: sellerMember.username,
          otp: actOtp,
          password: PORTAL_PASS,
          confirmPassword: PORTAL_PASS,
          businessType: shopType,
          mobile: sellerMember.mobile,
          email: sellerMember.email,
        },
      }
    ), 'activate-merchant');

    const partnerLogin = mustOk(await callApi(
      '2. Seller Setup',
      'Partner Shop Login',
      'https://partners.commerzaa.com/login',
      'POST',
      '/api/partner/login',
      { body: { loginId: actRes.loginId || actRes.user?.loginid || sellerMember.username, password: PORTAL_PASS } }
    ), 'partner-login');
    const partnerToken = partnerLogin.token;
    const jwtPayload = JSON.parse(Buffer.from(partnerToken.split('.')[1], 'base64').toString());
    const sellerPmid = Number(jwtPayload.pmid || partnerLogin.user?.pmid || partnerLogin.partner?.pmid || actRes.pmid);
    sellerMember.pmid = sellerPmid;
    sellerMember.partnerLoginId = jwtPayload.loginid || partnerLogin.user?.loginid || sellerMember.username;
    sellerMember.partnerPassword = PORTAL_PASS;

    // 2.2 Purchase Package (>= 20 products) & Admin Approve
    const pkgsRes = mustOk(await callApi(
      '2. Seller Setup',
      'List Partner Packages',
      'https://partners.commerzaa.com/packages',
      'GET',
      '/api/partner/packages',
      { token: partnerToken }
    ), 'partner-packages');
    const pkgs = pkgsRes.packages || [];
    const chosenPkg = pkgs.find((p) => Number(p.max_products || 0) >= 20 && p.local_delivery_allowed) || pkgs.find((p) => Number(p.max_products || 0) >= 20) || pkgs[0];

    const subPurchase = mustOk(await callApi(
      '2. Seller Setup',
      `Purchase Partner Package (${chosenPkg.name})`,
      'https://partners.commerzaa.com/packages',
      'POST',
      '/api/partner/packages/purchase',
      {
        token: partnerToken,
        body: {
          packageId: chosenPkg.id,
          paymentMethod: 'upi',
          amountPaid: Number(chosenPkg.current_price || chosenPkg.price || 1000),
          transactionRef: `UTR${RUN_TAG}PKG`,
          notes: 'E2E 670101 API test',
        },
      }
    ), 'package-purchase');
    const subId = subPurchase.subscription?.id || subPurchase.id;

    mustOk(await callApi(
      '2. Seller Setup',
      'Admin Approves Partner Subscription',
      'https://backoffice.commerzaa.com/AdminPanel/subscriptions',
      'PATCH',
      `/api/admin/subscriptions/${subId}/review`,
      { token: adminToken, body: { action: 'approve', remark: 'Approved for 670101 E2E test' } }
    ), 'admin-approve-sub');

    // 2.3 Shop Profile, KYC & Admin Verify
    mustOk(await callApi(
      '2. Seller Setup',
      'Update Seller Shop Profile (670101, Kerala)',
      'https://partners.commerzaa.com/profile',
      'PUT',
      '/api/partner/profile',
      {
        token: partnerToken,
        body: {
          companyName: `Thalassery Mart ${RUN_TAG}`,
          ownerName: `Kerala Seller ${RUN_TAG}`,
          phone: sellerMember.mobile,
          email: sellerMember.email,
          address: 'Logans Road, Thalassery, Kannur',
          areaName: 'Thalassery',
          city: 'Thalassery',
          state: 'Kerala',
          pincode: PINCODE,
          description: 'Kerala Local Store 670101',
        },
      }
    ), 'partner-profile');

    mustOk(await callApi(
      '2. Seller Setup',
      'Submit Seller KYC & Bank Details',
      'https://partners.commerzaa.com/profile',
      'PUT',
      '/api/partner/kyc',
      {
        token: partnerToken,
        body: {
          panno: `ABCDE${RUN_TAG.slice(-4)}F`,
          dob: '1992-05-15',
          accountholdername: `Kerala Seller ${RUN_TAG}`,
          accountno: '123456789012',
          ifsccode: 'SBIN0001234',
          bankname: 'State Bank of India',
          branchname: 'Thalassery',
          address: 'Logans Road, Thalassery, Kannur',
          cityname: 'Thalassery',
          statename: 'Kerala',
          pincode: PINCODE,
        },
      }
    ), 'partner-kyc');

    mustOk(await callApi(
      '2. Seller Setup',
      'Admin Verifies Seller Shop',
      'https://backoffice.commerzaa.com/AdminPanel/shops',
      'PATCH',
      `/api/admin/shops/${sellerPmid}/verify`,
      { token: adminToken, body: { action: 'approve', deliveryVerified: true } }
    ), 'admin-verify-shop');

    mustOk(await callApi(
      '2. Seller Setup',
      'Admin Approves Seller Partner KYC',
      'https://backoffice.commerzaa.com/AdminPanel/shops',
      'PATCH',
      `/api/admin/members/${sellerPmid}/kyc`,
      { token: adminToken, body: { action: 'approve', remark: 'KYC Verified via E2E' } }
    ), 'admin-approve-kyc');

    mustOk(await callApi(
      '2. Seller Setup',
      'Admin Approves Linked Member KYC',
      'https://backoffice.commerzaa.com/AdminPanel/member-kyc',
      'PATCH',
      `/api/admin/member-kyc/${sellerMember.regno}`,
      { token: adminToken, body: { action: 'approve', remark: 'Member KYC Verified via E2E' } }
    ), 'admin-approve-member-kyc');

    // 2.4 Warehouse & Local Delivery Settings (670101)
    const whRes = mustOk(await callApi(
      '2. Seller Setup',
      'Create Seller Primary Warehouse (670101)',
      'https://partners.commerzaa.com/warehouses',
      'POST',
      '/api/partner/warehouses',
      {
        token: partnerToken,
        body: {
          name: `Thalassery Hub ${RUN_TAG}`,
          contactPerson: `Kerala Seller ${RUN_TAG}`,
          contactPhone: sellerMember.mobile,
          address: 'Logans Road, Near Bus Stand, Thalassery',
          landmark: 'Bus Stand',
          city: 'Thalassery',
          state: 'Kerala',
          pincode: PINCODE,
          latitude: 11.7491,
          longitude: 75.489,
          isPrimary: true,
        },
      }
    ), 'create-warehouse');
    const warehouseId = whRes.warehouse?.id || whRes.id;

    await callApi(
      '2. Seller Setup',
      'Verify Seller Warehouse Location',
      'https://partners.commerzaa.com/warehouses',
      'POST',
      `/api/partner/warehouses/${warehouseId}/verify-location`,
      { token: partnerToken, body: { latitude: 11.7491, longitude: 75.489 } }
    );

    mustOk(await callApi(
      '2. Seller Setup',
      'Configure Local Delivery Settings (670101)',
      'https://partners.commerzaa.com/delivery',
      'PUT',
      '/api/partner/delivery-settings',
      {
        token: partnerToken,
        body: {
          localDeliveryEnabled: true,
          shiprocketEnabled: false,
          serviceablePincodes: PINCODE,
          deliveryRadiusKm: 10,
          baseCharge: 20,
          includedDistanceKm: 2,
          perKmCharge: 10,
          estimatedTime: '30-45 mins',
          fulfillmentRider: 'Self Delivery',
        },
      }
    ), 'delivery-settings');

    // 2.5 Add 20 Products + Admin Bulk Approve
    const catsRes = mustOk(await callApi(
      '2. Seller Setup',
      'Fetch Partner Categories',
      'https://partners.commerzaa.com/products',
      'GET',
      '/api/partner/categories',
      { token: partnerToken }
    ), 'partner-categories');
    const firstCat = (catsRes.categories || [])[0] || {};
    const catId = firstCat.catid || firstCat.id || 1;
    const gmid = firstCat.gmid || 1;

    const createdSprids = [];
    for (let i = 1; i <= 20; i++) {
      const mrp = 100 + i * 25;
      const price = Math.round(mrp * 0.9);
      const pRes = mustOk(await callApi(
        '2. Seller Setup',
        `Add Product ${i}/20 (Thalassery Special #${i})`,
        'https://partners.commerzaa.com/products',
        'POST',
        '/api/partner/products',
        {
          token: partnerToken,
          body: {
            productTitle: `Thalassery Special Item ${i} (${RUN_TAG})`,
            productDesc: `Fresh Kerala item #${i} from pincode ${PINCODE}`,
            gmid,
            catid: catId,
            sellMrp: mrp,
            sellingPrice: price,
            stock: 50,
            hsnCode: '21069099',
            weightKg: 0.5,
            replacementDay: 7,
            sellOnline: true,
            allowDuplicate: true,
          },
        }
      ), `add-product-${i}`);
      const sprid = pRes.product?.sprid || pRes.sprid || pRes.variants?.[0]?.sprid;
      if (sprid) createdSprids.push(Number(sprid));
      report.products.push({ index: i, sprid, title: `Thalassery Special Item ${i} (${RUN_TAG})`, mrp, price });
    }

    if (createdSprids.length > 0) {
      mustOk(await callApi(
        '2. Seller Setup',
        `Admin Bulk-Approves ${createdSprids.length} Products`,
        'https://backoffice.commerzaa.com/AdminPanel/products',
        'PATCH',
        '/api/admin/products/bulk-review',
        { token: adminToken, body: { sprids: createdSprids, action: 'approve', remark: 'Approved for 670101 E2E' } }
      ), 'admin-bulk-approve-products');
    }

    // 2.6 Add Seller's Own Rider (670101)
    const riderMobile = `97${RUN_TAG.slice(-4)}9901`;
    const riderEmail = `rider_${RUN_TAG}@example.com`;
    const riderRes = mustOk(await callApi(
      '2. Seller Setup',
      'Add Seller Own Shop Rider (670101)',
      'https://partners.commerzaa.com/team',
      'POST',
      '/api/partner/users',
      {
        token: partnerToken,
        body: {
          userType: 'delivery_boy',
          riderScope: 'partner',
          fullName: `Kerala Rider ${RUN_TAG}`,
          email: riderEmail,
          phone: riderMobile,
          password: RIDER_PASS,
          vehicleType: 'Bike',
          vehicleNumber: 'KL58AB1234',
          licenseNumber: 'KL5820200012345',
          pincode: PINCODE,
        },
      }
    ), 'add-seller-rider');
    const riderId = Number(riderRes.user?.id);
    report.accounts.sellerRider = { id: riderId, name: `Kerala Rider ${RUN_TAG}`, email: riderEmail, phone: riderMobile, password: RIDER_PASS, pincode: PINCODE };

    // 3. Town Franchise Setup (Member 2 in 670101, Kerala)
    const frPkgs = mustOk(await callApi(
      '3. Town Franchise',
      'Check Town Franchise Status & Packages',
      'https://partners.commerzaa.com/member/town-franchise',
      'GET',
      '/api/member/town-franchise/status',
      { token: franchiseMember.memberToken }
    ), 'town-franchise-status');
    const frPkg = (frPkgs.packages || [])[0];
    const frPrice = Number(frPkg?.current_price || frPkg?.price || 5000);

    // Fund Member 2 E-Wallet via TopupRequest + Admin Approve
    const topupForm = new FormData();
    topupForm.append('Plid', String(franchiseMember.regno));
    topupForm.append('UserName', franchiseMember.username);
    topupForm.append('Mobile', franchiseMember.mobile);
    topupForm.append('Emailid', franchiseMember.email);
    topupForm.append('Amount', String(frPrice + 500));
    topupForm.append('PaymentMode', '3');
    topupForm.append('ModeName', 'NEFT');
    topupForm.append('ReferenceNumber', `REF${RUN_TAG}FR`);
    topupForm.append('CommentORRemark', 'Town Franchise E2E Wallet Topup');

    await callApi(
      '3. Town Franchise',
      'Member 2 Submits Wallet Topup Request',
      'https://partners.commerzaa.com/member/wallet/topup',
      'POST',
      '/api/TopupRequest',
      { token: franchiseMember.memberToken, form: topupForm }
    );

    const topupsList = mustOk(await callApi(
      '3. Town Franchise',
      'Admin Lists Pending Topup Requests',
      'https://backoffice.commerzaa.com/AdminPanel/topups',
      'GET',
      `/api/admin/topups?status=pending&search=${encodeURIComponent(franchiseMember.username)}`,
      { token: adminToken }
    ), 'admin-list-topups');
    const myTopup = (topupsList.topups || []).find(
      (t) => Number(t.regno) === franchiseMember.regno || String(t.username || '').toUpperCase() === franchiseMember.username.toUpperCase() || String(t.loginid || '').toUpperCase() === franchiseMember.username.toUpperCase()
    ) || (topupsList.topups || [])[0];
    if (!myTopup) throw new Error('Pending topup for franchiseMember not found in admin/topups');
    mustOk(await callApi(
      '3. Town Franchise',
      'Admin Approves Member 2 Wallet Topup',
      'https://backoffice.commerzaa.com/AdminPanel/topups',
      'PATCH',
      `/api/admin/topups/${myTopup.id}/review`,
      { token: adminToken, body: { action: 'approve', remark: 'Approved for Town Franchise E2E' } }
    ), 'admin-approve-topup');

    mustOk(await callApi(
      '3. Town Franchise',
      `Purchase Town Franchise Package (${frPkg.name})`,
      'https://partners.commerzaa.com/member/town-franchise',
      'POST',
      '/api/member/town-franchise/purchase',
      { token: franchiseMember.memberToken, body: { packageId: frPkg.id } }
    ), 'franchise-purchase');

    // Clean up any leftover 670101 test franchise from an earlier E2E run
    const existingFrList = await callApi('3. Town Franchise', 'Check Existing Franchises for 670101', 'https://backoffice.commerzaa.com/AdminPanel/franchises', 'GET', '/api/admin/franchises', { token: adminToken });
    for (const f of (existingFrList.json?.franchises || [])) {
      const hasPin = String(f.pincode) === PINCODE || (Array.isArray(f.pincodes) && f.pincodes.includes(PINCODE));
      const fName = String(f.name || f.branch_name || '');
      if (hasPin && fName.startsWith('Thalassery Town Franchise')) {
        if (f.approval_status === 'pending') {
          await callApi('3. Town Franchise', `Reject Leftover Pending Franchise #${f.id}`, 'https://backoffice.commerzaa.com/AdminPanel/franchises', 'POST', `/api/admin/franchises/${f.id}/reject`, { token: adminToken, body: { reason: 'Cleanup before E2E run' } });
        } else if (f.approval_status === 'approved') {
          await callApi('3. Town Franchise', `Deactivate Leftover Test Franchise #${f.id}`, 'https://backoffice.commerzaa.com/AdminPanel/franchises', 'PUT', `/api/admin/franchises/${f.id}`, { token: adminToken, body: { status: 'INACTIVE', pincode: '670102', pincodes: ['670102'] } });
        }
      }
    }

    const frPhone = `96${RUN_TAG.slice(-4)}8802`;
    const frEmail = `tf670101_${RUN_TAG}@example.com`;
    const frApply = mustOk(await callApi(
      '3. Town Franchise',
      'Apply for Town Franchise (Pincode 670101, Kerala)',
      'https://partners.commerzaa.com/member/town-franchise',
      'POST',
      '/api/member/town-franchise/apply',
      {
        token: franchiseMember.memberToken,
        body: {
          requestedPincode: PINCODE,
          branchName: `Thalassery Town Franchise ${RUN_TAG}`,
          ownerName: `Kerala Franchise ${RUN_TAG}`,
          phone: frPhone,
          email: frEmail,
          place: 'Thalassery, Kannur, Kerala',
          counterAddress: 'Town Hall Road, Thalassery, Kerala 670101',
          password: FRANCHISE_PASS,
        },
      }
    ), 'franchise-apply');
    let franchiseId = Number(frApply.application?.id || frApply.franchise?.id || frApply.id);
    if (!franchiseId) {
      const frCheck = await callApi('3. Town Franchise', 'Lookup Applied Franchise ID', 'https://backoffice.commerzaa.com/AdminPanel/franchises', 'GET', '/api/admin/franchises', { token: adminToken });
      const found = (frCheck.json?.franchises || []).find((f) => Number(f.member_regno) === franchiseMember.regno || String(f.phone) === frPhone);
      franchiseId = Number(found?.id);
    }
    franchiseMember.franchiseId = franchiseId;
    franchiseMember.franchisePhone = frPhone;
    franchiseMember.franchisePassword = FRANCHISE_PASS;

    mustOk(await callApi(
      '3. Town Franchise',
      'Admin Approves Town Franchise (670101)',
      'https://backoffice.commerzaa.com/AdminPanel/franchises',
      'POST',
      `/api/admin/franchises/${franchiseId}/approve`,
      { token: adminToken, body: { remark: 'Approved for 670101 Kerala' } }
    ), 'admin-approve-franchise');

    const frLogin = mustOk(await callApi(
      '3. Town Franchise',
      'Town Franchise Login',
      'https://partners.commerzaa.com/franchise/login',
      'POST',
      '/api/franchise/login',
      { body: { identifier: frPhone, password: FRANCHISE_PASS } }
    ), 'franchise-login');
    const franchiseToken = frLogin.token;

    mustOk(await callApi(
      '3. Town Franchise',
      'Update Franchise Counter / Warehouse Profile',
      'https://partners.commerzaa.com/franchise/profile',
      'PUT',
      '/api/franchise/profile',
      {
        token: franchiseToken,
        body: {
          owner_name: 'Kerala Franchise Manager',
          counter_address: 'Town Hall Road, Near Railway Station, Thalassery, Kerala 670101',
          quick_delivery_enabled: true,
        },
      }
    ), 'franchise-profile');

    // 4. Customer Setup & Order Flow (670101)
    await callApi(
      '4. Customer & Orders',
      'Save Customer Shipping Address (670101, Kerala)',
      'https://zzoon.in/account/addresses',
      'POST',
      '/api/AddMemberAddress',
      {
        token: customerMember.memberToken,
        body: {
          Name: `Kerala Customer ${RUN_TAG}`,
          MobileNo: customerMember.mobile,
          Address: 'Near Tellicherry Fort, Thalassery, Kannur, Kerala',
          CountryId: 96,
          CityName: 'Thalassery',
          StateName: 'Kerala',
          Pincode: PINCODE,
          Landmark: 'Tellicherry Fort',
          AddressType: 'Home',
          IsDefault: 1,
        },
      }
    );

    const sfProds = mustOk(await callApi(
      '4. Customer & Orders',
      'Browse Storefront Products in 670101',
      'https://zzoon.in/shop',
      'GET',
      `/api/storefront/products?pmid=${sellerPmid}&limit=25`
    ), 'storefront-products');

    const firstSprid = createdSprids[0] || sfProds.products?.[0]?.sprid;
    const secondSprid = createdSprids[1] || firstSprid;

    mustOk(await callApi(
      '4. Customer & Orders',
      'Validate Cart Items',
      'https://zzoon.in/checkout',
      'POST',
      '/api/storefront/products/validate-cart',
      { body: { items: [{ sprid: firstSprid, quantity: 2 }] } }
    ), 'validate-cart');

    mustOk(await callApi(
      '4. Customer & Orders',
      'Get Delivery Quote for 670101',
      'https://zzoon.in/checkout',
      'POST',
      '/api/storefront/delivery-quote',
      {
        body: {
          pincode: PINCODE,
          latitude: 11.752,
          longitude: 75.492,
          items: [{ sprid: firstSprid, quantity: 2, pmid: sellerPmid }],
        },
      }
    ), 'delivery-quote');

    // Place Order A (Seller Own Rider)
    const orderARes = mustOk(await callApi(
      '4. Customer & Orders',
      'Customer Places Order A (COD, 670101)',
      'https://zzoon.in/checkout',
      'POST',
      '/api/storefront/orders',
      {
        token: customerMember.memberToken,
        body: {
          paymentMethod: 'cod',
          customerName: `Kerala Customer ${RUN_TAG}`,
          phone: customerMember.mobile,
          email: customerMember.email,
          address: 'Near Tellicherry Fort, Thalassery',
          city: 'Thalassery',
          state: 'Kerala',
          pincode: PINCODE,
          latitude: 11.752,
          longitude: 75.492,
          items: [{ sprid: firstSprid, quantity: 2 }],
        },
      }
    ), 'place-order-A');
    const orderA = orderARes.order || orderARes.orders?.[0] || {};
    const orderAId = Number(orderA.id || orderARes.orderId);
    const orderANum = orderA.order_number || orderA.orderNumber || orderARes.orderNumber;
    report.orders.orderA = { id: orderAId, orderNumber: orderANum };

    // Rider logs in & goes online BEFORE eligible-riders check
    const riderLogin = mustOk(await callApi(
      '4. Customer & Orders',
      'Seller Rider Login (Zzoon Rider App)',
      'Zzoon Rider App -> Login',
      'POST',
      '/api/delivery/auth/login',
      { body: { identifier: riderMobile, password: RIDER_PASS } }
    ), 'rider-login');
    const riderToken = riderLogin.token;

    mustOk(await callApi(
      '4. Customer & Orders',
      'Seller Rider Goes Online',
      'Zzoon Rider App -> Availability',
      'PATCH',
      '/api/delivery/availability',
      { token: riderToken, body: { isOnline: true, latitude: 11.7495, longitude: 75.4895 } }
    ), 'rider-online');

    await callApi(
      '4. Customer & Orders',
      'Seller Checks Eligible Own Riders for Order A',
      'https://partners.commerzaa.com/orders',
      'GET',
      `/api/partner/orders/${orderAId}/eligible-riders`,
      { token: partnerToken }
    );

    mustOk(await callApi(
      '4. Customer & Orders',
      'Seller Approves Order A & Assigns Own Shop Rider',
      'https://partners.commerzaa.com/orders',
      'POST',
      `/api/partner/orders/${orderAId}/approve`,
      { token: partnerToken, body: { deliveryMethod: 'local', localDispatchMode: 'with_rider', deliveryUserId: riderId } }
    ), 'approve-order-A');

    // Rider accepts, picks up, delivers, completes Order A
    await callApi(
      '4. Customer & Orders',
      'Rider Views Active Orders',
      'Zzoon Rider App -> Active Orders',
      'GET',
      '/api/delivery/orders/active',
      { token: riderToken }
    );

    await callApi(
      '4. Customer & Orders',
      'Rider Accepts Order A',
      'Zzoon Rider App -> Accept Order',
      'POST',
      `/api/delivery/orders/${orderAId}/accept`,
      { token: riderToken, body: {} }
    );

    const pickupOtp = String(orderAId).padStart(4, '0').slice(-4);
    await callApi(
      '4. Customer & Orders',
      'Rider Verifies Pickup (with Store Pickup OTP)',
      'Zzoon Rider App -> Pickup',
      'POST',
      `/api/delivery/orders/${orderAId}/verify-pickup`,
      { token: riderToken, body: { pickupOtp } }
    );

    await callApi(
      '4. Customer & Orders',
      'Rider Marks Out For Delivery',
      'Zzoon Rider App -> Out For Delivery',
      'PATCH',
      `/api/delivery/orders/${orderAId}/status`,
      { token: riderToken, body: { status: 'out_for_delivery' } }
    );

    const activeAfterPickup = await callApi(
      '4. Customer & Orders',
      'Fetch Active Order Details for Delivery OTP',
      'Zzoon Rider App -> Active Orders',
      'GET',
      '/api/delivery/orders/active',
      { token: riderToken }
    );
    const activeData = activeAfterPickup.json?.data;
    const activeList = Array.isArray(activeData) ? activeData : (Array.isArray(activeData?.orders) ? activeData.orders : (activeData ? [activeData] : []));
    const activeOrderA = activeList.find((o) => Number(o.id) === orderAId) || activeList[0] || {};
    let deliveryOtp = String(activeOrderA.deliveryOtp || '');
    if (!deliveryOtp && orderANum) {
      const custTrack = await callApi('4. Customer & Orders', 'Customer Checks Live Tracking for Delivery OTP', 'https://zzoon.in/track-order', 'GET', `/api/orders/${orderANum}/live-tracking`, { token: customerMember.memberToken });
      deliveryOtp = String(custTrack.json?.deliveryOtp || custTrack.json?.tracking?.deliveryOtp || '');
    }

    await callApi(
      '4. Customer & Orders',
      'Rider Verifies Delivery (with Customer Delivery OTP)',
      'Zzoon Rider App -> Deliver',
      'POST',
      `/api/delivery/orders/${orderAId}/verify-delivery`,
      { token: riderToken, body: { deliveryOtp } }
    );

    mustOk(await callApi(
      '4. Customer & Orders',
      'Rider Completes Order A (COD Collected)',
      'Zzoon Rider App -> Complete',
      'POST',
      `/api/delivery/orders/${orderAId}/complete`,
      { token: riderToken, body: { codCollected: true, deliveryOtp } }
    ), 'complete-order-A');

    // Place Order B (Pass to Town Franchise 670101)
    const orderBRes = mustOk(await callApi(
      '4. Customer & Orders',
      'Customer Places Order B (COD, 670101 — Franchise Flow)',
      'https://zzoon.in/checkout',
      'POST',
      '/api/storefront/orders',
      {
        token: customerMember.memberToken,
        body: {
          paymentMethod: 'cod',
          customerName: `Kerala Customer ${RUN_TAG}`,
          phone: customerMember.mobile,
          email: customerMember.email,
          address: 'Near Tellicherry Fort, Thalassery',
          city: 'Thalassery',
          state: 'Kerala',
          pincode: PINCODE,
          latitude: 11.752,
          longitude: 75.492,
          items: [{ sprid: secondSprid, quantity: 1 }],
        },
      }
    ), 'place-order-B');
    const orderB = orderBRes.order || orderBRes.orders?.[0] || {};
    const orderBId = Number(orderB.id || orderBRes.orderId);
    const orderBNum = orderB.order_number || orderB.orderNumber || orderBRes.orderNumber;
    report.orders.orderB = { id: orderBId, orderNumber: orderBNum };

    mustOk(await callApi(
      '4. Customer & Orders',
      'Seller Approves Order B & Passes to Town Franchise',
      'https://partners.commerzaa.com/orders',
      'POST',
      `/api/partner/orders/${orderBId}/approve`,
      { token: partnerToken, body: { deliveryMethod: 'local', localDispatchMode: 'franchise' } }
    ), 'approve-order-B-franchise');

    await callApi(
      '4. Customer & Orders',
      'Town Franchise Views Incoming Orders',
      'https://partners.commerzaa.com/franchise/incoming-orders',
      'GET',
      '/api/franchise/incoming-orders',
      { token: franchiseToken }
    );

    await callApi(
      '4. Customer & Orders',
      'Town Franchise Approves Order B',
      'https://partners.commerzaa.com/franchise/incoming-orders',
      'POST',
      `/api/franchise/incoming-orders/${orderBId}/approve`,
      { token: franchiseToken, body: {} }
    );

    // 5. Complete History Verification for All 4 Roles
    const hSellerOrders = await callApi('5. History', 'Seller Orders History', 'https://partners.commerzaa.com/orders', 'GET', '/api/partner/orders', { token: partnerToken });
    const hSellerStats = await callApi('5. History', 'Seller Stats', 'https://partners.commerzaa.com/dashboard', 'GET', '/api/partner/stats', { token: partnerToken });
    const hSellerWallet = await callApi('5. History', 'Seller Wallet History', 'https://partners.commerzaa.com/wallet', 'GET', '/api/partner/wallet', { token: partnerToken });
    const hSellerRider = await callApi('5. History', 'Seller Rider Details History', 'https://partners.commerzaa.com/team', 'GET', `/api/partner/riders/${riderId}/details`, { token: partnerToken });

    const hFrDash = await callApi('5. History', 'Town Franchise Dashboard', 'https://partners.commerzaa.com/franchise/dashboard', 'GET', '/api/franchise/dashboard', { token: franchiseToken });
    const hFrIncoming = await callApi('5. History', 'Town Franchise Incoming Orders', 'https://partners.commerzaa.com/franchise/incoming-orders', 'GET', '/api/franchise/incoming-orders', { token: franchiseToken });
    const hFrShipments = await callApi('5. History', 'Town Franchise Shipments', 'https://partners.commerzaa.com/franchise/shipments', 'GET', '/api/franchise/shipments', { token: franchiseToken });
    const hFrCustody = await callApi('5. History', 'Town Franchise Custody', 'https://partners.commerzaa.com/franchise/custody', 'GET', '/api/franchise/custody', { token: franchiseToken });

    const hCustOrders = await callApi('5. History', 'Customer Order List', 'https://zzoon.in/account/orders', 'POST', '/api/OrderList', { token: customerMember.memberToken, body: {} });
    const hCustTrack = orderANum ? await callApi('5. History', 'Customer Live Tracking (Order A)', `https://zzoon.in/track-order`, 'GET', `/api/orders/${orderANum}/live-tracking`, { token: customerMember.memberToken }) : null;

    const hRiderHistory = await callApi('5. History', 'Seller Rider Completed History', 'Zzoon Rider App -> History', 'GET', '/api/delivery/orders/history', { token: riderToken });
    const hRiderEarnings = await callApi('5. History', 'Seller Rider Earnings', 'Zzoon Rider App -> Earnings', 'GET', '/api/delivery/earnings', { token: riderToken });
    const hRiderCod = await callApi('5. History', 'Seller Rider COD Ledger', 'Zzoon Rider App -> COD', 'GET', '/api/riders/me/cod', { token: riderToken });

    report.histories = {
      seller: {
        ordersCount: (hSellerOrders.json?.orders || []).length,
        orders: (hSellerOrders.json?.orders || []).slice(0, 10),
        stats: hSellerStats.json?.stats || hSellerStats.json,
        wallet: hSellerWallet.json,
        riderDetails: hSellerRider.json,
      },
      franchise: {
        dashboard: hFrDash.json,
        incomingOrders: hFrIncoming.json?.orders || hFrIncoming.json?.data || [],
        shipments: hFrShipments.json?.shipments || hFrShipments.json?.data || [],
        custody: hFrCustody.json,
      },
      customer: {
        orders: hCustOrders.json?.data || hCustOrders.json?.orders || hCustOrders.json,
        liveTrackingOrderA: hCustTrack?.json || null,
      },
      rider: {
        completedOrders: hRiderHistory.json?.data || [],
        earnings: hRiderEarnings.json,
        cod: hRiderCod.json,
      },
    };

    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(LOG_PATH, JSON.stringify(report, null, 2));
    console.log(`\nSaved complete log to ${LOG_PATH}`);
  } finally {
    server.kill();
  }
}

run().catch((err) => {
  console.error('E2E RUN FAILED:', err);
  report.error = err.message;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(LOG_PATH, JSON.stringify(report, null, 2));
  process.exit(1);
});
