'use strict';
/**
 * HSN / SAC code and GST rate of a business package (commerza_packages, commerza_franchise_packages,
 * commerza_prime_packages). Admin sets both on Package Plans; the request snapshots them at purchase
 * (commerza_member_package_requests.hsn_code / gst_rate) and the Commerzaa tax invoice issued at approval
 * prints them (companyInvoice.createPackageInvoice). Package prices include GST.
 *
 * Packages are services, so the code is usually a 6-digit SAC (998599 = other support services);
 * 4 to 8 digits are accepted so an HSN code also fits.
 */
const DEFAULT_PACKAGE_HSN = '998599';
const DEFAULT_PACKAGE_GST_RATE = 18;
const PACKAGE_GST_RATES = [0, 5, 12, 18, 28, 40];

/**
 * Reads hsnCode / gstRate from an admin create or update body.
 * create: both required. update (partial): a missing field keeps the saved value (returned as null).
 * Returns { hsnCode, gstRate, error }.
 */
function readPackageTax(body, { partial = false } = {}) {
  const b = body || {};
  let hsnCode = null;
  let gstRate = null;
  if (b.hsnCode !== undefined || !partial) {
    hsnCode = String(b.hsnCode ?? '').replace(/\s/g, '');
    if (!hsnCode) return { error: 'HSN / SAC code is required' };
    if (!/^\d{4,8}$/.test(hsnCode)) return { error: 'HSN / SAC code must be 4 to 8 digits' };
  }
  if (b.gstRate !== undefined || !partial) {
    if (b.gstRate === null || b.gstRate === '' || b.gstRate === undefined) return { error: 'GST rate is required' };
    gstRate = Number(b.gstRate);
    if (!PACKAGE_GST_RATES.includes(gstRate)) return { error: `GST rate must be one of ${PACKAGE_GST_RATES.join(', ')}%` };
  }
  return { hsnCode, gstRate, error: null };
}

module.exports = { DEFAULT_PACKAGE_HSN, DEFAULT_PACKAGE_GST_RATE, PACKAGE_GST_RATES, readPackageTax };
