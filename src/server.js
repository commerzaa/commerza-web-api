'use strict';
process.env.TZ = 'Asia/Kolkata';
const config = require('./config');
const app = require('./app');
const db = require('./db');
const routes = require('./routes');
const storage = require('./lib/storage');
const live = require('./lib/live');
let stopOrderCpSharePointWorker = null;
let stopDispatchEscalationJob = null;

const server = app.listen(config.port, () => {
  console.log(`commerza-web-api listening on :${config.port} (${config.env}) - loading modules...`);
  const t = Date.now();
  routes.load().then(
    (loaded) => {
      if (config.backgroundJobs) {
        stopOrderCpSharePointWorker = require('./lib/sharePoints').startOrderSharePointWorker();
        stopDispatchEscalationJob = require('./lib/deliveryDispatch').startDispatchEscalationJob();
      }
      console.log(`${loaded.length} modules ready in ${((Date.now() - t) / 1000).toFixed(1)}s`);
    },
    (e) => { console.error('Failed to load route modules:', e); process.exit(1); }
  );
});

if (config.backgroundJobs) {
  // Franchise money jobs (legacy Global.asax timers). Opt-in, run on ONE instance only.
  if (process.env.FRANCHISE_JOBS === 'true') require('./jobs/franchiseJobs').start();

  // Product offers: ended offers go back to the normal selling price (every 5 minutes).
  require('./lib/productOffers').startOfferResetJob();

  // Trade-table meetings: "today is your meeting" to the Prime Sellers at 09:00 on the meeting day (checked every minute).
  require('./lib/meetingNotifications').startReminderJob();
}

// Live updates: WebSocket on the same port at /ws (lib/live.js).
live.attach(server);

// Copy files written into UPLOAD_DIR to the S3 bucket (no-op unless S3_* is configured; S3_SYNC=false turns it off)
storage.startSync();

const shutdown = async () => { storage.stopSync(); stopOrderCpSharePointWorker?.(); stopDispatchEscalationJob?.(); live.close(); server.close(async () => { await db.closeAll(); process.exit(0); }); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
