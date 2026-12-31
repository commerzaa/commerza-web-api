'use strict';
/**
 * Notifications for the back office (bell in the top bar of commerza-admin-backoffice). One list shared by all admins;
 * each admin has their own "read up to". Routes: src/modules/admin-notifications.js. Written by lib/productNotifications.js.
 */
const db = require('../db');

const DB = 'shopping';

let ready = null;
function ensureAdminNotificationSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_admin_notifications (
        id SERIAL PRIMARY KEY,
        type VARCHAR(40) NOT NULL,
        ref VARCHAR(80) NOT NULL DEFAULT '',              -- what it is about; repeats within REPEAT_WINDOW replace the last one
        title VARCHAR(200) NOT NULL,
        message VARCHAR(1000) NOT NULL DEFAULT '',
        link VARCHAR(300) NOT NULL DEFAULT '',            -- path in the back office
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_can_ref ON dbo.commerza_admin_notifications (ref, id DESC);
      CREATE TABLE IF NOT EXISTS dbo.commerza_admin_notification_reads (
        staff_id INT PRIMARY KEY,                         -- commerza_admin_users.id; 0 = the ADMIN_EMAIL account
        read_up_to INT NOT NULL DEFAULT 0
      );
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensureAdminNotificationSchema };
