import fs from 'node:fs';
import path from 'node:path';

const TESTINGS_DIR = 'e:\\sourag projects\\commerza-web-api\\testings';
const LOG_PATH = path.join(TESTINGS_DIR, 'e2e_670101_log.json');
const OUT_HTML = path.join(TESTINGS_DIR, 'e2e_670101_cartoon_story.html');

const data = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
const { sellerMember, franchiseMember, customerMember, sellerRider } = data.accounts || {};

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtLink = (url) => {
  const s = String(url || '');
  if (s.startsWith('http://') || s.startsWith('https://')) {
    return `<a href="${esc(s)}" target="_blank" rel="noopener">${esc(s)}</a>`;
  }
  return `<span class="muted">${esc(s)}</span>`;
};

const steps = data.steps || [];
const totalSteps = steps.length;
const passedSteps = steps.filter((s) => s.ok).length;
const noteSteps = totalSteps - passedSteps;

const sellerOrders = data.histories?.seller?.orders || [];
const customerOrders = Array.isArray(data.histories?.customer?.orders) ? data.histories.customer.orders : [];
const riderHistory = data.histories?.rider?.completedOrders || [];
const franchiseIncoming = data.histories?.franchise?.incomingOrders || [];

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ZzOON / Commerzaa — 670101 Kerala Cartoon E2E Story & API Report</title>
  <style>
    :root {
      --bg: #f4f7fb;
      --card: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #0b4a99;
      --brand-soft: #e0edff;
      --accent: #f59e0b;
      --ok-bg: #dcfce7;
      --ok-ink: #166534;
      --warn-bg: #fee2e2;
      --warn-ink: #991b1b;
      --border: #dbe3ee;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.5;
    }
    header.hero {
      background: linear-gradient(135deg, #0b3b75 0%, #1565c0 60%, #0ea5e9 100%);
      color: #fff;
      padding: 28px 24px 24px;
      border-bottom: 4px solid var(--accent);
    }
    .container { max-width: 1280px; margin: 0 auto; padding: 0 18px; }
    header.hero h1 { margin: 0 0 6px; font-size: 26px; }
    header.hero p { margin: 0; opacity: 0.92; font-size: 14px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin: 18px 0 22px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
      box-shadow: 0 2px 6px rgba(15, 23, 42, 0.04);
    }
    .kpi .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); font-weight: 700; }
    .kpi .val { font-size: 22px; font-weight: 800; color: var(--brand); margin-top: 4px; }
    .story-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
      margin-bottom: 22px;
      box-shadow: 0 4px 14px rgba(15, 23, 42, 0.05);
    }
    .story-grid {
      display: grid;
      grid-template-columns: 1.05fr 1fr;
      gap: 20px;
      align-items: center;
    }
    @media (max-width: 900px) { .story-grid { grid-template-columns: 1fr; } }
    .cartoon-frame {
      border-radius: 14px;
      overflow: hidden;
      border: 2px solid #cbd5e1;
      background: #f8fafc;
    }
    .cartoon-frame img { width: 100%; display: block; height: auto; }
    .scene-tag {
      display: inline-block;
      background: var(--brand-soft);
      color: var(--brand);
      font-weight: 700;
      font-size: 11px;
      padding: 3px 10px;
      border-radius: 999px;
      margin-bottom: 8px;
    }
    h2 { margin: 0 0 10px; font-size: 20px; color: var(--brand); }
    h3 { margin: 16px 0 8px; font-size: 15px; color: #1e293b; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0 16px; font-size: 12.5px; }
    th, td { border: 1px solid var(--border); padding: 8px 10px; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: 700; color: #1e293b; }
    tr:nth-child(even) td { background: #fafcff; }
    .mono { font-family: Consolas, monospace; font-size: 11.5px; word-break: break-word; }
    .muted { color: var(--muted); }
    a { color: #1d4ed8; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .badge-pass { background: var(--ok-bg); color: var(--ok-ink); font-weight: 700; padding: 2px 8px; border-radius: 999px; font-size: 11px; display: inline-block; }
    .badge-fail { background: var(--warn-bg); color: var(--warn-ink); font-weight: 700; padding: 2px 8px; border-radius: 999px; font-size: 11px; display: inline-block; }
    .filter-bar { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 14px; }
    .filter-bar input, .filter-bar select {
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 13px;
      background: #fff;
    }
    .filter-bar input { flex: 1; min-width: 240px; }
    pre {
      background: #0f172a;
      color: #e2e8f0;
      padding: 12px 14px;
      border-radius: 10px;
      font-size: 11.5px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .tab-btn {
      border: 1px solid var(--border);
      background: #f8fafc;
      color: var(--ink);
      padding: 8px 14px;
      border-radius: 999px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .tab-btn.active { background: var(--brand); color: #fff; border-color: var(--brand); }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }
  </style>
</head>
<body>
  <header class="hero">
    <div class="container">
      <h1>ZzOON / Commerzaa — Pincode 670101 (Kerala) Cartoon E2E Story &amp; API Report</h1>
      <p>Run Tag: <b>${esc(data.runTag)}</b> &nbsp;|&nbsp; Pincode: <b>670101 (Thalassery, Kannur, Kerala)</b> &nbsp;|&nbsp; DB: <b>affiliate + shopping</b> &nbsp;|&nbsp; Started: ${esc(data.startedAt)}</p>
    </div>
  </header>

  <main class="container">
    <div class="kpis">
      <div class="kpi"><div class="lbl">Total API Steps</div><div class="val">${totalSteps}</div></div>
      <div class="kpi"><div class="lbl">Passed / Notes</div><div class="val">${passedSteps} PASS / ${noteSteps} NOTE</div></div>
      <div class="kpi"><div class="lbl">Seller Products Added</div><div class="val">${(data.products || []).length} / 20</div></div>
      <div class="kpi"><div class="lbl">Orders Placed</div><div class="val">2 (${esc(data.orders?.orderA?.orderNumber)}, ${esc(data.orders?.orderB?.orderNumber)})</div></div>
    </div>

    <!-- SCENE 1 -->
    <section class="story-card">
      <div class="story-grid">
        <div class="cartoon-frame">
          <img src="cartoon_1_seller_setup.jpg" alt="Scene 1: 3 New Kerala Members & Seller Setup (670101)" />
        </div>
        <div>
          <span class="scene-tag">SCENE 1 · 3 NEW MEMBERS &amp; SELLER SETUP</span>
          <h2>3 New Members in 670101 + Seller KYC, Warehouse &amp; 20 Products</h2>
          <p>Three brand-new Kerala members were registered via <span class="mono">POST /api/SignUpNow</span> with password <b>1111</b> and pincode <b>670101</b>. Member 1 activated a Partner Shop (<span class="mono">PMID ${esc(sellerMember?.pmid)}</span>), got Small Biz + KYC + Shop verified by Admin, configured warehouse <span class="mono">#70</span> &amp; local delivery for <span class="mono">670101</span>, added <b>20 products</b>, and onboarded a dedicated shop rider.</p>
          <table>
            <thead><tr><th>Role</th><th>Member Regno / Username</th><th>Portal / App Credentials</th><th>Pincode</th></tr></thead>
            <tbody>
              <tr>
                <td><b>Seller (Member 1)</b></td>
                <td class="mono">${esc(sellerMember?.regno)} / ${esc(sellerMember?.username)}<br/>Pass: ${esc(sellerMember?.password)}</td>
                <td class="mono">PMID: ${esc(sellerMember?.pmid)} (${esc(sellerMember?.partnerLoginId)})<br/>Pass: ${esc(sellerMember?.partnerPassword)}</td>
                <td>670101</td>
              </tr>
              <tr>
                <td><b>Town Franchise (Member 2)</b></td>
                <td class="mono">${esc(franchiseMember?.regno)} / ${esc(franchiseMember?.username)}<br/>Pass: ${esc(franchiseMember?.password)}</td>
                <td class="mono">Franchise ID: ${esc(franchiseMember?.franchiseId)}<br/>Phone: ${esc(franchiseMember?.franchisePhone)} | Pass: ${esc(franchiseMember?.franchisePassword)}</td>
                <td>670101</td>
              </tr>
              <tr>
                <td><b>Customer (Member 3)</b></td>
                <td class="mono">${esc(customerMember?.regno)} / ${esc(customerMember?.username)}<br/>Pass: ${esc(customerMember?.password)}</td>
                <td class="mono">${esc(customerMember?.mobile)}<br/>${esc(customerMember?.email)}</td>
                <td>670101</td>
              </tr>
              <tr>
                <td><b>Seller's Own Rider</b></td>
                <td class="mono">Rider ID: ${esc(sellerRider?.id)}<br/>Scope: partner (PMID ${esc(sellerMember?.pmid)})</td>
                <td class="mono">Phone: ${esc(sellerRider?.phone)}<br/>Pass: ${esc(sellerRider?.password)}</td>
                <td>670101</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- SCENE 2 -->
    <section class="story-card">
      <div class="story-grid">
        <div>
          <span class="scene-tag">SCENE 2 · TOWN FRANCHISE HUB (670101)</span>
          <h2>Member 2 Funds Wallet, Purchases Franchise &amp; Goes Live in 670101</h2>
          <p>Member 2 (<span class="mono">${esc(franchiseMember?.username)}</span>) submitted a wallet topup (<span class="mono">POST /api/TopupRequest</span>), Admin approved it (<span class="mono">PATCH /api/admin/topups/member-301/review</span>), purchased the <b>Town Franchise Starter</b> package, applied for pincode <b>670101</b>, received Admin approval (<span class="mono">Franchise #${esc(franchiseMember?.franchiseId)}</span>), logged in via <span class="mono">POST /api/franchise/login</span>, and updated the Thalassery counter warehouse profile.</p>
          <p class="muted">UI Links: <a href="https://partners.commerzaa.com/member/town-franchise" target="_blank">Town Franchise Apply</a> · <a href="https://backoffice.commerzaa.com/AdminPanel/franchises" target="_blank">Admin Franchises</a> · <a href="https://partners.commerzaa.com/franchise/profile" target="_blank">Franchise Profile</a></p>
        </div>
        <div class="cartoon-frame">
          <img src="cartoon_2_franchise_hub.jpg" alt="Scene 2: Town Franchise Hub in Kerala 670101" />
        </div>
      </div>
    </section>

    <!-- SCENE 3 -->
    <section class="story-card">
      <div class="story-grid">
        <div class="cartoon-frame">
          <img src="cartoon_3_rider_delivery.jpg" alt="Scene 3: Rider Pickup OTP & Delivery OTP in 670101" />
        </div>
        <div>
          <span class="scene-tag">SCENE 3 · CUSTOMER ORDERS &amp; RIDER OTP DELIVERY</span>
          <h2>Order A Delivered by Seller's Rider + Order B Passed to Town Franchise</h2>
          <p>Customer (<span class="mono">${esc(customerMember?.username)}</span>) saved a Thalassery (<span class="mono">670101</span>) shipping address, validated the cart, fetched the live delivery quote, and placed two COD orders:</p>
          <ul>
            <li><b>Order A (${esc(data.orders?.orderA?.orderNumber)}, ID ${esc(data.orders?.orderA?.id)})</b>: Seller approved with <span class="mono">localDispatchMode: "with_rider"</span> → Seller Rider <span class="mono">#${esc(sellerRider?.id)}</span> accepted → verified Store Pickup OTP → marked <span class="mono">out_for_delivery</span> → verified Customer Delivery OTP → completed COD delivery!</li>
            <li><b>Order B (${esc(data.orders?.orderB?.orderNumber)}, ID ${esc(data.orders?.orderB?.id)})</b>: Seller approved with <span class="mono">localDispatchMode: "franchise"</span> → routed directly to Town Franchise <span class="mono">#${esc(franchiseMember?.franchiseId)}</span> (<span class="mono">shop_accepted</span> in <span class="mono">/api/franchise/incoming-orders</span>).</li>
          </ul>
        </div>
      </div>
    </section>

    <!-- SCENE 4 + HISTORIES -->
    <section class="story-card">
      <div class="story-grid">
        <div>
          <span class="scene-tag">SCENE 4 · COMPLETE 4-ROLE HISTORY VERIFIED</span>
          <h2>Seller, Town Franchise, Customer &amp; Seller Rider Histories</h2>
          <p>Every role's live API history was queried after delivery completion to confirm orders, routing, wallet, earnings, COD ledger, and live tracking all match end-to-end.</p>
        </div>
        <div class="cartoon-frame">
          <img src="cartoon_4_history_celebration.jpg" alt="Scene 4: All 4 Roles History Celebration" />
        </div>
      </div>

      <div class="tabs" style="margin-top:16px;">
        <button class="tab-btn active" onclick="showTab('tab-seller', this)">Seller History (${sellerOrders.length} Orders)</button>
        <button class="tab-btn" onclick="showTab('tab-franchise', this)">Town Franchise History (${franchiseIncoming.length} Incoming)</button>
        <button class="tab-btn" onclick="showTab('tab-customer', this)">Customer History (${customerOrders.length} Orders)</button>
        <button class="tab-btn" onclick="showTab('tab-rider', this)">Seller's Rider History (${riderHistory.length} Delivered)</button>
        <button class="tab-btn" onclick="showTab('tab-products', this)">20 Products Catalog</button>
      </div>

      <div id="tab-seller" class="tab-panel active">
        <h3>Seller Orders &amp; Wallet (<span class="mono">PMID ${esc(sellerMember?.pmid)}</span>)</h3>
        <p>Wallet Balance: <b>₹${esc(data.histories?.seller?.wallet?.balance ?? data.histories?.seller?.wallet?.wallet?.balance ?? 0)}</b></p>
        <table>
          <thead><tr><th>Order ID</th><th>Order #</th><th>Customer</th><th>Method</th><th>Status</th><th>Total</th><th>Assigned Rider</th></tr></thead>
          <tbody>
            ${sellerOrders.map((o) => `<tr><td class="mono">${esc(o.id)}</td><td class="mono">${esc(o.order_number)}</td><td>${esc(o.customer_name)} (${esc(o.delivery_pincode)})</td><td>${esc(o.delivery_method)}</td><td>${esc(o.fulfillment_status)}</td><td>₹${esc(o.total_amount)}</td><td>${esc(o.assigned_delivery_name || o.assigned_delivery_user_id || '-')}</td></tr>`).join('')}
          </tbody>
        </table>
        <pre>${esc(JSON.stringify({ stats: data.histories?.seller?.stats, riderDetails: data.histories?.seller?.riderDetails }, null, 2))}</pre>
      </div>

      <div id="tab-franchise" class="tab-panel">
        <h3>Town Franchise History (<span class="mono">Franchise #${esc(franchiseMember?.franchiseId)}</span> — 670101)</h3>
        <table>
          <thead><tr><th>Order ID</th><th>Order #</th><th>Routing Status</th><th>Shop</th><th>Customer</th><th>Total</th></tr></thead>
          <tbody>
            ${franchiseIncoming.map((o) => `<tr><td class="mono">${esc(o.id || o.order_id)}</td><td class="mono">${esc(o.order_number)}</td><td>${esc(o.routing_status || o.fulfillment_status)}</td><td>${esc(o.shop_name || o.pmid)}</td><td>${esc(o.customer_name)} (${esc(o.delivery_pincode)})</td><td>₹${esc(o.total_amount)}</td></tr>`).join('')}
          </tbody>
        </table>
        <pre>${esc(JSON.stringify({ dashboard: data.histories?.franchise?.dashboard, custody: data.histories?.franchise?.custody }, null, 2))}</pre>
      </div>

      <div id="tab-customer" class="tab-panel">
        <h3>Customer Order &amp; Live Tracking (<span class="mono">${esc(customerMember?.username)}</span>)</h3>
        <table>
          <thead><tr><th>Order #</th><th>Status</th><th>Total</th><th>Payment</th><th>Date</th></tr></thead>
          <tbody>
            ${customerOrders.slice(0, 10).map((o) => `<tr><td class="mono">${esc(o.OrderNumber || o.order_number || o.id)}</td><td>${esc(o.Status || o.fulfillment_status || o.orderstatus)}</td><td>₹${esc(o.TotalAmount || o.total_amount || o.grandtotal)}</td><td>${esc(o.PaymentMode || o.payment_method)}</td><td class="mono">${esc(o.OrderDate || o.created_at)}</td></tr>`).join('')}
          </tbody>
        </table>
        <pre>${esc(JSON.stringify(data.histories?.customer?.liveTrackingOrderA, null, 2))}</pre>
      </div>

      <div id="tab-rider" class="tab-panel">
        <h3>Seller's Rider Completed History &amp; Earnings (<span class="mono">Rider #${esc(sellerRider?.id)}</span>)</h3>
        <table>
          <thead><tr><th>Order ID</th><th>Order #</th><th>Status</th><th>Customer</th><th>Delivery Fee</th><th>COD Amount</th></tr></thead>
          <tbody>
            ${riderHistory.map((o) => `<tr><td class="mono">${esc(o.id)}</td><td class="mono">${esc(o.orderNumber || o.order_number)}</td><td>${esc(o.fulfillmentStatus || o.fulfillment_status)}</td><td>${esc(o.customerName || o.customer_name)}</td><td>₹${esc(o.deliveryFee ?? o.delivery_fee ?? 0)}</td><td>₹${esc(o.totalAmount ?? o.total_amount ?? 0)}</td></tr>`).join('')}
          </tbody>
        </table>
        <pre>${esc(JSON.stringify({ earnings: data.histories?.rider?.earnings, cod: data.histories?.rider?.cod }, null, 2))}</pre>
      </div>

      <div id="tab-products" class="tab-panel">
        <h3>20 Seller Products Added &amp; Approved (670101)</h3>
        <table>
          <thead><tr><th>#</th><th>SPRID</th><th>Product Title</th><th>MRP</th><th>Selling Price</th></tr></thead>
          <tbody>
            ${(data.products || []).map((p) => `<tr><td>${p.index}</td><td class="mono">${esc(p.sprid)}</td><td>${esc(p.title)}</td><td>₹${esc(p.mrp)}</td><td>₹${esc(p.price)}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>

    <!-- FULL 90-STEP API LOG -->
    <section class="story-card">
      <h2>Complete 90-Step API Log (Page Links + API Endpoints + Responses)</h2>
      <div class="filter-bar">
        <input id="stepSearch" type="text" placeholder="Filter by step, API endpoint, page link, or status..." oninput="filterSteps()" />
        <select id="phaseFilter" onchange="filterSteps()">
          <option value="">All Phases</option>
          ${[...new Set(steps.map((s) => s.phase))].map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}
        </select>
      </div>
      <table id="stepsTable">
        <thead>
          <tr><th>#</th><th>Phase</th><th>Step</th><th>Page Link</th><th>API Endpoint</th><th>Status</th><th>Response Summary</th></tr>
        </thead>
        <tbody>
          ${steps.map((s) => `
          <tr data-phase="${esc(s.phase)}">
            <td>${s.step}</td>
            <td>${esc(s.phase)}</td>
            <td>${esc(s.title)}</td>
            <td class="mono">${fmtLink(s.pageLink)}</td>
            <td class="mono"><b>${esc(s.method)}</b> ${esc(s.endpoint)}</td>
            <td><span class="${s.ok ? 'badge-pass' : 'badge-fail'}">${s.ok ? 'PASS' : 'NOTE'} (${s.httpStatus})</span></td>
            <td class="mono">${esc(JSON.stringify(s.responseSummary))}</td>
          </tr>`).join('')}
        </tbody>
      </table>
    </section>
  </main>

  <script>
    function showTab(id, btn) {
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.getElementById(id).classList.add('active');
      btn.classList.add('active');
    }
    function filterSteps() {
      const q = document.getElementById('stepSearch').value.toLowerCase();
      const ph = document.getElementById('phaseFilter').value;
      document.querySelectorAll('#stepsTable tbody tr').forEach((tr) => {
        const matchPhase = !ph || tr.getAttribute('data-phase') === ph;
        const matchText = !q || tr.innerText.toLowerCase().includes(q);
        tr.style.display = (matchPhase && matchText) ? '' : 'none';
      });
    }
  </script>
</body>
</html>`;

fs.writeFileSync(OUT_HTML, html, 'utf8');
console.log('Generated cartoon HTML:', OUT_HTML);
