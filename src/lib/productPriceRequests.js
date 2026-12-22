'use strict';
/**
 * Price and offer changes of approved (live) product variants wait for admin.
 *
 * A live variant keeps selling at its current price / offer while a change waits here. Other edits (title, photos,
 * stock, specifications, ...) save at once. Admin approves (the change is applied) or rejects (nothing changes).
 *
 *   kind 'price': new MRP and normal selling price (a running % / ₹ offer is re-priced from the new selling price)
 *   kind 'offer': a % / ₹ / exact-price offer for the variant (lib/productOffers readOffer input)
 *
 * One waiting request per variant and kind: a newer one replaces it (status 'replaced').
 * Variants not approved yet are not live, so their price / offer is saved directly and admin sees it with the product.
 */
const db = require('../db');
const productOffers = require('./productOffers');

const DB = 'shopping';

let ready = null;
function ensurePriceRequestSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      CREATE TABLE IF NOT EXISTS dbo.commerza_product_price_requests (
        id SERIAL PRIMARY KEY,
        sprid BIGINT NOT NULL,
        mprid BIGINT NOT NULL,
        pmid BIGINT NOT NULL,
        kind VARCHAR(10) NOT NULL,                  -- price | offer
        old_mrp NUMERIC(12,2),
        old_price NUMERIC(12,2),                    -- normal selling price (actualprice) when asked
        new_mrp NUMERIC(12,2),
        new_price NUMERIC(12,2),
        offer_json JSONB,                           -- kind offer: { offerType, offerValue, startDate, endDate, dailyStart, dailyEnd }
        status VARCHAR(12) NOT NULL DEFAULT 'pending', -- pending | approved | rejected | replaced | cancelled
        reject_reason VARCHAR(300) NOT NULL DEFAULT '',
        reviewed_by VARCHAR(120) NOT NULL DEFAULT '',
        reviewed_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ix_cppr_status ON dbo.commerza_product_price_requests (status, id DESC);
      CREATE INDEX IF NOT EXISTS ix_cppr_sprid ON dbo.commerza_product_price_requests (sprid, kind, status);
    `).catch((e) => {
      if (e && (e.code === '42501' || /must be owner/i.test(e.message))) return;
      ready = null;
      throw e;
    });
  }
  return ready;
}

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const run = (t) => t || { query: (sql, p) => db.query(DB, sql, p), queryOne: (sql, p) => db.queryOne(DB, sql, p), exec: (sql, p) => db.exec(DB, sql, p) };

/** Replaces any waiting request of this variant and kind, then saves the new one. Returns the row. */
async function submit(t, row) {
  const r = run(t);
  await r.exec(
    "UPDATE dbo.commerza_product_price_requests SET status = 'replaced' WHERE sprid = @sprid AND kind = @kind AND status = 'pending'",
    { sprid: row.sprid, kind: row.kind }
  );
  return r.queryOne(
    `INSERT INTO dbo.commerza_product_price_requests (sprid, mprid, pmid, kind, old_mrp, old_price, new_mrp, new_price, offer_json)
     VALUES (@sprid, @mprid, @pmid, @kind, @oldMrp, @oldPrice, @newMrp, @newPrice, @offer::jsonb) RETURNING *`,
    {
      sprid: row.sprid, mprid: row.mprid, pmid: row.pmid, kind: row.kind,
      oldMrp: row.oldMrp ?? null, oldPrice: row.oldPrice ?? null, newMrp: row.newMrp ?? null, newPrice: row.newPrice ?? null,
      offer: row.offer ? JSON.stringify(row.offer) : null,
    }
  );
}

/** New MRP / selling price of a live variant, for admin. */
function submitPrice(t, { sprid, mprid, pmid, oldMrp, oldPrice, newMrp, newPrice }) {
  return submit(t, { sprid, mprid, pmid, kind: 'price', oldMrp, oldPrice, newMrp: round2(newMrp), newPrice: round2(newPrice) });
}

/**
 * An offer for live variants, for admin. `input` is what PUT /api/partner/offer-products got; the end date is kept
 * so a request approved after its start date still ends on the same day.
 */
async function submitOffer(t, rows, values, pmid) {
  const offer = {
    offerType: values.type, offerValue: values.value, startDate: values.startDate,
    endDate: endDateOf(values), dailyStart: values.dailyStart, dailyEnd: values.dailyEnd,
  };
  const out = [];
  for (const r of rows) {
    out.push(await submit(t, {
      sprid: Number(r.sprid), mprid: Number(r.mprid), pmid, kind: 'offer',
      oldMrp: r.sellmrp, oldPrice: r.actualprice, offer,
    }));
  }
  return out;
}

function endDateOf(values) {
  const d = new Date(`${values.startDate}T00:00:00`);
  d.setDate(d.getDate() + Number(values.days) - 1);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Waiting requests are dropped (status 'cancelled'), e.g. when the seller removes the offer. */
function cancelPending(t, sprids, kind) {
  return run(t).exec(
    "UPDATE dbo.commerza_product_price_requests SET status = 'cancelled' WHERE sprid = ANY(@ids::bigint[]) AND kind = @kind AND status = 'pending'",
    { ids: sprids.map(Number), kind }
  );
}

/** Applies an approved price change: MRP, normal price, and the current price (re-priced if an offer runs). */
async function applyPrice(t, req) {
  const mrp = Number(req.new_mrp);
  const price = Number(req.new_price);
  await run(t).exec(
    `UPDATE ims_subproduct
     SET sellmrp = @mrp,
         actualprice = @price,
         dap = CASE
                 WHEN offer_type = 'percent' AND offer_value > 0 THEN GREATEST(1, ROUND(@price::numeric * (1 - offer_value / 100), 2))
                 WHEN offer_type = 'amount' AND offer_value > 0 THEN GREATEST(1, ROUND(@price::numeric - offer_value, 2))
                 WHEN offer_type = 'fixed' THEN LEAST(dap, @price::numeric)
                 ELSE @price::numeric
               END,
         discountpercentage = CASE WHEN @mrp::numeric > 0 AND @price::numeric < @mrp::numeric
                                   THEN ROUND(((@mrp::numeric - @price::numeric) / @mrp::numeric * 100)::numeric, 2) ELSE 0 END,
         modifydate = NOW()
     WHERE sprid = @sprid`,
    { sprid: Number(req.sprid), mrp, price }
  );
}

/** Applies an approved offer. A start date that passed while waiting becomes today; the end date stays. */
async function applyOfferRequest(t, req) {
  const o = req.offer_json || {};
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (o.endDate && o.endDate < today) return { error: `This offer ended on ${o.endDate} while it waited. Reject it; the seller can set a new one.` };
  const read = productOffers.readOffer({ ...o, startDate: o.startDate < today ? today : o.startDate });
  if (read.error) return { error: read.error };
  await productOffers.applyOffer(t, [Number(req.sprid)], read.values);
  return { ok: true };
}

/** Pending price / offer request per variant id: Map sprid -> { price?, offer? } (for the seller's product list). */
async function pendingBySprid(sprids) {
  if (!sprids.length) return new Map();
  await ensurePriceRequestSchema();
  const rows = await db.query(
    DB,
    `SELECT sprid, kind, new_mrp, new_price, offer_json, created_at FROM dbo.commerza_product_price_requests
     WHERE status = 'pending' AND sprid = ANY(@ids::bigint[])`,
    { ids: sprids.map(Number) }
  );
  const map = new Map();
  for (const r of rows) {
    const k = Number(r.sprid);
    const entry = map.get(k) || {};
    entry[r.kind] = r.kind === 'price'
      ? { mrp: Number(r.new_mrp), price: Number(r.new_price), since: r.created_at }
      : { ...(r.offer_json || {}), since: r.created_at };
    map.set(k, entry);
  }
  return map;
}

module.exports = {
  ensurePriceRequestSchema, submitPrice, submitOffer, cancelPending, applyPrice, applyOfferRequest, pendingBySprid,
};
