'use strict';
/**
 * Product stock of customer orders (commerza_orders): placing an order takes the stock, cancelling gives it back.
 *
 *   reserve(items)             before the orders are saved: takes the stock of the whole cart, or nothing (StockError)
 *   recordTx(t, id, items...)  writes on the order what was taken for it
 *   release(items, taken)      gives a reservation back when its order could not be saved
 *   syncTx(t, id)              after ANY change of fulfillment_status, in the same transaction: cancelled gives the
 *                              stock back, a cancelled order that is reopened takes it again
 *
 * commerza_orders.stock_state: '' (placed before this existed: never took stock, so gives none back) | 'taken' | 'returned'.
 * Only a change between 'taken' and 'returned' moves stock, so cancelling twice, or from two places, counts once.
 * stock_items: [{ sprid, qty, taken }]; taken < qty only when a paid order was accepted with too little stock.
 * A line sold at the bulk price (lib/bulkPrice.js) also has bulkId and bulkTaken: what it took of the bulk listing's
 * available quantity, so the seller's limit covers website sales too.
 *
 * A product with no stock number (stocknet NULL) is not counted. An approved return after delivery does not add stock:
 * the shop checks the goods and updates the stock itself. Bulk orders: moveStock in modules/bulk-orders.js.
 */
const db = require('../db');

const DB = 'shopping';

let ready = null;
function ensureOrderStockSchema() {
  if (!ready) {
    ready = db.exec(DB, `
      ALTER TABLE dbo.commerza_orders
        ADD COLUMN IF NOT EXISTS stock_items JSONB,
        ADD COLUMN IF NOT EXISTS stock_state VARCHAR(10) NOT NULL DEFAULT '';
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

class StockError extends Error {
  constructor(items) {
    super(`Some items cannot be ordered: ${items.map((i) => `${i.name} (${i.reason})`).join(', ')}`);
    this.unavailableItems = items;
  }
}

/** Order lines as [{ sprid, qty, bulkId? }], repeated products added up, in sprid order (so two orders lock products in the same order). */
function linesOf(items) {
  const sum = new Map();
  const bulk = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const sprid = parseInt(it?.sprid || it?.id || 0, 10) || 0;
    const qty = Math.max(1, parseInt(it?.quantity || it?.qty || 1, 10) || 1);
    if (sprid > 0) sum.set(sprid, (sum.get(sprid) || 0) + qty);
    if (Number(it?.bulkListingId) > 0) bulk.set(sprid, Number(it.bulkListingId));
  }
  return [...sum].map(([sprid, qty]) => ({ sprid, qty, ...(bulk.has(sprid) ? { bulkId: bulk.get(sprid) } : {}) })).sort((a, b) => a.sprid - b.sprid);
}

/** Adds `change` (negative = sold) to the stock. Low stock alerts and the website reload follow after commit. */
async function moveTx(t, sprid, before, change) {
  if (!change) return;
  const after = before + change;
  await t.exec(
    `UPDATE ims_subproduct
     SET stocknet = @after, qty = @after, stockout = GREATEST(0, COALESCE(stockout, 0) - @change), isoutofstock = (@after <= 0)
     WHERE sprid = @sprid`,
    { sprid, after, change }
  );
  t.afterCommit(() => {
    require('./productNotifications').stockChanged({ sprid, before, after });
    if ((before > 0) !== (after > 0)) require('./live').catalogChanged();
  });
}

const lockProduct = (t, sprid) => t.queryOne(
  `SELECT sp.stocknet, mp.producttitle AS name FROM ims_subproduct sp
   LEFT JOIN ims_masterproduct mp ON mp.mprid = sp.mprid WHERE sp.sprid = @sprid FOR UPDATE OF sp`,
  { sprid }
);

/**
 * Adds `change` (negative = sold) to the bulk listing's available quantity; returns how much it changed. Locked before
 * the product, like moveStock in modules/bulk-orders.js. A listing without a quantity, or deleted, is not counted.
 */
async function moveBulkTx(t, bulkId, sprid, change) {
  const l = await t.queryOne(
    'SELECT min_qty, available_qty FROM dbo.commerza_bulk_listings WHERE id = @bulkId AND sprid = @sprid FOR UPDATE',
    { bulkId, sprid }
  );
  if (!l || l.available_qty == null) return 0;
  const before = Number(l.available_qty);
  const after = Math.max(0, before + change);
  if (after === before) return 0;
  await t.exec('UPDATE dbo.commerza_bulk_listings SET available_qty = @after WHERE id = @bulkId', { bulkId, after });
  const enough = (n) => n >= Number(l.min_qty);
  if (enough(before) !== enough(after)) t.afterCommit(() => require('./live').catalogChanged());
  return after - before;
}

/** Takes the lines; returns Map sprid -> { taken, bulkTaken? }. Too little stock: throws StockError, or with allowShort takes what is left. */
async function takeTx(t, lines, { allowShort = false } = {}) {
  const taken = new Map();
  const short = [];
  for (const { sprid, qty, bulkId } of lines) {
    const bulk = bulkId ? { bulkTaken: -(await moveBulkTx(t, bulkId, sprid, -qty)) } : null;
    const p = await lockProduct(t, sprid);
    if (!p || p.stocknet === null) { // not counted
      if (bulk) taken.set(sprid, { taken: 0, ...bulk });
      continue;
    }
    const have = Math.max(0, Number(p.stocknet));
    if (have < qty && !allowShort) {
      short.push({ sprid, name: p.name || `Product #${sprid}`, quantity: qty, reason: have ? `Only ${have} in stock` : 'Out of stock' });
      continue;
    }
    const n = Math.min(have, qty);
    await moveTx(t, sprid, have, -n);
    taken.set(sprid, { taken: n, ...bulk });
  }
  if (short.length) throw new StockError(short);
  return taken;
}

async function giveBackTx(t, lines) {
  for (const { sprid, taken, bulkId, bulkTaken } of [...lines].sort((a, b) => a.sprid - b.sprid)) {
    if (bulkId && bulkTaken > 0) await moveBulkTx(t, bulkId, sprid, bulkTaken);
    if (!(taken > 0)) continue;
    const p = await lockProduct(t, sprid);
    if (p && p.stocknet !== null) await moveTx(t, sprid, Math.max(0, Number(p.stocknet)), taken);
  }
}

const withTaken = (items, taken) => linesOf(items).filter((l) => taken.has(l.sprid)).map((l) => ({ ...l, ...taken.get(l.sprid) }));

async function reserve(items, options) {
  await ensureOrderStockSchema();
  return db.tx(DB, (t) => takeTx(t, linesOf(items), options));
}

const release = (items, taken) => db.tx(DB, (t) => giveBackTx(t, withTaken(items, taken)));

const recordTx = (t, id, items, taken) => t.exec(
  "UPDATE dbo.commerza_orders SET stock_items = @lines::jsonb, stock_state = 'taken' WHERE id = @id",
  { id, lines: JSON.stringify(withTaken(items, taken)) }
);

/** Call ensureOrderStockSchema() before the transaction. */
async function syncTx(t, id) {
  const o = await t.queryOne(
    "SELECT stock_state, stock_items, lower(COALESCE(fulfillment_status, '')) AS st FROM dbo.commerza_orders WHERE id = @id FOR UPDATE",
    { id }
  );
  if (!o || !o.stock_state) return;
  const cancelled = o.st === 'cancelled';
  let lines = o.stock_items || [];
  if (cancelled && o.stock_state === 'taken') {
    await giveBackTx(t, lines);
  } else if (!cancelled && o.stock_state === 'returned') {
    const taken = await takeTx(t, [...lines].sort((a, b) => a.sprid - b.sprid), { allowShort: true });
    lines = lines.map((l) => ({ ...l, taken: 0, ...taken.get(l.sprid) }));
  } else return;
  await t.exec(
    'UPDATE dbo.commerza_orders SET stock_items = @lines::jsonb, stock_state = @state WHERE id = @id',
    { id, lines: JSON.stringify(lines), state: cancelled ? 'returned' : 'taken' }
  );
}

module.exports = { ensureOrderStockSchema, StockError, reserve, release, takeTx, linesOf, recordTx, syncTx };
