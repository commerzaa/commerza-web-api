'use strict';
require('dotenv').config();
const fcmPush = require('../src/lib/fcmPush');
const db = require('../src/db');

async function main() {
  const [, , identifier, title, body, type] = process.argv;
  if (!identifier) {
    console.log('Usage: node scripts/send-test-notification.js <clid|phone|email|loginid> [title] [body] [type]');
    process.exit(1);
  }
  const result = await fcmPush.sendTestCustomerNotification(identifier, {
    title: title || 'Cashback Credited! (Test)',
    body: body || '₹50 cashback has been credited to your Commerzaa wallet.',
    type: type || 'cashback',
  });
  console.log(JSON.stringify(result, null, 2));
  await db.closeAll?.().catch(() => {});
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
