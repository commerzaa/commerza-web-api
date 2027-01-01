'use strict';
/**
 * Notifications shown to a shop in the partner panel (bell in the top bar). Routes: src/modules/partner-notifications.js.
 * Each one is also sent to the shop's phones and computers that turned notifications on (lib/webPush.js), with the ZzOON
 * logo and heading (public/sw.js of the partner site).
 */
const db = require('../db');

const DB = 'shopping';

let ready = null;
function ensureNotificationSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_partner_notifications (
        id SERIAL PRIMARY KEY,
        pmid BIGINT NOT NULL,
        type VARCHAR(40) NOT NULL,
        title VARCHAR(200) NOT NULL,
        message VARCHAR(1000) NOT NULL DEFAULT '',
        link VARCHAR(200) NOT NULL DEFAULT '',             -- path in the partner panel
        read_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE dbo.commerza_partner_notifications ADD COLUMN IF NOT EXISTS ref VARCHAR(80) NOT NULL DEFAULT ''; -- what it is about (lib/productNotifications.js)
      CREATE INDEX IF NOT EXISTS ix_cpn_pmid ON dbo.commerza_partner_notifications (pmid, id DESC);
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const PUSH_WAIT_MS = 4000;
const waiting = new Map(); // `${pmid}|${ref}` -> timer

/** To the shop's devices. Repeats about the same thing (same ref), e.g. sizes approved one by one, are sent once: the last. */
function pushToShop({ pmid, type, title, message, link, ref }) {
  const send = () => require('./webPush').sendToShop(pmid, {
    title: String(title).slice(0, 200), body: String(message).slice(0, 300), url: link || '/', tag: ref || `${type}:${Date.now()}`,
  }).catch((e) => console.error(`[notifications] push: ${e.message}`));
  if (!ref) { send(); return; }
  const key = `${pmid}|${ref}`;
  clearTimeout(waiting.get(key));
  waiting.set(key, setTimeout(() => { waiting.delete(key); send(); }, PUSH_WAIT_MS));
}

/**
 * Adds a notification inside the transaction `t` (call ensureNotificationSchema() before it). After commit it tells the
 * shop's open partner portal (live 'notification.new') and its devices.
 */
const notifyPartner = async (t, { pmid, type, title, message, link = '', ref = '' }) => {
  const n = await t.exec(
    'INSERT INTO dbo.commerza_partner_notifications (pmid, type, title, message, link, ref) VALUES (@pmid, @type, @title, @message, @link, @ref)',
    { pmid, type, title: String(title).slice(0, 200), message: String(message).slice(0, 1000), link, ref: String(ref).slice(0, 80) }
  );
  const announce = () => {
    require('./live').publishToShop(pmid, 'notification.new', { type, title: String(title).slice(0, 200) });
    pushToShop({ pmid, type, title, message, link, ref });
  };
  if (typeof t.afterCommit === 'function') t.afterCommit(announce); else announce();
  return n;
};

module.exports = { ensureNotificationSchema, notifyPartner };
