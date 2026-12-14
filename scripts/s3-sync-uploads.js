'use strict';
/**
 * Copy every file in UPLOAD_DIR to the S3 bucket (skips files already there with the same size,
 * and the export folders in S3_SYNC_EXCLUDE). Safe to run any number of times.
 *
 *   node scripts/s3-sync-uploads.js --dry-run   # list what would be uploaded
 *   node scripts/s3-sync-uploads.js             # upload
 */
const storage = require('../src/lib/storage');
const config = require('../src/config');

const dryRun = process.argv.includes('--dry-run');
const quiet = process.argv.includes('--quiet');

(async () => {
  if (!storage.enabled()) {
    console.error('S3 is not configured: set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY in .env');
    process.exit(1);
  }
  console.log(`${dryRun ? '[dry run] ' : ''}${config.uploadDir} -> s3://${config.s3.bucket}/${storage.status({ verbose: true }).prefix}`);
  const t = Date.now();
  const r = await storage.reconcile({ dryRun, log: quiet ? null : (m) => console.log('  ' + m) });
  const mb = (r.bytes / 1024 / 1024).toFixed(1);
  console.log(`scanned ${r.scanned} files: ${r.missing} new/changed (${mb} MB)`
    + (dryRun ? '' : `, ${r.uploaded} uploaded, ${r.failed} failed`) + ` in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  process.exit(r.failed ? 1 : 0);
})().catch((e) => { console.error('sync failed:', e.name, e.message); process.exit(1); });
