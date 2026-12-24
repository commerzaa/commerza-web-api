'use strict';

// Live per-shop SSE subscribers (`pmid -> Set<express.Response>`) so new storefront
// orders, status changes, and live rider locations appear in the Partner Portal immediately.
// Every event is also sent over the WebSocket (lib/live.js); this stream stays for portals not yet updated.
const shopOrderStreams = new Map();

/** order id → { clid: Promise<number>, at }: whose order it is (an order never changes customer), so rider updates need no query. */
const orderCustomer = new Map();
const CUSTOMER_TTL_MS = 30 * 60 * 1000;

/** The order's customer (0 = guest). Events arriving together share one lookup (the pending promise is cached). */
function customerOfOrder(orderId) {
  const hit = orderCustomer.get(orderId);
  if (hit && Date.now() - hit.at < CUSTOMER_TTL_MS) return hit.clid;
  if (orderCustomer.size > 5000) orderCustomer.clear();
  const clid = require('../db')
    .scalar('shopping', 'SELECT customer_clid FROM dbo.commerza_orders WHERE id = @id', { id: orderId })
    .then((v) => Number(v) || 0);
  orderCustomer.set(orderId, { clid, at: Date.now() });
  clid.catch(() => orderCustomer.delete(orderId)); // a failed lookup is tried again next time
  return clid;
}

/**
 * The website customer whose order it is sees it change live (channel customer:<clid>): only the order's status and
 * the rider's position, not the shop's data. Guest orders (no customer account) have no channel.
 */
function forwardToCustomer(event, payload) {
  const live = require('./live');
  if (!live.hasCustomers()) return;
  const orderId = Number(payload?.id ?? payload?.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) return;
  Promise.resolve(customerOfOrder(orderId)).then((clid) => {
    if (!clid) return;
    if (event === 'rider_location') {
      live.publishToCustomer(clid, 'order.rider', {
        orderId, orderNumber: payload.orderNumber, latitude: payload.latitude, longitude: payload.longitude, updatedAt: payload.updatedAt,
      });
    } else if (event === 'new_order' || event === 'order_updated') {
      live.publishToCustomer(clid, 'order.updated', {
        orderId, orderNumber: payload.orderNumber, fulfillmentStatus: payload.fulfillmentStatus, returnStatus: payload.returnStatus,
      });
    }
  }).catch(() => { /* the customer's page still has its fallback refresh */ });
}

function emitShopOrderEvent(pmid, event, payload) {
  // Live WebSocket (lib/live.js, channel shop:<pmid>): same event name and data as the stream below.
  require('./live').publishToShop(pmid, event, payload);
  forwardToCustomer(event, payload);
  const subs = shopOrderStreams.get(Number(pmid));
  if (!subs || subs.size === 0) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of subs) {
    try {
      res.write(frame);
    } catch {
      subs.delete(res);
    }
  }
}

module.exports = {
  shopOrderStreams,
  emitShopOrderEvent,
};
