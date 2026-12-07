'use strict';
/**
 * Sends one real SMS through src/lib/sms.js with the DLT OTP template, and prints the provider's reply.
 *   node scripts/test-sms.js 9876543210            OTP template ("123456 This is your Commerzaa verification OTP...")
 *   node scripts/test-sms.js 9876543210 DELIVERED  another registered template (OTP, DELIVERY_OTP, DELIVERED)
 */
const path = require('path');
process.chdir(path.join(__dirname, '..'));
require('../src/config'); // loads .env before sms.js reads process.env
const sms = require('../src/lib/sms');

(async () => {
  const mobile = process.argv[2];
  const key = String(process.argv[3] || 'OTP').toUpperCase();
  if (!mobile) { console.error('Usage: node scripts/test-sms.js <mobile> [OTP|DELIVERY_OTP|DELIVERED]'); process.exit(1); }
  if (!sms.isConfigured()) { console.error('Set SMS_API_URL in .env first.'); process.exit(1); }
  if (!sms.normaliseMobile(mobile)) { console.error('Not a valid Indian mobile number.'); process.exit(1); }
  const values = key === 'DELIVERED' ? ['TEST123'] : ['123456'];
  const res = await sms.sendTemplate(mobile, key, values);
  console.log('Provider accepted the SMS. Reply:', res.response);
  process.exit(0);
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
