'use strict';

const db = require('../db');
const {
  DEFAULT_CONFIG,
  calculateCompletedOrderEarnings,
  calculateCancellationEarnings,
} = require('./riderEarningsCalculator');

const DB = 'shopping';

const ALLOWED_ASSIGNMENT_TRANSITIONS = Object.freeze({
  OFFERED: new Set(['ACCEPTED', 'CANCELLED']),
  ACCEPTED: new Set(['PICKUP_STARTED', 'ARRIVED', 'CANCELLED']),
  PICKUP_STARTED: new Set(['ARRIVED', 'CANCELLED']),
  ARRIVED: new Set(['PICKED_UP', 'CANCELLED', 'FAILED']),
  PICKED_UP: new Set(['IN_TRANSIT', 'DELIVERED', 'RETURN_REQUIRED', 'FAILED']),
  IN_TRANSIT: new Set(['DELIVERED', 'RETURN_REQUIRED', 'FAILED']),
  RETURN_REQUIRED: new Set(['RETURN_IN_TRANSIT', 'RETURNED']),
  RETURN_IN_TRANSIT: new Set(['RETURNED']),
  DELIVERED: new Set([]),
  CANCELLED: new Set([]),
  FAILED: new Set([]),
  RETURNED: new Set([]),
});

async function resolveActiveConfig({ deliveryType = 'normal', scopeType = 'global', scopeId = 'default', riderCategory = 'company_managed' } = {}) {
  const row = await db.queryOne(
    DB,
    `SELECT *
     FROM dbo.rider_payment_config
     WHERE approval_status IN ('Active', 'Approved')
       AND delivery_type = @dt
       AND effective_from <= NOW()
       AND (effective_to IS NULL OR effective_to > NOW())
     ORDER BY
       CASE
         WHEN scope_type = @st AND scope_id = @si THEN 1
         WHEN rider_category = @rc THEN 2
         WHEN scope_type = 'global' THEN 3
         ELSE 4
       END ASC,
       version DESC,
       id DESC
     LIMIT 1`,
    { dt: deliveryType, st: scopeType, si: String(scopeId), rc: riderCategory }
  ).catch(() => null);
  return row || { id: null, version: 1, payer_type: 'zzoon', payer_id: 0, ...DEFAULT_CONFIG };
}

async function getRiderBalances(riderId) {
  const rid = Number(riderId);
  const [ledgerRow, reservedRow, pendingRow, heldRow, codRow, cfg] = await Promise.all([
    db.queryOne(
      DB,
      `SELECT
         COALESCE(SUM(CASE WHEN signed_paise > 0 THEN signed_paise ELSE 0 END), 0)::bigint AS total_earned_paise,
         COALESCE(SUM(CASE WHEN entry_type = 'PAYOUT_DEBIT' THEN -signed_paise ELSE 0 END), 0)::bigint AS paid_paise,
         COALESCE(SUM(signed_paise), 0)::bigint AS available_paise
       FROM dbo.rider_earnings_ledger
       WHERE rider_id = @rid`,
      { rid }
    ).catch(() => null),
    db.scalar(
      DB,
      `SELECT COALESCE(SUM(gross_paise), 0)::bigint FROM dbo.rider_settlements
       WHERE rider_id = @rid AND state IN ('REQUESTED', 'RESERVED', 'APPROVED', 'PROCESSING')`,
      { rid }
    ).catch(() => 0),
    db.scalar(
      DB,
      `SELECT COALESCE(SUM(final_paise), 0)::bigint FROM dbo.rider_order_earnings
       WHERE rider_id = @rid AND earnings_status IN ('ESTIMATED', 'CALCULATED')`,
      { rid }
    ).catch(() => 0),
    db.scalar(
      DB,
      `SELECT COALESCE(SUM(final_paise), 0)::bigint FROM dbo.rider_order_earnings
       WHERE rider_id = @rid AND earnings_status = 'HELD'`,
      { rid }
    ).catch(() => 0),
    db.scalar(
      DB,
      `SELECT COALESCE(SUM(signed_paise), 0)::bigint FROM dbo.rider_cod_ledger
       WHERE rider_id = @rid AND status = 'Verified'`,
      { rid }
    ).catch(() => 0),
    resolveActiveConfig({ deliveryType: 'normal' }),
  ]);

  const availablePaise = Math.max(0, Number(ledgerRow?.available_paise || 0));
  const reservedPaise = Math.max(0, Number(reservedRow || 0));
  const totalEarnedPaise = Math.max(0, Number(ledgerRow?.total_earned_paise || 0));
  const paidPaise = Math.max(0, Number(ledgerRow?.paid_paise || 0));
  const pendingVerificationPaise = Math.max(0, Number(pendingRow || 0));
  const heldPaise = Math.max(0, Number(heldRow || 0));
  const codOutstandingPaise = Math.max(0, Number(codRow || 0));
  const codThresholdPaise = Number(cfg?.max_open_cod_paise || 500000);

  return {
    availablePaise,
    reservedPaise,
    totalEarnedPaise,
    paidPaise,
    pendingVerificationPaise,
    heldPaise,
    codOutstandingPaise,
    codThresholdPaise,
    codBlocked: codOutstandingPaise >= codThresholdPaise,
    minWithdrawalPaise: Number(cfg?.min_withdrawal_paise || 10000),
  };
}

async function snapshotOrderQuote({
  assignmentId,
  orderId = 0,
  orderNumber = '',
  riderId,
  deliveryType = 'normal',
  pickupDistanceM = 0,
  deliveryDistanceM = 0,
  stopsCount = 1,
}) {
  const cfg = await resolveActiveConfig({ deliveryType });
  const est = calculateCompletedOrderEarnings({
    deliveryDistanceM,
    pickupDistanceM,
    waitingSec: 0,
    stopsCount,
    returnDistanceM: 0,
    config: cfg,
  });

  return db.queryOne(
    DB,
    `INSERT INTO dbo.rider_order_earnings
       (assignment_id, order_id, order_number, rider_id, payer_type, payer_id, delivery_type,
        config_id, config_version, quote_snapshot_json, pickup_distance_m, delivery_distance_m,
        stops_count, base_paise, extra_delivery_paise, pickup_travel_paise, extra_stops_paise,
        final_paise, assignment_state, earnings_status, calculation_id)
     VALUES
       (@assignmentId, @orderId, @orderNumber, @riderId, @payerType, @payerId, @deliveryType,
        @configId, @configVersion, @snapshot::jsonb, @pickupM, @deliveryM,
        @stops, @baseP, @extraP, @pickupP, @stopsP,
        @finalP, 'ACCEPTED', 'ESTIMATED', @calcId)
     ON CONFLICT (assignment_id) DO UPDATE
       SET assignment_state = 'ACCEPTED',
           updated_at = NOW()
     RETURNING *`,
    {
      assignmentId,
      orderId,
      orderNumber,
      riderId,
      payerType: cfg.payer_type || 'zzoon',
      payerId: Number(cfg.payer_id || 0),
      deliveryType,
      configId: cfg.id || null,
      configVersion: Number(cfg.version || 1),
      snapshot: JSON.stringify(cfg),
      pickupM: Math.trunc(pickupDistanceM),
      deliveryM: Math.trunc(deliveryDistanceM),
      stops: Math.max(1, Math.trunc(stopsCount)),
      baseP: est.basePaise,
      extraP: est.extraDeliveryPaise,
      pickupP: est.pickupTravelPaise,
      stopsP: est.extraStopsPaise,
      finalP: est.finalPaise,
      calcId: `CALC-${assignmentId}-EST`,
    }
  );
}

async function finalizeOrderEarning({
  assignmentId,
  orderId = 0,
  orderNumber = '',
  riderId,
  outcome = 'DELIVERED', // DELIVERED | CANCELLED | RETURNED
  stage = 'AFTER_PICKUP_CUSTOMER_UNAVAILABLE',
  deliveryDistanceM = 0,
  pickupDistanceM = 0,
  waitingSec = 0,
  stopsCount = 1,
  returnDistanceM = 0,
  tipPaise = 0,
  incentivePaise = 0,
  returnRequired = false,
  justified = true,
  deliveryType = 'normal',
}) {
  return db.tx(DB, async (t) => {
    const existing = await t.queryOne(
      'SELECT * FROM dbo.rider_order_earnings WHERE assignment_id = @aid FOR UPDATE',
      { aid: assignmentId }
    );
    const cfg = existing?.quote_snapshot_json && Object.keys(existing.quote_snapshot_json).length
      ? existing.quote_snapshot_json
      : await resolveActiveConfig({ deliveryType });

    const calc = outcome === 'CANCELLED'
      ? calculateCancellationEarnings({
          stage,
          pickupDistanceM: pickupDistanceM || existing?.pickup_distance_m || 0,
          deliveryDistanceM: deliveryDistanceM || existing?.delivery_distance_m || 0,
          waitingSec,
          stopsCount: stopsCount || existing?.stops_count || 1,
          returnDistanceM,
          returnRequired,
          justified,
          config: cfg,
        })
      : calculateCompletedOrderEarnings({
          deliveryDistanceM: deliveryDistanceM || existing?.delivery_distance_m || 0,
          pickupDistanceM: pickupDistanceM || existing?.pickup_distance_m || 0,
          waitingSec,
          stopsCount: stopsCount || existing?.stops_count || 1,
          returnDistanceM,
          tipPaise,
          incentivePaise,
          config: cfg,
        });

    const payerType = existing?.payer_type || cfg.payer_type || 'zzoon';
    const payerId = Number(existing?.payer_id || cfg.payer_id || 0);
    const calcId = `CALC-${assignmentId}-${outcome}`;

    const saved = await t.queryOne(
      `INSERT INTO dbo.rider_order_earnings
         (assignment_id, order_id, order_number, rider_id, payer_type, payer_id, delivery_type,
          config_id, config_version, quote_snapshot_json, pickup_distance_m, delivery_distance_m,
          return_distance_m, waiting_seconds, stops_count,
          base_paise, extra_delivery_paise, pickup_travel_paise, waiting_paise, extra_stops_paise,
          incentive_paise, return_paise, tip_paise, final_paise,
          assignment_state, earnings_status, calculation_id, updated_at)
       VALUES
         (@aid, @oid, @onum, @rid, @pt, @pid, @dt,
          @cid, @cv, @snap::jsonb, @pm, @dm,
          @rm, @ws, @sc,
          @bp, @edp, @ptp, @wp, @esp,
          @ip, @rp, @tp, @fp,
          @state, 'AVAILABLE', @calcId, NOW())
       ON CONFLICT (assignment_id) DO UPDATE
         SET waiting_seconds = EXCLUDED.waiting_seconds,
             return_distance_m = EXCLUDED.return_distance_m,
             base_paise = EXCLUDED.base_paise,
             extra_delivery_paise = EXCLUDED.extra_delivery_paise,
             pickup_travel_paise = EXCLUDED.pickup_travel_paise,
             waiting_paise = EXCLUDED.waiting_paise,
             extra_stops_paise = EXCLUDED.extra_stops_paise,
             incentive_paise = EXCLUDED.incentive_paise,
             return_paise = EXCLUDED.return_paise,
             tip_paise = EXCLUDED.tip_paise,
             final_paise = EXCLUDED.final_paise,
             assignment_state = EXCLUDED.assignment_state,
             earnings_status = 'AVAILABLE',
             calculation_id = EXCLUDED.calculation_id,
             updated_at = NOW()
       RETURNING *`,
      {
        aid: assignmentId,
        oid: orderId,
        onum: orderNumber,
        rid: riderId,
        pt: payerType,
        pid: payerId,
        dt: deliveryType,
        cid: cfg.id || null,
        cv: Number(cfg.version || 1),
        snap: JSON.stringify(cfg),
        pm: Math.trunc(pickupDistanceM || existing?.pickup_distance_m || 0),
        dm: Math.trunc(deliveryDistanceM || existing?.delivery_distance_m || 0),
        rm: Math.trunc(returnDistanceM || 0),
        ws: Math.trunc(waitingSec || 0),
        sc: Math.max(1, Math.trunc(stopsCount || existing?.stops_count || 1)),
        bp: calc.basePaise,
        edp: calc.extraDeliveryPaise,
        ptp: calc.pickupTravelPaise,
        wp: calc.waitingPaise,
        esp: calc.extraStopsPaise,
        ip: calc.incentivePaise,
        rp: calc.returnPaise,
        tp: calc.tipPaise,
        fp: calc.finalPaise,
        state: outcome,
        calcId,
      }
    );

    if (calc.finalPaise > 0) {
      const entryType = outcome === 'CANCELLED' ? 'CANCELLATION' : outcome === 'RETURNED' ? 'RETURN' : 'DELIVERY';
      await t.exec(
        `INSERT INTO dbo.rider_earnings_ledger
           (rider_id, payer_type, payer_id, source_event_id, entry_type, signed_paise, reference_id, remark)
         VALUES (@rid, @pt, @pid, @ev, @et, @amt, @ref, @rem)
         ON CONFLICT (source_event_id) DO NOTHING`,
        {
          rid: riderId,
          pt: payerType,
          pid: payerId,
          ev: `EARN-${assignmentId}-${outcome}`,
          et: entryType,
          amt: calc.finalPaise,
          ref: orderNumber || String(assignmentId),
          rem: `${outcome} earning (Base ₹${(calc.basePaise / 100).toFixed(2)}, Extra ₹${(calc.extraDeliveryPaise / 100).toFixed(2)}, Wait ₹${(calc.waitingPaise / 100).toFixed(2)})`,
        }
      );
    }

    return saved;
  });
}

async function recordCodEvent({
  riderId,
  collectingEntityId = 0,
  orderId = 0,
  orderNumber = '',
  eventType = 'COLLECTED',
  signedPaise = 0,
  receiptRef = '',
  verifiedBy = '',
  status = 'Verified',
}) {
  return db.queryOne(
    DB,
    `INSERT INTO dbo.rider_cod_ledger
       (rider_id, collecting_entity_id, order_id, order_number, event_type, signed_paise, receipt_ref, verified_by, status)
     VALUES (@rid, @cid, @oid, @onum, @et, @amt, @ref, @vb, @st)
     RETURNING *`,
    {
      rid: riderId,
      cid: collectingEntityId,
      oid: orderId,
      onum: orderNumber,
      et: eventType,
      amt: Math.trunc(signedPaise),
      ref: receiptRef,
      vb: verifiedBy,
      st: status,
    }
  );
}

async function requestSettlement({
  riderId,
  amountPaise,
  codOffsetPaise = 0,
  requestKey,
  beneficiarySnapshot = {},
}) {
  const amt = Math.trunc(Number(amountPaise || 0));
  const offset = Math.max(0, Math.trunc(Number(codOffsetPaise || 0)));
  if (amt <= 0) return { ok: false, message: 'Withdrawal amount must be greater than zero.' };

  return db.tx(DB, async (t) => {
    await t.exec('SELECT pg_advisory_xact_lock(hashtext(@k))', { k: `rider-settlement:${riderId}` });
    const existing = await t.queryOne('SELECT * FROM dbo.rider_settlements WHERE request_key = @rk LIMIT 1', { rk: requestKey });
    if (existing) return { ok: true, repeated: true, settlement: existing };

    const cfg = await resolveActiveConfig({ deliveryType: 'normal' });
    const minP = Number(cfg?.min_withdrawal_paise || 10000);
    if (amt < minP) {
      return { ok: false, message: `Minimum withdrawal is ₹${(minP / 100).toFixed(2)}.` };
    }

    const avail = Number(await t.scalar(
      'SELECT COALESCE(SUM(signed_paise), 0)::bigint FROM dbo.rider_earnings_ledger WHERE rider_id = @rid',
      { rid: riderId }
    ) || 0);
    if (avail < amt) {
      return { ok: false, message: `Insufficient available balance (Available: ₹${(avail / 100).toFixed(2)}).` };
    }

    const netPaise = Math.max(0, amt - offset);
    const settlement = await t.queryOne(
      `INSERT INTO dbo.rider_settlements
         (rider_id, payer_type, payer_id, gross_paise, cod_offset_paise, net_paise, state, beneficiary_snapshot, request_key)
       VALUES (@rid, @pt, @pid, @gross, @offset, @net, 'RESERVED', @ben::jsonb, @rk)
       RETURNING *`,
      {
        rid: riderId,
        pt: cfg.payer_type || 'zzoon',
        pid: Number(cfg.payer_id || 0),
        gross: amt,
        offset,
        net: netPaise,
        ben: JSON.stringify(beneficiarySnapshot || {}),
        rk: requestKey,
      }
    );

    const ledgerEntry = await t.queryOne(
      `INSERT INTO dbo.rider_earnings_ledger
         (rider_id, payer_type, payer_id, source_event_id, entry_type, signed_paise, reference_id, remark)
       VALUES (@rid, @pt, @pid, @ev, 'PAYOUT_RESERVE', @amt, @ref, @rem)
       RETURNING id`,
      {
        rid: riderId,
        pt: cfg.payer_type || 'zzoon',
        pid: Number(cfg.payer_id || 0),
        ev: `RES-${settlement.id}`,
        amt: -amt,
        ref: String(settlement.id),
        rem: `Reserved for settlement #${settlement.id}`,
      }
    );

    await t.exec(
      `INSERT INTO dbo.rider_settlement_details (settlement_id, ledger_entry_id, paise, reservation_state)
       VALUES (@sid, @lid, @amt, 'RESERVED')`,
      { sid: settlement.id, lid: ledgerEntry.id, amt }
    );

    return { ok: true, settlement };
  });
}

async function approveOrRejectSettlement({ settlementId, action, approverId, utrNumber = '', failureReason = '' }) {
  return db.tx(DB, async (t) => {
    const row = await t.queryOne('SELECT * FROM dbo.rider_settlements WHERE id = @id FOR UPDATE', { id: settlementId });
    if (!row) return { ok: false, code: 404, message: 'Settlement not found' };
    if (!['REQUESTED', 'RESERVED', 'APPROVED', 'PROCESSING'].includes(row.state)) {
      return { ok: false, code: 409, message: `Settlement is already ${row.state}` };
    }

    if (action === 'reject' || action === 'fail') {
      const nextState = action === 'reject' ? 'REJECTED' : 'FAILED';
      const updated = await t.queryOne(
        `UPDATE dbo.rider_settlements
            SET state = @st, approved_by = @ab, approved_at = NOW(), failure_reason = @fr, updated_at = NOW()
          WHERE id = @id RETURNING *`,
        { id: settlementId, st: nextState, ab: approverId, fr: failureReason || 'Rejected by finance' }
      );
      await t.exec(
        `INSERT INTO dbo.rider_earnings_ledger
           (rider_id, payer_type, payer_id, source_event_id, entry_type, signed_paise, reference_id, remark)
         VALUES (@rid, @pt, @pid, @ev, 'PAYOUT_RELEASE', @amt, @ref, @rem)
         ON CONFLICT (source_event_id) DO NOTHING`,
        {
          rid: row.rider_id,
          pt: row.payer_type,
          pid: row.payer_id,
          ev: `REL-${settlementId}`,
          amt: Number(row.gross_paise),
          ref: String(settlementId),
          rem: `Released reservation for ${nextState.toLowerCase()} settlement #${settlementId}`,
        }
      );
      await t.exec("UPDATE dbo.rider_settlement_details SET reservation_state = 'RELEASED' WHERE settlement_id = @id", { id: settlementId });
      return { ok: true, settlement: updated };
    }

    const updated = await t.queryOne(
      `UPDATE dbo.rider_settlements
          SET state = 'SUCCEEDED', approved_by = @ab, approved_at = NOW(), utr_number = @utr, updated_at = NOW()
        WHERE id = @id RETURNING *`,
      { id: settlementId, ab: approverId, utr: utrNumber }
    );
    await t.exec(
      `INSERT INTO dbo.rider_payout_transactions (settlement_id, attempt_no, provider_id, request_key, status, utr)
       VALUES (@sid, 1, 'manual_bank', @rk, 'SUCCEEDED', @utr)
       ON CONFLICT (request_key) DO NOTHING`,
      { sid: settlementId, rk: `PAYTX-${settlementId}-1`, utr: utrNumber }
    );
    await t.exec("UPDATE dbo.rider_settlement_details SET reservation_state = 'SETTLED' WHERE settlement_id = @id", { id: settlementId });
    if (Number(row.cod_offset_paise || 0) > 0) {
      await t.exec(
        `INSERT INTO dbo.rider_cod_ledger (rider_id, event_type, signed_paise, receipt_ref, verified_by, status)
         VALUES (@rid, 'OFFSET_APPROVED', @amt, @ref, @vb, 'Verified')`,
        { rid: row.rider_id, amt: -Number(row.cod_offset_paise), ref: `STL-${settlementId}`, vb: approverId }
      );
    }
    return { ok: true, settlement: updated };
  });
}

async function logAudit({ actorId, actorRole = '', action, entityType, entityId, beforeJson = null, afterJson = null, reason = '', correlationId = '' }) {
  await db.exec(
    DB,
    `INSERT INTO dbo.rider_payment_audit_logs
       (actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, reason, correlation_id)
     VALUES (@aid, @role, @act, @et, @eid, @bj::jsonb, @aj::jsonb, @rsn, @cid)`,
    {
      aid: String(actorId),
      role: actorRole,
      act: action,
      et: entityType,
      eid: String(entityId),
      bj: beforeJson ? JSON.stringify(beforeJson) : null,
      aj: afterJson ? JSON.stringify(afterJson) : null,
      rsn: reason,
      cid: correlationId,
    }
  ).catch(() => {});
}

module.exports = {
  ALLOWED_ASSIGNMENT_TRANSITIONS,
  resolveActiveConfig,
  getRiderBalances,
  snapshotOrderQuote,
  finalizeOrderEarning,
  recordCodEvent,
  requestSettlement,
  approveOrRejectSettlement,
  logAudit,
};
