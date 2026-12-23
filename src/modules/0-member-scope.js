'use strict';
/**
 * Member identity scope for the member-portal endpoints used by the React member area (commerzaa-partners-website /member/*).
 *
 * The ported ClusterOfferAPI handlers read the member id (`plid`, sometimes `Regno`/`REGNO`) from the request, exactly
 * like the legacy Web API did, so any valid token could read or act on another member's data by sending a different id.
 * This router runs before every other module (file name sorts first) and, for the paths below:
 *   1. requires a valid token of userType 'member' (partner/merchant/customer tokens get 403), and
 *   2. forces the id parameters to the id inside the token, whatever the client sent (query, JSON, urlencoded or multipart).
 *
 * Tree endpoints that take a start node (`RegNo` on TreeView / GenSystemGettreeview / AGlobalGettreeview) are only
 * type-checked: the start node is legitimately another member while browsing one's downline.
 */
const express = require('express');
const { auth, requireType } = require('../middleware/auth');
const { build } = require('../middleware/params');

const router = express.Router();

/** path -> lower-case parameter names to pin to the token's member id */
const PINNED = {
  '/api/RefferalDashboard': ['plid'],
  '/api/ReferralIndex': ['plid'],
  '/api/KYC': ['plid'],
  '/api/UpdateUserDetails': ['plid'],
  '/api/UpdateMobile': ['plid'],
  '/api/UpdateEmail': ['plid'],
  '/api/DirectRefferalList': ['plid'],
  '/api/MyDownlineList': ['plid'],
  '/api/AutoPurchaseNode': ['plid'],
  '/api/OnlineShoppingCP_points': ['plid'],
  '/api/MerchantTransferCashback': ['plid'],
  '/api/DirectIncome': ['plid'],
  '/api/ReferralIncome': ['plid'],
  '/api/cashBackGenerationDistribution': ['plid'],
  '/api/AutoGlobalIncome': ['plid'],
  '/api/AutoPurchaseIncome': ['plid'],
  '/api/GenerationIncome': ['plid'],
  '/api/SmartWorkIncome': ['plid'],
  '/api/BulkOrderIncome': ['plid'],
  '/api/AffiliateIncome': ['plid'],
  '/api/Income_WalletStatement': ['plid'],
  '/api/Shipping_WalletStatement': ['plid'],
  '/api/E_Walletstatement': ['plid'],
  '/api/DepositHistory': ['plid'],
  '/api/TransferHistory': ['plid'],
  '/api/TopupRequest': ['plid'],
  '/api/TopupWalletBalance': ['regno'],
  '/api/TransferTopupWallet': ['plid'],
  '/api/withdrawal_Balance': ['plid'],
  '/api/withdrawal_request': ['plid'],
  '/api/MemberBankDetailList': ['plid'],
  '/api/BankWithdrawalHistory': ['plid'],
  '/api/buyclusterpackage': ['plid'],
  '/api/Purchasehistory': ['plid'],
  '/api/ClusterPackage/updgradepackage': ['plid'],
  '/api/PurchaseKitOrPackage': ['plid'],
  '/api/OrderList': ['plid'],
  '/api/TrackOrder': ['plid'],
  '/api/rechargereport': ['plid'],
  '/api/CreateTicket': ['plid'],
  '/api/TicketList': ['plid'],
};

/** Member-only, but the id parameter is a browse target, not the caller. */
const TYPE_ONLY = ['/api/TreeView', '/api/GenSystemGettreeview', '/api/GenSystemGetUserdetails', '/api/AGlobalGettreeview', '/api/AGlobalGetUserdetails', '/api/TicketDetails'];

/** Wraps a body object so the pinned keys (any casing) always read as the token's id and cannot be overwritten. */
function pinObject(target, pinned) {
  const src = target && typeof target === 'object' ? target : Object.create(null);
  for (const k of Object.keys(src)) if (pinned[k.toLowerCase()] !== undefined) delete src[k];
  for (const [k, v] of Object.entries(pinned)) src[k] = v;
  return new Proxy(src, {
    set(obj, prop, value) {
      if (typeof prop === 'string' && pinned[prop.toLowerCase()] !== undefined) return true; // ignore client value
      obj[prop] = value;
      return true;
    },
    defineProperty(obj, prop, desc) {
      if (typeof prop === 'string' && pinned[prop.toLowerCase()] !== undefined) return true;
      return Reflect.defineProperty(obj, prop, desc);
    },
  });
}

function pin(keys) {
  return (req, _res, next) => {
    const id = String(req.user.plid);
    const pinned = Object.fromEntries(keys.map((k) => [k, id]));

    // Bodies: already-parsed JSON/urlencoded now, and multipart bodies that multer assigns later in the route.
    let body = pinObject(req.body, pinned);
    Object.defineProperty(req, 'body', {
      configurable: true,
      enumerable: true,
      get() { return body; },
      set(v) { body = pinObject(v, pinned); },
    });

    // req.p merges query (first), route params and body: make the pinned keys win over all of them.
    Object.defineProperty(req, 'p', {
      configurable: true,
      enumerable: true,
      get() {
        const base = build(this);
        return new Proxy(base, {
          get(t, prop) {
            if (typeof prop === 'string' && pinned[prop.toLowerCase()] !== undefined) return pinned[prop.toLowerCase()];
            if (prop === 'get') return (k) => (pinned[String(k).toLowerCase()] !== undefined ? pinned[String(k).toLowerCase()] : t.get(k));
            if (prop === 'all') return () => ({ ...t.all(), ...pinned });
            return t[prop];
          },
        });
      },
      set() { /* handlers never reassign req.p; keep the pinned view */ },
    });
    next();
  };
}

const memberOnly = [auth, requireType('member')];
for (const [path, keys] of Object.entries(PINNED)) router.use(path, ...memberOnly, pin(keys));
for (const path of TYPE_ONLY) router.use(path, ...memberOnly);

module.exports = router;
