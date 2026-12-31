'use strict';
/**
 * Live updates over one WebSocket: wss://<api>/ws
 *
 * Browser → server (JSON text frames):
 *   { type: 'auth', token }   first message, within AUTH_TIMEOUT_MS; send it again with a refreshed token before the
 *                             old one expires to keep the same connection (same user only)
 *   { type: 'ping' }          optional; answered with { type: 'pong' }
 * Server → browser:
 *   { type: 'ready', channels }                 signed in; subscribed to these channels
 *   { type: 'event', event, data, at }          something happened on one of the channels
 *   { type: 'expired' }                         the token expired: refresh it and send { type: 'auth' } again
 *   { type: 'error', message }                  then the connection closes (codes below)
 *
 * The token is sent as a message, not in the URL, so it is not written to access logs. Channels come from the token
 * only (a client cannot ask for another shop's channel):
 *   merchant (partner portal)   → shop:<pmid>
 *   admin (back office, has sid) → admin   events 'admin.changed' { area } from adminActivity() below
 *   admin (admin panel, emp_id, no sid) → panel   events 'panel.changed' { area } from the affiliate database (below)
 *   customer / member (website) → customer:<clid>   their own orders: 'order.updated', 'order.rider' (lib/shopEvents.js)
 *                                 and catalog (below)
 *
 * Website visitors who are not signed in send { type: 'guest' } instead of auth and get only the public channel
 * 'catalog': 'catalog.changed' {} once products, shops or categories change (catalogActivity() below), so open
 * storefront pages reload the product list. It carries no data, only "reload". The same channel gets 'offer.new' (public
 * offer notification with the shop's name and logo, lib/offerNotifications.js). At most MAX_GUESTS_PER_IP guest
 * connections per address.
 *
 * Admin panel: triggers in database/admin_live_triggers.sql send NOTIFY cmz_admin_live '<area>' when a table the panel
 * lists changes (member, KYC, e-wallet request, withdrawal…), whoever wrote it. Each API process LISTENs, so this one
 * works with several processes too. Areas arriving within PANEL_COALESCE_MS are sent once.
 *
 * publish(channel, event, data) reaches every browser on that channel connected to THIS process. With several API
 * processes (PM2 cluster) each one needs the other's events: put Redis pub/sub behind publish() then.
 *
 * Close codes: 4001 token expired / invalid · 4003 not allowed · 4008 signed in too late · 4029 too many messages.
 */
const { WebSocketServer, WebSocket } = require('ws');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { isSessionActive } = require('../middleware/auth');

const PATH = '/ws';
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const MAX_MESSAGES_PER_10S = 40;
const MAX_GUESTS_PER_IP = 20;
const CATALOG_COALESCE_MS = 1500;

/** ip → open guest connections */
const guestsByIp = new Map();

/** channel → Set<WebSocket> */
const channels = new Map();
/** Open customer channels: order events look up the order's customer only while there is at least one. */
let customerChannels = 0;
let wss = null;
let heartbeat = null;

/** The channels a signed-in user may receive; empty = not allowed (yet). */
function channelsFor(user) {
  if (user?.userType === 'merchant' && Number(user.pmid) > 0) return [`shop:${Number(user.pmid)}`];
  // Back-office admins only (their tokens carry sid; legacy panel tokens share userType 'admin' without it).
  if (user?.userType === 'admin' && user.sid) return ['admin'];
  // Admin panel (commerza-admin-panel): employee tokens from admin-session.issueAdminToken, no sid.
  if (user?.userType === 'admin' && Number(user.emp_id) > 0) return ['panel'];
  // Website customers, and members signed in on the website (their orders also carry customer_clid).
  if ((user?.userType === 'customer' || user?.userType === 'member') && Number(user.clid) > 0) return [`customer:${Number(user.clid)}`, 'catalog'];
  return [];
}

const send = (ws, msg) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};

function subscribe(ws, list) {
  for (const ch of list) {
    if (!channels.has(ch)) {
      channels.set(ch, new Set());
      if (ch.startsWith('customer:')) customerChannels += 1;
    }
    channels.get(ch).add(ws);
    ws.channels.add(ch);
  }
}

function unsubscribeAll(ws) {
  for (const ch of ws.channels) {
    const subs = channels.get(ch);
    if (!subs) continue;
    subs.delete(ws);
    if (subs.size === 0) {
      channels.delete(ch);
      if (ch.startsWith('customer:')) customerChannels -= 1;
    }
  }
  ws.channels.clear();
}

/** Closes the socket when its token expires (unless a new token arrives first). */
function armExpiry(ws, exp) {
  clearTimeout(ws.expiryTimer);
  if (!exp) return;
  const ms = exp * 1000 - Date.now();
  ws.expiryTimer = setTimeout(() => {
    send(ws, { type: 'expired' });
    ws.close(4001, 'Token expired');
  }, Math.max(0, Math.min(ms, 2 ** 31 - 1)));
}

/** A website visitor who is not signed in: public catalog channel only. */
function joinAsGuest(ws) {
  if (ws.user || ws.guest) return;
  const n = guestsByIp.get(ws.ip) || 0;
  if (n >= MAX_GUESTS_PER_IP) {
    send(ws, { type: 'error', message: 'Too many connections' });
    return ws.close(4029, 'Too many connections');
  }
  guestsByIp.set(ws.ip, n + 1);
  ws.guest = true;
  clearTimeout(ws.authTimer);
  subscribe(ws, ['catalog']);
  send(ws, { type: 'ready', channels: ['catalog'] });
}

function leaveGuest(ws) {
  if (!ws.guest) return;
  ws.guest = false;
  const n = (guestsByIp.get(ws.ip) || 1) - 1;
  if (n <= 0) guestsByIp.delete(ws.ip);
  else guestsByIp.set(ws.ip, n);
}

async function authenticate(ws, token) {
  let user;
  try {
    user = jwt.verify(String(token || ''), config.jwt.secret);
  } catch (e) {
    send(ws, { type: e.name === 'TokenExpiredError' ? 'expired' : 'error', message: 'Invalid or expired token' });
    return ws.close(4001, 'Invalid token');
  }
  const active = await isSessionActive(user).catch(() => false);
  if (ws.readyState !== WebSocket.OPEN) return; // closed while checking
  if (!active) {
    send(ws, { type: 'error', message: 'Session has been logged out' });
    return ws.close(4001, 'Session ended');
  }
  const list = channelsFor(user);
  if (!list.length) {
    send(ws, { type: 'error', message: 'Live updates are not available for this account' });
    return ws.close(4003, 'Not allowed');
  }
  // A refreshed token on an open connection: must be the same user (same channels).
  if (ws.user && list.join(',') !== [...ws.channels].join(',')) {
    send(ws, { type: 'error', message: 'Different account' });
    return ws.close(4003, 'Different account');
  }
  clearTimeout(ws.authTimer);
  if (ws.guest) { unsubscribeAll(ws); leaveGuest(ws); } // signed in on a guest connection
  if (!ws.user) subscribe(ws, list);
  ws.user = user;
  armExpiry(ws, user.exp);
  send(ws, { type: 'ready', channels: list });
}

const clientIp = (req) => String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
  || req?.socket?.remoteAddress || '';

function onConnection(ws, req) {
  ws.ip = clientIp(req);
  ws.guest = false;
  ws.isAlive = true;
  ws.channels = new Set();
  ws.user = null;
  ws.msgCount = 0;
  ws.msgWindow = Date.now();
  ws.authTimer = setTimeout(() => {
    send(ws, { type: 'error', message: 'Sign in within 10 seconds' });
    ws.close(4008, 'Auth timeout');
  }, AUTH_TIMEOUT_MS);

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw, isBinary) => {
    const now = Date.now();
    if (now - ws.msgWindow > 10_000) { ws.msgWindow = now; ws.msgCount = 0; }
    if (++ws.msgCount > MAX_MESSAGES_PER_10S) return ws.close(4029, 'Too many messages');
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg?.type === 'auth') return void authenticate(ws, msg.token);
    if (msg?.type === 'guest') return joinAsGuest(ws);
    if (msg?.type === 'ping') return send(ws, { type: 'pong' });
  });
  ws.on('close', () => {
    clearTimeout(ws.authTimer);
    clearTimeout(ws.expiryTimer);
    unsubscribeAll(ws);
    leaveGuest(ws);
  });
  ws.on('error', () => { /* 'close' follows */ });
}

/** Starts the WebSocket endpoint on the API's HTTP server (same port, path /ws). */
function attach(server) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  wss.on('connection', onConnection);
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* bad url */ }
    if (pathname !== PATH) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  // Drop connections that stopped answering (closed laptop, lost network) so they do not pile up.
  heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* terminated next round */ }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  startPanelListener();
  return wss;
}

/* ---------- Admin panel: database notifications → 'panel' channel ---------- */

const PANEL_NOTIFY_CHANNEL = 'cmz_admin_live';
const PANEL_COALESCE_MS = 1000;
const PANEL_AREA_RE = /^[a-z][a-z0-9-]{0,39}$/;
let panelClient = null;
let panelRetry = null;
let panelRetryMs = 1000;
let panelStopped = false;
let panelWarned = false;
const panelPending = new Set();
let panelFlush = null;

function queuePanelArea(area) {
  if (!PANEL_AREA_RE.test(area) || !channels.has('panel')) return;
  panelPending.add(area);
  if (panelFlush) return;
  panelFlush = setTimeout(() => {
    panelFlush = null;
    const areas = [...panelPending];
    panelPending.clear();
    for (const a of areas) publish('panel', 'panel.changed', { area: a });
  }, PANEL_COALESCE_MS);
}

/** One dedicated connection to the affiliate database that LISTENs for the admin panel triggers; reconnects on loss. */
function startPanelListener() {
  if (panelClient || panelStopped || process.env.LIVE_DB_LISTEN === 'false') return;
  const c = config.pg.affiliate;
  if (!c?.host || !c?.database) return;
  const { Client } = require('pg');
  const client = new Client({ ...c, ssl: config.pg.ssl, application_name: 'commerza-live' });
  panelClient = client;
  const retry = (e) => {
    if (panelClient !== client) return;
    panelClient = null;
    client.removeAllListeners();
    client.on('error', () => {});
    client.end().catch(() => {});
    if (panelStopped) return;
    if (!panelWarned) { console.error(`[live] admin panel listener: ${e?.message || 'connection closed'} - retrying`); panelWarned = true; }
    panelRetry = setTimeout(startPanelListener, panelRetryMs);
    panelRetry.unref?.();
    panelRetryMs = Math.min(panelRetryMs * 2, 60_000);
  };
  client.on('error', retry);
  client.on('end', () => retry());
  client.on('notification', (n) => { if (n.channel === PANEL_NOTIFY_CHANNEL) queuePanelArea(String(n.payload || '')); });
  client.connect()
    .then(() => client.query(`LISTEN ${PANEL_NOTIFY_CHANNEL}`))
    .then(() => {
      if (panelWarned) console.log('[live] admin panel listener reconnected');
      panelWarned = false;
      panelRetryMs = 1000;
    })
    .catch(retry);
}

function stopPanelListener() {
  panelStopped = true;
  clearTimeout(panelRetry);
  clearTimeout(panelFlush);
  panelFlush = null;
  const client = panelClient;
  panelClient = null;
  if (client) { client.removeAllListeners(); client.on('error', () => {}); client.end().catch(() => {}); }
}

/** Sends an event to every connection on the channel (e.g. publish(`shop:${pmid}`, 'order.new', {...})). */
function publish(channel, event, data) {
  const subs = channels.get(channel);
  if (!subs || subs.size === 0) return 0;
  const frame = JSON.stringify({ type: 'event', event, data: data ?? null, at: new Date().toISOString() });
  let sent = 0;
  for (const ws of subs) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    ws.send(frame);
    sent += 1;
  }
  return sent;
}

const publishToShop = (pmid, event, data) => publish(`shop:${Number(pmid)}`, event, data);
const publishToCustomer = (clid, event, data) => publish(`customer:${Number(clid)}`, event, data);
const hasCustomers = () => customerChannels > 0;

/**
 * Back office: which admin area a seller / member / customer write changes, so open admin pages reload it.
 * [method regex, path regex, areas]. First match wins; unlisted requests send nothing.
 */
const ADMIN_AREAS = [
  [/PUT/, /^\/api\/partner\/products\/\d+$/, ['products', 'price-requests']],
  [/POST/, /^\/api\/partner\/offer-products/, ['products', 'price-requests']],
  [/./, /^\/api\/partner\/products(\/|$)/, ['products']],
  [/./, /^\/api\/partner\/brands/, ['brands']],
  [/./, /^\/api\/partner\/(packages\/purchase|prime\/pincode-access)/, ['packages']],
  [/./, /^\/api\/member\/(business-packages|town-franchise\/(apply|purchase))/, ['packages']],
  [/./, /^\/api\/(partner\/kyc|InsertKYC|KYC|KycIDProof|KycPhoto)/i, ['kyc']],
  [/./, /^\/api\/partner\/(bulk-orders|bulk\/listings)/, ['bulk']],
  [/./, /^\/api\/partner\/cashback\/cp-request/, ['cp-requests']],
  [/./, /^\/api\/(partner\/wallet\/topup|TopupRequest)/i, ['topups']],
  [/./, /^\/api\/(storefront\/orders|partner\/orders|delivery\/orders|franchise\/incoming-orders|customer\/orders)/, ['orders']],
];

function adminAreasFor(method, path) {
  for (const [m, re, areas] of ADMIN_AREAS) if (m.test(method) && re.test(path)) return areas;
  return null;
}

/**
 * Express middleware: after a successful write that admins review (new product for QC, price change, package request,
 * KYC, bulk order, order…), sends 'admin.changed' { area } to the admin channel. It runs once the response is sent, so
 * the data is committed and an admin page reloading on it sees the change.
 */
function adminActivity() {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
    if (path.startsWith('/api/admin')) return next();
    const areas = adminAreasFor(req.method, path);
    if (!areas) return next();
    res.on('finish', () => {
      if (res.statusCode >= 400 || !channels.has('admin')) return;
      for (const area of areas) publish('admin', 'admin.changed', { area, method: req.method, path });
    });
    return next();
  };
}

/* ---------- Website: product / shop / category writes → 'catalog' channel ---------- */

/** [method regex, path regex]: successful writes that change what the storefront lists. */
const CATALOG_WRITES = [
  [/./, /^\/api\/partner\/(products|offer-products)(\/|$)/],
  [/./, /^\/api\/partner\/profile$/], // store type: the shop goes on / off the website
  [/./, /^\/api\/admin\/(products|product-price-requests)(\/|$)/],
  [/./, /^\/api\/admin\/shops\/\d+(\/(verify|toggle-active))?$/],
  [/./, /^\/api\/admin\/(category-groups|categories|subcategories|subsubcategories)(\/|$)/],
  [/./, /^\/api\/admin\/website\/offers(\/|$)/],
  [/./, /^\/api\/(partner\/bulk\/listings|admin\/bulk-listings)(\/|$)/], // bulk prices (lib/bulkPrice.js)
];
let catalogFlush = null;

/** Many writes in a row (a bulk approval, a product with 5 sizes) send one event. */
function catalogChanged() {
  if (catalogFlush || !channels.has('catalog')) return;
  catalogFlush = setTimeout(() => {
    catalogFlush = null;
    publish('catalog', 'catalog.changed', {});
  }, CATALOG_COALESCE_MS);
  catalogFlush.unref?.();
}

/** Express middleware: after a successful write in CATALOG_WRITES, tells open storefront pages to reload products. */
function catalogActivity() {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
    if (!CATALOG_WRITES.some(([m, re]) => m.test(req.method) && re.test(path))) return next();
    res.on('finish', () => { if (res.statusCode < 400) catalogChanged(); });
    return next();
  };
}

function close() {
  clearInterval(heartbeat);
  clearTimeout(catalogFlush);
  catalogFlush = null;
  stopPanelListener();
  if (!wss) return;
  for (const ws of wss.clients) ws.close(1001, 'Server restarting');
  wss.close();
  wss = null;
}

const stats = () => ({ connections: wss ? wss.clients.size : 0, channels: channels.size, panelListener: Boolean(panelClient) });

module.exports = {
  attach, publish, publishToShop, publishToCustomer, hasCustomers, adminActivity, adminAreasFor, catalogActivity, catalogChanged,
  close, stats, PATH,
};
