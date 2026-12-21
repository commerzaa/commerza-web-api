#!/usr/bin/env node
/**
 * Runs one .sql file against a configured PostgreSQL database (no psql needed).
 *   node scripts/apply-sql.js database/member_signup_procs.sql            -> db_affiliate (PG_AFFILIATE_*)
 *   node scripts/apply-sql.js database/some_file.sql shopping             -> db_shopping  (PG_SHOPPING_*)
 * The file is sent as one simple query, so it may contain several statements, $$-quoted function bodies and begin/commit.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const [file, which = 'affiliate'] = process.argv.slice(2);
if (!file) {
  console.error('usage: node scripts/apply-sql.js <file.sql> [affiliate|shopping]');
  process.exit(2);
}
const P = which.toLowerCase() === 'shopping' ? 'PG_SHOPPING_' : 'PG_AFFILIATE_';
const env = (k) => process.env[P + k];

(async () => {
  const sql = fs.readFileSync(path.resolve(file), 'utf8');
  const client = new Client({
    host: env('HOST'), port: Number(env('PORT') || 5432), database: env('DB'), user: env('USER'), password: env('PASSWORD'),
    // Same SSL settings as the app (src/config): verify the server against PG_SSL_CA_PATH.
    ssl: require('../src/config').pg.ssl,
  });
  client.on('notice', (n) => console.log(`${n.severity}: ${n.message}`));
  await client.connect();
  try {
    await client.query(sql);
    console.log(`Applied ${file} to ${env('DB')}.`);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(`Failed: ${e.message}${e.position ? ` (at character ${e.position})` : ''}`);
  process.exit(1);
});
