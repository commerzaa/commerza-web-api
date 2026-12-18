const fs = require('fs');
const path = require('path');

// Small self-contained PDF writer. The illustrations are vector cartoons drawn below.
const W = 595, H = 842;
const pages = [];
const esc = s => String(s).replace(/[’‘]/g,"'").replace(/[“”]/g,'"').replace(/[–—]/g,'-').replace(/₹/g,'INR ').replace(/→/g,'->').replace(/•/g,'*').replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');
const rgb = h => [parseInt(h.slice(1,3),16)/255,parseInt(h.slice(3,5),16)/255,parseInt(h.slice(5,7),16)/255].map(n=>n.toFixed(3)).join(' ');
function page(title, subtitle='') {
  const c=[];
  c.push('0.965 0.976 0.992 rg 0 0 595 842 re f');
  c.push(`${rgb('#082B62')} rg 0 792 595 50 re f`);
  c.push(textCmd(title, 28, 811, 18, '#FFFFFF', true));
  if(subtitle)c.push(textCmd(subtitle,28,777,9,'#D8E7FF'));
  c.push(`${rgb('#D5E0EF')} RG 28 34 m 567 34 l S`);
  c.push(textCmd('COMMERZAA  |  CODE BASED PROCESS GUIDE  |  INTERNAL WORKFLOW EXPLAINER',28,19,7,'#55708E'));
  pages.push(c); return c;
}
function textCmd(s,x,y,size=10,color='#20324A',bold=false){return `BT /${bold?'F2':'F1'} ${size} Tf ${rgb(color)} rg 1 0 0 1 ${x} ${y} Tm (${esc(s)}) Tj ET`;}
function lines(c, arr, x,y,{size=10,leading=14,color='#20324A',bold=false}={}) { for(const s of arr){c.push(textCmd(s,x,y,size,color,bold)); y-=leading;} return y; }
function wrap(s,n=84){const out=[]; for(const para of String(s).split('\n')){let line=''; for(const w of para.split(/\s+/)){if((line+' '+w).trim().length>n){out.push(line);line=w;}else line=(line+' '+w).trim();}out.push(line);}return out;}
function para(c,s,x,y,w=80,{size=9.5,leading=13,color='#20324A',bold=false}={}){const n=Math.max(20,Math.floor(w/(size*.52))); return lines(c,wrap(s,n),x,y,{size,leading,color,bold});}
function box(c,x,y,w,h,title,body,accent='#1675D1'){c.push(`${rgb('#FFFFFF')} rg ${rgb('#D5E0EF')} RG 1 w ${x} ${y-h} ${w} ${h} re B`);c.push(`${rgb(accent)} rg ${x} ${y-5} 5 ${-h+10} re f`);c.push(textCmd(title,x+14,y-22,11,accent,true));let yy=y-42; for(const p of body){yy=para(c,p,x+14,yy,w-28,{size:9,leading:12});yy-=5;}}
function arrow(c,x1,y1,x2,y2,color='#7290B5'){c.push(`${rgb(color)} RG 2 w ${x1} ${y1} m ${x2} ${y2} l S`);const a=Math.atan2(y2-y1,x2-x1),len=7; const x3=x2-len*Math.cos(a-.5),y3=y2-len*Math.sin(a-.5),x4=x2-len*Math.cos(a+.5),y4=y2-len*Math.sin(a+.5);c.push(`${rgb(color)} rg ${x2} ${y2} m ${x3} ${y3} l ${x4} ${y4} l h f`);}
function bubble(c,x,y,label,sub,fill='#E6F3FF',stroke='#1675D1'){c.push(`${rgb(fill)} rg ${rgb(stroke)} RG 1.5 w ${x-49} ${y-27} 98 54 re B`);c.push(textCmd(label,x-40,y+4,9,stroke,true));if(sub)c.push(textCmd(sub,x-40,y-11,7,'#38526D'));}
function cartoon(c,x,y,type='person',scale=1){
  const r=12*scale; c.push(`${rgb('#FFD9AE')} rg ${rgb('#253957')} RG 1 w ${x-r} ${y-r} ${2*r} ${2*r} re B`);
  c.push(`${rgb('#FFFFFF')} rg ${rgb('#253957')} RG 1 w ${x-18*scale} ${y-48*scale} 36*scale 28*scale re B`);
  // redraw body with numeric dimensions (PDF does not evaluate expressions)
  c.pop(); c.push(`${rgb('#FFD9AE')} rg ${rgb('#253957')} RG 1 w ${x-r} ${y-r} ${2*r} ${2*r} re B`);
  const bw=32*scale,bh=28*scale;c.push(`${rgb(type==='rider'?'#F6B800':type==='shop'?'#7ACB9A':'#75B8F4')} rg ${rgb('#253957')} RG 1 w ${x-bw/2} ${y-r-bh} ${bw} ${bh} re B`);
  c.push(`${rgb('#253957')} RG 2 w ${x-9*scale} ${y-8*scale} m ${x-3*scale} ${y-8*scale} l S ${x+3*scale} ${y-8*scale} m ${x+9*scale} ${y-8*scale} l S`);
  const label=type==='rider'?'RIDER':type==='shop'?'SHOP':'MEMBER';c.push(textCmd(label,x-24*scale,y-r-bh-12*scale,6*scale,'#38526D',true));
}
function section(c,title,body,x=34,y=742,w=526){c.push(textCmd(title,x,y,12,'#082B62',true));return para(c,body,x,y-18,w,{size:9.3,leading:12.6})-9;}

// Cover
{
 let c=page('Commerzaa: registrations, wallets and orders','A plain language guide to what the projects currently do');
 c.push(textCmd('One customer journey, from joining to the doorstep',36,735,21,'#082B62',true));
 cartoon(c,100,657,'person',1.2); cartoon(c,297,657,'shop',1.2); cartoon(c,495,657,'rider',1.2);
 bubble(c,100,574,'MEMBER','joins + signs in');bubble(c,297,574,'PARTNER','shop accepts order');bubble(c,495,574,'RIDER','picks and delivers');
 arrow(c,151,657,239,657);arrow(c,350,657,438,657);
 box(c,35,516,525,112,'How to read this guide',[
  'It follows the live backend and the mobile / partner clients. A few similarly named websites are prototypes, so those differences are called out.',
  '“Customer” is the shopping identity. In the current customer app registration path, that same signup creates a Member record and links a shopping profile.'
 ],'#1675D1');
 let y=378; y=section(c,'The short version','Member registers -> member signs into the customer app -> browses and checks out -> the order appears in the shop partner panel -> shop accepts and chooses local rider, Shiprocket or customer pickup -> status and messages update as the order moves.',36,y,520);
 box(c,35,y-15,255,115,'Systems in the journey',['Customer Flutter app: backend catalog, auth and checkout APIs.','Backend: Node / Express API; affiliate and shopping databases.'],'#1675D1');
 box(c,305,y-15,255,115,'Other project folders',['Partner portal: shop operations and packages. Delivery app: rider workflow. Admin panels: review / configuration.','The public site uses backend live orders; CP returns are described on page 10.'],'#E18A00');
}
// Signup & login
{
 let c=page('1. Member registration and customer access','There are two different member registration surfaces in the folders');
 let y=738;
 y=section(c,'A. Customer app: “Create Member Account”', 'The Flutter app sends FullName, MobileNo, EmailId, Password, SponsorId, Side and location to POST /api/CustomerSignUp. The backend calls the legacy member registration routine, marks the member as a customer, places the member in the generation tree (background), links or creates the shopping customer row, records a login session and returns access + refresh tokens.',36,y);
 box(c,35,y-8,525,112,'What gets created / linked',['Affiliate database: member_master registration with sponsor/side and location. Shopping database: tbl_customerlogin profile linked by member_regno. Session: customer login history plus refresh-token record.','A new signup therefore has member identity and customer shopping identity together.'], '#1675D1');
 y-=145;
 y=section(c,'B. Member portal website signup', 'The Partner website folder contains a member signup form that checks sponsor placement, username availability, location, and email OTP; successful submission uses the legacy /member/visitor_signup/SignUpNow route. Referral links can prefill sponsor and side. This is a separate older member-portal path, not the same screen/API as the Flutter customer app.',36,y);
 y=section(c,'Sign in and restore session','Flutter app UI currently uses Member ID / username / mobile / email plus password (POST /api/CustomerSignIn); successful login marks the member as a customer and links the shopping profile. The backend also exposes CustomerSendOTP / OTP sign-in endpoints, but the app screen/service shown in this code uses password sign-in/sign-up. Do not assume OTP is the app’s current login just because that API exists.',36,y);
 box(c,35,y-5,525,112,'After sign-in',['The app stores tokens securely, fetches the profile and can restore a session. Access token is short lived; refresh token rotates on renewal. Logout ends the session; logout-all ends every device session.','Saved addresses belong to the authenticated customer/member, not an ID supplied by the screen.'], '#22936B');
}
// Member signup scenarios
{
 let c=page('2. Registration scenarios and checkpoints','What can stop registration, and what happens next');
 let y=742; const items=[
 ['Sponsor / referral supplied','Member signup can validate sponsor and selected left/right placement. If the sponsor code is invalid, the form flow cannot establish that placement. The Flutter app’s customer signup passes SponsorId and Side to the legacy registration function.'],
 ['No sponsor','The website form allows its configured default / blank sponsor behavior. The exact placement fallback is determined by legacy registration logic and environment settings.'],
 ['Duplicate / missing details','Mobile/name/password are checked in the customer app and server. Existing member/customer constraints may reject the registration; a failed member create does not return a signed-in session.'],
 ['Member already exists','Use sign-in. CustomerSignIn verifies member credentials, marks is_customer and links the shopping profile if needed.'],
 ['Network or database linking failure','Signup can fail after member creation if shopping linkage fails; support may need to reconcile the member and customer rows. The code’s response explicitly reports failure to link.'],
 ['The first account has no shop','That is normal. Partner access is an additional business account/activation step; member login stays separate.']
 ];
 for(const [t,b] of items){y=section(c,t,b,40,y,515);}
 box(c,35,174,525,95,'Plain language identity map',['Member = person/account in the affiliate database. Customer = shopping profile used for addresses and orders. The app registration links both. Partner = shop portal login and shop record (PMID), linked to a member only on the member-to-partner route.'],'#E18A00');
}
// Member to partner
{
 let c=page('3. Member becomes a shop partner','Activation, business package and shop readiness are related but separate steps');
 const steps=[['1','Already a member','Member enters affiliate ID in partner signup. The backend refuses this path if no existing member is found.'],['2','Verify email','Send activation OTP, verify OTP, choose a business type, set a separate partner password. Current implementation uses default OTP 1234 when configured/fallback.'],['3','Create shop access','Backend creates/links portal_master + portal_login (PMID/PLID) to member; response gives partner session. One shop per member for this route.'],['4','Buy business package','Member Portal -> Business Packages. Choose seller / Prime Seller / Town Franchise package; pay with member E-Wallet or mark cash paid to admin.'],['5','Admin review','Purchase is a request. Pending purchase does not mean live shop features. Admin approves/rejects; rejection/cancellation of wallet purchase refunds member E-Wallet.'],['6','Operate shop','Approved active package/subscription unlocks product, order and delivery tools (package/type dependent). Partner login uses Affiliate ID and its own partner password.']];
 let y=738;for(const [n,t,b] of steps){c.push(`${rgb('#1675D1')} rg 42 ${y-2} 24 24 re f`);c.push(textCmd(n,50,y+5,10,'#FFFFFF',true));y=section(c,t,b,80,y,475)-5;}
 box(c,35,130,525,78,'Important distinction',['Direct /api/partner/register is another path for a brand-new shop account. It creates a shop that is pending admin verification and initially cannot add products. The member activation flow is the one that explicitly requires an existing member and its ID.'], '#E18A00');
}
// wallets overview
{
 let c=page('4. Wallets: same word, different balances','Do not treat every “wallet” as one pot of money');
 box(c,35,740,255,156,'Member E-Wallet / available_fund',['Affiliate member balance. Used by the Member Portal’s business-package purchase (and other member features). Legacy TopupRequest submits a deposit for admin verification. TopupWalletAddFund is an instant balance increment endpoint; it does not show an external gateway confirmation in this route.'],'#1675D1');
 box(c,305,740,255,156,'Partner Top-Up Wallet',['Shop wallet ledger in shopping database. Credited via member-portal top-up request/admin flow; can be transferred partner-to-partner. Partner self top-up route currently returns 403 (member portal only). Not the same as member E-Wallet.'],'#E18A00');
 box(c,35,558,255,156,'Partner Income Wallet',['Separate partner wallet ledger category for income/earnings. The partner wallet endpoint returns topupBalance and incomeBalance. Keep payout/withdrawal and partner-to-partner transfer rules separate.'],'#22936B');
 box(c,305,558,255,156,'Customer shopping / cashback wallet',['tbl_customerwallet balance on customer/member shopping profile. Shopping-app account shows this balance; approved referral bill cashback credits it. It is not the member E-Wallet used to buy a partner package.'],'#9A62C7');
 let y=366;y=section(c,'Legacy member money labels','The older member API also exposes E-Wallet statement, Deposit History, Transfer History, Shopping Wallet statement, Shipping Wallet statement, and multiple income / commission / growth / voucher / coin wallets. These are distinct legacy ledgers and eligibility rules. This guide names only the flows visible in the requested registration, top-up and shopping journeys; check the specific wallet endpoint before describing any balance as spendable cash.',36,y);
 box(c,35,y-3,525,94,'Simple test before a top-up',['Ask: Which account owns this balance (member, partner shop, customer, rider)? Which wallet ledger? Which endpoint credits it? Does the code create a pending request or immediately change a balance? Never infer that one wallet tops up another.'],'#D44A4A');
}
// topup flow
{
 let c=page('5. Top-up flows and their outcomes','Pending request and instant credit are different scenarios');
 let y=740;
 y=section(c,'Member deposit request: /api/TopupRequest','Signed-in member submits amount, payment mode, payment reference/bank fields and optional proof image. API checks required fields and inserts tbl_deposit_request with status Pending and IsVerifiedByAdmin = 0. This is a request, not an immediate E-Wallet credit. Admin verification / approval is the step that should result in available funds.',36,y);
 y=section(c,'Member wallet balance: /api/TopupWalletBalance','Reads member_performance.available_fund. Deposit history and E-Wallet statement read legacy stored procedures. Read the ledger/history to confirm the completed credit rather than trusting the request receipt.',36,y);
 y=section(c,'Instant legacy add: /api/TopupWalletAddFund','This endpoint directly increments available_fund and credited_fund after checking member ID and positive amount. The route itself does not show gateway payment verification. Treat this as an internal/admin-controlled or test-style operation unless the caller and surrounding controls prove otherwise.',36,y);
 y=section(c,'Partner shop top-up','Partner panel lists top-up and income balances / requests. POST /api/partner/wallet/topup is explicitly blocked with 403 and says requests must be submitted from Member Portal. Partner-to-partner transfer debits sender Top-Up Wallet and credits recipient Top-Up Wallet transactionally; insufficient balance, self-transfer, inactive/missing recipient are rejected.',36,y);
 y=section(c,'Customer wallet','Shopping wallet is credited through customer-related flows such as approved bill cashback. No general customer cash top-up flow was established in the reviewed path. Do not use member or partner top-up API to explain customer wallet funding.',36,y);
 box(c,35,124,525,78,'Top-up cases',['Bad amount / missing payment method -> rejected. Proof/reference supplied -> pending until checked. Admin rejects -> no funds credited. Duplicate payment / delayed gateway -> verify transaction reference and ledger before retrying. The code path must be idempotent before assuming retries are safe.'],'#D44A4A');
}
// browse & checkout
{
 let c=page('6. App login, browse and place an order','The main shopping flow for a member/customer');
 cartoon(c,75,671,'person',.9);bubble(c,180,671,'APP','catalog + cart');bubble(c,320,671,'API','quote + save');cartoon(c,500,671,'shop',.9);arrow(c,125,671,131,671);arrow(c,230,671,270,671);arrow(c,370,671,450,671);
 let y=598;
 y=section(c,'1. Session and profile','Customer app authenticates as a member/customer and restores tokens. Address book and customer identity are tied to the logged-in profile. Customer app API can read catalog, categories and products; cart validates current item IDs/availability before checkout.',36,y);
 y=section(c,'2. Cart and delivery quote','At checkout the app asks /api/storefront/delivery-quote with item/store IDs, pincode, city/state, delivery method and quantities. Quote logic computes per-store options and can report unavailable items or delivery choices.',36,y);
 y=section(c,'3. Place order','App posts /api/storefront/orders with customer/address, items, per-item partner, deliveryMethod, paymentMethod, subtotal/shipping/total. The backend saves orders against shops (multi-store carts can produce separate shop orders) and returns order summaries. Order status/tracking can be refreshed by order number.',36,y);
 y=section(c,'4. Payment scenarios','Payment method is carried into the order. The current storefront account code describes payment as pending until the shop confirms the money; COD is recorded as COD pending. Do not assume order creation alone means online payment succeeded. Shiprocket payload uses Prepaid only when payment_status=paid, otherwise COD.',36,y);
 box(c,35,160,525,98,'Order lifecycle starts here',['New customer order is normally pending for shop action. The order’s pmid owns it. Partner panel lists pending orders and the shop makes the fulfillment decision. A member can view order history/details and delivery status through the customer APIs.'],'#1675D1');
}
// approve branch
{
 let c=page('7. Shop accepts: choose the fulfillment route','Partner approval is the branch point');
 bubble(c,297,718,'NEW ORDER','pending at shop','#E6F3FF');arrow(c,297,686,297,647);
 bubble(c,105,610,'LOCAL','store / nearby rider','#E9F8EF','#22936B');bubble(c,297,610,'SHIPROCKET','courier booking','#FFF4DC','#D78A00');bubble(c,490,610,'PICKUP','customer collects','#F3EAFE','#8754B5');arrow(c,278,651,128,639);arrow(c,297,651,297,639);arrow(c,316,651,470,639);
 let y=553;
 y=section(c,'Partner approval route','POST /api/partner/orders/:id/approve accepts deliveryMethod local, shiprocket, or pickup. Shop must have the required approved subscription. Invalid method, unknown shop order, already cancelled or delivered orders are rejected. Partner may assign an active shop rider; if none is selected, local dispatch tries riders.',36,y);
 box(c,35,y-5,255,139,'Local delivery',['Shop marks order accepted. Backend notifies the partner’s active, available riders first. If there are none, it searches nearby network / franchise riders with location, using fallback radius. Rider claims the order atomically; first successful claim wins.'],'#22936B');
 box(c,305,y-5,255,139,'Shiprocket',['Shop chooses Shiprocket. Booking may happen during approval if requested and credentials exist, or later via /api/partner/orders/:id/shiprocket. Backend creates courier order, attempts AWB assignment, stores shipment/tracking and marks order shipped.'],'#D78A00');
 box(c,35,y-162,525,94,'Customer pickup',['No rider or courier. Order is ready for collection at shop; the code sends a status update. This branch does not use the rider OTP loop. Shop must communicate pickup readiness and close out pickup correctly in the partner workflow.'],'#8754B5');
}
// local delivery lifecycle
{
 let c=page('8. Local delivery: order to delivery partner','The shop rider or nearby rider works through assigned stages');
 const xs=[68,178,294,410,522], labels=[['ALERT','rider online'],['ACCEPT','one rider wins'],['PICKUP','store OTP'],['ON ROAD','customer OTP'],['DONE','COD / proof']];
 for(let i=0;i<xs.length;i++){bubble(c,xs[i],690,labels[i][0],labels[i][1],i===4?'#E9F8EF':'#E6F3FF',i===4?'#22936B':'#1675D1');if(i<xs.length-1)arrow(c,xs[i]+49,690,xs[i+1]-50,690);}
 let y=622;
 y=section(c,'A. Rider must be active and online','Delivery partner staff account has delivery_boy role, active status and availability. Current location helps nearby selection. Incoming orders appear in delivery app; partner-specific riders get first notification. Nearby network fallback needs shop and rider coordinates.',36,y);
 y=section(c,'B. Accept / claim','POST /api/delivery/orders/:id/accept performs an atomic order update. Only one rider can claim an unassigned local order. A late second rider sees ORDER_ALREADY_ASSIGNED / unavailable. Customer receives rider-assigned notification.',36,y);
 y=section(c,'C. Shop pickup','Rider goes to shop, confirms pickup with store pickup OTP, then order becomes out_for_delivery and customer receives delivery OTP. In this backend path pickup OTP is derived from the order ID (last four digits); the app README’s demo code is not the production rule.',36,y);
 y=section(c,'D. Doorstep delivery','Rider verifies customer delivery OTP. Completing delivery requires verified OTP, records COD collected when applicable, and stores completion/proof details. A status update alone cannot set delivered before OTP verification.',36,y);
 box(c,35,182,525,94,'Cash on Delivery (COD)',['Rider collects due cash at the door and confirms COD collection. Cash remains a settlement liability: rider later records a hub cash deposit; delivery app includes cash-management screens. A prepaid order should not be collected again.'],'#E18A00');
}
// Shiprocket & exceptions
{
 let c=page('9. Shiprocket, cancellations and exception paths','Different logistics, different proof and tracking');
 let y=740;
 y=section(c,'Shiprocket route','Partner triggers booking. Backend checks configured credentials, sends customer/address/items/amount/payment mode/package dimensions and pickup location, attempts AWB allocation, saves response/shipment, and sets fulfillment status to shipped. Tracking URL uses AWB when returned. If credentials are missing, booking returns an error; if AWB assignment alone fails, order/shipment can still be recorded without AWB. A Shiprocket webhook endpoint receives carrier updates.',36,y);
 y=section(c,'Local rider not found / offline','Shop can accept the order with no rider selected; local dispatch notifies active partner riders. If none, nearby network search is attempted only when coordinates are available. No rider means it remains unassigned; ops/shop should resolve by making rider available, assigning a shop rider, or selecting another fulfillment method.',36,y);
 y=section(c,'Decline / cancel / no delivery','Delivery API supports cancellation/status changes. Shop cannot approve cancelled/delivered order. A delivery issue can be recorded. The reviewed status route does not show a full customer refund policy; payment reversal must be handled by its payment/refund flow and confirmed separately.',36,y);
 y=section(c,'OTP or customer unavailable','Wrong pickup or delivery OTP fails verification. Delivery cannot be completed until customer OTP is verified. If customer is unavailable, rider should use issue/support path and not mark complete; retry/reschedule/refund policies depend on operations/payment rules beyond the visible endpoint.',36,y);
 y=section(c,'COD / prepaid mismatch','Rider app maps payment status to prepaid versus COD. Check order payment_status before collecting money. COD collection and later deposit reconciliation are separate from partner income wallet and customer cashback wallet.',36,y);
 box(c,35,144,525,75,'Multi-store carts',['Backend groups products by shop (pmid). Expect separate shop orders, possibly separate fulfillment choices, courier bookings, rider assignments and delivery statuses for one customer checkout.'],'#1675D1');
}
// CP hold and split
{
 let c=page('10. Share-link CP: reserve, wait, distribute','The shop funds the full product CP amount; delivery starts the return clock');
 cartoon(c,105,695,'person',1.0); cartoon(c,297,695,'shop',1.0); cartoon(c,490,695,'rider',1.0);
 arrow(c,152,695,248,695); arrow(c,345,695,441,695);
 let y=620;
 y=section(c,'1. Acceptance checks the full CP cost','Only orders with an existing valid member or partner share link enter this CP split. Before the shop accepts, the API totals each item’s seller-funded CP amount (1 CP = INR 1) and reserves it from the Seller CP Wallet. If the available amount is short, acceptance is blocked and the partner portal opens C Point Request with the shortfall filled in. Admin approval adds CP; the partner returns to Orders and accepts again. A share-link order requires a signed-in customer account so the buyer can receive their share.',36,y);
 const boxes=[{x:35,t:'BUYER 50%',s:'Customer Wallet*',c:'#1675D1'},{x:142,t:'DIRECT 20%',s:'Referrer Income',c:'#22936B'},{x:249,t:'GEN 20%',s:'10 x 2% gross',c:'#8754B5'},{x:356,t:'ADMIN 10%',s:'Base admin pool',c:'#D78A00'},{x:463,t:'UNUSED GEN',s:'Adds to admin',c:'#D44A4A'}];
 for(let i=0;i<boxes.length;i++){const b=boxes[i];c.push(`${rgb('#FFFFFF')} rg ${rgb('#D5E0EF')} RG 1 w ${b.x} 430 97 63 re B`);c.push(textCmd(b.t,b.x+6,472,7.4,b.c,true));c.push(textCmd(b.s,b.x+6,451,6.4,'#38526D'));if(i<boxes.length-1)arrow(c,b.x+98,461,b.x+105,461);}
 y=410;
 y=section(c,'2. Delivery starts the replacement window','Local delivery, customer pickup, and Shiprocket status updates all reach the same backend settlement hook. CP stays reserved through the longest Replacement Days value among the CP items in that order, so an order-level return request cannot race with an earlier item payout. The customer app and website show the window and offer Request Return while it is open. Partner approves or rejects the request in Orders.',36,y);
 box(c,35,315,255,115,'3. No return: credit the split',['After the window expires, if the order is delivered and paid, the worker credits the buyer share and member shares once. A member buyer receives the 50% share in their Commission/Income Wallet; a non-member customer receives it in the Customer Wallet. The share-link member receives the direct 20%; up to ten sponsor-upline members receive 2% gross each.'],'#22936B');
 box(c,305,315,255,115,'4. Returns, cancellation, payment',['Approved return or cancellation before payout releases held CP to the Seller CP Wallet. A rejected return leaves CP on hold until the window ends. Payment must be paid / COD collected before payout; partners can mark online payment received after Shiprocket delivery.'],'#D78A00');
 section(c,'Wallet math from the established cashback flow','The percentages are gross allocations. Existing rules apply a 5% admin charge, then 5% TDS on the remainder for wallet income. For 100 CP the gross allocation is 50 / 20 / 20 / 10; a non-member buyer wallet receives 45.12, the direct member receives 18.05 net, and each funded generation level receives 1.80 net from its 2 CP gross. Any unfilled direct or generation amount joins the admin pool. The gross/net split is saved with the order CP distribution record.',36,179);
 box(c,35,91,525,56,'Important customer account rule',['A guest cannot receive a customer-wallet credit. The storefront asks the guest to sign in before placing a qualifying share-link order; legacy unlinked orders cannot be accepted into the CP flow.'],'#D44A4A');
}
// website and code boundaries
{
 let c=page('11. What the folders show (and do not show)','Keep prototype screens separate from backend-backed workflows');
 let y=740;
 y=section(c,'Customer mobile app','Flutter customer app calls backend for auth, profile, catalog, delivery quotes, orders and live status. The app UI’s login is password-based Member ID/mobile/email; API also has OTP endpoints, but this screen does not use them.',36,y);
 y=section(c,'Public React website','The current `commerzaa-website` checkout posts `/storefront/orders` to the backend and the account uses backend auth, addresses and live orders. The README appears stale where it calls checkout demo-only. Cart/wishlist and some fallback display state are localStorage based; payment selection does not itself prove a payment was collected, and backend order payment can remain pending until the shop confirms it.',36,y);
 y=section(c,'Website login and registration','Public site account screens call the customer signup/sign-in backend routes; member portal signup is a separate legacy member-registration journey with sponsor placement and email OTP. Customer app screen itself uses member credentials/password despite OTP endpoints existing in backend.',36,y);
 y=section(c,'Partner and admin websites','Partner portal talks to backend for member signup/activation, packages, shop orders, delivery and partner wallet. Admin backoffice handles package/order/account review functions. Legacy HTML website and older portal APIs may use different signup/login methods.',36,y);
 y=section(c,'Delivery app','Flutter rider app has HTTP repository routes to `/api/delivery/*`. Its README also documents mock/demo flows. Backend route behavior is the authority for production scenarios; do not use hard-coded demo OTPs from the README as real production OTPs.',36,y);
 box(c,35,205,525,98,'Operational checks that matter',['1) Confirm environment points both databases to the intended instance. 2) Confirm member is active and linked to customer profile. 3) Confirm approved shop package/subscription. 4) Confirm order pmid, payment status and delivery method. 5) Confirm a single rider assignment / AWB / delivered OTP event in the database and app.'],'#D44A4A');
}
// scenario table
{
 let c=page('12. Scenario checklist','A quick way to explain each outcome to a customer or operator');
 const rows=[
 ['Member signup','Valid inputs + sponsor rules','Member row + customer profile + session'],['Existing member','Password sign-in succeeds','Shopping profile linked/refreshed'],['Partner application','OTP + member + type','Partner shop login; package may still be pending'],['Package paid by wallet','Enough E-Wallet funds','Request waits for admin approval; approval unlocks eligible feature'],['Deposit request','Proof/reference submitted','Pending; balance only after verification'],['Local order','Shop accepts local','Rider alert; one rider wins; OTP delivery'],['Shiprocket order','Configured credentials','Shipment/AWB; webhook starts return window'],['Customer pickup','Shop chooses pickup','No rider or courier; collect at shop'],['Share CP shortfall','Seller CP balance too low','Acceptance blocked; admin-approved top-up is needed'],['CP paid','Delivered + paid; no return','50/20/20/10 distribution after Replacement Days'],['CP return request','Customer requests in window','Partner decision; approved return releases reserved CP'],['COD / online payment','Payment not yet recorded','Partner confirms funds before payout'],['Reject / cancel','Shop / customer return approved','Held CP released to Seller CP Wallet']
 ];
 let y=744;c.push(`${rgb('#082B62')} rg 34 ${y-16} 527 24 re f`);c.push(textCmd('CASE',43,y-8,8,'#FFFFFF',true));c.push(textCmd('WHAT MUST BE TRUE',185,y-8,8,'#FFFFFF',true));c.push(textCmd('EXPECTED RESULT',366,y-8,8,'#FFFFFF',true));y-=24;
 for(let i=0;i<rows.length;i++){const h=40;c.push(`${rgb(i%2?'#FFFFFF':'#EEF4FB')} rg 34 ${y-h} 527 ${h} re f`);c.push(textCmd(rows[i][0],43,y-16,7.7,'#082B62',true));para(c,rows[i][1],185,y-13,168,{size:7.4,leading:9.5});para(c,rows[i][2],366,y-13,185,{size:7.4,leading:9.5});y-=h;}
 box(c,35,172,525,89,'Code landmarks',['Backend: customer-auth.js, business-packages.js, partnerApi.js, storefrontApi.js, delivery-partner.js, deliveryDispatch.js, deliveryPricing.js, shiprocket.js, topup-wallet.js. Client code: Customer-App/lib, commerzaa-partners-website/src, commerza delivery app/lib.'],'#1675D1');
}

function streamFor(c){return c.join('\n')+'\n';}
function makePdf(){
 const objs=[]; const add=s=>(objs.push(s),objs.length);
 const font1=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
 const font2=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
 const pagesId=add(''); const pageIds=[];
 for(const c of pages){const content=streamFor(c);const contentId=add(`<< /Length ${Buffer.byteLength(content,'ascii')} >>\nstream\n${content}endstream`);const pid=add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font1} 0 R /F2 ${font2} 0 R >> >> /Contents ${contentId} 0 R >>`);pageIds.push(pid);}
 objs[pagesId-1]=`<< /Type /Pages /Kids [${pageIds.map(i=>`${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
 const rootId=add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);let out='%PDF-1.4\n%Commerzaa\n';const offsets=[0];
 for(let i=0;i<objs.length;i++){offsets.push(Buffer.byteLength(out,'ascii'));out+=`${i+1} 0 obj\n${objs[i]}\nendobj\n`;}
 const xref=Buffer.byteLength(out,'ascii');out+=`xref\n0 ${objs.length+1}\n0000000000 65535 f \n`;for(let i=1;i<offsets.length;i++)out+=`${String(offsets[i]).padStart(10,'0')} 00000 n \n`;
 out+=`trailer\n<< /Size ${objs.length+1} /Root ${rootId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;return Buffer.from(out,'ascii');
}
const output=path.resolve(__dirname,'..','Commerzaa_Full_Member_Wallet_Order_Delivery_Flow_Guide.pdf');
fs.writeFileSync(output,makePdf());console.log(`Created ${output} (${pages.length} pages)`);
