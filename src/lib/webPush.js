'use strict';
/**
 * Browser notifications that arrive when the website is closed (standard Web Push, no Firebase project needed).
 *
 * A visitor turns them on from the bell on the website; the browser gives an endpoint at its own push service, saved
 * here. The website's public/sw.js shows the message. Browsers that turned it off answer 404 / 410 and are deleted.
 *
 * Keys: WEB_PUSH_PUBLIC_KEY / WEB_PUSH_PRIVATE_KEY (npx web-push generate-vapid-keys). Off when they are not set.
 * Never change them afterwards: every visitor who turned notifications on is tied to the public key.
 */
const webpush = require('web-push');
const db = require('../db');

const DB = 'shopping';
const SEND_AT_ONCE = 20;
const TTL_SECONDS = 24 * 60 * 60; // a computer that is off gets it when it is back within a day

/** Push services of Chrome / Edge / Firefox / Safari. The server calls these URLs, so nothing else is accepted. */
const PUSH_HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.apple\.com)$/i;

const publicKey = () => String(process.env.WEB_PUSH_PUBLIC_KEY || '').trim();
const privateKey = () => String(process.env.WEB_PUSH_PRIVATE_KEY || '').trim();
const isConfigured = () => Boolean(publicKey() && privateKey());

let ready = null;
function ensureWebPushSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_web_push_subscriptions (
        id SERIAL PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh VARCHAR(200) NOT NULL,
        auth VARCHAR(100) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS dbo.commerza_partner_web_push_subscriptions (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh VARCHAR(200) NOT NULL,
        auth VARCHAR(100) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_partner_web_push_pmid
        ON dbo.commerza_partner_web_push_subscriptions (pmid);
    `).catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** { endpoint, p256dh, auth } from the browser's PushSubscription JSON, or null when it is not a valid one. */
function readSubscription(input) {
  const endpoint = String(input?.endpoint || '');
  const p256dh = String(input?.keys?.p256dh || '');
  const auth = String(input?.keys?.auth || '');
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.test(url.hostname) || endpoint.length > 1000) return null;
  if (!/^[\w-]{80,100}=*$/.test(p256dh) || !/^[\w-]{20,40}=*$/.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

async function subscribe(sub) {
  await ensureWebPushSchema();
  await db.exec(
    DB,
    `INSERT INTO dbo.commerza_web_push_subscriptions (endpoint, p256dh, auth) VALUES (@endpoint, @p256dh, @auth)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    sub
  );
}

async function unsubscribe(endpoint) {
  await ensureWebPushSchema();
  await db.exec(DB, 'DELETE FROM dbo.commerza_web_push_subscriptions WHERE endpoint = @endpoint', { endpoint: String(endpoint || '') });
}

/** Sends each message ({ title, body, icon, url, tag }) to every browser that turned notifications on. */
async function sendToAll(messages) {
  if (!isConfigured() || !messages.length) return 0;
  await ensureWebPushSchema();
  let subs = await db.query(DB, 'SELECT id, endpoint, p256dh, auth FROM dbo.commerza_web_push_subscriptions');
  const options = {
    TTL: TTL_SECONDS,
    timeout: 15000,
    vapidDetails: { subject: 'https://commerzaa.com', publicKey: publicKey(), privateKey: privateKey() },
  };
  let sent = 0;
  let failed = 0;
  let firstError = '';
  for (const message of messages) {
    const payload = JSON.stringify(message);
    const gone = new Set();
    for (let i = 0; i < subs.length; i += SEND_AT_ONCE) {
      await Promise.all(subs.slice(i, i + SEND_AT_ONCE).map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, options);
          sent += 1;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) { gone.add(s.id); return; }
          failed += 1;
          firstError = firstError || `${e.statusCode || ''} ${e.body || e.message}`.trim();
        }
      }));
    }
    if (gone.size) {
      await db.exec(DB, 'DELETE FROM dbo.commerza_web_push_subscriptions WHERE id = ANY(@ids::int[])', { ids: [...gone] });
      subs = subs.filter((s) => !gone.has(s.id));
    }
  }
  if (failed) console.error(`[web-push] ${failed} not sent; first error: ${firstError}`);
  return sent;
}

async function subscribePartner(pmid, sub) {
  const shopId = Number(pmid || 0);
  if (!Number.isInteger(shopId) || shopId <= 0) return;
  await ensureWebPushSchema();
  await db.exec(
    DB,
    `INSERT INTO dbo.commerza_partner_web_push_subscriptions (pmid, endpoint, p256dh, auth)
     VALUES (@pmid, @endpoint, @p256dh, @auth)
     ON CONFLICT (endpoint) DO UPDATE
       SET pmid = EXCLUDED.pmid, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    { pmid: shopId, ...sub }
  );
}

async function unsubscribePartner(pmid, endpoint) {
  await ensureWebPushSchema();
  await db.exec(
    DB,
    'DELETE FROM dbo.commerza_partner_web_push_subscriptions WHERE pmid = @pmid AND endpoint = @endpoint',
    { pmid: Number(pmid || 0), endpoint: String(endpoint || '') }
  );
}

/** Sends a browser push notification to every subscribed browser of one shop (pmid). */
async function sendToShop(pmid, message) {
  const shopId = Number(pmid || 0);
  if (!isConfigured() || !Number.isInteger(shopId) || shopId <= 0 || !message) return 0;
  await ensureWebPushSchema();
  const subs = await db.query(
    DB,
    'SELECT id, endpoint, p256dh, auth FROM dbo.commerza_partner_web_push_subscriptions WHERE pmid = @pmid',
    { pmid: shopId }
  );
  if (!subs.length) return 0;
  const options = {
    TTL: TTL_SECONDS,
    timeout: 15000,
    vapidDetails: { subject: 'https://commerzaa.com', publicKey: publicKey(), privateKey: privateKey() },
  };
  const payload = JSON.stringify(message);
  const gone = new Set();
  let sent = 0;
  for (let i = 0; i < subs.length; i += SEND_AT_ONCE) {
    await Promise.all(subs.slice(i, i + SEND_AT_ONCE).map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, options);
        sent += 1;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { gone.add(s.id); return; }
        console.error('[web-push] partner send failed:', e.statusCode || '', e.body || e.message);
      }
    }));
  }
  if (gone.size) {
    await db.exec(DB, 'DELETE FROM dbo.commerza_partner_web_push_subscriptions WHERE id = ANY(@ids::int[])', { ids: [...gone] })
      .catch(() => {});
  }
  return sent;
}

module.exports = { isConfigured, publicKey, readSubscription, subscribe, unsubscribe, sendToAll, subscribePartner, unsubscribePartner, sendToShop };
