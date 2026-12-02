# Commerza / ClusterOffer: end-to-end flow audit (6-step storyboard)

Date: 2026-12-02. Method: read-only code review. No live portal was logged into; anything that depends on live data or the deployed database is marked **NEEDS-VERIFICATION**.

> **Sensitive.** This report describes exploitable flaws in a live system. Keep it out of any public repository until the Critical items are fixed.

## 0. What was audited

| Role | Code |
|---|---|
| API (active) | `D:\old commerza\commerza-web-api`: Node/Express + PostgreSQL, ported from C# ClusterOfferAPI |
| Unified Member + Partner frontend | `D:\old commerza\commerzaa-partners-website` (member: `src/member/*`, partner: `src/pages/*`, `src/auth/*`) |
| Admin Backend Panel (adminbackend.clusteroffer.com) | `D:\old commerza\commerza-admin-panel` (stated in its README) |
| Store Backoffice Admin (manage-store-backoffice.clusteroffer.com) | `D:\old commerza\commerza-admin-backoffice` (inferred mapping) |
| Legacy reference | `C:\Users\MY ASUS\cluster` (C# MVC: `Member/Common`, `MLM_Adminpanel/Common`, `Shoping Portal Merchant Panel`, `ClusterOfferAPI`) |

The brief assumed the C# code is the backend. In practice the new frontends call the Node port, and the C# code is the legacy reference. All file paths below are relative to `D:\old commerza\` unless stated otherwise.

## 1. Checklist

✅ PASS · ❌ FAIL · ⚠️ PARTIAL · ❓ NEEDS-VERIFICATION

### Step 1: Referral code and member registration / login

| Check | Result | Evidence |
|---|---|---|
| Sponsor must exist and be active at signup | ✅ | `POST /member/visitor_signup/SignUpNow` → `usp_scalerdata` mode 3 (`database/member_signup_procs.sql:37-44`), `src/modules/member/visitor-signup.js:346-349` |
| Member referral link works | ❌ | The link is built from `loginid` (`commerzaa-partners-website/src/member/pages/Account.tsx:72`), but sponsor lookup matches `username` only. The proc assigns a random 8-digit `loginid`, so shared links show "invalid sponsor". |
| `?ref=` / `:referralId` handling | ⚠️ | Only the partner `SignUpPage.tsx:37` reads `?ref` |
| Case and whitespace in sponsor/username | ❌ | The server does not trim, and PostgreSQL `=` is case-sensitive. `Alice` and `alice` can both register (`src/modules/member/common.js:371`). |
| Blank sponsor | ❓ | The UI requires one. The API accepts blank (proc → regno 1; JS fallback → `introregno=0`). |
| Sponsor storage | ✅ | `member_master.introregno` (regno) and `member_master.sponserid` (loginid). Commission reads `introregno` (`database/fix_referral_bonus_procs.sql:59`). |
| Member ID format (CG prefix) | ❌ | `CG<seq>` exists only in the JS fallback (`src/lib/member/DAL_RegistrationOrLogin.js:178-185`). The real proc issues a random 8-digit loginid. |
| Duplicate mobile/email/PAN | ✅ proc / ❌ fallback | Proc uses `tbl_memberofuser_allowed` + table lock. The fallback uses `MAX(regno)+1` with no lock. |
| Blocked member cannot log in | ❌ | See C6 |
| Login rate limit / lockout | ❌ | No `authLimiter` on `SignIn`, `SignIn1`, `SignUpNow`, `ForgetPassword` |
| Token revocation on logout/block | ❌ | Member JWTs are stateless and last 7 days (`src/middleware/auth.js:31-49`, `src/config/index.js:27`) |

### Step 2: Profile, KYC and admin approval

| Check | Result | Evidence |
|---|---|---|
| KYC upload handling | ✅ | `src/modules/member/kyc-check.js:21-33,221-325`: 5 MB / 2 files, magic-byte JPG/PNG, random names |
| PAN/IFSC/account validation | ✅ | `kyc-check.js:270-283` |
| KYC documents private | ❌ | Served publicly at `/uploads/KYC_Images/*` (`src/app.js:59`) |
| One KYC status enum | ❌ | `cmz_kyc_word` (`database/member_account_procs.sql:217`): 0 pending, 1 in-process, **2 approved**, 3 rejected. `database/fix_kyc_procs.sql` and the new admin endpoint use **1 = approved**. See C4. |
| Admin approve/reject endpoint | ❌ | `PATCH /api/admin/member-kyc/:regno` (`src/modules/adminApi.js:1794-1822`). It is all-or-nothing, writes the wrong codes, swallows errors with `.catch(()=>{})`, and keeps no history. |
| Admin UI for KYC approval | ❌ | No UI calls `/api/admin/member-kyc`. Backoffice actions are mocks (H1). Admin-panel `pages/kyc.tsx` lists only. |
| Profile 100% | ⚠️ | Server checks 8 `member_master` fields (`src/modules/partnerApi.js:335-347`). Legacy used `ISPROFILESTATUS` (mobile/email verified). |
| KYC approval only unlocks partner login | ❌ | `kycComplete` also accepts `tbl_member_kyc_details.allstatus = 1` (`partnerApi.js:364-367`). The proc sets that on *submission*. See C4. |
| KYC gate on package purchase | ❌ | None in `src/modules/cluster-package.js` (legacy had none either, inferred) |
| KYC gate on withdrawal | ⚠️ | `usp_bankwithdrawal` requires `allstatus = 2` (`database/member_wallet2_procs.sql:290`), which the new admin endpoint never writes. A rejection writes 2, so a rejected member can withdraw. |
| KYC/bank data editable only by owner | ❌ | `POST /api/InsertKYC` and `/api/KycPhoto` take `plid` from the body (not in `src/modules/0-member-scope.js` PINNED) |

### Step 3: Wallet top-up (UTR + image) and admin approval

| Check | Result | Evidence |
|---|---|---|
| Top-up stored as Pending | ✅ | `POST /api/TopupRequest` → `dbo.tbl_deposit_request status='Pending', isverifiedbyadmin=0` (`src/modules/topup-wallet.js:292-312`) |
| Funds only after admin approval | ❌ **Critical** | `POST /api/TopupWalletAddFund` (`topup-wallet.js:344-359`) credits any amount to any `Regno` instantly. The member UI's "Add Fund" calls it (`src/member/pages/Money.tsx:729`). |
| Amount validation | ❌ | Only `> 0` (`topup-wallet.js:276`). The partner path has 1–1,000,000 (`partnerApi.js:3431`). |
| UTR required + unique | ❌ | Optional; a random hash is used if blank (`topup-wallet.js:249-252`). No unique index. The legacy `ReferenceUsed` check was dropped. |
| Receipt image | ⚠️ | Optional. The 5 MB/type limit is client-side only (`Money.tsx:156-157`). Magic-byte check on server. |
| Member ID from token | ❌ | `F('Plid') ?? req.user.plid` (`topup-wallet.js:200`) |
| Admin approve/reject endpoint | ⚠️ | `PATCH /api/admin/topups/:id/review` (`adminApi.js:1423-1476`) credits `member_performance.available_fund` and writes `money_statements` |
| Admin UI wired to it | ❌ | No UI calls `/api/admin/topups`. Admin-panel "Ewallet-Request-List" acts on the legacy `tbl_fund_request` via `Usp_Fund_Transfer`, so new deposits are invisible to admins. |
| Idempotent approval | ❌ | Check at `adminApi.js:1438` is outside the tx; the UPDATE lacks `AND status='Pending'`. A double click credits twice. Approve-after-reject is allowed. |
| Approved amount validated / approver recorded | ❌ | `verifiedAmount` is unchecked; no approver/time for member deposits |
| Credited wallet = wallet debited at purchase | ✅ | Both use `member_performance.available_fund` |

### Step 4: Package purchase and commission

| Check | Result | Evidence |
|---|---|---|
| Package catalogue matches storyboard (Seller 4, Professional 2, Service 2, none) | ❌ | It exists only as a hard-coded `kid` 1–8 map in `partnerApi.js:84-93`. Seeds contain other packages (`seed_member_demo.sql:284` kits 901–904; `commerza_packages` STARTER/GROWTH/ENTERPRISE at `seed_live_data.sql:840-842`). |
| No-package state = 0 products | ✅ | `partnerApi.js:119-121` |
| Price taken from server | ❌ **Critical** | `POST /api/PurchaseKitOrPackage` / `/api/buyclusterpackage` trust `TotalPayableAmount` and `AllPackageId` from the client (`cluster-package.js:216,227`). ₹1 can buy Platinum. |
| Transaction password | ❌ | Regressed: `checkTransactionPassword` is imported (`cluster-package.js:13`) but never called. The UI sends `''` (`Money.tsx:781`). |
| Balance check is atomic | ❌ | Reads the balance of the request-supplied `Plid` (`cluster-package.js:248-254`). The SQL debit takes no row lock, so concurrent buys can overdraw. |
| Debit ledger entry | ❌ | No `tbl_fund_history`/`money_statements` row on debit |
| Upgrade/duplicate rules | ❌ | `member_master.kid` is simply overwritten. Legacy `IsMultiplePackagePurchare`/`isheigherpackge`/`PackageMultipleOf` were dropped. |
| **Case A**: Direct ID entered → commission to that member | ⚠️ | Paid to the entered ID (`dbo.usp_allsubscriptionmaster`, `fix_referral_bonus_procs.sql:65-71`). It does not check active status, and an unknown ID means **no commission at all while the purchase succeeds**. The payer can enter their own ID when buying for a downline. "Downline" mode sends the buyer as the direct ID and always fails (`Money.tsx:718,790`). |
| **Case B**: blank → original sponsor | ✅ (caveats) | Falls back to `member_master.introregno` (`:59-63`); sponsor active status not checked |
| Permanent sponsor not overwritten | ✅ | Only `directincomes.toid` gets the entered ID |
| Commission credited once | ❌ | No duplicate guard; txn id `'PKG-'+seconds` can collide; a retry pays again |
| Which proc runs | ❓ | Two overloads of `usp_allsubscriptionmaster` exist (bigint in `fix_referral_bonus_procs.sql`; text in `member_purchase_procs.sql:364`, which pays no instant commission). If the dbo version runs it returns `'success'`, but the UI expects "Thanks for upgrading…" (`Money.tsx:46`) and shows an error. Run `\df usp_allsubscriptionmaster` on the live DB. |
| Partner-side purchase | ⚠️ | `POST /api/partner/packages/purchase-from-wallet` (`partnerApi.js:991-1106`): unlocked balance check, free downgrades, flat 10% to `portal_login.intro_plid`, no Direct-ID field |

### Step 5: Partner login creation via Email OTP

| Check | Result | Evidence |
|---|---|---|
| Profile 100% + KYC approved checked server-side | ⚠️ | `evaluateMemberEligibility` (`partnerApi.js:326-378`) at send (:461) and activate (:559). KYC check is broken by C4. |
| Package purchased required | ❌ | Not checked |
| Endpoints require member login | ❌ | `POST /api/partner/send-activation-otp` (:446), `/verify-activation-otp`, `/activate-merchant` (:531) are public |
| OTP sent to member's email on file | ❌ **Critical** | `targetEmail = email \|\| m.emailid` (`partnerApi.js:478`). See C2. |
| OTP generation | ❌ | `Math.random` 6 digits (:483) |
| OTP storage | ❌ | In-memory plaintext `Map` (:288-295): lost on restart, not shared across instances |
| Expiry | ✅ | 10 min |
| Attempt limit / resend throttle / single use | ❌ | None; `verify-activation-otp` doesn't consume the OTP, so it works as a guessing oracle |
| OTP not leaked | ❌ | `devOtp` is returned whenever `NODE_ENV !== 'production'` (:511), and the UI displays it |
| Role (Seller/Professional/Service) validated | ❌ | Free-text `businessType` → `portal_master.companydesc` (:614,639). Not matched to the purchased package type. |
| One partner per member, proper link | ❌ | No FK; fuzzy match on loginid/email/phone; re-activation UPDATEs the existing login (:594-611) |
| Password policy / storage | ❌ | Min 6 chars; reversible 3DES (`src/utils/crypto.js`) with plaintext fallback (:584) |
| Partner signup bypass | ❌ | `POST /api/partner/register` (:151) issues a merchant token without member, KYC or OTP checks |

### Step 6: Partner login and package listing limits

| Check | Result | Evidence |
|---|---|---|
| Login requires verified partner | ⚠️ | `POST /api/partner/login` checks `isverified=1` (:831), but `guard` on other routes does not re-check it |
| Partner routes role-guarded | ✅ | `guard = [auth, requireType('merchant')]` (`partnerApi.js:25`) |
| Limit values per tier | ❓ | Hard-coded: Seller 10/25/200/9999, Prof 25/200, Service 25/200 (`partnerApi.js:84-93`) keyed on `kid` 1–8, but kit ids are admin-created identities. `commerza_packages.max_products` defaults silently to 25 (:119). The values need confirmation against the business spec. |
| Limit enforced on single add | ✅ | `POST /api/partner/products` (:1869): `used + n > max` |
| Limit enforced on variant add | ✅ | `POST /api/partner/products/:mprid/variants` (:1950) |
| Limit enforced on **all** create paths | ❌ **Critical** | `/merchant/Add_Product/addorupdateproduct` (`src/modules/merchant/add-product.js:84`) and `POST /merchant/BulkUpload/Upload` (`src/modules/merchant/bulk-upload.js:181`) have no limit check, and `CompanyID` comes from the request |
| Race-safe count | ❌ | Count outside the insert tx, no lock |
| What is counted | ❓ | `COUNT(*)` includes rejected/inactive rows (:50-56). This needs a product decision. |
| Delete frees a slot | ❌ | `DELETE /api/partner/products/:sprid` references undefined `b` (:2140), so it always returns 500 |
| Expiry/downgrade | ⚠️ | Adding is blocked; existing over-limit listings stay live |
| UI at limit | ⚠️ | ProductsPage shows no used/max; `App.tsx:181` hard-codes `canAddProducts={true}`. The user only sees a 403 `PLAN_LIMIT_REACHED`. |
| Legacy parity | n/a | Legacy merchant panel had **no** per-package limit. This is a new rule. |

### Step 7: Unified frontend, admin panels, cross-portal

| Check | Result | Evidence |
|---|---|---|
| Separate member/partner token storage | ✅ | `cmz_member_*` (`src/member/memberApi.ts:16-18`) vs `cmz_partner_*` (`src/api/client.ts`) |
| Frontend guards separated | ✅ | `src/routes/guards.tsx` and `src/member/memberGuards.tsx` read their own context only |
| Server enforces member role | ❌ | `src/routes/index.js` mounts everything at `/`. `0-member-scope.js` pins ~45 paths; ~681 `member/*` routes and ~103 `/api` routes use `auth` with no `requireType`. Customer/merchant tokens with the same numeric `plid` act as that member. |
| Separate JWT secrets / short member tokens | ❌ | One secret for all realms (`src/middleware/auth.js:21`); member tokens last 7 days with no revocation; `?token=` is accepted and reaches the logs |
| Login-as-member endpoints | ❌ **Critical** | See C3 |
| CORS | ❌ | `cors()` allows every origin (`src/app.js:46`) |
| Rate limits | ⚠️ | `trust proxy: true` lets a spoofed `X-Forwarded-For` reset every limiter (`src/app.js:44`, `rateLimiters.js:10`) |
| Admin approval UIs wired to API | ❌ | Backoffice `fetchBOList`/`updateBORow`/`executeBOAction` return mock data (`commerza-admin-backoffice/src/services/adminApi.ts:602-635`). Nothing calls `/api/admin/subscriptions/:id/review`, `/topups/:id/review`, `/member-kyc/:regno`, `/shops/:pmid/verify`, `/packages`. |
| Single source of truth for partner subscriptions | ❌ | Admin-panel `SubscriptionRequests/verifyPayment` uses `Usp_ManageSubscriptionMaster`; the partner portal writes `commerza_partner_subscriptions` |
| Legacy admin rights enforced server-side | ❌ | Menu rights are checked client-side only (`commerza-admin-panel/src/layout/menu.ts`) |
| Secrets | ⚠️ | New repos OK. Legacy `ClusterOfferAPI` contains a Firebase admin SDK JSON. `ENCRYPTION_KEY` defaults to `'change-me-in-env'`. |

## 2. Findings by severity

### Critical: fix before anything else (all checked directly in the code)

| # | Issue | Where | Fix |
|---|---|---|---|
| C1 | **Free money.** Any logged-in token can credit any amount to any member's E-Wallet, buy packages, earn commissions, and auto-withdraw ≤ ₹5000 without approval. | `topup-wallet.js:344-359`, `Money.tsx:729`, `withdrawal.js:118,166` | Delete `/api/TopupWalletAddFund`; point "Add Fund" to `/api/TopupRequest`; require admin approval for all withdrawals or at least require the KYC-approved bank account |
| C2 | **Partner account takeover via OTP.** The OTP goes to the email in the request; activation then overwrites an existing partner's email and password. | `partnerApi.js:446-611` (esp. 478, 577, 604-611) | Require member JWT (`requireType('member')`), always use `m.emailid` from DB, key OTP on regno, never UPDATE an existing login here |
| C3 | **Password-less login.** `/merchant/Login-as-member` issues a merchant token for any `Email` (token check commented out) and creates the account if missing; `/member/Login-as-member` issues a member token from an encrypted LoginID (forgeable if the default key is in use). | `src/modules/merchant/login-as-member.js:36-87`, `src/modules/member/login-as-member.js:14` | Remove both, or restrict to admin JWT + short-lived signed nonce |
| C4 | **KYC status codes inverted.** Admin "approve" writes 1 (= INPROCESS to member UI and withdrawal proc); "reject" writes 2 (= APPROVED, so withdrawals unlock). Separately, submitting documents sets `allstatus=1`, which `kycComplete` treats as approved, so partner login is unlocked with no admin review. | `adminApi.js:1806-1820`, `member_account_procs.sql:217`, `partnerApi.js:364-367`, `fix_kyc_procs.sql` | Choose one enum (keep legacy 0/1/2/3), write 2/3 from admin, gate only on `member_master.kycstatus=true`, delete conflicting proc, remove `.catch(()=>{})` |
| C5 | **Package price from client.** Any package can be bought at any price; `kid` is set to the requested package. The transaction password check has regressed. | `cluster-package.js:13,216,227,248-254` | Look up price from `kit_master` server-side; restore `checkTransactionPassword`; `SELECT … FOR UPDATE` on the wallet row |
| C6 | **Blocked members can log in.** If the login proc returns no row, a fallback query ignores `member_master.status` and also accepts the stored ciphertext as a password. | `src/lib/member/DAL_RegistrationOrLogin.js:34-80` | Delete the fallback (or add `mm.status = true` and drop `plainPw`) |
| C7 | **Listing limits bypassable** via the legacy merchant add-product and bulk-upload routes, which also take `CompanyID` from the client. | `src/modules/merchant/add-product.js:84`, `src/modules/merchant/bulk-upload.js:181` | Apply the same subscription/limit check and `requireType('merchant')` + company from token, or unmount |
| C8 | **Another member's KYC/bank data can be overwritten.** | `/api/InsertKYC`, `/api/KycPhoto` (not in `0-member-scope.js` PINNED) | Add to PINNED with `requireType('member')` |

### High

| # | Issue | Where | Fix |
|---|---|---|---|
| H1 | Admin approval queues have no working UI: the backoffice is mocked, and the new endpoints are uncalled. Partner top-ups/subscriptions and member KYC stay pending forever; new member deposits are invisible. | `commerza-admin-backoffice/src/services/adminApi.ts:602-635` | Wire to `/api/admin/{member-kyc,topups,subscriptions,shops,packages}` |
| H2 | Member routes lack a role check, so customer/merchant tokens act as the member with the same `plid` | `src/routes/index.js`, `0-member-scope.js` | `router.use('/member', auth, requireType('member'))` and the same for unpinned member `/api/*` |
| H3 | KYC documents and other uploads are public | `src/app.js:59` | Serve KYC via an authenticated, owner/admin-checked route |
| H4 | Top-up approval is not idempotent (double credit, approve-after-reject, unchecked amount) | `adminApi.js:1423-1502` | `UPDATE … WHERE status='Pending' RETURNING` inside tx; validate amount; record approver/time |
| H5 | Duplicate UTR accepted; UTR optional for members | `topup-wallet.js:249-252` | Required + unique index (excluding rejected) |
| H6 | OTP brute-force/guessing (no attempt counter, non-consuming verify, `Math.random`, in-memory store, `devOtp` exposed) | `partnerApi.js:288-511` | DB-stored hashed OTP, `crypto.randomInt`, 5-attempt lockout, resend cooldown, never return OTP |
| H7 | `/api/partner/register` creates partner accounts without Steps 2/5 and can inherit a member's package by email/phone match | `partnerApi.js:60-80,151,271` | Remove or gate; re-check `isverified` in `guard` |
| H8 | Unauthenticated PII directory | `POST /api/partner/search-affiliates`, `/lookup-affiliate` (`partnerApi.js:380,406`), `/api/LookupTransferMember` | Require auth, rate-limit, mask mobile/email |
| H9 | Plaintext passwords in responses (`SignUpNow`, 2FA `SignIn`) and reversible password storage | `visitor-signup.js:222`, `src/utils/crypto.js` | Never return passwords; move to bcrypt/argon2 with migrate-on-login |
| H10 | Product DELETE always 500s, so partners cannot free slots | `partnerApi.js:2140` | Remove the `b.unit`/`b.size` lines |
| H11 | Member referral links fail (loginid vs username) | `Account.tsx:72`, `usp_scalerdata` mode 3 | Match sponsor on username OR loginid, case-insensitive |
| H12 | Direct-ID commission: an invalid ID silently drops commission; no active check; payer can self-credit when buying for downline; "Downline" mode always fails | `fix_referral_bonus_procs.sql:59-73`, `Money.tsx:718,790` | Reject an invalid/inactive/self/payer Direct ID before debit; fix downline payload |
| H13 | Signup JS fallback creates broken members (no sponsor, no performance row, txn pwd `1234`) | `DAL_RegistrationOrLogin.js:150-245` | Remove; surface the proc error |

### Medium

- **M1** Two `usp_allsubscriptionmaster` overloads, and success-string mismatch with UI (`Money.tsx:46`). Drop one and align the response. ❓ Confirm on the live DB.
- **M2** Commission can be paid twice on retry: add an idempotency key per purchase.
- **M3** Package debit writes no ledger row; no upgrade/duplicate rules (legacy settings dropped).
- **M4** `businessType` free text, not tied to package type; one member can activate repeatedly. Use an enum, add a `portal_master.member_regno` UNIQUE column.
- **M5** Race conditions from check-then-insert: product count, partner withdrawals (`partnerApi.js:3467`), purchases. `MAX+1` ids (`partnerApi.js:623-624`, `money_statements.processid`). Use locks/sequences.
- **M6** Two partner-subscription stores (`Usp_ManageSubscriptionMaster` vs `commerza_partner_subscriptions`).
- **M7** KYC review is all-or-nothing with no history; legacy `USP_APPROVEANDREJECTKYC` per-document approval, remark-on-reject, `TBL_KYCHISTORY` and notifications were dropped.
- **M8** Legacy admin menu rights checked only in the browser (`/admin/Fund_Management/ApproveReject` etc.).
- **M9** One JWT secret for all realms; 7-day member/legacy tokens with no revocation; `?token=` accepted; legacy merchant tokens (no `sid`) bypass partner revocation.
- **M10** `cors()` open; `trust proxy: true` defeats rate limits. Restrict origins and set trust proxy to the real hop count.
- **M11** Withdrawal takes bank account from request, not the KYC-approved account (`withdrawal.js:123`).
- **M12** Top-up request is silently not saved when SMS/email action 5 is enabled (`topup-wallet.js:248`); `tbl_deposit_request` defaults to `Approved` (`fix_topup_wallet_procs.sql:16,25`).
- **M13** IDORs: `/api/SetPreferredSide`, `/api/QRRequestReport`, `/api/APurchaseGettreeview`, `/api/APurchaseGetUserdetails`; tree endpoints not limited to the caller's downline.
- **M14** No login rate limit for member `SignIn`/`GenerateOTP`; usernames case-sensitive.

### Low

- Timing-unsafe OTP compare; JWT `memberRegno` is 0 after partner login (`partnerApi.js:857`).
- ProductsPage shows no used/max; `canAddProducts={true}` hard-coded in `App.tsx:181`.
- Bank Name optional in UI but required on server (`kyc-check.js:282`).
- Member logout is local only; no "signed in as X" handling when both sessions are open.
- Legacy repo contains a Firebase admin SDK key (`C:\Users\MY ASUS\cluster\ClusterOfferAPI\ClusterOfferAPI\clusteroffer-74cf9-firebase-adminsdk-*.json`). Rotate it if that repo was ever shared.

## 3. Legacy rules not carried over

| Legacy rule | Status in new stack |
|---|---|
| Duplicate UTR / reference (`ReferenceUsed` in `USP_FUND_REQUEST`) | Dropped |
| `IsMultiplePackagePurchare`, `isheigherpackge`, `PackageMultipleOf` | Dropped |
| Service tax / handling charge on package | Dropped |
| Wallet row lock on purchase, `tbl_fund_history` debit line | Dropped |
| Placement check (`ParentNotAvailable`) | Dropped |
| Commission via payout job queue (not instant) | Changed to instant |
| Approver + `ApprovedOnDate` on fund approval | Dropped for member deposits |
| Per-document KYC approval, remark on reject, `TBL_KYCHISTORY`, `Bank_Accounts.ISADMINAPPROVE`, email/SMS | Dropped (old route still ported but bypassed) |
| Profile completion = `ISPROFILESTATUS` (mobile/email verified) | Replaced by 8-field % |
| Case-insensitive username/sponsor (SQL Server collation, inferred) | Lost in PostgreSQL |
| Per-package product limits | **New** (legacy had none) |
| Partner activation via Email OTP | **New** (no legacy equivalent found) |

## 4. Needs verification on live systems

1. Which `usp_allsubscriptionmaster` overload the live DB resolves (`\df usp_allsubscriptionmaster`).
2. `kit_master` ids on live: do kids 1–8 really map to Seller/Professional/Service tiers?
3. Agreed product-limit numbers per tier, and whether rejected/inactive listings count.
4. Whether the live portals (member./partner./adminbackend./manage-store-backoffice.clusteroffer.com) serve these React builds + Node API, or still the legacy C# apps. If C#, these findings apply to the next deployment, not to production today.
5. Whether `usp_membermaster` ever fails on live (which would trigger the broken signup fallback, H13).
6. Whether `ENCRYPTION_KEY` and `NODE_ENV=production` are set on the deployed API.

## 5. Suggested fix order

1. **Same day:** C1, C2, C3, C6 (remove/lock the endpoints; small code changes).
2. **Next:** C4 + H1 together (one KYC enum, then wire the admin UIs to the real endpoints so approvals actually happen), C5, C7, C8, H2.
3. **Then:** H3–H13.
4. **After that:** Medium items, then restore the dropped legacy rules the business still wants.
