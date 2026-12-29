'use strict';

/**
 * Authoritative ZZOON Rider Earnings Calculator (integer paise, metres, seconds).
 * Matches Specification Section 03 (Earnings calculation rules) & Section 04 (Cancellation matrix).
 */

const DEFAULT_CONFIG = Object.freeze({
  base_pay_paise: 2500,
  base_distance_m: 2000,
  extra_km_rate_paise: 700,
  pickup_free_distance_m: 2000,
  pickup_km_rate_paise: 500,
  free_waiting_sec: 600,
  waiting_rate_per_min_paise: 100,
  max_waiting_pay_paise: 3000,
  extra_stop_rate_paise: 1500,
  return_km_rate_paise: 500,
  cancellation_arrived_paise: 1500,
});

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function roundHalfUp(v) {
  return Math.round(Number(v || 0));
}

function calculateWaitingPaise(waitingSec, cfg) {
  const freeSec = num(cfg.free_waiting_sec, 600);
  const billableMin = Math.max(0, (num(waitingSec, 0) - freeSec) / 60);
  const raw = roundHalfUp(billableMin * num(cfg.waiting_rate_per_min_paise, 100));
  return Math.min(num(cfg.max_waiting_pay_paise, 3000), raw);
}

function calculatePickupTravelPaise(pickupDistanceM, cfg) {
  const freeM = num(cfg.pickup_free_distance_m, 2000);
  const extraKm = Math.max(0, (num(pickupDistanceM, 0) - freeM) / 1000);
  return roundHalfUp(extraKm * num(cfg.pickup_km_rate_paise, 500));
}

function calculateCompletedOrderEarnings({
  deliveryDistanceM = 0,
  pickupDistanceM = 0,
  waitingSec = 0,
  stopsCount = 1,
  returnDistanceM = 0,
  tipPaise = 0,
  incentivePaise = 0,
  config = DEFAULT_CONFIG,
}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const basePaise = Math.max(0, roundHalfUp(cfg.base_pay_paise));
  const extraKm = Math.max(0, (num(deliveryDistanceM, 0) - num(cfg.base_distance_m, 2000)) / 1000);
  const extraDeliveryPaise = roundHalfUp(extraKm * num(cfg.extra_km_rate_paise, 700));
  const pickupTravelPaise = calculatePickupTravelPaise(pickupDistanceM, cfg);
  const waitingPaise = calculateWaitingPaise(waitingSec, cfg);
  const extraStops = Math.max(0, Math.trunc(num(stopsCount, 1)) - 1);
  const extraStopsPaise = extraStops * Math.max(0, roundHalfUp(cfg.extra_stop_rate_paise));
  const returnPaise = returnDistanceM > 0
    ? roundHalfUp((num(returnDistanceM, 0) / 1000) * num(cfg.return_km_rate_paise, 500))
    : 0;
  const safeTipPaise = Math.max(0, roundHalfUp(tipPaise));
  const safeIncentivePaise = Math.max(0, roundHalfUp(incentivePaise));

  const finalPaise =
    basePaise +
    extraDeliveryPaise +
    pickupTravelPaise +
    waitingPaise +
    extraStopsPaise +
    returnPaise +
    safeTipPaise +
    safeIncentivePaise;

  return {
    basePaise,
    extraDeliveryPaise,
    pickupTravelPaise,
    waitingPaise,
    extraStopsPaise,
    returnPaise,
    tipPaise: safeTipPaise,
    incentivePaise: safeIncentivePaise,
    finalPaise,
  };
}

/**
 * Cancellation & failed delivery matrix (Section 04):
 * - BEFORE_TRAVEL / UNJUSTIFIED_RIDER -> 0
 * - TRAVEL_TO_PICKUP -> pickup travel compensation (pro-rated per km)
 * - ARRIVED_SELLER_NOT_READY -> ₹15 + eligible waiting
 * - AFTER_PICKUP_CUSTOMER_UNAVAILABLE -> full delivery compensation (+ return if returnRequired)
 * - ADMIN_SAFETY_COMP -> admin-approved amount (or arrived + waiting)
 */
function calculateCancellationEarnings({
  stage = 'BEFORE_TRAVEL',
  pickupDistanceM = 0,
  deliveryDistanceM = 0,
  waitingSec = 0,
  stopsCount = 1,
  returnDistanceM = 0,
  returnRequired = false,
  justified = true,
  config = DEFAULT_CONFIG,
}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  if (!justified || stage === 'BEFORE_TRAVEL' || stage === 'UNJUSTIFIED_RIDER') {
    return {
      basePaise: 0, extraDeliveryPaise: 0, pickupTravelPaise: 0, waitingPaise: 0,
      extraStopsPaise: 0, returnPaise: 0, tipPaise: 0, incentivePaise: 0, finalPaise: 0,
    };
  }
  if (stage === 'TRAVEL_TO_PICKUP') {
    const pickupTravelPaise = roundHalfUp((num(pickupDistanceM, 0) / 1000) * num(cfg.pickup_km_rate_paise, 500));
    return {
      basePaise: 0, extraDeliveryPaise: 0, pickupTravelPaise, waitingPaise: 0,
      extraStopsPaise: 0, returnPaise: 0, tipPaise: 0, incentivePaise: 0, finalPaise: pickupTravelPaise,
    };
  }
  if (stage === 'ARRIVED_SELLER_NOT_READY') {
    const basePaise = Math.max(0, roundHalfUp(cfg.cancellation_arrived_paise));
    const waitingPaise = calculateWaitingPaise(waitingSec, cfg);
    return {
      basePaise, extraDeliveryPaise: 0, pickupTravelPaise: 0, waitingPaise,
      extraStopsPaise: 0, returnPaise: 0, tipPaise: 0, incentivePaise: 0, finalPaise: basePaise + waitingPaise,
    };
  }
  // AFTER_PICKUP_CUSTOMER_UNAVAILABLE or RETURN_REQUIRED
  return calculateCompletedOrderEarnings({
    deliveryDistanceM,
    pickupDistanceM,
    waitingSec,
    stopsCount,
    returnDistanceM: returnRequired ? returnDistanceM : 0,
    tipPaise: 0,
    incentivePaise: 0,
    config: cfg,
  });
}

module.exports = {
  DEFAULT_CONFIG,
  calculateWaitingPaise,
  calculatePickupTravelPaise,
  calculateCompletedOrderEarnings,
  calculateCancellationEarnings,
};
