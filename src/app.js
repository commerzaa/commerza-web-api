'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const config = require('./config');
// Gmail SMTP for every outgoing mail (must load before any module sends mail): see src/lib/mailer.js
require('./lib/mailer');

// MVC route namespaces reference shared libraries that do not all have
// namespace-local copies. Resolve missing namespace imports against src/lib.
const Module = require('module');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  try {
    return originalResolveFilename.call(this, request, parent, isMain, options);
  } catch (error) {
    if (!/[/\\]lib[/\\](merchant|member|franchise)[/\\][^/\\]+$/.test(request)) throw error;
    const match = request.match(/[/\\]lib[/\\](merchant|member|franchise)[/\\]([^/\\]+)$/);
    if (!match) throw error;
    const namespace = match[1];
    const name = match[2].replace(/\.js$/, '');
    const base = path.join(__dirname, 'lib');
    const candidates = [
      path.join(base, namespace, name + '.js'),
      path.join(base, name + '.js'),
      path.join(base, 'member', name + '.js'),
      path.join(base, 'franchise', name + '.js'),
      path.join(base, 'merchant', name + '.js'),
    ];
    const candidate = candidates.find((file) => fs.existsSync(file));
    if (!candidate) throw error;
    return originalResolveFilename.call(this, candidate, parent, isMain, options);
  }
};

// DLT-registered OTP SMS for the legacy senders (after the resolver above, before any route): see src/lib/smsLegacyBridge.js
require('./lib/smsLegacyBridge').install();

const params = require('./middleware/params');
const { notFound, errorHandler } = require('./middleware/error');
const db = require('./db');
const storage = require('./lib/storage');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true); // legacy GetIP read the real client IP
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors());
app.use(compression());
if (config.env !== 'test') app.use(morgan(config.env === 'production' ? 'combined' : 'dev'));
// Legacy clients post large base64 images in the body
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(params);
app.use(require('./lib/GetIP').requestContext); // replaces HttpContext.Current for GetIP.GetLocalIP()
// franchise/GetIP (also used by merchant and admin libs) has its own AsyncLocalStorage; without this, GetLocalIP() with no req returns "No Ip Fetched."
app.use(require('./lib/franchise/GetIP').requestContext);
// Live updates for the back office: a seller / member / customer write admins review tells open admin pages to reload.
app.use(require('./lib/live').adminActivity());
app.use(require('./lib/live').catalogActivity());

// Static uploads (legacy folders: Member_Image, KYC_Images, TicketCenterImage, UploadedBills, ...)
fs.mkdirSync(config.uploadDir, { recursive: true });
// local disk first; files that are only in the S3 bucket are streamed from there (src/lib/storage.js)
app.use('/uploads', express.static(config.uploadDir), storage.serve);

app.get('/', (_req, res) => res.json({ name: 'commerza-web-api', status: 'running' }));
app.get('/health', async (_req, res) => res.json({ status: 'ok', db: await db.ping(), storage: storage.status(), time: new Date().toISOString() }));

const routes = require('./routes');
app.use('/', routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
