'use strict';
/**
 * Checks the Gmail login and sends a sample OTP mail.
 *   node scripts/test-mail.js you@example.com
 */
const path = require('path');
process.chdir(path.join(__dirname, '..'));
const mailer = require('../src/lib/mailer');

(async () => {
  const to = process.argv[2];
  if (!to) { console.error('Usage: node scripts/test-mail.js <recipient email>'); process.exit(1); }
  if (!mailer.isConfigured()) { console.error('Set GMAIL_USER and GMAIL_APP_PASSWORD in .env first.'); process.exit(1); }
  await mailer.verify();
  console.log('Gmail login OK.');
  const info = await mailer.sendOtpEmail({ to, otp: '123456', name: 'Test', purpose: 'verify' });
  console.log('Sent:', info.messageId, info.response);
  process.exit(0);
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
