'use strict';

// Live per-shop SSE subscribers (`pmid -> Set<express.Response>`) so new storefront
// orders, status changes, and live rider locations appear in the Partner Portal immediately.
const shopOrderStreams = new Map();

function emitShopOrderEvent(pmid, event, payload) {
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
