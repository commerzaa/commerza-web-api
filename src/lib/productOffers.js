'use strict';
/**
 * Product offers (ims_subproduct): a percentage or amount off the normal selling price, for a number of days,
 * optionally only between two times each day (e.g. 2 days, 1:00 AM to 1:00 PM).
 *
 * Columns (ims_subproduct):
 *   actualprice           normal selling price        sellmrp  MRP
 *   dap                   offer price (= actualprice when there is no offer)
 *   offer_type            'percent' | 'amount' | 'fixed'   offer_value  the % / ₹ the seller entered
 *   offer_start_at        first day, at the daily start time (IST)
 *   offer_end_at          last day, at the daily end time (IST)
 *   offer_daily_start     daily window start (TIME) and offer_daily_end: NULL = all day
 *
 * The offer price applies only inside the dates AND the daily window (productPrice.sellingPrice). When the offer
 * ends, resetExpiredOffers puts dap back to the normal selling price and clears the offer (runs every few minutes).
 * Times are India time: the server runs with TZ=Asia/Kolkata (server.js).
 */
const db = require('../db');

const DB = 'shopping';
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 365;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const minutesOf = (hhmm) => {
  const m = TIME_RE.exec(String(hhmm || '').slice(0, 5));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const pad = (n) => String(n).padStart(2, '0');
const todayIst = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** "2026-12-18" + "13:00" → Date in server time (IST). */
function at(dateStr, hhmm, seconds = 0) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const mins = minutesOf(hhmm) ?? 0;
  return new Date(y, mo - 1, d, Math.floor(mins / 60), mins % 60, seconds);
}
const addDays = (date, n) => { const d = new Date(date); d.setDate(d.getDate() + n); return d; };

/**
 * Reads { offerType, offerValue, startDate, days | endDate, dailyStart, dailyEnd } into what is saved, or { error }.
 * dailyStart / dailyEnd empty = all day. An end time before the start time runs past midnight (10 PM to 2 AM).
 */
function readOffer(input = {}) {
  const type = ['percent', 'amount', 'fixed'].includes(input.offerType) ? input.offerType
    : input.offerType === 'flat' ? 'amount' : '';
  if (!type) return { error: 'Choose the offer type: percentage or amount' };
  const value = Number(input.offerValue);
  if (!Number.isFinite(value) || value <= 0) return { error: 'Enter the offer value (more than 0)' };
  if (type === 'percent' && (value < 1 || value > 90)) return { error: 'Offer percentage must be between 1 and 90' };

  const startDate = String(input.startDate || todayIst()).slice(0, 10);
  if (!DATE_RE.test(startDate) || Number.isNaN(at(startDate, '00:00').getTime())) return { error: 'Enter a valid offer start date' };
  if (startDate < todayIst()) return { error: 'The offer start date cannot be in the past' };
  // An end date (last day, included) may be given instead of the number of days.
  let days = Number(input.days);
  if (input.endDate !== undefined && input.endDate !== null) {
    const endDate = String(input.endDate).slice(0, 10);
    if (!DATE_RE.test(endDate) || Number.isNaN(at(endDate, '00:00').getTime())) return { error: 'Enter a valid offer end date' };
    if (endDate < startDate) return { error: 'The offer end date cannot be before the start date' };
    days = Math.round((at(endDate, '00:00').getTime() - at(startDate, '00:00').getTime()) / 86400000) + 1;
    if (days > MAX_DAYS) return { error: `The offer can run for at most ${MAX_DAYS} days` };
  }
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return { error: `Number of days must be a whole number from 1 to ${MAX_DAYS}` };

  const ds = String(input.dailyStart || '').trim();
  const de = String(input.dailyEnd || '').trim();
  if ((ds && !de) || (!ds && de)) return { error: 'Enter both the daily start time and end time (or leave both empty for all day)' };
  if (ds && (minutesOf(ds) === null || minutesOf(de) === null)) return { error: 'Enter the daily times as HH:MM' };
  if (ds && ds === de) return { error: 'The daily end time must be different from the start time' };

  const lastDay = addDays(at(startDate, '00:00'), days - 1);
  const lastDayStr = `${lastDay.getFullYear()}-${pad(lastDay.getMonth() + 1)}-${pad(lastDay.getDate())}`;
  const overnight = ds && minutesOf(de) < minutesOf(ds);
  const startAt = at(startDate, ds || '00:00');
  const endAt = ds
    ? (overnight ? addDays(at(lastDayStr, de), 1) : at(lastDayStr, de))
    : at(lastDayStr, '23:59', 59);
  // A window that is already over would be saved and then wiped by resetExpiredOffers within minutes (the seller or
  // admin sees "approved" and the offer silently vanishes), so say so now.
  if (endAt.getTime() <= Date.now()) {
    return { error: 'This offer\'s end time has already passed today. Choose a later end time or end date.' };
  }
  return {
    values: {
      type, value: round2(value), days, startDate,
      startAt: startAt.toISOString(), endAt: endAt.toISOString(),
      dailyStart: ds || null, dailyEnd: de || null,
    },
  };
}

/** Offer price from the normal selling price (never below ₹1, never above the normal price). */
function offerPriceFor(base, type, value) {
  const b = Number(base) || 0;
  if (b <= 0) return 0;
  if (type === 'percent') return Math.max(1, round2(b * (1 - Number(value) / 100)));
  if (type === 'amount') return Math.max(1, round2(b - Number(value)));
  return Math.min(b, Math.max(1, round2(Number(value))));
}

/** True when the time of day is inside the row's daily window (or it has none). */
function inDailyWindow(r, nowMs = Date.now()) {
  const s = minutesOf(String(r.offer_daily_start || '').slice(0, 5));
  const e = minutesOf(String(r.offer_daily_end || '').slice(0, 5));
  if (s === null || e === null) return true;
  const d = new Date(nowMs);
  const t = d.getHours() * 60 + d.getMinutes();
  return s < e ? t >= s && t < e : t >= s || t < e; // overnight window wraps past midnight
}

/** Has a scheduled offer (dates or daily window) or an offer type set. */
const hasSchedule = (r) => Boolean(r.offer_start_at || r.offer_end_at || r.offer_daily_start || r.offer_type);

/**
 * 'none' | 'scheduled' (not started) | 'live' (offer price now) | 'paused' (outside today's time window) | 'expired'.
 */
function offerState(r, nowMs = Date.now()) {
  const base = Number(r.actualprice || r.sellmrp || 0);
  const dap = Number(r.dap || 0);
  if (!r.offer_type && !(dap > 0 && dap < base)) return 'none';
  const s = r.offer_start_at ? new Date(r.offer_start_at).getTime() : null;
  const e = r.offer_end_at ? new Date(r.offer_end_at).getTime() : null;
  if (s && nowMs < s) return 'scheduled';
  if (e && nowMs > e) return 'expired';
  return inDailyWindow(r, nowMs) ? 'live' : 'paused';
}

/** "1:00 AM" from "01:00[:00]". */
function timeLabel(t) {
  const m = minutesOf(String(t || '').slice(0, 5));
  if (m === null) return '';
  const h = Math.floor(m / 60);
  return `${h % 12 || 12}:${pad(m % 60)} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Offer details for a storefront product card, or null when the variant has no running offer.
 *   { live, offerPrice, normalPrice, percentOff, amountOff, label, endsAt, startsAt, dailyStart, dailyEnd, lastDayEndsAt }
 * live: the offer price applies now. When false (outside today's hours, or not started yet), startsAt says when it
 * next applies. endsAt: when the price goes back to normal (end of today's window, or the offer's last moment).
 */
function storefrontOffer(r, nowMs = Date.now()) {
  const state = offerState(r, nowMs);
  if (state === 'none' || state === 'expired') return null;
  const mrp = Number(r.sellmrp || r.actualprice || 0);
  const actual = Number(r.actualprice || 0);
  const normal = actual > 0 && actual <= mrp ? actual : mrp;
  const offerPrice = Number(r.dap || 0);
  if (!(offerPrice > 0) || !(offerPrice < normal)) return null;

  const endMs = r.offer_end_at ? new Date(r.offer_end_at).getTime() : null;
  const startMs = r.offer_start_at ? new Date(r.offer_start_at).getTime() : null;
  const s = minutesOf(String(r.offer_daily_start || '').slice(0, 5));
  const e = minutesOf(String(r.offer_daily_end || '').slice(0, 5));
  const hasWindow = s !== null && e !== null;
  const now = new Date(nowMs);
  const dayAt = (dayOffset, mins) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, Math.floor(mins / 60), mins % 60).getTime();
  const nowMins = now.getHours() * 60 + now.getMinutes();

  let endsAt = endMs;
  let startsAt = null;
  if (state === 'live' && hasWindow) {
    // End of the window we are in now (an overnight window that started yesterday ends today).
    const windowEnd = s < e || nowMins < e ? dayAt(0, e) : dayAt(1, e);
    endsAt = endMs ? Math.min(endMs, windowEnd) : windowEnd;
  } else if (state === 'paused') {
    const next = nowMins < s ? dayAt(0, s) : dayAt(1, s);
    if (endMs && next > endMs) return null; // no more offer hours left
    startsAt = next;
    const nextEnd = s < e ? next - s * 60000 + e * 60000 : next + ((24 * 60 - s) + e) * 60000;
    endsAt = endMs ? Math.min(endMs, nextEnd) : nextEnd;
  } else if (state === 'scheduled') {
    startsAt = startMs;
    endsAt = hasWindow && startMs ? startMs + (((e - s + 24 * 60) % (24 * 60)) || 24 * 60) * 60000 : endMs;
  }

  const amountOff = round2(normal - offerPrice);
  const percentOff = Math.round((amountOff / normal) * 100);
  return {
    live: state === 'live',
    offerPrice: round2(offerPrice),
    normalPrice: round2(normal),
    percentOff,
    amountOff,
    label: r.offer_type === 'amount' ? `₹${amountOff} OFF` : `${percentOff}% OFF`,
    startsAt: startsAt ? new Date(startsAt).toISOString() : null,
    endsAt: endsAt ? new Date(endsAt).toISOString() : null,
    lastDayEndsAt: endMs ? new Date(endMs).toISOString() : null,
    dailyStart: hasWindow ? timeLabel(r.offer_daily_start) : null,
    dailyEnd: hasWindow ? timeLabel(r.offer_daily_end) : null,
  };
}

/**
 * Writes the offer on variants (sprids of one shop, already checked). Each variant's offer price comes from its own
 * normal selling price. Returns how many were updated.
 */
async function applyOffer(runner, sprids, o) {
  const run = runner || { query: (sql, p) => db.query(DB, sql, p), exec: (sql, p) => db.exec(DB, sql, p) };
  const rows = await run.query('SELECT sprid, actualprice, sellmrp FROM ims_subproduct WHERE sprid = ANY(@ids::bigint[])', { ids: sprids });
  let n = 0;
  for (const r of rows) {
    const base = Number(r.actualprice || r.sellmrp || 0);
    if (base <= 0) continue;
    const price = offerPriceFor(base, o.type, o.value);
    const mrp = Number(r.sellmrp || base);
    await run.exec(
      `UPDATE ims_subproduct
       SET dap = @dap, discountpercentage = @pct, offer_type = @type, offer_value = @value,
           offer_start_at = @startAt, offer_end_at = @endAt,
           offer_daily_start = @ds::time, offer_daily_end = @de::time, modifydate = NOW()
       WHERE sprid = @sprid`,
      {
        sprid: r.sprid, dap: price, pct: mrp > price ? round2(((mrp - price) / mrp) * 100) : 0,
        type: o.type, value: o.value, startAt: o.startAt, endAt: o.endAt, ds: o.dailyStart, de: o.dailyEnd,
      }
    );
    n += 1;
  }
  return n;
}

/** SQL SET that puts a variant back to its normal selling price and clears the offer. */
const RESET_SET = `dap = COALESCE(NULLIF(sp.actualprice, 0), sp.sellmrp, 0),
       discountpercentage = CASE WHEN COALESCE(sp.sellmrp, 0) > 0 AND COALESCE(sp.actualprice, 0) > 0 AND sp.actualprice < sp.sellmrp
                                 THEN ROUND(((sp.sellmrp - sp.actualprice) / sp.sellmrp * 100)::numeric, 2) ELSE 0 END,
       offer_type = NULL, offer_value = NULL, offer_start_at = NULL, offer_end_at = NULL,
       offer_daily_start = NULL, offer_daily_end = NULL`;

/** Ended offers go back to the normal price. Returns how many variants were reset. */
async function resetExpiredOffers() {
  const rows = await db.query(
    DB,
    `UPDATE ims_subproduct sp SET ${RESET_SET}
     WHERE sp.offer_end_at IS NOT NULL AND sp.offer_end_at < NOW()
     RETURNING sp.sprid`
  );
  return rows.length;
}

let timer = null;
/** Resets ended offers now and every 5 minutes (prices are already right in between: see sellingPrice). */
function startOfferResetJob() {
  if (timer) return;
  // The offer columns are added by ensureCommerzaSchema (required here, not at the top, to keep load order simple).
  const run = () => require('./commerzaSchema').ensureCommerzaSchema().then(resetExpiredOffers)
    .then((n) => { if (n) console.log(`[offers] ${n} ended offer(s) reset to the normal price`); })
    .catch((e) => console.error('[offers] reset failed:', e.message));
  setTimeout(run, 30 * 1000).unref();
  timer = setInterval(run, 5 * 60 * 1000);
  timer.unref();
}

module.exports = {
  readOffer, offerPriceFor, inDailyWindow, hasSchedule, offerState, timeLabel, storefrontOffer, applyOffer,
  RESET_SET, resetExpiredOffers, startOfferResetJob,
};
