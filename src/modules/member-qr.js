'use strict';
/**
 * Member QR Code generation & scan lookup API.
 *
 * Endpoints:
 *   GET /api/member-qr/:memberId           Generate QR code encoding the member details URL (?format=json|png|svg)
 *   GET /api/member-qr/details/:memberId   Return full member details when the QR URL is scanned/opened (?view=json|html)
 *
 * :memberId accepts either numeric regno (e.g. 1001) or loginid/username (e.g. MEM001).
 */
const express = require('express');
const QRCode = require('qrcode');
const db = require('../db');
const asyncHandler = require('../middleware/asyncHandler');

const router = express.Router();
const DB = 'affiliate';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function findMember(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return null;
  const isNumeric = /^\d+$/.test(id);
  return db.queryOne(
    DB,
    `SELECT mm.regno, mm.loginid, mm.username, mm.title, mm.fname, mm.mname, mm.lname,
            mm.dob, mm.gender, mm.marital_status, mm.address, mm.cid, mm.sid, mm.statename,
            mm.city_id, mm.cityname, mm.town_post, mm.pincode, mm.mobile, mm.emailid,
            mm.regdate, mm.doc, mm.introregno, mm.parentregno, mm.imagename,
            mm.active, mm.status, mm.rankid, mm.side, mm.sponserid,
            mm.kycstatus, mm.isemailselfverified, mm.ismobileselfverified,
            mm.member_type, mm.qualification, mm.occupation,
            sp.loginid AS sponsor_loginid,
            TRIM(CONCAT(COALESCE(sp.fname, ''), ' ', COALESCE(sp.lname, ''))) AS sponsor_name,
            ml.lastlogin, ml.isverify
     FROM dbo.member_master mm
     LEFT JOIN dbo.member_master sp ON sp.regno = mm.introregno AND mm.introregno > 0
     LEFT JOIN dbo.member_login ml ON ml.regno = mm.regno
     WHERE (${isNumeric ? 'mm.regno = @regno OR ' : ''}lower(mm.loginid) = lower(@id) OR lower(COALESCE(mm.username, \'\')) = lower(@id))
     LIMIT 1`,
    { id, ...(isNumeric ? { regno: Number(id) } : {}) }
  );
}

function formatMember(m) {
  const fullName = [m.title, m.fname, m.mname, m.lname].map((v) => String(v || '').trim()).filter(Boolean).join(' ');
  return {
    regno: Number(m.regno),
    memberId: m.loginid || String(m.regno),
    loginId: m.loginid || '',
    username: m.username || '',
    fullName,
    firstName: m.fname || '',
    middleName: m.mname || '',
    lastName: m.lname || '',
    email: m.emailid || '',
    mobile: m.mobile || '',
    dob: m.dob || null,
    gender: m.gender === true ? 'Male' : m.gender === false ? 'Female' : null,
    maritalStatus: m.marital_status || '',
    address: m.address || '',
    city: m.cityname || '',
    townPost: m.town_post || '',
    state: m.statename || '',
    pincode: m.pincode || '',
    countryId: m.cid ? Number(m.cid) : 96,
    stateId: m.sid ? Number(m.sid) : null,
    cityId: m.city_id ? Number(m.city_id) : null,
    memberType: m.member_type || '',
    rankId: m.rankid ? Number(m.rankid) : null,
    kycStatus: m.kycstatus ?? null,
    emailVerified: Boolean(m.isemailselfverified),
    mobileVerified: Boolean(m.ismobileselfverified),
    active: Boolean(m.active),
    status: Boolean(m.status),
    registeredAt: m.regdate || m.doc || null,
    lastLogin: m.lastlogin || null,
    sponsor: m.introregno
      ? {
          regno: Number(m.introregno),
          loginId: m.sponsor_loginid || m.sponserid || '',
          name: m.sponsor_name || '',
        }
      : null,
    imageUrl: m.imagename || '',
  };
}

function buildScanUrl(req, member) {
  const base = String(process.env.PUBLIC_API_URL || process.env.API_BASE_URL || '').trim().replace(/\/+$/, '')
    || `${req.protocol}://${req.get('host')}`;
  const memberKey = encodeURIComponent(member.loginid || String(member.regno));
  return `${base}/api/member-qr/details/${memberKey}`;
}

function renderMemberHtml(member) {
  const rows = [
    ['Member ID', member.memberId],
    ['Reg No', member.regno],
    ['Full Name', member.fullName || '-'],
    ['Email', member.email || '-'],
    ['Mobile', member.mobile || '-'],
    ['Address', [member.address, member.city, member.state, member.pincode].filter(Boolean).join(', ') || '-'],
    ['Sponsor', member.sponsor ? `${member.sponsor.name} (${member.sponsor.loginId || member.sponsor.regno})` : '-'],
    ['Status', member.active ? 'Active' : 'Inactive'],
  ];
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Member ${esc(member.memberId)} - Commerzaa</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f6f9; margin: 0; padding: 24px; color: #1f2937; }
    .card { max-width: 480px; margin: 0 auto; background: #fff; border-radius: 14px; box-shadow: 0 4px 20px rgba(0,0,0,.08); overflow: hidden; }
    .hdr { background: #0071e3; color: #fff; padding: 20px 24px; }
    .hdr h1 { margin: 0; font-size: 20px; }
    .hdr p { margin: 4px 0 0; opacity: .85; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 12px 24px; border-bottom: 1px solid #eef0f4; font-size: 14px; }
    td:first-child { color: #6b7280; width: 38%; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="hdr">
      <h1>${esc(member.fullName || member.memberId)}</h1>
      <p>Commerzaa Member ID: ${esc(member.memberId)}</p>
    </div>
    <table>
      ${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}
    </table>
  </div>
</body>
</html>`;
}

// Scanned QR target: /api/member-qr/details/:memberId
router.get('/api/member-qr/details/:memberId', asyncHandler(async (req, res) => {
  const row = await findMember(req.params.memberId);
  if (!row) {
    return res.status(404).json({ status: 'false', message: 'Member not found' });
  }
  const member = formatMember(row);
  const view = String(req.query.view || '').toLowerCase();
  const wantsHtml = view === 'html' || (view !== 'json' && req.accepts(['json', 'html']) === 'html');
  if (wantsHtml) {
    return res.type('html').send(renderMemberHtml(member));
  }
  return res.json({ status: 'true', member });
}));

// Generate QR code: /api/member-qr/:memberId?format=json|png|svg
router.get('/api/member-qr/:memberId', asyncHandler(async (req, res) => {
  const row = await findMember(req.params.memberId);
  if (!row) {
    return res.status(404).json({ status: 'false', message: 'Member not found' });
  }
  const url = buildScanUrl(req, row);
  const format = String(req.query.format || 'json').toLowerCase();

  if (format === 'png') {
    const buffer = await QRCode.toBuffer(url, { type: 'png', width: 320, margin: 2 });
    return res.type('image/png').send(buffer);
  }
  if (format === 'svg') {
    const svg = await QRCode.toString(url, { type: 'svg', width: 320, margin: 2 });
    return res.type('image/svg+xml').send(svg);
  }

  const qrDataUrl = await QRCode.toDataURL(url, { width: 320, margin: 2 });
  return res.json({
    status: 'true',
    regno: Number(row.regno),
    memberId: row.loginid || String(row.regno),
    url,
    qrDataUrl,
  });
}));

module.exports = router;
