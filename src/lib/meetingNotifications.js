'use strict';
/**
 * Trade-table meeting notifications to Prime Sellers: partner panel bell + their devices (lib/partnerNotifications.js).
 *
 *   meetingScheduled   franchise schedules a meeting                      -> "New trade-table meeting" with the details
 *   meetingUpdated     franchise edits it (date, time, venue, pincodes…)  -> "Meeting updated" with what changed
 *   meetingCancelled   franchise cancels it                               -> "Meeting cancelled"
 *   startReminderJob   on the meeting day at 09:00 IST                    -> "Today: your meeting"
 *
 * Who is told: approved, unexpired Prime Sellers who can attend the meeting: own pincode or an admin-approved extra
 * pincode is one of the meeting's pincodes, and (Prime) the meeting is in their state / (Prime Plus) anywhere.
 *
 * The three meeting* functions take rows read with MEETING_SELECT (modules/prime-meetings.js). Call them after the
 * change is saved, without await: they are best effort and never throw.
 */
const db = require('../db');
const { ensureNotificationSchema, notifyPartner } = require('./partnerNotifications');
const { ensurePrimeMeetingSchema } = require('./primeMeetings');

const DB = 'shopping';
const LINK = '/prime/meetings';

/**
 * Time of day (IST) the "today" reminder goes out: 09:00, or one hour before a meeting that starts at 09:00 or earlier.
 * SQL on commerza_franchise_meetings columns.
 */
const REMIND_AT = `CASE WHEN start_time > TIME '09:00' THEN TIME '09:00'
                        WHEN start_time > TIME '01:00' THEN start_time - INTERVAL '1 hour'
                        ELSE TIME '00:00' END`;

const cut = (v, n) => String(v ?? '').trim().slice(0, n);
const pinsOf = (m) => String((m && m.pincode) || '').split(',').map((s) => s.trim()).filter(Boolean);

const fmtDate = (d) => {
  const dt = new Date(`${d}T00:00:00+05:30`);
  return Number.isNaN(dt.getTime()) ? String(d || '')
    : dt.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};
const fmtTime = (t) => {
  const m = String(t || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return String(t || '');
  const h = Number(m[1]);
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};
const timeRange = (m) => `${fmtTime(m.start_time)} – ${fmtTime(m.end_time)}`;
const venue = (m) => [m.venue_name, m.venue_address, m.landmark ? `near ${m.landmark}` : '', m.city_name].map((s) => cut(s, 200)).filter(Boolean).join(', ');
const whenWhere = (m) => `${fmtDate(m.meeting_date)}, ${timeRange(m)} at ${venue(m)}`;

/** pmids of the Prime Sellers who can attend this meeting. */
async function recipients(m) {
  const pins = pinsOf(m);
  if (!pins.length) return [];
  const rows = await db.query(DB,
    `SELECT p.pmid FROM commerza_partner_prime p
     WHERE p.is_active = true AND p.status = 'approved' AND (p.expires_at IS NULL OR p.expires_at > NOW())
       AND (p.prime_level = 'PRIME_PLUS' OR p.sid = @sid)
       AND (p.pincode = ANY(@pins::text[])
            OR EXISTS (SELECT 1 FROM commerza_prime_pincode_access a
                       WHERE a.pmid = p.pmid AND a.status = 'approved' AND a.pincode = ANY(@pins::text[])))`,
    { sid: Number(m.sid), pins });
  return rows.map((r) => Number(r.pmid)).filter((id) => id > 0);
}

async function send(pmids, { type, meetingId, title, message }) {
  const ids = [...new Set(pmids)];
  if (!ids.length) return 0;
  await ensureNotificationSchema();
  await db.tx(DB, async (t) => {
    for (const pmid of ids) {
      await notifyPartner(t, { pmid, type, ref: `meeting:${meetingId}`, title: cut(title, 200), message: cut(message, 1000), link: LINK });
    }
  });
  return ids.length;
}

/**
 * The meeting was just announced or changed on its own day after the reminder time: that notice is the reminder, so
 * the 09:00 job must not send another one a minute later.
 */
async function skipReminderIfPast(id) {
  await db.query(DB,
    `UPDATE commerza_franchise_meetings SET reminder_sent_at = NOW()
     WHERE id = @id AND reminder_sent_at IS NULL AND meeting_date = CURRENT_DATE AND LOCALTIME >= (${REMIND_AT})`, { id });
}

/** Runs in the background, one at a time in the order called; logs instead of throwing. */
let last = Promise.resolve();
const bestEffort = (name, fn) => (...args) => {
  last = last.then(() => fn(...args)).catch((e) => console.error(`[meeting-notifications] ${name}: ${e.message}`));
  return last;
};

const meetingScheduled = bestEffort('meetingScheduled', async (m) => {
  await skipReminderIfPast(m.id);
  await send(await recipients(m), {
    type: 'meeting_scheduled', meetingId: m.id,
    title: `New trade-table meeting: ${m.title}`,
    message: `${m.type_name} meeting on ${whenWhere(m)}. Scheduled by ${m.franchise_name || 'your franchise'}.`
      + (m.agenda ? ` Agenda: ${cut(m.agenda, 300)}` : ''),
  });
});

/** What a partner needs to know changed, as short "label: old → new" parts. */
function changesOf(a, b) {
  const out = [];
  const diff = (label, x, y) => { if (String(x ?? '') !== String(y ?? '')) out.push(`${label}: ${x || '—'} → ${y || '—'}`); };
  diff('Date', fmtDate(a.meeting_date), fmtDate(b.meeting_date));
  diff('Time', timeRange(a), timeRange(b));
  diff('Venue', venue(a), venue(b));
  diff('Pincodes', pinsOf(a).join(', '), pinsOf(b).join(', '));
  diff('Type', a.type_name, b.type_name);
  diff('Title', a.title, b.title);
  if (String(a.agenda || '') !== String(b.agenda || '')) out.push('Agenda changed');
  return out;
}

const meetingUpdated = bestEffort('meetingUpdated', async (before, after) => {
  const changes = changesOf(before, after);
  if (!changes.length) return;
  await skipReminderIfPast(after.id);
  const now = await recipients(after);
  const nowSet = new Set(now);
  // Sellers whose pincode was taken off the meeting are told too, so they do not turn up.
  const dropped = (await recipients(before)).filter((id) => !nowSet.has(id));
  await send(now, {
    type: 'meeting_updated', meetingId: after.id,
    title: `Meeting updated: ${after.title}`,
    message: `${cut(changes.join('; '), 600)}. Now: ${whenWhere(after)}.`,
  });
  await send(dropped, {
    type: 'meeting_updated', meetingId: after.id,
    title: `Meeting changed: ${before.title}`,
    message: `The meeting on ${fmtDate(before.meeting_date)} is no longer open to your pincode. It is now for pincodes ${pinsOf(after).join(', ')}.`,
  });
});

const meetingCancelled = bestEffort('meetingCancelled', async (m, reason) => {
  await send(await recipients(m), {
    type: 'meeting_cancelled', meetingId: m.id,
    title: `Meeting cancelled: ${m.title}`,
    message: `The trade-table meeting on ${whenWhere(m)} was cancelled by ${m.franchise_name || 'the franchise'}.`
      + (cut(reason, 300) ? ` Reason: ${cut(reason, 300)}` : ''),
  });
});

/**
 * "Today" reminders that are due. Each meeting is claimed with one UPDATE, so several API instances running the job
 * still send it once. Returns how many meetings were announced.
 */
async function sendDueReminders() {
  await ensurePrimeMeetingSchema();
  const due = await db.query(DB,
    `UPDATE commerza_franchise_meetings SET reminder_sent_at = NOW()
     WHERE status = 'scheduled' AND reminder_sent_at IS NULL AND meeting_date = CURRENT_DATE
       AND LOCALTIME >= (${REMIND_AT}) AND LOCALTIME < end_time
     RETURNING id`);
  for (const { id } of due) {
    try {
      const m = await db.queryOne(DB,
        `SELECT m.id, m.title, m.venue_name, m.venue_address, m.landmark, m.city_name, m.sid, m.pincode,
                to_char(m.meeting_date, 'YYYY-MM-DD') AS meeting_date,
                to_char(m.start_time, 'HH24:MI') AS start_time, to_char(m.end_time, 'HH24:MI') AS end_time
         FROM commerza_franchise_meetings m WHERE m.id = @id`, { id });
      if (!m) continue;
      await send(await recipients(m), {
        type: 'meeting_today', meetingId: m.id,
        title: `Today: ${m.title}`,
        message: `Your trade-table meeting is today, ${timeRange(m)} at ${venue(m)}. Mark attendance with the meeting code when it ends.`,
      });
    } catch (e) {
      console.error(`[meeting-notifications] reminder for meeting ${id}: ${e.message}`);
    }
  }
  return due.length;
}

let timer = null;
/** Checks every minute for meetings whose "today" reminder is due. */
function startReminderJob() {
  if (timer) return;
  const run = () => sendDueReminders()
    .then((n) => { if (n) console.log(`[meeting-notifications] "today" reminder sent for ${n} meeting(s)`); })
    .catch((e) => console.error('[meeting-notifications] reminders failed:', e.message));
  setTimeout(run, 30 * 1000).unref();
  timer = setInterval(run, 60 * 1000);
  timer.unref();
}

module.exports = { meetingScheduled, meetingUpdated, meetingCancelled, sendDueReminders, startReminderJob, recipients, changesOf };
