# Member QR bill cashback

## Customer flow

1. A member opens the member dashboard. `POST /api/member/referral-qr` returns a signed `CMZ-M-...` QR code.
2. The customer app scanner recognizes that payload and opens the bill cashback form.
3. `GET /api/storefront/referrals/:code/bill-form` validates the signature and returns the member's public basics and current offer (percentage or fixed amount).
4. A signed-in customer enters the bill date and amount and attaches a JPG, PNG, or PDF up to 8 MiB. The bill date defaults to the device's current date. The preview uses the selected offer: bill amount × percentage, or the same fixed amount for every bill.
5. `POST /api/storefront/member-bill-requests` validates the customer token, signed member code, date, amount and file signature, then stores a pending request in `dbo.commerza_member_bill_requests`.
6. The member portal lists only requests belonging to that member. The member can view the private document, approve, or reject with an optional note.
7. Approval locks the request and credits `dbo.tbl_customerwallet.availablebalance`, inserts an auditable `dbo.tbl_customerwallet_statements` credit, and marks the request approved in the same PostgreSQL transaction. Repeated decisions cannot credit it twice.
8. Customer `POST /api/CustomerCashback` returns approved/pending bill cashback plus the current wallet balance. The customer app Account screen and website `/account/wallet` display these totals. The app also refreshes its home header balance when the cashback summary loads and when the app resumes.

## Member commission

`GET /api/member/referral-settings` reads the current offer; `POST /api/member/referral-settings` saves `commissionType` (`percent` or `fixed`) and its value. Percentage mode is limited to 0–50% (default 5%). Fixed mode gives exactly the configured amount for each approved bill, regardless of bill total. The type and value are copied onto each request at submission, so changing the offer later does not change an existing request. Cashback is rounded to two decimal places.

## Database

`ensureCommerzaSchema()` creates `dbo.commerza_member_referral_settings` and `dbo.commerza_member_bill_requests`. The bill file is stored as PostgreSQL `BYTEA`; document endpoints require the owning customer or the referred member token and do not expose a public uploads URL.

## API routes

| Route | Access | Purpose |
|---|---|---|
| `POST /api/member/referral-qr` | Member | Generate signed QR data and current rate |
| `POST /api/member/referral-settings/read` | Member | Read rate for the portal form |
| `POST /api/member/referral-settings` | Member | Set percentage (0–50) or fixed cashback amount |
| `GET /api/storefront/referrals/:code/bill-form` | Public | Validate QR and return member basics/rate |
| `POST /api/storefront/member-bill-requests` | Customer | Submit date, amount and base64 document |
| `POST /api/member/referral-bill-requests/list` | Member | List this member's bill requests |
| `POST /api/member/referral-bill-requests/:id/decision` | Owning member | Approve/credit or reject |
| `GET /api/member/referral-bill-requests/:id/document` | Owning member | View bill document |
| `POST /api/CustomerCashback` | Customer | Read cashback totals and wallet balance |

The JSON upload accepts `fileName` and base64 `fileData`; the server checks PDF/JPEG/PNG magic bytes and enforces the 8 MiB decoded size cap.

## Local end-to-end test

1. Run the API against the local affiliate and shopping databases, the partner/member website, and the Flutter app. Restart the API so it loads the new routes and schema.
2. Sign in to the member portal, open Dashboard, choose **Percentage** and save `10`, or choose **Fixed amount** and save `50`. The QR appears beneath the offer controls.
3. Sign in to a customer account in the customer app, open the home QR scanner, and scan the QR shown on a second screen/device.
4. Confirm the member name/ID and offer appear. Keep today's prefilled bill date or choose an earlier date; enter `1000`. For 10%, the estimate is ₹100; for fixed ₹50, it stays ₹50. Attach a readable JPG/PNG photo or PDF and submit.
5. Open Member Portal → **Bill Cashback Requests**. Confirm the customer, bill date/amount, offer snapshot and cashback, and document preview. Approve the request.
6. Confirm its state is Approved, then open the customer app's Account/Profile cashback summary or the customer website's **My Wallet & Cashback**. The wallet balance and approved cashback should include the credited amount. Refresh; it must not be credited twice.
7. Repeat with a second bill and reject it. It should show Rejected and must not increase the wallet balance.
8. Negative checks: try an edited/invalid QR, empty/zero amount, future bill date, unsupported file, or file over 8 MiB; each should be rejected. Try approving a request as another member; the API should return not found/forbidden.

The default Android emulator API base is `http://10.0.2.2:3001/api`. For a physical phone, set `API_BASE_URL` to the development computer's reachable LAN address. The QR should be displayed on a different screen from the phone running the scanner.
