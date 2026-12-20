'use strict';
/**
 * The shop's own notifications (bell in the partner panel). Partner token.
 *   GET  /api/partner/notifications        newest 30 -> notifications, unread (count of all unread)
 *   POST /api/partner/notifications/read   { upTo }  marks this shop's notifications up to that id as read
 */
const express = require('express');
const db = require('../db');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { ensureNotificationSchema } = require('../lib/partnerNotifications');

const router = express.Router();
const DB = 'shopping';
const guard = [auth, requireType('merchant'), asyncHandler(async (req, res, next) => { await ensureNotificationSchema(); next(); })];

router.get('/api/partner/notifications', ...guard, asyncHandler(async (req, res) => {
  const pmid = Number(req.user.pmid);
  const [rows, unread] = await Promise.all([
    db.query(DB, 'SELECT * FROM dbo.commerza_partner_notifications WHERE pmid = @pmid ORDER BY id DESC LIMIT 30', { pmid }),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM dbo.commerza_partner_notifications WHERE pmid = @pmid AND read_at IS NULL', { pmid }),
  ]);
  res.json({
    status: 'true',
    unread: Number(unread || 0),
    notifications: rows.map((r) => ({
      id: Number(r.id), type: r.type, title: r.title, message: r.message, link: r.link, read: Boolean(r.read_at), createdAt: r.created_at,
    })),
  });
}));

router.post('/api/partner/notifications/read', ...guard, asyncHandler(async (req, res) => {
  const upTo = Number(req.body?.upTo);
  if (!Number.isInteger(upTo) || upTo <= 0 || upTo > 2147483647) return res.status(400).json({ status: 'false', message: 'upTo is required' });
  await db.exec(
    DB,
    'UPDATE dbo.commerza_partner_notifications SET read_at = NOW() WHERE pmid = @pmid AND id <= @upTo AND read_at IS NULL',
    { pmid: Number(req.user.pmid), upTo }
  );
  res.json({ status: 'true' });
}));

module.exports = router;
