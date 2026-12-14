'use strict';
/**
 * Transactional email copies to the customer's up-to-date registered email (dbo.tbl_customerlogin.emailid)
 * and checkout/booking contact email for registration, order lifecycle messages, delivery OTPs, and service bookings.
 *
 * All public functions catch and log errors so mail delivery issues never fail customer/order/booking API requests.
 */
const db = require('../db');
const config = require('../config');
const mailer = require('./mailer');
const sms = require('./sms');
const orderSms = require('./orderSms');

const DB = 'shopping';
const DID = parseInt(config.app.DID, 10) || 1;

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const money = (n) => `₹${Number(n || 0).toFixed(2).replace(/\.00$/, '')}`;

function validEmail(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s.length > 254) return '';
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(s) ? s : '';
}

function phoneLookupCandidates(raw) {
  const norm = sms.normaliseMobile(raw);
  const digits = String(raw || '').replace(/\D/g, '');
  const list = [];
  if (norm) list.push(norm);
  if (digits.length >= 10) {
    const tail = digits.slice(-10);
    if (!list.includes(tail)) list.push(tail);
  }
  const trimmed = String(raw || '').trim();
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  return list;
}

let emailColumnsReady = null;
function ensureOrderEmailColumns() {
  if (!emailColumnsReady) {
    emailColumnsReady = db.query(
      DB,
      `CREATE SCHEMA IF NOT EXISTS dbo;
       ALTER TABLE dbo.commerza_orders
         ADD COLUMN IF NOT EXISTS customer_clid BIGINT,
         ADD COLUMN IF NOT EXISTS last_emailed_status VARCHAR(40) NOT NULL DEFAULT '',
         ADD COLUMN IF NOT EXISTS delivery_otp_emailed_at TIMESTAMP,
         ADD COLUMN IF NOT EXISTS delivered_emailed_at TIMESTAMP;
       CREATE TABLE IF NOT EXISTS dbo.commerza_service_bookings (
         id SERIAL PRIMARY KEY,
         booking_number VARCHAR(60) UNIQUE NOT NULL,
         service_id VARCHAR(60) NOT NULL DEFAULT '',
         provider_name VARCHAR(150) NOT NULL DEFAULT '',
         provider_phone VARCHAR(40) NOT NULL DEFAULT '',
         category VARCHAR(100) NOT NULL DEFAULT '',
         sub_service VARCHAR(200) NOT NULL DEFAULT '',
         starting_price NUMERIC(10,2) NOT NULL DEFAULT 0,
         price_unit VARCHAR(60) NOT NULL DEFAULT '',
         customer_clid BIGINT,
         customer_name VARCHAR(150) NOT NULL DEFAULT '',
         customer_phone VARCHAR(40) NOT NULL DEFAULT '',
         customer_email VARCHAR(150) NOT NULL DEFAULT '',
         service_address TEXT NOT NULL DEFAULT '',
         preferred_date VARCHAR(40) NOT NULL DEFAULT '',
         time_slot VARCHAR(80) NOT NULL DEFAULT '',
         notes TEXT NOT NULL DEFAULT '',
         status VARCHAR(40) NOT NULL DEFAULT 'requested',
         last_emailed_status VARCHAR(40) NOT NULL DEFAULT '',
         created_at TIMESTAMP NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMP NOT NULL DEFAULT NOW()
       );`
    ).catch((e) => {
      emailColumnsReady = null;
      throw e;
    });
  }
  return emailColumnsReady;
}

/**
 * Resolves the customer's up-to-date registered email from dbo.tbl_customerlogin (by clid, or by normalized mobile)
 * and merges with any explicit form email (deduplicated, registered email prioritized).
 */
async function resolveCustomerEmailTargets({ clid = null, phone = '', extraEmail = '' } = {}) {
  let customer = null;
  const parsedClid = Number(clid);
  if (Number.isInteger(parsedClid) && parsedClid > 0) {
    customer = await db.queryOne(
      DB,
      'SELECT clid, fname, lname, phone, emailid FROM dbo.tbl_customerlogin WHERE clid = @clid AND did = @did LIMIT 1',
      { clid: parsedClid, did: DID }
    ).catch(() => null);
  }
  if (!customer) {
    const phones = phoneLookupCandidates(phone);
    if (phones.length > 0) {
      customer = await db.queryOne(
        DB,
        'SELECT clid, fname, lname, phone, emailid FROM dbo.tbl_customerlogin WHERE phone = ANY(@phones::text[]) AND did = @did ORDER BY clid LIMIT 1',
        { phones, did: DID }
      ).catch(() => null);
    }
  }

  const registeredEmail = validEmail(customer?.emailid);
  const contactEmail = validEmail(extraEmail);
  const recipients = [];
  if (registeredEmail) recipients.push(registeredEmail);
  if (contactEmail && !recipients.includes(contactEmail)) recipients.push(contactEmail);

  const registeredName = customer
    ? [String(customer.fname || '').trim(), String(customer.lname || '').trim()].filter(Boolean).join(' ')
    : '';

  return {
    recipients,
    registeredEmail,
    registeredName,
    customerClid: customer ? Number(customer.clid) : (Number.isInteger(parsedClid) && parsedClid > 0 ? parsedClid : null),
  };
}

async function sendNotice({ toList, subject, heading, name = '', messageHtml, text = '' }) {
  if (!mailer.isConfigured()) return false;
  const targets = [...new Set((toList || []).map(validEmail).filter(Boolean))];
  if (targets.length === 0) return false;

  let anySent = false;
  for (const to of targets) {
    try {
      try {
        await mailer.sendTemplate('NOTICE', {
          to,
          data: { subject, preheader: heading || subject, heading, name, message: messageHtml },
        });
      } catch (tplErr) {
        console.warn(`[order-emails] NOTICE template fallback (${tplErr.message})`);
        const built = mailer.templates.notice({ subject, heading, message: messageHtml, name });
        await mailer.sendMail({ to, ...built, ...(text ? { text } : {}) });
      }
      anySent = true;
    } catch (err) {
      console.error(`[order-emails] failed sending "${subject}" to ${to}:`, err.message);
    }
  }
  return anySent;
}

/** Sends a welcome confirmation email after customer account creation. */
async function sendCustomerWelcomeEmail({ email, name, phone, loginId, referralCode }) {
  try {
    const target = validEmail(email);
    if (!target || !mailer.isConfigured()) return false;
    const subject = 'Welcome to Commerzaa — Your account is ready';
    const messageHtml = `
<p style="margin:0 0 14px">Your Commerzaa customer account has been created and your email address is verified.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:0 0 16px;font-size:14px;line-height:22px">
  <tr><td><strong>Name:</strong> ${esc(name)}</td></tr>
  <tr><td><strong>Registered Mobile:</strong> +91 ${esc(phone)}</td></tr>
  <tr><td><strong>Registered Email:</strong> ${esc(target)}</td></tr>
  ${loginId ? `<tr><td><strong>Customer ID:</strong> ${esc(loginId)}</td></tr>` : ''}
  ${referralCode ? `<tr><td><strong>Referral Code:</strong> ${esc(referralCode)}</td></tr>` : ''}
</table>
<p style="margin:0;color:#475569;font-size:14px">You will receive copies of all order confirmations, delivery OTPs, status updates, and service booking alerts at this email address.</p>`;
    return await sendNotice({
      toList: [target],
      subject,
      heading: 'Welcome to Commerzaa!',
      name,
      messageHtml,
      text: `Hi ${name},\n\nWelcome to Commerzaa! Your account (+91 ${phone}, ${target}) is ready. Order updates, delivery OTPs, and booking confirmations will be sent to this email.\n`,
    });
  } catch (e) {
    console.error('[order-emails] sendCustomerWelcomeEmail:', e.message);
    return false;
  }
}

function formatItemsRowsHtml(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';
  return `<table role="presentation" width="100%" cellpadding="6" cellspacing="0" style="border-collapse:collapse;margin:10px 0;font-size:13.5px">
    <thead>
      <tr style="border-bottom:1px solid #e2e8f0;color:#475569;text-align:left">
        <th>Item</th><th align="center">Qty</th><th align="right">Price</th>
      </tr>
    </thead>
    <tbody>
      ${list.map((it) => {
        const title = esc(it.name || it.title || 'Item');
        const qty = Number(it.quantity ?? it.qty ?? 1) || 1;
        const unitPrice = Number(it.price || 0);
        return `<tr style="border-bottom:1px solid #f1f5f9">
          <td>${title}</td>
          <td align="center">${qty}</td>
          <td align="right">${money(unitPrice * qty)}</td>
        </tr>`;
      }).join('')}
    </tbody>
  </table>`;
}

/** Sends an Order Placed confirmation email copy to the customer's registered email & checkout email. */
async function notifyOrderPlaced(orders, { paymentMethod = '', clid = null } = {}) {
  try {
    const list = Array.isArray(orders) ? orders.filter(Boolean) : [orders].filter(Boolean);
    if (list.length === 0) return false;

    const first = list[0];
    const resolved = await resolveCustomerEmailTargets({
      clid: clid || first.customer_clid,
      phone: first.customer_phone,
      extraEmail: first.customer_email,
    });
    if (resolved.recipients.length === 0) return false;

    const orderNums = list.map((o) => `#${o.order_number}`).join(', ');
    const grandTotal = list.reduce((s, o) => s + Number(o.total_amount || 0), 0);
    const totalSubtotal = list.reduce((s, o) => s + Number(o.subtotal || 0), 0);
    const totalDelivery = list.reduce((s, o) => s + Number(o.delivery_fee || 0), 0);
    const payStatus = String(first.payment_status || '').toLowerCase();
    const payLabel = String(paymentMethod || '').toUpperCase().includes('COD') || payStatus === 'cod_pending'
      ? 'Cash on Delivery'
      : payStatus === 'paid' ? 'Paid / Online' : 'Payment pending (pay the shop)';

    const storeBlocks = list.map((o) => {
      const storeName = o.storeName || o.deliveryBreakdown?.storeName || `Store #${o.pmid || 1}`;
      const eta = o.deliveryBreakdown?.etaText || o.delivery_breakdown_json?.etaText || '';
      const items = Array.isArray(o.items_json) ? o.items_json : [];
      return `<div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin:0 0 12px;background:#ffffff">
        <div style="font-size:14px;font-weight:700;color:#002661;margin-bottom:4px">
          ${esc(storeName)} &middot; Order #${esc(o.order_number)}
        </div>
        <div style="font-size:12.5px;color:#64748b;margin-bottom:6px">
          Delivery: ${esc(o.delivery_method || 'local')}${eta ? ` (${esc(eta)})` : ''} &middot; Fee: ${Number(o.delivery_fee || 0) === 0 ? 'FREE' : money(o.delivery_fee)}
        </div>
        ${formatItemsRowsHtml(items)}
        <div style="text-align:right;font-size:13.5px;font-weight:700;color:#0f172a">Store Total: ${money(o.total_amount)}</div>
      </div>`;
    }).join('');

    const subject = list.length > 1
      ? `Order Confirmed (${orderNums}) — Commerzaa`
      : `Order #${first.order_number} Confirmed — Commerzaa`;

    const messageHtml = `
<p style="margin:0 0 14px">Thank you for shopping with Commerzaa! Your order has been received and sent to the store.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin:0 0 14px;font-size:13.5px;line-height:21px">
  <div><strong>Order Reference:</strong> ${esc(orderNums)}</div>
  <div><strong>Payment:</strong> ${esc(payLabel)}</div>
  <div><strong>Delivery Address:</strong> ${esc(first.delivery_address)}${first.delivery_pincode ? ` - ${esc(first.delivery_pincode)}` : ''}</div>
  <div><strong>Contact Phone:</strong> ${esc(first.customer_phone)}</div>
</div>
${storeBlocks}
<div style="background:#f0f6ff;border-radius:10px;padding:12px 14px;font-size:14px;line-height:22px">
  <div><strong>Items Subtotal:</strong> ${money(totalSubtotal)}</div>
  <div><strong>Delivery Fee:</strong> ${totalDelivery === 0 ? 'FREE' : money(totalDelivery)}</div>
  <div style="font-size:16px;color:#002661"><strong>Grand Total: ${money(grandTotal)}</strong></div>
</div>`;

    await ensureOrderEmailColumns();
    for (const o of list) {
      if (o.id) {
        await db.exec(
          DB,
          `UPDATE dbo.commerza_orders
             SET last_emailed_status = COALESCE(NULLIF(last_emailed_status, ''), 'pending'),
                 customer_clid = COALESCE(customer_clid, @clid)
           WHERE id = @id`,
          { id: o.id, clid: resolved.customerClid }
        ).catch(() => {});
      }
    }

    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading: 'Order Placed Successfully',
      name: first.customer_name || resolved.registeredName,
      messageHtml,
      text: `Hi ${first.customer_name || 'Customer'},\nYour Commerzaa order (${orderNums}) totaling ${money(grandTotal)} has been placed (${payLabel}).\nDelivery to: ${first.delivery_address} - ${first.delivery_pincode}.\n`,
    });
  } catch (e) {
    console.error('[order-emails] notifyOrderPlaced:', e.message);
    return false;
  }
}

/**
 * Sends an order status update email copy (including Delivery OTP when status is 'out_for_delivery',
 * Shiprocket AWB/tracking on 'shipped', and Delivered confirmation on 'delivered') to the customer's
 * up-to-date registered email + checkout email.
 */
async function notifyOrderStatus(orderId, status, extra = {}) {
  const id = parseInt(orderId, 10);
  const cleanStatus = String(status || '').trim().toLowerCase();
  if (!Number.isInteger(id) || !cleanStatus) return false;

  try {
    await ensureOrderEmailColumns();
    const order = await db.queryOne(
      DB,
      `SELECT o.*, pm.companyname AS store_name,
              sh.awb_code, sh.courier_name, sh.tracking_url
       FROM dbo.commerza_orders o
       LEFT JOIN dbo.portal_master pm ON pm.pmid = o.pmid
       LEFT JOIN LATERAL (
         SELECT awb_code, courier_name, tracking_url
         FROM dbo.commerza_shipments s
         WHERE s.order_id = o.id
         ORDER BY s.id DESC
         LIMIT 1
       ) sh ON TRUE
       WHERE o.id = @id
       LIMIT 1`,
      { id }
    );
    if (!order) return false;

    // Deduplicate repeated calls for the same terminal / OTP state
    if (cleanStatus === 'out_for_delivery') {
      const claim = await db.queryOne(
        DB,
        `UPDATE dbo.commerza_orders
            SET delivery_otp_emailed_at = NOW(), last_emailed_status = 'out_for_delivery'
          WHERE id = @id AND delivery_otp_emailed_at IS NULL
          RETURNING id`,
        { id }
      );
      if (!claim && !extra.force) return false;
    } else if (cleanStatus === 'delivered') {
      const claim = await db.queryOne(
        DB,
        `UPDATE dbo.commerza_orders
            SET delivered_emailed_at = NOW(), last_emailed_status = 'delivered'
          WHERE id = @id AND delivered_emailed_at IS NULL
          RETURNING id`,
        { id }
      );
      if (!claim && !extra.force) return false;
    } else if (String(order.last_emailed_status || '').toLowerCase() === cleanStatus && !extra.force) {
      return false;
    } else {
      await db.exec(
        DB,
        'UPDATE dbo.commerza_orders SET last_emailed_status = @st WHERE id = @id',
        { id, st: cleanStatus }
      );
    }

    const resolved = await resolveCustomerEmailTargets({
      clid: order.customer_clid,
      phone: order.customer_phone,
      extraEmail: order.customer_email,
    });
    if (resolved.recipients.length === 0) return false;

    const orderNumber = order.order_number || `CMZ-${order.id}`;
    const storeName = order.store_name || 'Commerzaa Store';
    const riderName = extra.riderName || order.assigned_delivery_name || '';
    const riderPhone = extra.riderPhone || order.assigned_delivery_phone || '';
    const awbCode = extra.awbCode || order.awb_code || '';
    const courierName = extra.courierName || order.courier_name || '';
    const trackingUrl = extra.trackingUrl || order.tracking_url || (awbCode ? `https://shiprocket.co/tracking/${awbCode}` : '');

    let subject = `Order #${orderNumber} Update — ${cleanStatus.replace(/_/g, ' ')}`;
    let heading = `Order #${orderNumber} Update`;
    let summaryText = '';
    let extraBoxHtml = '';

    const isPickup = String(order.delivery_method || '').toLowerCase() === 'pickup';
    const pickupText = isPickup && {
      // Store pickup: the customer collects the order at the shop.
      accepted: ['Accepted for Store Pickup', 'Order Accepted for Pickup',
        `${storeName} has accepted your order #${orderNumber}. We will let you know when it is ready to collect.`],
      preparing: ['is Being Packed for Pickup', 'Packing Your Order',
        `${storeName} is packing your order #${orderNumber} for pickup.`],
      ready_for_pickup: ['is Ready for Pickup', 'Ready for Pickup',
        `Your order #${orderNumber} is ready. Please collect it from ${storeName} and pay at the counter if you have not paid yet.`],
      delivered: ['Collected', 'Order Collected',
        `You have collected your order #${orderNumber} from ${storeName}. Thank you for shopping with Commerzaa!`],
    }[cleanStatus];
    if (pickupText) {
      subject = `Order #${orderNumber} ${pickupText[0]} — Commerzaa`;
      heading = pickupText[1];
      summaryText = pickupText[2];
    } else if (cleanStatus === 'accepted') {
      subject = riderName
        ? `Delivery Partner Assigned for Order #${orderNumber} — Commerzaa`
        : `Order #${orderNumber} Accepted — Commerzaa`;
      heading = riderName ? 'Delivery Partner Assigned' : 'Order Accepted by Store';
      summaryText = riderName
        ? `Your order #${orderNumber} from ${storeName} has been accepted and assigned to delivery partner ${riderName}${riderPhone ? ` (${riderPhone})` : ''}.`
        : `Great news! ${storeName} has accepted your order #${orderNumber} and will begin preparing it shortly.`;
    } else if (cleanStatus === 'preparing') {
      subject = `Order #${orderNumber} is Being Prepared — Commerzaa`;
      heading = 'Preparing Your Order';
      summaryText = `${storeName} is packing your order #${orderNumber} for dispatch.`;
    } else if (cleanStatus === 'shipped') {
      subject = `Order #${orderNumber} Shipped — Commerzaa`;
      heading = 'Order Shipped';
      summaryText = `Your order #${orderNumber} from ${storeName} has been shipped${courierName ? ` via ${courierName}` : ''}.`;
      if (awbCode || trackingUrl) {
        extraBoxHtml = `<div style="margin:14px 0;padding:12px 14px;background:#f0f6ff;border-radius:10px;font-size:14px;line-height:22px">
          ${courierName ? `<div><strong>Courier:</strong> ${esc(courierName)}</div>` : ''}
          ${awbCode ? `<div><strong>Tracking / AWB:</strong> ${esc(awbCode)}</div>` : ''}
          ${trackingUrl ? `<div><a href="${esc(trackingUrl)}" style="color:#0071e3;font-weight:600">Track Shipment</a></div>` : ''}
        </div>`;
      }
    } else if (cleanStatus === 'out_for_delivery') {
      const otp = await orderSms.ensureDeliveryOtp(id);
      subject = otp
        ? `Order #${orderNumber} Out for Delivery — Delivery OTP: ${otp}`
        : `Order #${orderNumber} is Out for Delivery — Commerzaa`;
      heading = 'Out for Delivery';
      summaryText = `Your order #${orderNumber} from ${storeName} is out for delivery${riderName ? ` with ${riderName}${riderPhone ? ` (${riderPhone})` : ''}` : ''}.`;
      if (otp) {
        extraBoxHtml = `<div style="margin:16px 0;padding:16px;text-align:center;background:#fff9eb;border:1px solid #f5b20c;border-radius:10px">
          <div style="font-size:13px;color:#475569;margin-bottom:6px"><strong>Delivery Verification OTP (Copy of SMS)</strong></div>
          <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#002661;font-family:Consolas,Menlo,monospace">${esc(otp)}</div>
          <div style="font-size:13px;color:#475569;margin-top:8px">Please share this code with the delivery partner only after receiving your order.</div>
        </div>`;
      }
    } else if (cleanStatus === 'delivered') {
      subject = `Order #${orderNumber} Delivered — Commerzaa`;
      heading = 'Order Delivered!';
      summaryText = `Your Commerzaa order #${orderNumber} from ${storeName} has been delivered successfully. Thank you for shopping with Commerzaa!`;
    } else if (cleanStatus === 'cancelled') {
      subject = `Order #${orderNumber} Cancelled — Commerzaa`;
      heading = 'Order Cancelled';
      const refundNote = String(order.payment_status || '') === 'refund_pending'
        ? ' Your online payment refund has been queued and will be processed shortly.'
        : '';
      summaryText = `Your order #${orderNumber} from ${storeName} has been cancelled.${refundNote}`;
    } else {
      summaryText = `Your order #${orderNumber} status is now: ${cleanStatus.replace(/_/g, ' ')}.`;
    }

    const messageHtml = `
<p style="margin:0 0 12px">${esc(summaryText)}</p>
${extraBoxHtml}
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;font-size:13.5px;line-height:21px">
  <div><strong>Order #:</strong> ${esc(orderNumber)}</div>
  <div><strong>Store:</strong> ${esc(storeName)}</div>
  <div><strong>Order Total:</strong> ${money(order.total_amount)}</div>
  <div><strong>Delivery Address:</strong> ${esc(order.delivery_address)}${order.delivery_pincode ? ` - ${esc(order.delivery_pincode)}` : ''}</div>
  ${riderName ? `<div><strong>Delivery Partner:</strong> ${esc(riderName)}${riderPhone ? ` (${esc(riderPhone)})` : ''}</div>` : ''}
</div>`;

    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading,
      name: order.customer_name || resolved.registeredName,
      messageHtml,
      text: `${summaryText}\n\nOrder #${orderNumber} (${storeName}) · Total: ${money(order.total_amount)}\n`,
    });
  } catch (e) {
    console.error('[order-emails] notifyOrderStatus:', e.message);
    return false;
  }
}

/** Sends a refund confirmation email copy when an admin records an order refund. */
async function notifyOrderRefunded(orderId) {
  const id = parseInt(orderId, 10);
  if (!Number.isInteger(id)) return false;
  try {
    const order = await db.queryOne(
      DB,
      `SELECT o.*, pm.companyname AS store_name
       FROM dbo.commerza_orders o
       LEFT JOIN dbo.portal_master pm ON pm.pmid = o.pmid
       WHERE o.id = @id LIMIT 1`,
      { id }
    );
    if (!order) return false;
    const resolved = await resolveCustomerEmailTargets({
      clid: order.customer_clid,
      phone: order.customer_phone,
      extraEmail: order.customer_email,
    });
    if (resolved.recipients.length === 0) return false;

    const orderNumber = order.order_number || `CMZ-${order.id}`;
    const subject = `Refund Processed for Order #${orderNumber} — Commerzaa`;
    const messageHtml = `
<p style="margin:0 0 14px">Your refund for order <strong>#${esc(orderNumber)}</strong> has been recorded.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;font-size:13.5px;line-height:22px">
  <div><strong>Order #:</strong> ${esc(orderNumber)}</div>
  <div><strong>Amount:</strong> ${money(order.total_amount)}</div>
  ${order.refund_reference ? `<div><strong>Refund Reference:</strong> ${esc(order.refund_reference)}</div>` : ''}
</div>`;
    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading: 'Refund Recorded',
      name: order.customer_name || resolved.registeredName,
      messageHtml,
      text: `Refund recorded for Order #${orderNumber} (${money(order.total_amount)}). Reference: ${order.refund_reference || 'N/A'}.`,
    });
  } catch (e) {
    console.error('[order-emails] notifyOrderRefunded:', e.message);
    return false;
  }
}

/** Sends a service booking confirmation email copy to the customer's registered email & booking email. */
async function notifyBookingCreated(booking) {
  try {
    if (!booking) return false;
    const resolved = await resolveCustomerEmailTargets({
      clid: booking.customer_clid,
      phone: booking.customer_phone,
      extraEmail: booking.customer_email,
    });
    if (resolved.recipients.length === 0) return false;

    const ref = booking.booking_number || `BK-${booking.id}`;
    const subject = `Service Booking Received (${ref}) — Commerzaa`;
    const priceText = Number(booking.starting_price || 0) > 0
      ? `${money(booking.starting_price)} ${booking.price_unit || ''}`.trim()
      : 'Upon inspection';

    const messageHtml = `
<p style="margin:0 0 14px">Your service booking request has been received. A copy of your booking details is below:</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;font-size:13.5px;line-height:22px">
  <div><strong>Booking Reference:</strong> ${esc(ref)}</div>
  <div><strong>Service:</strong> ${esc(booking.sub_service || booking.category)}</div>
  <div><strong>Professional:</strong> ${esc(booking.provider_name)}${booking.category ? ` (${esc(booking.category)})` : ''}</div>
  ${booking.provider_phone ? `<div><strong>Provider Phone:</strong> ${esc(booking.provider_phone)}</div>` : ''}
  <div><strong>Preferred Date &amp; Slot:</strong> ${esc(booking.preferred_date)} &middot; ${esc(booking.time_slot)}</div>
  <div><strong>Service Address:</strong> ${esc(booking.service_address)}</div>
  <div><strong>Estimated Charge:</strong> ${esc(priceText)} (Pay upon completion)</div>
  ${booking.notes ? `<div><strong>Notes:</strong> ${esc(booking.notes)}</div>` : ''}
</div>`;

    await ensureOrderEmailColumns();
    if (booking.id) {
      await db.exec(
        DB,
        `UPDATE dbo.commerza_service_bookings
           SET last_emailed_status = COALESCE(NULLIF(last_emailed_status, ''), @st),
               customer_clid = COALESCE(customer_clid, @clid)
         WHERE id = @id`,
        { id: booking.id, st: String(booking.status || 'requested'), clid: resolved.customerClid }
      ).catch(() => {});
    }

    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading: 'Service Booking Confirmed',
      name: booking.customer_name || resolved.registeredName,
      messageHtml,
      text: `Booking Reference: ${ref}\nService: ${booking.sub_service || booking.category} with ${booking.provider_name}\nDate & Slot: ${booking.preferred_date}, ${booking.time_slot}\nAddress: ${booking.service_address}\nEstimated Charge: ${priceText}\n`,
    });
  } catch (e) {
    console.error('[order-emails] notifyBookingCreated:', e.message);
    return false;
  }
}

/** Sends a service booking status update email copy to the customer's up-to-date registered email. */
async function notifyBookingStatus(bookingId, status) {
  const id = parseInt(bookingId, 10);
  const cleanStatus = String(status || '').trim().toLowerCase();
  if (!Number.isInteger(id) || !cleanStatus) return false;
  try {
    await ensureOrderEmailColumns();
    const booking = await db.queryOne(DB, 'SELECT * FROM dbo.commerza_service_bookings WHERE id = @id LIMIT 1', { id });
    if (!booking) return false;
    if (String(booking.last_emailed_status || '').toLowerCase() === cleanStatus) return false;
    await db.exec(DB, 'UPDATE dbo.commerza_service_bookings SET last_emailed_status = @st WHERE id = @id', { id, st: cleanStatus });

    const resolved = await resolveCustomerEmailTargets({
      clid: booking.customer_clid,
      phone: booking.customer_phone,
      extraEmail: booking.customer_email,
    });
    if (resolved.recipients.length === 0) return false;

    const ref = booking.booking_number || `BK-${booking.id}`;
    const label = cleanStatus.replace(/_/g, ' ');
    const subject = `Service Booking ${ref} — ${label.charAt(0).toUpperCase() + label.slice(1)}`;
    const messageHtml = `
<p style="margin:0 0 14px">Your service booking <strong>${esc(ref)}</strong> status has been updated to <strong>${esc(label)}</strong>.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;font-size:13.5px;line-height:22px">
  <div><strong>Service:</strong> ${esc(booking.sub_service || booking.category)}</div>
  <div><strong>Professional:</strong> ${esc(booking.provider_name)}${booking.provider_phone ? ` (${esc(booking.provider_phone)})` : ''}</div>
  <div><strong>Date &amp; Slot:</strong> ${esc(booking.preferred_date)} &middot; ${esc(booking.time_slot)}</div>
  <div><strong>Address:</strong> ${esc(booking.service_address)}</div>
</div>`;

    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading: `Booking ${label.charAt(0).toUpperCase() + label.slice(1)}`,
      name: booking.customer_name || resolved.registeredName,
      messageHtml,
      text: `Your service booking ${ref} (${booking.sub_service || booking.category} with ${booking.provider_name}) is now ${label}.`,
    });
  } catch (e) {
    console.error('[order-emails] notifyBookingStatus:', e.message);
    return false;
  }
}

/** Sends a shipment/parcel booking or status email copy if linked to an order or matching registered customer email. */
async function notifyFranchiseShipmentUpdate(shipment, event = 'status') {
  try {
    if (!shipment) return false;
    let linkedOrder = null;
    if (shipment.order_id) {
      linkedOrder = await db.queryOne(
        DB,
        'SELECT id, order_number, customer_clid, customer_name, customer_phone, customer_email FROM dbo.commerza_orders WHERE id = @id LIMIT 1',
        { id: shipment.order_id }
      ).catch(() => null);
    }
    const receiver = shipment.receiver_json && typeof shipment.receiver_json === 'object' ? shipment.receiver_json : {};
    const sender = shipment.sender_json && typeof shipment.sender_json === 'object' ? shipment.sender_json : {};
    const resolved = await resolveCustomerEmailTargets({
      clid: linkedOrder?.customer_clid,
      phone: linkedOrder?.customer_phone || receiver.phone || sender.phone || '',
      extraEmail: linkedOrder?.customer_email || receiver.email || sender.email || '',
    });
    if (resolved.recipients.length === 0) return false;

    const statusLabel = String(shipment.status || 'booked').replace(/_/g, ' ');
    const awb = shipment.awb || `#${shipment.id}`;
    const subject = event === 'created'
      ? `Shipment Booking Confirmed (${awb}) — Commerzaa`
      : `Shipment ${awb} Update — ${statusLabel.charAt(0).toUpperCase() + statusLabel.slice(1)}`;
    const heading = event === 'created' ? 'Shipment Booked' : 'Shipment Status Update';
    const messageHtml = `
<p style="margin:0 0 14px">Your shipment <strong>${esc(awb)}</strong>${shipment.order_ref ? ` (Order #${esc(shipment.order_ref)})` : ''} is currently <strong>${esc(statusLabel)}</strong>.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;font-size:13.5px;line-height:22px">
  <div><strong>AWB:</strong> ${esc(awb)}</div>
  <div><strong>Status:</strong> ${esc(statusLabel)}</div>
  ${shipment.dest_pincode ? `<div><strong>Destination PIN:</strong> ${esc(shipment.dest_pincode)}</div>` : ''}
  ${shipment.edd ? `<div><strong>Expected Delivery:</strong> ${esc(String(shipment.edd).slice(0, 10))}</div>` : ''}
</div>`;

    return await sendNotice({
      toList: resolved.recipients,
      subject,
      heading,
      name: linkedOrder?.customer_name || receiver.name || resolved.registeredName,
      messageHtml,
      text: `Shipment ${awb}${shipment.order_ref ? ` (Order #${shipment.order_ref})` : ''} is ${statusLabel}.`,
    });
  } catch (e) {
    console.error('[order-emails] notifyFranchiseShipmentUpdate:', e.message);
    return false;
  }
}

/** Sends a delivery partner welcome confirmation email after registration. */
async function sendDeliveryPartnerWelcomeEmail({ email, name, phone, hubName, vehicleType, vehicleNumber }) {
  try {
    const target = validEmail(email);
    if (!target || !mailer.isConfigured()) return false;
    const subject = 'Welcome to Commerzaa Delivery Partner — Registration Confirmed';
    const messageHtml = `
<p style="margin:0 0 14px">Your Commerzaa Delivery Partner account has been registered and your email address is verified.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:0 0 14px;font-size:13.5px;line-height:22px">
  <div><strong>Partner Name:</strong> ${esc(name)}</div>
  ${phone ? `<div><strong>Mobile:</strong> +91 ${esc(phone)}</div>` : ''}
  <div><strong>Registered Email:</strong> ${esc(target)}</div>
  ${hubName ? `<div><strong>Assigned Hub:</strong> ${esc(hubName)}</div>` : ''}
  ${vehicleNumber ? `<div><strong>Vehicle:</strong> ${esc(vehicleType)} (${esc(vehicleNumber)})</div>` : ''}
</div>
<p style="margin:0;color:#475569;font-size:14px">Sign in with your registered email or mobile number and password to start receiving deliveries.</p>`;
    return await sendNotice({
      toList: [target],
      subject,
      heading: 'Delivery Partner Account Ready',
      name,
      messageHtml,
      text: `Hi ${name},\nYour Commerzaa Delivery Partner account (${target}) is ready. Sign in with your email or mobile and password.\n`,
    });
  } catch (e) {
    console.error('[order-emails] sendDeliveryPartnerWelcomeEmail:', e.message);
    return false;
  }
}

/** Sends a security confirmation email when a delivery partner resets their password. */
async function sendDeliveryPartnerPasswordResetConfirmEmail({ email, name }) {
  try {
    const target = validEmail(email);
    if (!target || !mailer.isConfigured()) return false;
    const subject = 'Commerzaa Delivery Partner — Password Reset Successful';
    const messageHtml = `
<p style="margin:0 0 14px">Your Commerzaa Delivery Partner account password has been updated.</p>
<p style="margin:0 0 14px;color:#475569;font-size:14px">For your security, any previous login sessions were signed out. If you did not make this change, contact Commerzaa support immediately.</p>`;
    return await sendNotice({
      toList: [target],
      subject,
      heading: 'Password Updated',
      name,
      messageHtml,
      text: `Hi ${name || 'Partner'},\nYour Commerzaa Delivery Partner password has been updated. All previous sessions have been signed out.\n`,
    });
  } catch (e) {
    console.error('[order-emails] sendDeliveryPartnerPasswordResetConfirmEmail:', e.message);
    return false;
  }
}

/** Sends a confirmation email when a delivery partner updates their registered profile/email. */
async function sendDeliveryPartnerProfileEmailUpdated({ email, previousEmail = '', name, phone }) {
  try {
    const targets = [validEmail(email), validEmail(previousEmail)].filter(Boolean);
    if (targets.length === 0 || !mailer.isConfigured()) return false;
    const subject = 'Commerzaa Delivery Partner — Registered Email Updated';
    const messageHtml = `
<p style="margin:0 0 14px">Your delivery partner profile contact details have been updated.</p>
<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;font-size:13.5px;line-height:22px">
  <div><strong>Name:</strong> ${esc(name)}</div>
  ${phone ? `<div><strong>Mobile:</strong> +91 ${esc(phone)}</div>` : ''}
  <div><strong>Current Registered Email:</strong> ${esc(email)}</div>
</div>`;
    return await sendNotice({
      toList: targets,
      subject,
      heading: 'Partner Profile Updated',
      name,
      messageHtml,
      text: `Hi ${name || 'Partner'},\nYour delivery partner registered email is now ${email}.\n`,
    });
  } catch (e) {
    console.error('[order-emails] sendDeliveryPartnerProfileEmailUpdated:', e.message);
    return false;
  }
}

module.exports = {
  ensureOrderEmailColumns,
  resolveCustomerEmailTargets,
  sendCustomerWelcomeEmail,
  notifyOrderPlaced,
  notifyOrderStatus,
  notifyOrderRefunded,
  notifyBookingCreated,
  notifyBookingStatus,
  notifyFranchiseShipmentUpdate,
  sendDeliveryPartnerWelcomeEmail,
  sendDeliveryPartnerPasswordResetConfirmEmail,
  sendDeliveryPartnerProfileEmailUpdated,
};
