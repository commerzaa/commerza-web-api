'use strict';
/**
 * Prime Seller trade-table meetings (see src/lib/primeMeetings.js for the model).
 *
 * Public
 *   (Signup category dropdown: GET /api/storefront/pincode/:pincode?prime=1 in storefrontApi.js)
 *   GET  /api/locations/states?countryId=96          states (affiliate location master)
 *   GET  /api/locations/cities?stateId=              cities of a state; id = city code (city.ctid_col)
 *   GET  /api/locations/districts?stateId=           districts of a state (LGD, see lib/locationDirectory.js)
 *   GET  /api/locations/taluks?districtId=           taluks of a district; districtId from /districts
 *   GET  /api/locations/zones?state=                 zones of a state (India Post regions + franchise zones), with their districts
 *
 * Franchise (franchise JWT from /franchise/visitor_signup/SignIn; no franchise UI in this repo yet)
 *   GET  /api/franchise/meeting-types
 *   GET  /api/franchise/meetings?when=&status=&page=&limit=
 *   POST /api/franchise/meetings                     schedule an offline meeting (venue, date, start/end time required)
 *   PUT  /api/franchise/meetings/:id                 edit while scheduled and no code generated yet
 *   POST /api/franchise/meetings/:id/cancel
 *   POST /api/franchise/meetings/:id/attendance-code generate the end-of-meeting code + QR payload
 *   GET  /api/franchise/meetings/:id/attendance      who scanned in (no descriptions)
 *
 * Partner (merchant JWT, Prime Seller only)
 *   GET  /api/partner/prime/status
 *   GET  /api/partner/prime/meeting-types
 *   GET  /api/partner/prime/meetings?typeId=&when=&stateId=&cityId=&page=&limit=
 *   GET  /api/partner/prime/meetings/active-codes    ended meetings in scope with a live code (shown as QR)
 *   POST /api/partner/prime/meetings/verify-code     { code }  code typed or QR payload scanned
 *   POST /api/partner/prime/meetings/attend          { code, attendanceType, previousBenefit, expectedProfit }
 *   GET  /api/partner/prime/pincode-access           own pincode + approved/pending extra pincodes
 *   POST /api/partner/prime/pincode-access           { pincode, reason } ask admin for access to another pincode
 *   GET  /api/partner/prime/attendance               own attendance history
 *
 * Admin (backoffice JWT)
 *   GET  /api/admin/meeting-types
 *   GET  /api/admin/franchise-meetings
 *   GET  /api/admin/meeting-attendance               includes both descriptions
 *   GET  /api/admin/prime-categories                 all categories (with partner counts)
 *   POST /api/admin/prime-categories                 { name, description, sortOrder }
 *   PUT  /api/admin/prime-categories/:id             { name, description, sortOrder, isActive }
 *   GET  /api/admin/prime-sellers?status=&categoryId=&search=&page=&limit=
 *   GET  /api/admin/prime-payment-modes
 *   POST /api/admin/prime-sellers/:pmid/approve      { amount, paymentMode, referenceNo, paidOn, notes } records the
 *                                                    package payment and opens the Prime menu (meetings) for the partner
 *   POST /api/admin/prime-sellers/:pmid/reject       { reason }
 *   GET  /api/admin/prime-pincode-requests?status=&search=&page=&limit=
 *   POST /api/admin/prime-pincode-requests/:id/approve   { amount, paymentMode, referenceNo, paidOn, notes } collects payment
 *   POST /api/admin/prime-pincode-requests/:id/reject   { reason } (also removes an approved pincode)
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const locations = require('../lib/locationDirectory');
const { checkPincode } = require('../lib/pincodeArea');
const { auth, requireType } = require('../middleware/auth');
const asyncHandler = require('../middleware/asyncHandler');
const { adminAccess } = require('../lib/adminAccess');
const { parsePagination, buildPagination } = require('../lib/pagination');
const { checkText, firstError } = require('../lib/validators');
const P = require('../lib/primeMeetings');
const meetingNotes = require('../lib/meetingNotifications');
const { partnerMenuAccess } = require('../lib/partnerMenuAccess');
const { packageOfferProjection, resolveOfferChange } = require('../lib/packageOffers');
const { readPackageCommissions, referralCommissionUpdate, payReferralCommission } = require('../lib/referralCommission');
const { readPackageTax } = require('../lib/packageTax');

const router = express.Router();
const DB = P.DB;

const franchiseGuard = [auth, requireType('franchise')];
const partnerGuard = [auth, requireType('merchant'), partnerMenuAccess];
const adminGuard = [auth, requireType('admin'), adminAccess];

const bad = (res, message, code) => res.status(400).json({ status: 'false', message, ...(code ? { code } : {}) });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Tries on the attendance code: per partner account, so one partner cannot brute-force codes. */
const codeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `prime-code:${req.user?.pmid || req.ip}`,
  handler: (_req, res) => res.status(429).json({ status: 'false', message: 'Too many code attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' }),
});

/** Current date and time in IST, from the database (the pool runs with timezone Asia/Kolkata). */
async function nowIst() {
  return db.queryOne(DB, "SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d, to_char(LOCALTIME, 'HH24:MI') AS t");
}

const MEETING_SELECT = `
  SELECT m.id, m.title, m.agenda, m.mode, m.venue_name, m.venue_address, m.landmark,
         m.sid, m.state_name, m.ctid_col, m.city_name,
         to_char(m.meeting_date, 'YYYY-MM-DD') AS meeting_date,
         to_char(m.start_time, 'HH24:MI') AS start_time,
         to_char(m.end_time, 'HH24:MI') AS end_time,
         m.status, m.franchise_did, m.franchise_name, m.meeting_type_id, t.code AS type_code, t.name AS type_name,
         m.attendance_code, m.code_generated_at, m.code_expires_at, m.ended_at, m.cancel_reason, m.created_at, m.pincode, m.meeting_code,
         CASE
           WHEN m.status = 'cancelled' THEN 'cancelled'
           WHEN m.status = 'completed' THEN 'completed'
           WHEN m.meeting_date > CURRENT_DATE OR (m.meeting_date = CURRENT_DATE AND LOCALTIME < m.start_time) THEN 'upcoming'
           WHEN m.meeting_date = CURRENT_DATE AND LOCALTIME <= m.end_time THEN 'ongoing'
           ELSE 'ended'
         END AS phase
  FROM commerza_franchise_meetings m
  JOIN commerza_meeting_types t ON t.id = m.meeting_type_id`;

const MAX_MEETING_PINCODES = 20;

/** Pincodes a meeting is open to (the pincode column holds them comma-separated). */
function meetingPins(m) {
  return String((m && m.pincode) || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Can a partner with this pincode access (req.access) attend the meeting? Any one matching pincode is enough. */
function canAttend(m, access) {
  return meetingPins(m).some((p) => access.pincodes.has(p));
}

function meetingOut(m, extra = {}) {
  const pins = meetingPins(m);
  return {
    id: Number(m.id),
    title: m.title,
    agenda: m.agenda || '',
    mode: m.mode,
    meetingType: { id: Number(m.meeting_type_id), code: m.type_code, name: m.type_name },
    venueName: m.venue_name,
    venueAddress: m.venue_address,
    landmark: m.landmark || '',
    stateId: Number(m.sid),
    stateName: m.state_name,
    cityId: Number(m.ctid_col),
    cityName: m.city_name,
    pincode: pins.join(', '),
    pincodes: pins,
    meetingDate: m.meeting_date,
    startTime: m.start_time,
    endTime: m.end_time,
    status: m.status,
    phase: m.phase,
    franchiseName: m.franchise_name,
    ...extra,
  };
}

/** WHERE fragment for ?when=upcoming|today|past|all (default upcoming). */
function whenClause(when) {
  switch (String(when || 'upcoming').toLowerCase()) {
    case 'today': return 'm.meeting_date = CURRENT_DATE';
    case 'past': return 'm.meeting_date < CURRENT_DATE';
    case 'all': return 'TRUE';
    default: return 'm.meeting_date >= CURRENT_DATE';
  }
}

const optId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

async function activeMeetingTypes() {
  await P.ensurePrimeMeetingSchema();
  const rows = await db.query(DB, 'SELECT id, code, name, description FROM commerza_meeting_types WHERE is_active = true ORDER BY sort_order, id');
  return rows.map((r) => ({ id: Number(r.id), code: r.code, name: r.name, description: r.description || '' }));
}

// ======================================================================================
// Public: locations (state + city code)
// ======================================================================================

router.get('/api/locations/states', asyncHandler(async (req, res) => {
  const cid = optId(req.query.countryId) || 96;
  const rows = await db.query('affiliate',
    'SELECT sid, statename FROM state WHERE cid = @cid AND COALESCE(sactive, true) = true ORDER BY statename', { cid });
  res.json({ status: 'true', states: rows.map((r) => ({ id: Number(r.sid), name: r.statename })) });
}));

router.get('/api/locations/cities', asyncHandler(async (req, res) => {
  const sid = optId(req.query.stateId);
  if (!sid) return res.json({ status: 'true', cities: [] });
  const rows = await db.query('affiliate',
    'SELECT city_id, cityname FROM city WHERE sid = @sid AND COALESCE(active, true) = true ORDER BY cityname', { sid });
  res.json({ status: 'true', cities: rows.map((r) => ({ id: Number(r.city_id), name: r.cityname })) });
}));

router.get('/api/locations/districts', asyncHandler(async (req, res) => {
  const sid = optId(req.query.stateId);
  if (!sid) return res.json({ status: 'true', districts: [] });
  const state = await db.scalar('affiliate', 'SELECT statename FROM state WHERE sid = @sid', { sid });
  res.json({ status: 'true', districts: state ? await locations.districtsOf(state, sid) : [] });
}));

router.get('/api/locations/taluks', asyncHandler(async (req, res) => {
  const did = optId(req.query.districtId);
  if (!did) return res.json({ status: 'true', taluks: [] });
  res.json({ status: 'true', taluks: await locations.taluksOf(did) });
}));

// A pincode of a "Pincode" area: does it exist (India Post) and is it in the chosen state? Gives its district and place.
router.get('/api/locations/pincode-check', asyncHandler(async (req, res) => {
  const pincode = String(req.query.pincode || '').trim();
  const state = String(req.query.state || '').trim().slice(0, 100);
  res.json({ status: 'true', ...(await checkPincode(pincode, state)) });
}));

router.get('/api/locations/zones', asyncHandler(async (req, res) => {
  const state = String(req.query.state || '').trim().slice(0, 100);
  const zones = state ? await locations.zonesOf(state) : [];
  res.json({ status: 'true', zones: zones.map((z) => z.name), details: zones });
}));

const keralaLocalBodies = require('../data/kerala_localbodies.json');
router.get('/api/locations/localbodies', asyncHandler(async (req, res) => {
  const district = String(req.query.district || '').trim().toLowerCase();
  if (!district) return res.json({ status: 'true', localBodies: [] });
  const key = Object.keys(keralaLocalBodies).find((k) => k.toLowerCase() === district || k.toLowerCase().includes(district));
  const localBodies = key ? keralaLocalBodies[key] : [];
  res.json({ status: 'true', district: key || district, localBodies });
}));

// ======================================================================================
// Public: Prime Seller categories and pincode availability (signup)
// ======================================================================================

// ======================================================================================
// Franchise: schedule meetings, end them with an attendance code
// ======================================================================================

function franchiseId(req) {
  return Number(req.user.did ?? req.user.plid);
}

/** Validates a create/update body. Returns { error } or { values }. */
async function readMeetingBody(body) {
  const b = body || {};
  if (b.mode !== undefined && String(b.mode).toLowerCase() !== 'offline') {
    return { error: 'Meetings are offline only. Give the venue where partners meet in person.' };
  }
  const err = firstError([
    checkText(b.title, 'Title', { required: true, min: 3, max: 150 }),
    checkText(b.agenda, 'Agenda', { required: false, max: 2000 }),
    checkText(b.venueName, 'Venue name', { required: true, min: 2, max: 150 }),
    checkText(b.venueAddress, 'Venue address', { required: true, min: 5, max: 400 }),
    checkText(b.landmark, 'Landmark', { required: false, max: 150 }),
  ]);
  if (err) return { error: err };

  const meetingTypeId = optId(b.meetingTypeId);
  if (!meetingTypeId) return { error: 'Meeting type is required' };
  const type = await db.queryOne(DB, 'SELECT id FROM commerza_meeting_types WHERE id = @id AND is_active = true', { id: meetingTypeId });
  if (!type) return { error: 'Select a valid meeting type' };

  const meetingDate = String(b.meetingDate || '').trim();
  const startTime = String(b.startTime || '').trim().slice(0, 5);
  const endTime = String(b.endTime || '').trim().slice(0, 5);
  if (!DATE_RE.test(meetingDate)) return { error: 'Meeting date is required (YYYY-MM-DD)' };
  if (!TIME_RE.test(startTime)) return { error: 'Start time is required (HH:MM, 24-hour)' };
  if (!TIME_RE.test(endTime)) return { error: 'End time is required (HH:MM, 24-hour)' };
  if (endTime <= startTime) return { error: 'End time must be after the start time' };
  const now = await nowIst();
  if (meetingDate < now.d) return { error: 'Meeting date cannot be in the past' };
  if (meetingDate === now.d && startTime <= now.t) return { error: 'Start time has already passed today' };

  const loc = await P.resolveLocation(b.stateId, b.cityId);
  if (loc.error) return { error: loc.error };

  // Pincode of the venue: decides which partners may attend (own pincode + pincodes admin approved for them).
  // Several pincodes may be given, separated by commas; every one must exist and be in the meeting's state.
  const rawPins = (Array.isArray(b.pincodes) ? b.pincodes.join(',') : String(b.pincode || ''))
    .split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const pinList = [...new Set(rawPins)];
  if (!pinList.length) return { error: 'Venue pincode is required' };
  if (pinList.length > MAX_MEETING_PINCODES) return { error: `At most ${MAX_MEETING_PINCODES} pincodes can be added to a meeting` };
  const badPin = pinList.find((p) => !/^[1-9]\d{5}$/.test(p));
  if (badPin) return { error: `Venue pincode: "${badPin}" is not a valid 6-digit pincode` };
  const pins = await Promise.all(pinList.map((p) => P.resolvePincode(p)));
  for (let i = 0; i < pins.length; i++) {
    const pin = pins[i];
    if (pin.error) return { error: `Venue pincode ${pinList[i]}: ${pin.error}` };
    if (pin.stateId !== loc.stateId) return { error: `Pincode ${pin.pincode} is in ${pin.stateName}, not ${loc.stateName}` };
  }

  return {
    values: {
      typeId: meetingTypeId,
      title: String(b.title).trim(),
      agenda: String(b.agenda || '').trim(),
      venueName: String(b.venueName).trim(),
      venueAddress: String(b.venueAddress).trim(),
      landmark: String(b.landmark || '').trim(),
      sid: loc.stateId,
      sname: loc.stateName,
      ctid: loc.cityId,
      cname: loc.cityName,
      mdate: meetingDate,
      stime: startTime,
      etime: endTime,
      pincode: pins.map((p) => p.pincode).join(','),
    },
  };
}

/**
 * A meeting's code is created when it is scheduled and shown to the franchise from then on; it becomes the attendance
 * code (QR / typed) once the franchise ends the meeting. Unique among meetings that are still to be held or whose code is live.
 */
async function newMeetingCode() {
  for (let i = 0; i < 10; i++) {
    const c = P.newAttendanceCode();
    const clash = await db.scalar(DB,
      `SELECT 1 FROM commerza_franchise_meetings
       WHERE (status = 'scheduled' AND meeting_code = @c) OR (attendance_code = @c AND code_expires_at > NOW()) LIMIT 1`, { c });
    if (!clash) return c;
  }
  return null;
}

/**
 * Opens the code of every meeting whose end time has been reached: the meeting becomes completed and its meeting code
 * becomes the attendance code, valid for CODE_VALID_MINUTES from the end time. Nobody has to press anything; this runs
 * before the meeting lists and the code checks.
 */
async function openDueCodes() {
  await P.ensurePrimeMeetingSchema();
  await db.query(DB,
    `UPDATE commerza_franchise_meetings
     SET attendance_code = meeting_code, code_generated_at = meeting_date + end_time,
         code_expires_at = meeting_date + end_time + make_interval(mins => @mins),
         ended_at = COALESCE(ended_at, meeting_date + end_time), status = 'completed', updated_at = NOW()
     WHERE status = 'scheduled' AND meeting_code IS NOT NULL AND meeting_date + end_time <= LOCALTIMESTAMP`,
    { mins: P.CODE_VALID_MINUTES });
}

/** Gives a code to meetings scheduled before codes were created at scheduling time. */
async function fillMeetingCodes(rows) {
  for (const m of rows) {
    if (m.meeting_code || m.status === 'cancelled') continue;
    const c = await newMeetingCode();
    if (!c) continue;
    const saved = await db.queryOne(DB,
      'UPDATE commerza_franchise_meetings SET meeting_code = COALESCE(meeting_code, @c) WHERE id = @id RETURNING meeting_code', { c, id: m.id });
    m.meeting_code = saved ? saved.meeting_code : c;
  }
}

async function franchiseContact(req) {
  // Town Franchise portal tokens carry franchiseId: name/email live in commerza_franchises. Looking that id up in
  // portal_login (below, for the legacy franchise login) would pick up an unrelated partner's email.
  if (req.user.franchiseId) {
    const fr = await db.queryOne(DB, 'SELECT name, email FROM dbo.commerza_franchises WHERE id = @id', { id: Number(req.user.franchiseId) });
    return { name: String(fr?.name || req.user.name || `Franchise #${franchiseId(req)}`).trim(), email: String(fr?.email || '').trim() };
  }
  let name = String(req.user.name || req.user.username || req.user.loginid || '').trim();
  let email = String(req.user.emailid || '').trim();
  if (!name || !email) {
    const row = await db.queryOne(DB, 'SELECT fname, lname, emailid, loginid FROM portal_login WHERE plid = @id LIMIT 1', { id: franchiseId(req) }).catch(() => null);
    if (row) {
      name = name || [row.fname, row.lname].filter(Boolean).join(' ').trim() || row.loginid || '';
      email = email || String(row.emailid || '').trim();
    }
  }
  return { name: name || `Franchise #${franchiseId(req)}`, email };
}

async function ownMeeting(req, res) {
  const id = optId(req.params.id);
  if (!id) { res.status(404).json({ status: 'false', message: 'Meeting not found' }); return null; }
  const m = await db.queryOne(DB, `${MEETING_SELECT} WHERE m.id = @id AND m.franchise_did = @did`, { id, did: franchiseId(req) });
  if (!m) { res.status(404).json({ status: 'false', message: 'Meeting not found' }); return null; }
  return m;
}

router.get('/api/franchise/meeting-types', ...franchiseGuard, asyncHandler(async (_req, res) => {
  res.json({ status: 'true', meetingTypes: await activeMeetingTypes() });
}));

router.get('/api/franchise/meetings', ...franchiseGuard, asyncHandler(async (req, res) => {
  await openDueCodes();
  const { page, limit, offset } = parsePagination(req.query, 25, 100);
  const status = P.MEETING_STATUSES.includes(String(req.query.status)) ? String(req.query.status) : null;
  const where = `m.franchise_did = @did AND ${whenClause(req.query.when || 'all')} AND (@status::text IS NULL OR m.status = @status)`;
  const params = { did: franchiseId(req), status, limit, offset };
  const [rows, total] = await Promise.all([
    db.query(DB, `SELECT x.*, (SELECT COUNT(*)::int FROM commerza_meeting_attendance a WHERE a.meeting_id = x.id) AS attendees
                  FROM (${MEETING_SELECT} WHERE ${where}) x ORDER BY x.meeting_date DESC, x.start_time DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_franchise_meetings m WHERE ${where}`, params),
  ]);
  await fillMeetingCodes(rows);
  res.json({
    status: 'true',
    meetings: rows.map((m) => meetingOut(m, {
      attendees: Number(m.attendees || 0),
      attendanceCode: m.attendance_code && m.code_expires_at && new Date(m.code_expires_at) > new Date() ? m.attendance_code : null,
      codeExpiresAt: m.code_expires_at,
      meetingCode: m.meeting_code || '',
    })),
    codeValidMinutes: P.CODE_VALID_MINUTES,
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/franchise/meetings', ...franchiseGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const { error, values } = await readMeetingBody(req.body);
  if (error) return bad(res, error);
  const contact = await franchiseContact(req);
  const meetingCode = await newMeetingCode();
  const row = await db.queryOne(DB,
    `INSERT INTO commerza_franchise_meetings
       (franchise_did, franchise_name, franchise_email, meeting_type_id, title, agenda, mode, venue_name, venue_address, landmark,
        sid, state_name, ctid_col, city_name, meeting_date, start_time, end_time, status, pincode, meeting_code)
     VALUES (@did, @fname, @femail, @typeId, @title, @agenda, 'offline', @venueName, @venueAddress, @landmark,
        @sid, @sname, @ctid, @cname, @mdate::date, @stime::time, @etime::time, 'scheduled', @pincode, @meetingCode)
     RETURNING id`,
    { did: franchiseId(req), fname: contact.name, femail: contact.email, meetingCode, ...values });
  const m = await db.queryOne(DB, `${MEETING_SELECT} WHERE m.id = @id`, { id: row.id });
  meetingNotes.meetingScheduled(m);
  res.status(201).json({ status: 'true', message: 'Meeting scheduled. Prime Sellers of these pincodes are being notified.', meeting: meetingOut(m, { meetingCode: m.meeting_code || '' }) });
}));

router.put('/api/franchise/meetings/:id', ...franchiseGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const m = await ownMeeting(req, res);
  if (!m) return;
  if (m.status !== 'scheduled' || m.attendance_code) return bad(res, 'Only a scheduled meeting that has not ended can be edited');
  const { error, values } = await readMeetingBody(req.body);
  if (error) return bad(res, error);
  await db.query(DB,
    `UPDATE commerza_franchise_meetings SET meeting_type_id = @typeId, title = @title, agenda = @agenda, venue_name = @venueName,
       venue_address = @venueAddress, landmark = @landmark, sid = @sid, state_name = @sname, ctid_col = @ctid, city_name = @cname,
       meeting_date = @mdate::date, start_time = @stime::time, end_time = @etime::time, pincode = @pincode, updated_at = NOW(),
       reminder_sent_at = CASE WHEN meeting_date <> @mdate::date THEN NULL ELSE reminder_sent_at END
     WHERE id = @id`,
    { id: m.id, ...values });
  const updated = await db.queryOne(DB, `${MEETING_SELECT} WHERE m.id = @id`, { id: m.id });
  const changed = meetingNotes.changesOf(m, updated).length > 0;
  meetingNotes.meetingUpdated(m, updated);
  res.json({ status: 'true', message: changed ? 'Meeting updated. Prime Sellers are being notified of the change.' : 'Meeting updated', meeting: meetingOut(updated) });
}));

router.post('/api/franchise/meetings/:id/cancel', ...franchiseGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const m = await ownMeeting(req, res);
  if (!m) return;
  if (m.status !== 'scheduled') return bad(res, `A ${m.status} meeting cannot be cancelled`);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  await db.query(DB,
    `UPDATE commerza_franchise_meetings SET status = 'cancelled', cancel_reason = @reason, attendance_code = NULL,
       code_expires_at = NULL, updated_at = NOW() WHERE id = @id`,
    { id: m.id, reason });
  meetingNotes.meetingCancelled(m, reason);
  res.json({ status: 'true', message: 'Meeting cancelled. Prime Sellers are being notified.' });
}));

/**
 * Ends the meeting and issues the attendance code. Allowed on the meeting day once the start time is reached
 * (the franchise ends it when the meeting is over). The code is the one created when the meeting was
 * scheduled. Calling again restarts its validity.
 */
router.post('/api/franchise/meetings/:id/attendance-code', ...franchiseGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const m = await ownMeeting(req, res);
  if (!m) return;
  if (m.status === 'cancelled') return bad(res, 'This meeting was cancelled');
  const now = await nowIst();
  if (m.meeting_date !== now.d) return bad(res, `The attendance code can only be generated on the meeting day (${m.meeting_date})`);
  if (now.t < m.start_time) return bad(res, `The meeting starts at ${m.start_time}; generate the code when the meeting ends`);

  // The code created when the meeting was scheduled (the one the franchise already sees in its list) is used, unless
  // another meeting's live code happens to equal it; then, or for an old meeting without one, a fresh code is issued.
  const codeFree = async (c) => !(await db.scalar(DB,
    'SELECT 1 FROM commerza_franchise_meetings WHERE attendance_code = @c AND code_expires_at > NOW() AND id <> @id LIMIT 1', { c, id: m.id }));
  let code = m.meeting_code && (await codeFree(m.meeting_code)) ? m.meeting_code : '';
  for (let i = 0; i < 10 && !code; i++) {
    const c = P.newAttendanceCode();
    if (await codeFree(c)) code = c;
  }
  if (!code) return res.status(503).json({ status: 'false', message: 'Could not generate a code. Please try again.' });

  const row = await db.queryOne(DB,
    `UPDATE commerza_franchise_meetings
     SET attendance_code = @code, meeting_code = @code, code_generated_at = NOW(),
         code_expires_at = NOW() + make_interval(mins => @mins),
         ended_at = COALESCE(ended_at, NOW()), status = 'completed', updated_at = NOW()
     WHERE id = @id
     RETURNING code_expires_at`,
    { code, mins: P.CODE_VALID_MINUTES, id: m.id });

  res.json({
    status: 'true',
    message: `Show this code / QR to the partners. It is valid for ${P.CODE_VALID_MINUTES} minutes.`,
    meetingId: Number(m.id),
    attendanceCode: code,
    qrPayload: P.qrPayload(m.id, code),
    validMinutes: P.CODE_VALID_MINUTES,
    expiresAt: row.code_expires_at,
  });
}));

/** Who scanned in. Descriptions are deliberately not returned to the franchise. */
router.get('/api/franchise/meetings/:id/attendance', ...franchiseGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const m = await ownMeeting(req, res);
  if (!m) return;
  const rows = await db.query(DB,
    `SELECT id, partner_name, partner_login, partner_phone, partner_city, prime_level, attendance_type, scanned_via, scanned_at
     FROM commerza_meeting_attendance WHERE meeting_id = @id ORDER BY scanned_at`,
    { id: m.id });
  res.json({
    status: 'true',
    meeting: meetingOut(m),
    attendance: rows.map((r) => ({
      id: Number(r.id),
      partnerName: r.partner_name,
      partnerLogin: r.partner_login,
      partnerPhone: r.partner_phone,
      partnerCity: r.partner_city,
      primeLevel: P.PRIME_LEVELS[r.prime_level]?.label || r.prime_level,
      attendanceType: P.ATTENDANCE_TYPES[r.attendance_type] || r.attendance_type,
      scannedVia: r.scanned_via,
      scannedAt: r.scanned_at,
    })),
  });
}));

// ======================================================================================
// Partner (Prime Seller)
// ======================================================================================

/** Loads the partner's Prime record into req.prime, or answers 403 PRIME_REQUIRED. */
const requirePrime = asyncHandler(async (req, res, next) => {
  const prime = await P.getPartnerPrime(Number(req.user.pmid));
  if (!prime) {
    const app = await P.getPartnerPrimeApplication(Number(req.user.pmid));
    const message = app?.status === 'pending'
      ? 'Your Prime Seller registration is waiting for admin approval. Meetings open once it is approved.'
      : app?.status === 'rejected'
        ? `Your Prime Seller registration was not approved${app.rejectReason ? `: ${app.rejectReason}` : '.'}`
        : 'This menu is only for partners registered as Prime Seller.';
    return res.status(403).json({ status: 'false', code: 'PRIME_REQUIRED', message });
  }
  req.prime = prime;
  req.access = await P.partnerPincodeAccess(prime);
  return next();
});

/** Meetings a partner may see: own state for PRIME, everywhere for PRIME_PLUS. Never cancelled ones. */
function scopeClause(prime) {
  return prime.primeLevel === 'PRIME_PLUS' ? "m.status <> 'cancelled'" : "m.status <> 'cancelled' AND m.sid = @primeSid";
}

router.get('/api/partner/prime/status', ...partnerGuard, asyncHandler(async (req, res) => {
  const application = await P.getPartnerPrimeApplication(Number(req.user.pmid));
  const approved = application && application.status === 'approved'
    && (!application.expiresAt || new Date(application.expiresAt) > new Date())
    ? application
    : null;
  res.json({ status: 'true', isPrime: Boolean(approved), prime: approved, application });
}));

router.get('/api/partner/prime/meeting-types', ...partnerGuard, requirePrime, asyncHandler(async (_req, res) => {
  res.json({ status: 'true', meetingTypes: await activeMeetingTypes() });
}));

router.get('/api/partner/prime/meetings', ...partnerGuard, requirePrime, asyncHandler(async (req, res) => {
  await openDueCodes();
  const prime = req.prime;
  const { page, limit, offset } = parsePagination(req.query, 20, 100);
  const typeId = optId(req.query.typeId);
  const cityId = optId(req.query.cityId);
  const stateId = prime.primeLevel === 'PRIME_PLUS' ? optId(req.query.stateId) : null;
  const where = `${scopeClause(prime)} AND ${whenClause(req.query.when)}
    AND (@typeId::int IS NULL OR m.meeting_type_id = @typeId)
    AND (@stateId::int IS NULL OR m.sid = @stateId)
    AND (@cityId::int IS NULL OR m.ctid_col = @cityId)`;
  const params = { primeSid: prime.stateId, typeId, stateId, cityId, pmid: Number(req.user.pmid), limit, offset };
  const past = String(req.query.when || '').toLowerCase() === 'past';
  const [rows, total] = await Promise.all([
    db.query(DB,
      `SELECT x.*, a.scanned_at AS my_scanned_at
       FROM (${MEETING_SELECT} WHERE ${where}) x
       LEFT JOIN commerza_meeting_attendance a ON a.meeting_id = x.id AND a.pmid = @pmid
       ORDER BY x.meeting_date ${past ? 'DESC' : 'ASC'}, x.start_time ${past ? 'DESC' : 'ASC'}
       LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_franchise_meetings m WHERE ${where}`, params),
  ]);
  res.json({
    status: 'true',
    prime,
    myPincodes: [...req.access.pincodes],
    meetings: rows.map((m) => meetingOut(m, {
      attended: Boolean(m.my_scanned_at),
      attendedAt: m.my_scanned_at || null,
      canAccess: canAttend(m, req.access),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

/**
 * Meetings in the partner's scope that the franchise has ended and whose attendance code is still valid, with the
 * code, so the partner page can show the franchise's QR directly. Already-attended meetings are flagged.
 */
router.get('/api/partner/prime/meetings/active-codes', ...partnerGuard, requirePrime, asyncHandler(async (req, res) => {
  await openDueCodes();
  const prime = req.prime;
  const rows = await db.query(DB,
    `SELECT x.*, a.scanned_at AS my_scanned_at
     FROM (${MEETING_SELECT} WHERE ${scopeClause(prime)} AND m.status = 'completed'
           AND m.attendance_code IS NOT NULL AND m.code_expires_at > NOW()) x
     LEFT JOIN commerza_meeting_attendance a ON a.meeting_id = x.id AND a.pmid = @pmid
     ORDER BY x.code_generated_at DESC
     LIMIT 20`,
    { primeSid: prime.stateId, pmid: Number(req.user.pmid) });
  res.json({
    status: 'true',
    meetings: rows.filter((m) => canAttend(m, req.access)).map((m) => meetingOut(m, {
      attended: Boolean(m.my_scanned_at),
      attendedAt: m.my_scanned_at || null,
      canAccess: true,
      attendanceCode: m.attendance_code,
      qrPayload: P.qrPayload(m.id, m.attendance_code),
      codeExpiresAt: m.code_expires_at,
    })),
  });
}));

/** Finds the meeting for a typed code / scanned QR, checking validity and the partner's scope. */
async function meetingForCode(req, input) {
  const parsed = P.parseAttendanceInput(input);
  if (!/^[A-Z0-9]{4,12}$/.test(parsed.code)) return { error: 'Enter the attendance code shown by the franchise', status: 400 };
  await openDueCodes();
  const m = await db.queryOne(DB,
    `${MEETING_SELECT}
     WHERE m.attendance_code = @code AND m.code_expires_at > NOW() AND m.status = 'completed'
       AND (@mid::int IS NULL OR m.id = @mid)
     LIMIT 1`,
    { code: parsed.code, mid: parsed.meetingId });
  if (!m) return { error: `Invalid or expired code. The meeting code works from the meeting's end time, for ${P.CODE_VALID_MINUTES} minutes.`, status: 400 };
  if (req.prime.primeLevel !== 'PRIME_PLUS' && Number(m.sid) !== req.prime.stateId) {
    return { error: `This meeting is in ${m.state_name}. As a Prime Seller you can attend trade tables in ${req.prime.stateName} only.`, status: 403 };
  }
  if (!canAttend(m, req.access)) {
    return {
      error: `You do not have access to meetings in pincode ${meetingPins(m).join(', ') || '(not set)'}. Request access to one of these pincodes on the Meetings page; admin approves it.`,
      status: 403,
      code: 'PINCODE_ACCESS_REQUIRED',
    };
  }
  const already = await db.queryOne(DB, 'SELECT scanned_at FROM commerza_meeting_attendance WHERE meeting_id = @id AND pmid = @pmid',
    { id: m.id, pmid: Number(req.user.pmid) });
  return { meeting: m, via: parsed.via, alreadyAttendedAt: already ? already.scanned_at : null };
}

router.post('/api/partner/prime/meetings/verify-code', ...partnerGuard, codeLimiter, requirePrime, asyncHandler(async (req, res) => {
  const r = await meetingForCode(req, req.body?.code);
  if (r.error) return res.status(r.status).json({ status: 'false', message: r.error, ...(r.code ? { code: r.code } : {}) });
  res.json({
    status: 'true',
    meeting: meetingOut(r.meeting),
    alreadyAttended: Boolean(r.alreadyAttendedAt),
    attendedAt: r.alreadyAttendedAt,
    attendanceTypes: Object.entries(P.ATTENDANCE_TYPES).map(([value, label]) => ({ value, label })),
  });
}));

router.post('/api/partner/prime/meetings/attend', ...partnerGuard, codeLimiter, requirePrime, asyncHandler(async (req, res) => {
  if (req.user.isStaff && req.user.role !== 'owner') {
    return res.status(403).json({ status: 'false', message: 'Only the partner account owner can mark meeting attendance.' });
  }
  const b = req.body || {};
  const err = firstError([
    checkText(b.previousBenefit, 'Benefit / profit from the previous meeting', { required: true, min: 5, max: 2000 }),
    checkText(b.expectedProfit, "Profit expected from today's meeting", { required: true, min: 5, max: 2000 }),
  ]);
  if (err) return bad(res, err);
  const attendanceType = String(b.attendanceType || 'regular').toLowerCase();
  if (!P.ATTENDANCE_TYPES[attendanceType]) return bad(res, 'Attendance type must be Regular or Invitee');

  const r = await meetingForCode(req, b.code);
  if (r.error) return res.status(r.status).json({ status: 'false', message: r.error, ...(r.code ? { code: r.code } : {}) });
  if (r.alreadyAttendedAt) return res.status(409).json({ status: 'false', message: 'You have already marked attendance for this meeting.' });

  const pmid = Number(req.user.pmid);
  const owner = await db.queryOne(DB,
    `SELECT pl.plid, pl.loginid, pl.fname, pl.lname, pl.emailid, pl.phone, pm.companyname
     FROM portal_login pl LEFT JOIN portal_master pm ON pm.pmid = pl.pmid
     WHERE pl.pmid = @pmid ORDER BY (pl.plid = @plid) DESC, pl.plid ASC LIMIT 1`,
    { pmid, plid: Number(req.user.plid) });
  const name = [owner?.fname, owner?.lname].filter(Boolean).join(' ').trim() || owner?.companyname || String(req.user.userName || '');

  const row = await db.queryOne(DB,
    `INSERT INTO commerza_meeting_attendance
       (meeting_id, pmid, plid, partner_name, partner_login, partner_email, partner_phone, partner_city, prime_level,
        attendance_type, previous_meeting_benefit, today_expected_profit, scanned_via)
     VALUES (@mid, @pmid, @plid, @name, @login, @email, @phone, @city, @level, @atype, @prev, @expected, @via)
     ON CONFLICT (meeting_id, pmid) DO NOTHING
     RETURNING id, scanned_at`,
    {
      mid: r.meeting.id,
      pmid,
      plid: Number(req.user.plid),
      name,
      login: String(owner?.loginid || req.user.userName || ''),
      email: String(owner?.emailid || ''),
      phone: String(owner?.phone || ''),
      city: req.prime.cityName || [req.prime.pincode, req.prime.stateName].filter(Boolean).join(', '),
      level: req.prime.primeLevel,
      atype: attendanceType,
      prev: String(b.previousBenefit).trim(),
      expected: String(b.expectedProfit).trim(),
      via: r.via,
    });
  if (!row) return res.status(409).json({ status: 'false', message: 'You have already marked attendance for this meeting.' });

  // Mail admin (with descriptions) and the franchise (scan details only) without holding up the response.
  setImmediate(() => { P.sendAttendanceMails(Number(row.id)); });

  res.status(201).json({
    status: 'true',
    message: 'Attendance recorded. Admin and the franchise have been notified.',
    attendance: { id: Number(row.id), scannedAt: row.scanned_at, meeting: meetingOut(r.meeting) },
  });
}));

router.get('/api/partner/prime/pincode-access', ...partnerGuard, requirePrime, asyncHandler(async (req, res) => {
  res.json({
    status: 'true',
    ownPincode: req.prime.pincode || '',
    ownPlace: [req.prime.cityName, req.prime.stateName].filter(Boolean).join(', '),
    pincodes: [...req.access.pincodes],
    requests: req.access.requests,
  });
}));

router.post('/api/partner/prime/pincode-access', ...partnerGuard, requirePrime, asyncHandler(async (req, res) => {
  if (req.user.isStaff && req.user.role !== 'owner') {
    return res.status(403).json({ status: 'false', message: 'Only the partner account owner can request pincode access.' });
  }
  const pin = await P.resolvePincode(req.body?.pincode);
  if (pin.error) return bad(res, pin.error);
  if (req.prime.primeLevel !== 'PRIME_PLUS' && pin.stateId !== req.prime.stateId) {
    return bad(res, `Pincode ${pin.pincode} is in ${pin.stateName}. As a Prime Seller you can attend trade tables in ${req.prime.stateName} only.`);
  }
  if (req.access.pincodes.has(pin.pincode)) return bad(res, `You already have access to ${pin.pincode}`);
  const existing = req.access.requests.find((r) => r.pincode === pin.pincode);
  if (existing && existing.status === 'pending') return bad(res, `Your request for ${pin.pincode} is already waiting for admin approval`);
  const pending = req.access.requests.filter((r) => r.status === 'pending').length;
  if (pending >= 5) return bad(res, 'You have 5 requests waiting for approval. Wait for admin to review them first.');
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  const place = [pin.area, pin.district, pin.stateName].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  await db.query(DB,
    `INSERT INTO commerza_prime_pincode_access (pmid, pincode, place, state_name, reason, status)
     VALUES (@pmid, @pincode, @place, @sname, @reason, 'pending')
     ON CONFLICT (pmid, pincode) DO UPDATE SET status = 'pending', place = EXCLUDED.place, state_name = EXCLUDED.state_name,
       reason = EXCLUDED.reason, reject_reason = '', requested_at = NOW(), reviewed_at = NULL, reviewed_by = ''`,
    { pmid: req.prime.pmid, pincode: pin.pincode, place, sname: pin.stateName, reason });
  res.status(201).json({ status: 'true', message: `Request for pincode ${pin.pincode} (${place}) sent to admin for approval.` });
}));

router.get('/api/partner/prime/attendance', ...partnerGuard, requirePrime, asyncHandler(async (req, res) => {
  const { page, limit, offset } = parsePagination(req.query, 20, 100);
  const params = { pmid: Number(req.user.pmid), limit, offset };
  const [rows, total] = await Promise.all([
    db.query(DB,
      `SELECT x.*, a.id AS attendance_id, a.attendance_type, a.previous_meeting_benefit, a.today_expected_profit, a.scanned_at
       FROM commerza_meeting_attendance a
       JOIN (${MEETING_SELECT}) x ON x.id = a.meeting_id
       WHERE a.pmid = @pmid ORDER BY a.scanned_at DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, 'SELECT COUNT(*)::int FROM commerza_meeting_attendance WHERE pmid = @pmid', params),
  ]);
  res.json({
    status: 'true',
    attendance: rows.map((r) => ({
      id: Number(r.attendance_id),
      attendanceType: P.ATTENDANCE_TYPES[r.attendance_type] || r.attendance_type,
      previousBenefit: r.previous_meeting_benefit,
      expectedProfit: r.today_expected_profit,
      scannedAt: r.scanned_at,
      meeting: meetingOut(r),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

// ======================================================================================
// Admin (backoffice): every attendance with descriptions
// ======================================================================================

router.get('/api/admin/meeting-types', ...adminGuard, asyncHandler(async (_req, res) => {
  res.json({ status: 'true', meetingTypes: await activeMeetingTypes() });
}));

function adminDateFilters(q) {
  const from = DATE_RE.test(String(q.from || '')) ? String(q.from) : null;
  const to = DATE_RE.test(String(q.to || '')) ? String(q.to) : null;
  return { from, to };
}

router.get('/api/admin/franchise-meetings', ...adminGuard, asyncHandler(async (req, res) => {
  await openDueCodes();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const { from, to } = adminDateFilters(req.query);
  const status = P.MEETING_STATUSES.includes(String(req.query.status)) ? String(req.query.status) : null;
  const search = String(req.query.search || '').trim();
  const where = `(@typeId::int IS NULL OR m.meeting_type_id = @typeId)
    AND (@status::text IS NULL OR m.status = @status)
    AND (@from::date IS NULL OR m.meeting_date >= @from::date)
    AND (@to::date IS NULL OR m.meeting_date <= @to::date)
    AND (@search = '' OR m.title ILIKE '%' || @search || '%' OR m.franchise_name ILIKE '%' || @search || '%'
         OR m.city_name ILIKE '%' || @search || '%' OR m.venue_name ILIKE '%' || @search || '%')`;
  const params = { typeId: optId(req.query.meetingTypeId), status, from, to, search, limit, offset };
  const [rows, total] = await Promise.all([
    db.query(DB, `SELECT x.*, (SELECT COUNT(*)::int FROM commerza_meeting_attendance a WHERE a.meeting_id = x.id) AS attendees
                  FROM (${MEETING_SELECT} WHERE ${where}) x ORDER BY x.meeting_date DESC, x.start_time DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int FROM commerza_franchise_meetings m WHERE ${where}`, params),
  ]);
  res.json({
    status: 'true',
    meetings: rows.map((m) => meetingOut(m, {
      attendees: Number(m.attendees || 0),
      cancelReason: m.cancel_reason || '',
      // Meeting code, created at scheduling (partners scan / type it once the franchise ends the meeting); live while valid.
      attendanceCode: m.attendance_code || m.meeting_code || '',
      codeLive: Boolean(m.attendance_code && m.code_expires_at && new Date(m.code_expires_at) > new Date()),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

router.get('/api/admin/meeting-attendance', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const { from, to } = adminDateFilters(req.query);
  const search = String(req.query.search || '').trim();
  const where = `(@typeId::int IS NULL OR x.meeting_type_id = @typeId)
    AND (@meetingId::int IS NULL OR x.id = @meetingId)
    AND (@from::date IS NULL OR x.meeting_date::date >= @from::date)
    AND (@to::date IS NULL OR x.meeting_date::date <= @to::date)
    AND (@search = '' OR a.partner_name ILIKE '%' || @search || '%' OR a.partner_login ILIKE '%' || @search || '%'
         OR x.title ILIKE '%' || @search || '%' OR x.franchise_name ILIKE '%' || @search || '%' OR x.city_name ILIKE '%' || @search || '%')`;
  const params = { typeId: optId(req.query.meetingTypeId), meetingId: optId(req.query.meetingId), from, to, search, limit, offset };
  const base = `FROM commerza_meeting_attendance a JOIN (${MEETING_SELECT}) x ON x.id = a.meeting_id WHERE ${where}`;
  const [rows, total] = await Promise.all([
    db.query(DB, `SELECT x.*, a.id AS attendance_id, a.partner_name, a.partner_login, a.partner_email, a.partner_phone, a.partner_city,
                         a.prime_level, a.attendance_type, a.previous_meeting_benefit, a.today_expected_profit, a.scanned_via, a.scanned_at,
                         a.admin_mail_sent, a.franchise_mail_sent
                  ${base} ORDER BY a.scanned_at DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${base}`, params),
  ]);
  res.json({
    status: 'true',
    attendance: rows.map((r) => ({
      id: Number(r.attendance_id),
      partnerName: r.partner_name,
      partnerLogin: r.partner_login,
      partnerEmail: r.partner_email,
      partnerPhone: r.partner_phone,
      partnerCity: r.partner_city,
      primeLevel: P.PRIME_LEVELS[r.prime_level]?.label || r.prime_level,
      attendanceType: P.ATTENDANCE_TYPES[r.attendance_type] || r.attendance_type,
      previousBenefit: r.previous_meeting_benefit,
      expectedProfit: r.today_expected_profit,
      scannedVia: r.scanned_via,
      scannedAt: r.scanned_at,
      adminMailSent: Boolean(r.admin_mail_sent),
      franchiseMailSent: Boolean(r.franchise_mail_sent),
      meeting: meetingOut(r),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

// ======================================================================================
// Admin (backoffice): Prime Seller categories, registrations and pincode requests
// ======================================================================================

const adminName = (req) => String(req.user?.userName || req.user?.staffId || 'admin');

/** ?status= filter for review lists (pending / approved / rejected), or null for all. */
const statusFilter = (q) => (P.PRIME_STATUSES.includes(String(q.status)) ? String(q.status) : null);

/** First login of a partner account, joined as pl.* (name, login, phone, email). */
const PARTNER_LOGIN_JOIN = (pmidCol) =>
  `LEFT JOIN LATERAL (SELECT loginid, fname, lname, phone, emailid FROM portal_login WHERE pmid = ${pmidCol} ORDER BY plid LIMIT 1) pl ON true`;

/** Search across the joined partner login. */
const PARTNER_SEARCH = `pl.loginid ILIKE '%' || @search || '%' OR pl.phone ILIKE '%' || @search || '%' OR pl.emailid ILIKE '%' || @search || '%'
         OR (pl.fname || ' ' || COALESCE(pl.lname, '')) ILIKE '%' || @search || '%'`;

/** Latest payment matching `cond` (on alias x), joined as pay.* ; select it with PAYMENT_COLS, read it with paymentOut. */
const PAYMENT_JOIN = (cond) =>
  `LEFT JOIN LATERAL (SELECT * FROM commerza_prime_payments x WHERE ${cond} ORDER BY x.id DESC LIMIT 1) pay ON true`;
const PAYMENT_COLS = `pay.id AS pay_id, pay.amount AS pay_amount, pay.payment_mode AS pay_mode, pay.reference_no AS pay_ref,
       to_char(pay.paid_on, 'YYYY-MM-DD') AS pay_on, pay.notes AS pay_notes, pay.collected_by AS pay_by, pay.created_at AS pay_at`;

function paymentOut(r) {
  if (!r.pay_id) return null;
  return {
    id: Number(r.pay_id),
    amount: Number(r.pay_amount),
    paymentMode: r.pay_mode,
    paymentModeLabel: P.PAYMENT_MODES[r.pay_mode] || r.pay_mode,
    referenceNo: r.pay_ref || '',
    paidOn: r.pay_on,
    notes: r.pay_notes || '',
    collectedBy: r.pay_by || '',
    recordedAt: r.pay_at,
  };
}

const partnerOut = (r) => ({
  partnerName: [r.fname, r.lname].filter(Boolean).join(' ').trim() || r.companyname || '',
  login: r.loginid || '',
  phone: r.phone || '',
  email: r.emailid || '',
});

async function statusCounts(table, where = 'TRUE') {
  const rows = await db.query(DB, `SELECT status, COUNT(*)::int AS n FROM ${table} WHERE ${where} GROUP BY status`);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

/**
 * The two things admin reviews. Both are approved only together with a collected payment, and rejected with a reason.
 *   registration: a Prime Seller signup (commerza_partner_prime, key pmid)
 *   pincode:      a request to attend meetings in another pincode (commerza_prime_pincode_access, key id)
 */
const REVIEWS = {
  registration: { table: 'commerza_partner_prime', key: 'pmid', purpose: 'registration', notFound: 'Prime Seller registration not found' },
  pincode: { table: 'commerza_prime_pincode_access', key: 'id', purpose: 'pincode_access', notFound: 'Request not found' },
};

async function loadReview(kind, req, res) {
  await P.ensurePrimeMeetingSchema();
  const { table, key, notFound } = REVIEWS[kind];
  const id = optId(req.params.id);
  const row = id
    ? await db.queryOne(DB,
      kind === 'registration'
        ? `SELECT p.*, c.name AS category_name FROM ${table} p LEFT JOIN commerza_prime_categories c ON c.id = p.category_id
           WHERE p.${key} = @id AND p.is_active = true`
        : `SELECT * FROM ${table} WHERE ${key} = @id`,
      { id })
    : null;
  if (!row) res.status(404).json({ status: 'false', message: notFound });
  return row;
}

function setReviewSql(kind) {
  const { table, key } = REVIEWS[kind];
  const touch = kind === 'registration' ? ', updated_at = NOW()' : '';
  return `UPDATE ${table} SET status = @status, reject_reason = @reason, reviewed_at = NOW(), reviewed_by = @by${touch} WHERE ${key} = @key`;
}

/** Validates the payment admin collected. Returns { error } or { values }. */
async function readPaymentBody(b = {}) {
  const amount = Math.round(Number(b.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Enter the amount collected' };
  if (amount > 10000000) return { error: 'Amount is too large' };
  const mode = String(b.paymentMode || '').toLowerCase();
  if (!P.PAYMENT_MODES[mode]) return { error: 'Select how the payment was collected' };
  const referenceNo = String(b.referenceNo || '').trim().slice(0, 80);
  if (mode !== 'cash' && referenceNo.length < 3) return { error: `Enter the ${P.PAYMENT_MODES[mode]} reference / transaction number` };
  const paidOn = String(b.paidOn || '').trim();
  if (!DATE_RE.test(paidOn)) return { error: 'Payment date is required' };
  const now = await nowIst();
  if (paidOn > now.d) return { error: 'Payment date cannot be in the future' };
  return { values: { amount, mode, referenceNo, paidOn, notes: String(b.notes || '').trim().slice(0, 300) } };
}

/** Records the payment and approves the row in one transaction. Answers the request; returns the amount or null. */
async function approveWithPayment(kind, req, res, row, { pincode = null, accessId = null } = {}) {
  if (row.status === 'approved') { bad(res, 'Already approved'); return null; }
  const { error, values } = await readPaymentBody(req.body);
  if (error) { bad(res, error); return null; }
  let primePackage = null;
  if (kind === 'registration' && !req.body?.packageId) {
    bad(res, 'Select an active Prime Seller package');
    return null;
  }
  if (kind === 'registration') {
    primePackage = await db.queryOne(
      DB,
      `SELECT p.*, ${packageOfferProjection('p')}
       FROM commerza_prime_packages p WHERE p.id = @id AND p.is_active = true`,
      { id: optId(req.body.packageId) }
    );
    if (!primePackage) { bad(res, 'Select an active Prime Seller package'); return null; }
  }
  const by = adminName(req);
  let paymentId = null;
  try {
    await db.tx(DB, async (t) => {
      const payment = await t.queryOne(
        `INSERT INTO commerza_prime_payments (
           pmid, amount, payment_mode, reference_no, paid_on, notes, collected_by, purpose, access_id, pincode, package_id,
           list_price, offer_price, offer_started_at, offer_ends_at
         ) VALUES (
           @pmid, @amount, @mode, @referenceNo, @paidOn::date, @notes, @by, @purpose, @accessId, @pincode, @packageId,
           @listPrice, @offerPrice, @offerStartedAt, @offerEndsAt
         ) RETURNING id`,
        {
          pmid: row.pmid, by, purpose: REVIEWS[kind].purpose, accessId, pincode, packageId: primePackage?.id || null,
          listPrice: primePackage ? Number(primePackage.price) : null,
          offerPrice: primePackage?.offer_active ? Number(primePackage.offer_price) : null,
          offerStartedAt: primePackage?.offer_active ? primePackage.offer_starts_at : null,
          offerEndsAt: primePackage?.offer_active ? primePackage.offer_ends_at : null,
          ...values,
        });
      paymentId = payment.id;
      await t.query(setReviewSql(kind), { status: 'approved', reason: '', by, key: row[REVIEWS[kind].key] });
      if (kind === 'registration') {
        await t.query(
          `UPDATE commerza_partner_prime
           SET package_id = @packageId, starts_at = NOW(), bonus_days = @bonusDays,
               effective_days = @effectiveDays, features_json = @features::jsonb,
               expires_at = NOW() + (@effectiveDays::int * INTERVAL '1 day')
           WHERE pmid = @pmid`,
          {
            pmid: row.pmid,
            packageId: primePackage?.id || null,
            bonusDays: Number(primePackage?.bonus_days || 0),
            effectiveDays: Number(primePackage?.duration_days || 365) + Number(primePackage?.bonus_days || 0),
            features: JSON.stringify(primePackage?.features_json || []),
          }
        );
      }
    });
  } catch (e) {
    if (e && e.code === '23505') { res.status(409).json({ status: 'false', message: 'Another partner holds this category in this pincode.' }); return null; }
    throw e;
  }
  if (primePackage && paymentId) {
    // Referral commission uses the regular package price, capped at the amount collected.
    await payReferralCommission({
      source: 'prime_seller', purchaseId: paymentId, buyerPmid: Number(row.pmid), package: primePackage,
      amountPaid: values.amount, commissionBaseAmount: Number(primePackage.price || 0),
    });
  }
  return values.amount;
}

/** Rejects (or withdraws) the row with the reason from the body. Answers the request on a bad reason; returns true when done. */
async function rejectWithReason(kind, req, res, row) {
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (reason.length < 3) { bad(res, 'Give a reason for rejecting'); return false; }
  await db.query(DB, setReviewSql(kind), { status: 'rejected', reason, by: adminName(req), key: row[REVIEWS[kind].key] });
  return true;
}

router.get('/api/admin/prime-payment-modes', ...adminGuard, (_req, res) => {
  res.json({ status: 'true', paymentModes: Object.entries(P.PAYMENT_MODES).map(([value, label]) => ({ value, label })) });
});

router.get('/api/admin/prime-packages', ...adminGuard, asyncHandler(async (_req, res) => {
  await P.ensurePrimeMeetingSchema();
  const packages = await db.query(
    DB,
    `SELECT p.*, ${packageOfferProjection('p')}
     FROM commerza_prime_packages p ORDER BY p.sort_order, p.id`
  );
  res.json({ status: 'true', packages });
}));

router.post('/api/admin/prime-packages', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const code = String(b.code || '').trim().toUpperCase();
  const description = String(b.description || '').trim();
  const price = Number(b.price);
  const durationDays = Number(b.durationDays ?? 365);
  const bonusDays = Number(b.bonusDays ?? 0);
  const sortOrder = Number(b.sortOrder ?? 0);
  const maxProducts = Number(b.maxProducts);
  const features = Array.isArray(b.features) ? b.features.map((feature) => String(feature).trim()).filter(Boolean) : [];
  const offer = resolveOfferChange(b, price);
  const referral = readPackageCommissions(b);
  const tax = readPackageTax(b);
  const error = firstError([
    referral.error || null,
    tax.error || null,
    checkText(code, 'Package code', { required: true, min: 2, max: 40 }),
    checkText(name, 'Package name', { required: true, min: 2, max: 120 }),
    checkText(description, 'Description', { required: false, max: 500 }),
    Number.isFinite(price) && price >= 0 && price <= 10000000 ? null : 'Package price must be between 0 and 10000000',
    Number.isInteger(durationDays) && durationDays >= 1 && durationDays <= 3650 ? null : 'Duration must be between 1 and 3650 days',
    Number.isInteger(bonusDays) && bonusDays >= 0 && bonusDays <= 3650 ? null : 'Bonus days must be between 0 and 3650',
    Number.isInteger(maxProducts) && maxProducts >= 1 && maxProducts <= 100000 ? null : 'Maximum products is required (1 to 100000)',
    offer.error || null,
  ]);
  if (error) return bad(res, error);
  const row = await db.queryOne(DB,
    `INSERT INTO commerza_prime_packages (
       code, name, description, price, duration_days, bonus_days, offer_price, offer_starts_at, offer_ends_at,
       features_json, sort_order, is_active, referral_commission_type, referral_commission_value,
       generation_commission_type, generation_commission_value, buyer_cashback_type, buyer_cashback_value,
       hsn_code, gst_rate, max_products
     ) VALUES (
       @code, @name, @description, @price, @days, @bonus, @offerPrice,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END,
       CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END,
       @features::jsonb, @sort, @active, @refType, @refValue,
       @genType, @genValue, @cbType, @cbValue, @hsn, @gst, @maxProducts
     ) RETURNING *`,
    {
      hsn: tax.hsnCode, gst: tax.gstRate, maxProducts,
      code, name, description, price, days: durationDays, bonus: bonusDays,
      offerPrice: offer.offerPrice, offerDays: offer.offerDays,
      features: JSON.stringify(features), sort: Number.isInteger(sortOrder) ? sortOrder : 0, active: b.isActive !== false,
      refType: referral.type, refValue: referral.value,
      genType: referral.generationType, genValue: referral.generationValue,
      cbType: referral.cashbackType, cbValue: referral.cashbackValue,
    });
  res.status(201).json({ status: 'true', pkg: row });
}));

router.put('/api/admin/prime-packages/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const id = optId(req.params.id);
  if (!id) return res.status(404).json({ status: 'false', message: 'Package not found' });
  const b = req.body || {};
  const name = b.name === undefined ? null : String(b.name || '').trim();
  const code = b.code === undefined ? null : String(b.code || '').trim().toUpperCase();
  const description = b.description === undefined ? null : String(b.description || '').trim();
  const price = b.price === undefined ? null : Number(b.price);
  const durationDays = b.durationDays === undefined ? null : Number(b.durationDays);
  const bonusDays = b.bonusDays === undefined ? null : Number(b.bonusDays);
  const features = Array.isArray(b.features) ? JSON.stringify(b.features.map((feature) => String(feature).trim()).filter(Boolean)) : null;
  const sortOrder = b.sortOrder === undefined ? null : Number(b.sortOrder);
  const maxProducts = b.maxProducts === undefined ? null : Number(b.maxProducts);
  const current = await db.queryOne(
    DB,
    `SELECT price, offer_price, referral_commission_type, referral_commission_value,
            (offer_price IS NOT NULL AND offer_starts_at <= NOW() AND offer_ends_at > NOW()) AS offer_active
     FROM commerza_prime_packages WHERE id = @id`,
    { id }
  );
  if (!current) return res.status(404).json({ status: 'false', message: 'Package not found' });
  const referral = referralCommissionUpdate(current, b);
  if (referral.error) return bad(res, referral.error);
  const regularPrice = price === null ? Number(current.price) : price;
  const offer = resolveOfferChange(b, regularPrice);
  if (offer.error) return bad(res, offer.error);
  const resultingOfferPrice = offer.changed
    ? offer.offerPrice
    : (current.offer_active ? Number(current.offer_price) : null);
  if (resultingOfferPrice !== null && resultingOfferPrice >= regularPrice) {
    return bad(res, 'Update or clear the offer price before lowering the regular package price');
  }
  const tax = readPackageTax(b, { partial: true });
  const error = firstError([
    tax.error || null,
    name !== null ? checkText(name, 'Package name', { required: true, min: 2, max: 120 }) : null,
    code !== null ? checkText(code, 'Package code', { required: true, min: 2, max: 40 }) : null,
    description !== null ? checkText(description, 'Description', { required: false, max: 500 }) : null,
    price !== null && (!Number.isFinite(price) || price < 0 || price > 10000000) ? 'Package price must be between 0 and 10000000' : null,
    durationDays !== null && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3650) ? 'Duration must be between 1 and 3650 days' : null,
    bonusDays !== null && (!Number.isInteger(bonusDays) || bonusDays < 0 || bonusDays > 3650) ? 'Bonus days must be between 0 and 3650' : null,
    maxProducts !== null && !(Number.isInteger(maxProducts) && maxProducts >= 1 && maxProducts <= 100000)
      ? 'Maximum products is required (1 to 100000)' : null,
  ]);
  if (error) return bad(res, error);
  const row = await db.queryOne(DB,
    `UPDATE commerza_prime_packages
     SET code = COALESCE(@code, code), name = COALESCE(@name, name),
         description = COALESCE(@description, description), price = COALESCE(@price, price),
         duration_days = COALESCE(@days, duration_days), bonus_days = COALESCE(@bonus, bonus_days),
         offer_price = CASE WHEN @offerChanged THEN @offerPrice ELSE offer_price END,
         offer_starts_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() END ELSE offer_starts_at END,
         offer_ends_at = CASE WHEN @offerChanged THEN CASE WHEN @offerPrice::numeric IS NULL THEN NULL ELSE NOW() + (@offerDays || ' days')::interval END ELSE offer_ends_at END,
         features_json = COALESCE(@features::jsonb, features_json), sort_order = COALESCE(@sort, sort_order),
         max_products = COALESCE(@maxProducts::int, max_products),
         is_active = COALESCE(@active, is_active), updated_at = NOW(),
         referral_commission_type = COALESCE(referral_commission_type, @refType),
         referral_commission_value = CASE WHEN referral_commission_type IS NULL THEN @refValue ELSE referral_commission_value END,
         generation_commission_type = CASE WHEN @genChanged THEN @genType ELSE generation_commission_type END,
         generation_commission_value = CASE WHEN @genChanged THEN @genValue ELSE generation_commission_value END,
         buyer_cashback_type = CASE WHEN @cbChanged THEN @cbType ELSE buyer_cashback_type END,
         buyer_cashback_value = CASE WHEN @cbChanged THEN @cbValue ELSE buyer_cashback_value END,
         hsn_code = COALESCE(@hsn, hsn_code),
         gst_rate = COALESCE(@gst::numeric, gst_rate)
     WHERE id = @id RETURNING *`,
    {
      hsn: tax.hsnCode, gst: tax.gstRate,
      id, code, name, description, price, days: durationDays, bonus: bonusDays,
      offerChanged: offer.changed, offerPrice: offer.offerPrice, offerDays: offer.offerDays,
      features, maxProducts, sort: Number.isInteger(sortOrder) ? sortOrder : null, active: b.isActive === undefined ? null : Boolean(b.isActive),
      refType: referral.type ?? null, refValue: referral.value ?? null,
      genChanged: referral.generationType !== undefined,
      genType: referral.generationType ?? null, genValue: referral.generationValue ?? null,
      cbChanged: referral.cashbackType !== undefined,
      cbType: referral.cashbackType ?? null, cbValue: referral.cashbackValue ?? null,
    });
  if (!row) return res.status(404).json({ status: 'false', message: 'Package not found' });
  res.json({ status: 'true', pkg: row });
}));

// ---- categories ----

router.get('/api/admin/prime-categories', ...adminGuard, asyncHandler(async (_req, res) => {
  await P.ensurePrimeMeetingSchema();
  const rows = await db.query(DB,
    `SELECT c.*,
            COUNT(p.pmid) FILTER (WHERE p.status = 'approved')::int AS approved,
            COUNT(p.pmid) FILTER (WHERE p.status = 'pending')::int AS pending
     FROM commerza_prime_categories c
     LEFT JOIN commerza_partner_prime p ON p.category_id = c.id AND p.is_active
     GROUP BY c.id ORDER BY c.sort_order, c.name`);
  res.json({
    status: 'true',
    categories: rows.map((r) => ({
      id: Number(r.id), name: r.name, description: r.description || '', sortOrder: Number(r.sort_order),
      isActive: Boolean(r.is_active), approvedPartners: Number(r.approved), pendingPartners: Number(r.pending),
    })),
  });
}));

/** Validates a category body and refuses a duplicate name. Returns { error } or { values }. */
async function readCategoryBody(b = {}, id = 0) {
  const err = firstError([
    checkText(b.name, 'Category name', { required: true, min: 2, max: 80 }),
    checkText(b.description, 'Description', { required: false, max: 255 }),
  ]);
  if (err) return { error: err };
  const values = {
    name: String(b.name).trim(),
    description: String(b.description || '').trim(),
    sortOrder: Number.isInteger(Number(b.sortOrder)) ? Number(b.sortOrder) : 0,
  };
  const dup = await db.scalar(DB, 'SELECT 1 FROM commerza_prime_categories WHERE lower(name) = lower(@name) AND id <> @id', { ...values, id });
  if (dup) return { error: `Category "${values.name}" already exists` };
  return { values };
}

router.post('/api/admin/prime-categories', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const { error, values } = await readCategoryBody(req.body);
  if (error) return bad(res, error);
  const row = await db.queryOne(DB,
    'INSERT INTO commerza_prime_categories (name, description, sort_order) VALUES (@name, @description, @sortOrder) RETURNING id', values);
  res.status(201).json({ status: 'true', message: 'Category created', id: Number(row.id) });
}));

router.put('/api/admin/prime-categories/:id', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const id = optId(req.params.id);
  if (!id) return res.status(404).json({ status: 'false', message: 'Category not found' });
  const { error, values } = await readCategoryBody(req.body, id);
  if (error) return bad(res, error);
  const isActive = req.body?.isActive === undefined ? null : Boolean(req.body.isActive);
  const row = await db.queryOne(DB,
    `UPDATE commerza_prime_categories SET name = @name, description = @description, sort_order = @sortOrder,
       is_active = COALESCE(@isActive::boolean, is_active), updated_at = NOW()
     WHERE id = @id RETURNING id`,
    { ...values, isActive, id });
  if (!row) return res.status(404).json({ status: 'false', message: 'Category not found' });
  res.json({ status: 'true', message: 'Category updated' });
}));

// ---- registrations ----

router.get('/api/admin/prime-sellers', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const params = { status: statusFilter(req.query), cid: optId(req.query.categoryId), search: String(req.query.search || '').trim(), limit, offset };
  const from = `FROM commerza_partner_prime p
    LEFT JOIN commerza_prime_categories c ON c.id = p.category_id
    LEFT JOIN portal_master pm ON pm.pmid = p.pmid
    ${PARTNER_LOGIN_JOIN('p.pmid')}
    ${PAYMENT_JOIN("x.pmid = p.pmid AND x.purpose = 'registration'")}
    WHERE p.is_active = true
      AND (@status::text IS NULL OR p.status = @status)
      AND (@cid::int IS NULL OR p.category_id = @cid)
      AND (@search = '' OR p.pincode ILIKE '%' || @search || '%' OR pm.companyname ILIKE '%' || @search || '%' OR ${PARTNER_SEARCH})`;
  const [rows, total, counts] = await Promise.all([
    db.query(DB,
      `SELECT p.*, c.name AS category_name, pm.companyname, pl.*, ${PAYMENT_COLS},
              (SELECT COUNT(*)::int FROM commerza_meeting_attendance a WHERE a.pmid = p.pmid) AS meetings_attended
       ${from} ORDER BY (p.status = 'pending') DESC, p.created_at DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from}`, params),
    statusCounts('commerza_partner_prime', 'is_active'),
  ]);
  res.json({
    status: 'true',
    counts,
    sellers: rows.map((r) => ({
      pmid: Number(r.pmid),
      ...partnerOut(r),
      companyName: r.companyname || '',
      primeLevel: P.PRIME_LEVELS[r.prime_level]?.label || r.prime_level,
      pincode: r.pincode || '',
      stateName: r.state_name || '',
      cityName: r.city_name || '',
      categoryId: r.category_id == null ? null : Number(r.category_id),
      categoryName: r.category_name || '',
      status: r.status,
      rejectReason: r.reject_reason || '',
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by || '',
      meetingsAttended: Number(r.meetings_attended || 0),
      createdAt: r.created_at,
      startsAt: r.starts_at,
      expiresAt: r.expires_at,
      packageBonusDays: Number(r.bonus_days || 0),
      effectiveDays: Number(r.effective_days || 0),
      features: r.features_json || [],
      payment: paymentOut(r),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/admin/prime-sellers/:id/approve', ...adminGuard, asyncHandler(async (req, res) => {
  const row = await loadReview('registration', req, res);
  if (!row) return;
  if (row.status !== 'approved' && row.pincode && row.category_id) {
    const holder = await P.findPrimeSlotHolder(row.pincode, row.category_id, row.pmid);
    if (holder && holder.status === 'approved') {
      return res.status(409).json({ status: 'false', message: P.slotTakenMessage(holder, row.category_name || 'this category', row.pincode) });
    }
  }
  const amount = await approveWithPayment('registration', req, res, row);
  if (amount === null) return;
  res.json({ status: 'true', message: `Payment of ₹${amount.toFixed(2)} recorded and Prime Seller approved. The partner can now see meetings.` });
}));

router.post('/api/admin/prime-sellers/:id/renew', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const pmid = optId(req.params.id);
  const prime = pmid
    ? await db.queryOne(DB, "SELECT * FROM commerza_partner_prime WHERE pmid = @pmid AND is_active = true AND status = 'approved'", { pmid })
    : null;
  if (!prime) return res.status(404).json({ status: 'false', message: 'Active Prime Seller registration not found' });
  const { error, values } = await readPaymentBody(req.body);
  if (error) return bad(res, error);
  const packageId = optId(req.body?.packageId);
  const plan = packageId
    ? await db.queryOne(
      DB,
      `SELECT p.*, ${packageOfferProjection('p')}
       FROM commerza_prime_packages p WHERE p.id = @id AND p.is_active = true`,
      { id: packageId }
    )
    : null;
  if (!plan) return bad(res, 'Select an active Prime Seller package');
  const paymentId = await db.tx(DB, async (t) => {
    const payment = await t.queryOne(
      `INSERT INTO commerza_prime_payments (
         pmid, amount, payment_mode, reference_no, paid_on, notes, collected_by, purpose, package_id,
         list_price, offer_price, offer_started_at, offer_ends_at
       ) VALUES (
         @pmid, @amount, @mode, @referenceNo, @paidOn::date, @notes, @by, 'registration', @packageId,
         @listPrice, @offerPrice, @offerStartedAt, @offerEndsAt
       ) RETURNING id`,
      {
        pmid, ...values, by: adminName(req), packageId,
        listPrice: Number(plan.price),
        offerPrice: plan.offer_active ? Number(plan.offer_price) : null,
        offerStartedAt: plan.offer_active ? plan.offer_starts_at : null,
        offerEndsAt: plan.offer_active ? plan.offer_ends_at : null,
      }
    );
    await t.query(
      `UPDATE commerza_partner_prime
       SET package_id = @packageId, starts_at = COALESCE(starts_at, NOW()),
           bonus_days = @bonusDays, effective_days = @effectiveDays, features_json = @features::jsonb,
           expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + (@effectiveDays::int * INTERVAL '1 day'), is_active = true
       WHERE pmid = @pmid`,
      {
        pmid, packageId, bonusDays: Number(plan.bonus_days || 0),
        effectiveDays: Number(plan.duration_days || 365) + Number(plan.bonus_days || 0),
        features: JSON.stringify(plan.features_json || []),
      }
    );
    return payment.id;
  });
  await payReferralCommission({
    source: 'prime_seller', purchaseId: paymentId, buyerPmid: pmid, package: plan,
    amountPaid: values.amount, commissionBaseAmount: Number(plan.price || 0),
  });
  res.json({ status: 'true', message: `${plan.name} renewed through ${Number(plan.duration_days) + Number(plan.bonus_days || 0)} days.` });
}));

router.post('/api/admin/prime-sellers/:id/reject', ...adminGuard, asyncHandler(async (req, res) => {
  const row = await loadReview('registration', req, res);
  if (!row || !(await rejectWithReason('registration', req, res, row))) return;
  res.json({ status: 'true', message: 'Prime Seller registration rejected. The pincode and category are free again.' });
}));

// ---- pincode access requests ----

router.get('/api/admin/prime-pincode-requests', ...adminGuard, asyncHandler(async (req, res) => {
  await P.ensurePrimeMeetingSchema();
  const { page, limit, offset } = parsePagination(req.query, 25, 200);
  const params = { status: statusFilter(req.query), search: String(req.query.search || '').trim(), limit, offset };
  const from = `FROM commerza_prime_pincode_access r
    LEFT JOIN commerza_partner_prime p ON p.pmid = r.pmid
    LEFT JOIN commerza_prime_categories c ON c.id = p.category_id
    ${PARTNER_LOGIN_JOIN('r.pmid')}
    ${PAYMENT_JOIN('x.access_id = r.id')}
    WHERE (@status::text IS NULL OR r.status = @status)
      AND (@search = '' OR r.pincode ILIKE '%' || @search || '%' OR r.place ILIKE '%' || @search || '%' OR ${PARTNER_SEARCH})`;
  const [rows, total, counts] = await Promise.all([
    db.query(DB, `SELECT r.*, p.pincode AS own_pincode, p.city_name AS own_city, p.state_name AS own_state, p.prime_level,
                         c.name AS category_name, pl.*, ${PAYMENT_COLS}
                  ${from} ORDER BY (r.status = 'pending') DESC, r.requested_at DESC LIMIT @limit OFFSET @offset`, params),
    db.scalar(DB, `SELECT COUNT(*)::int ${from}`, params),
    statusCounts('commerza_prime_pincode_access'),
  ]);
  res.json({
    status: 'true',
    counts,
    requests: rows.map((r) => ({
      id: Number(r.id),
      pmid: Number(r.pmid),
      ...partnerOut(r),
      primeLevel: P.PRIME_LEVELS[r.prime_level]?.label || r.prime_level || '',
      categoryName: r.category_name || '',
      ownPincode: r.own_pincode || '',
      ownPlace: [r.own_city, r.own_state].filter(Boolean).join(', '),
      pincode: r.pincode,
      place: r.place || '',
      reason: r.reason || '',
      status: r.status,
      rejectReason: r.reject_reason || '',
      requestedAt: r.requested_at,
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by || '',
      payment: paymentOut(r),
    })),
    pagination: buildPagination(page, limit, total),
  });
}));

router.post('/api/admin/prime-pincode-requests/:id/approve', ...adminGuard, asyncHandler(async (req, res) => {
  const row = await loadReview('pincode', req, res);
  if (!row) return;
  const amount = await approveWithPayment('pincode', req, res, row, { pincode: row.pincode, accessId: row.id });
  if (amount === null) return;
  res.json({ status: 'true', message: `Payment of ₹${amount.toFixed(2)} recorded. Access to pincode ${row.pincode} approved; the partner can now attend meetings there.` });
}));

router.post('/api/admin/prime-pincode-requests/:id/reject', ...adminGuard, asyncHandler(async (req, res) => {
  const row = await loadReview('pincode', req, res);
  const wasApproved = row?.status === 'approved';
  if (!row || !(await rejectWithReason('pincode', req, res, row))) return;
  res.json({ status: 'true', message: wasApproved ? `Access to ${row.pincode} removed.` : 'Request rejected.' });
}));

module.exports = router;
