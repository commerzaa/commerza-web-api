'use strict';
/**
 * Back office bell: new products, bulk requests and low stock (lib/productNotifications.js). Admin token.
 *   GET  /api/admin/notifications        newest 30 -> notifications, unread (count of all unread for this admin)
 *   POST /api/admin/notifications/read   { upTo }  marks notifications up to that id as read for this admin
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const { adminAccess } = require('../lib/adminAccess');
const asyncHandler = require('../middleware/asyncHandler');
const { ensureAdminNotificationSchema } = require('../lib/adminNotifications');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('admin'), adminAccess];

router.get('/api/admin/notifications', ...guard, asyncHandler(async (req, res) => {
  await ensureAdminNotificationSchema();
  const staffId = Number(req.user.staffId);
  const readUpTo = Number(await db.scalar(DB, 'SELECT read_up_to FROM dbo.commerza_admin_notification_reads WHERE staff_id = @staffId', { staffId }) || 0);
  const [rows, unread] = await Promise.all([
    db.query(DB, 'SELECT * FROM dbo.commerza_admin_notifications ORDER BY id DESC LIMIT 30'),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_admin_notifications WHERE id > @readUpTo', { readUpTo }),
  ]);
  res.json({
    status: 'true',
    unread: Number(unread || 0),
    notifications: rows.map((r) => ({
      id: Number(r.id), type: r.type, title: r.title, message: r.message, link: r.link, read: Number(r.id) <= readUpTo, createdAt: r.created_at,
    })),
  });
}));

router.post('/api/admin/notifications/read', ...guard, asyncHandler(async (req, res) => {
  const upTo = Number(req.body?.upTo);
  if (!Number.isInteger(upTo) || upTo <= 0 || upTo > 2147483647) return res.status(400).json({ status: 'false', message: 'upTo is required' });
  await ensureAdminNotificationSchema();
  // Never past the newest one, so a wrong id cannot hide notifications that do not exist yet.
  await db.exec(
    DB,
    `INSERT INTO dbo.commerza_admin_notification_reads (staff_id, read_up_to)
     SELECT @staffId::int, LEAST(@upTo::int, COALESCE(MAX(id), 0)) FROM dbo.commerza_admin_notifications
     ON CONFLICT (staff_id) DO UPDATE SET read_up_to = GREATEST(dbo.commerza_admin_notification_reads.read_up_to, EXCLUDED.read_up_to)`,
    { staffId: Number(req.user.staffId), upTo }
  );
  res.json({ status: 'true' });
}));

module.exports = router;
