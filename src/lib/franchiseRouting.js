'use strict';
const db = require('../db');
const { ensureCommerzaSchema } = require('./commerzaSchema');

const DB = 'shopping';

function genCode(prefix) {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}${y}${m}${day}${rand}`;
}

/**
 * Finds an active Franchise covering the partner shop's pincode (or customer's pincode)
 * and auto-creates a Franchise Shipment (CG...) + Pickup Request (PK...) for the order.
 */
async function routeOrderToTerritoryFranchise(orderRow, storeQuote) {
  if (!orderRow || !storeQuote) return null;
  if (String(storeQuote.deliveryMethod || '').toLowerCase() === 'pickup') return null;

  await ensureCommerzaSchema();
  const storePin = String(storeQuote.storePincode || '').trim();
  const destPin = String(orderRow.delivery_pincode || '').trim();
  const lookupPins = [storePin, destPin].filter((p) => /^\d{6}$/.test(p));
  if (lookupPins.length === 0) return null;

  const fr = await db.queryOne(
    DB,
    `SELECT f.id, f.code, f.pincode, f.commission_rate
     FROM dbo.commerza_franchises f
     LEFT JOIN dbo.commerza_franchise_pincodes fp ON fp.franchise_id = f.id AND fp.is_active = true
     WHERE UPPER(f.status) = 'ACTIVE'
       AND (fp.pincode = ANY(@pins::text[]) OR f.pincode = ANY(@pins::text[]))
     ORDER BY CASE WHEN fp.pincode = @storePin OR f.pincode = @storePin THEN 0 ELSE 1 END, f.id ASC
     LIMIT 1`,
    { pins: lookupPins, storePin }
  );
  if (!fr) return null;

  const shop = await db.queryOne(
    DB,
    'SELECT companyname, mobileno, seller_contactno, address, pincode FROM dbo.portal_master WHERE pmid = @pmid LIMIT 1',
    { pmid: Number(storeQuote.pmid || 0) }
  );
  const sellerPhone = String(shop?.mobileno || shop?.seller_contactno || '').trim();
  const sellerName = String(shop?.companyname || storeQuote.storeName || `Store #${storeQuote.pmid}`);
  const sellerAddress = String(shop?.address || storeQuote.storeAddress || '').trim();
  const originPin = String(shop?.pincode || storePin || fr.pincode || '').trim();

  const items = Array.isArray(storeQuote.items) ? storeQuote.items : [];
  const pieces = Math.max(1, items.reduce((s, it) => s + (Number(it.quantity) || 1), 0));
  // Collect cash on delivery unless the order is really paid (an unpaid online order is collected too).
  const isCod = String(orderRow.payment_status || '').toLowerCase() !== 'paid';
  const freightAmount = Number(storeQuote.deliveryFee || 0);
  const commissionAmount = Number(((Math.max(freightAmount, 40) * Number(fr.commission_rate || 10)) / 100).toFixed(2));
  const awb = genCode('CG');
  const edd = new Date();
  edd.setDate(edd.getDate() + (String(storeQuote.deliveryMethod) === 'local' ? 0 : 3));

  const shipment = await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_shipments
      (awb, order_id, franchise_id, booking_source, payment_mode, sender_json, receiver_json,
       origin_pincode, dest_pincode, pieces, actual_weight_kg, chargeable_weight_kg, declared_value,
       contents, order_ref, freight_amount, cod_amount, status, edd, is_quick, commission_amount)
     VALUES
      (@awb, @orderId, @fid, 'seller', @payMode, @sender::jsonb, @receiver::jsonb,
       @originPin, @destPin, @pieces, 0.5, 0.5, @declared,
       @contents, @orderRef, @freight, @codAmt, 'booked', @edd, @isQuick, @commission)
     RETURNING *`,
    {
      awb,
      orderId: orderRow.id,
      fid: fr.id,
      payMode: isCod ? 'cod' : 'prepaid',
      sender: JSON.stringify({ name: sellerName, phone: sellerPhone, address: sellerAddress, pincode: originPin }),
      receiver: JSON.stringify({
        name: orderRow.customer_name,
        phone: orderRow.customer_phone,
        address: orderRow.delivery_address,
        pincode: destPin,
      }),
      originPin,
      destPin,
      pieces,
      declared: Number(orderRow.subtotal || 0),
      contents: items.map((i) => i.name || 'Item').slice(0, 3).join(', ').slice(0, 180) || 'Marketplace Order',
      orderRef: String(orderRow.order_number || ''),
      freight: freightAmount,
      codAmt: isCod ? Number(orderRow.total_amount || 0) : 0,
      edd: edd.toISOString().slice(0, 10),
      isQuick: String(storeQuote.deliveryMethod) === 'local',
      commission: commissionAmount,
    }
  );

  const pickupCode = genCode('PK');
  await db.queryOne(
    DB,
    `INSERT INTO dbo.commerza_franchise_pickups
      (pickup_code, franchise_id, shipment_id, seller_name, contact_phone, address, pincode, slot, expected_pieces, status)
     VALUES
      (@pk, @fid, @shId, @seller, @phone, @addr, @pin, 'Any time', @pieces, 'REQUESTED')
     RETURNING id`,
    {
      pk: pickupCode,
      fid: fr.id,
      shId: shipment?.id || null,
      seller: sellerName,
      phone: sellerPhone,
      addr: sellerAddress,
      pin: originPin,
      pieces,
    }
  );

  return { franchiseCode: fr.code, awb, pickupCode };
}

module.exports = { routeOrderToTerritoryFranchise };
