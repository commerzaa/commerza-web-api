'use strict';
/**
 * S3-compatible object storage for UPLOAD_DIR.
 *
 * The ~170 legacy modules keep writing files into UPLOAD_DIR exactly as before; this module
 *  1. copies every new or changed file there to the bucket (file watcher + periodic full re-scan), and
 *  2. serves /uploads/<path> from the bucket when the file is not on local disk (after express.static).
 * So stored URLs (/uploads/products/x.jpg) never change, and a file survives the server's disk being
 * cleaned or the API moving to another machine.
 *
 * Object key = config.s3.prefix + path relative to UPLOAD_DIR, with forward slashes.
 * Deletes are NOT mirrored: removing a local file keeps the bucket copy.
 * Disabled (every function is a no-op, serve() just calls next()) unless S3_ENDPOINT, S3_BUCKET,
 * S3_ACCESS_KEY and S3_SECRET_KEY are all set.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const mime = require('mime-types');
const config = require('../config');

const cfg = config.s3;
const ROOT = config.uploadDir;
const normPrefix = (p) => (p && !p.endsWith('/') ? `${p}/` : p || '');
const PREFIX = normPrefix(cfg.prefix);
const READ_PREFIXES = [PREFIX, ...cfg.readPrefixes.map(normPrefix).filter((p) => p !== PREFIX)];
const EXCLUDE = new Set(cfg.syncExclude.map((s) => s.toLowerCase()));
const CONCURRENCY = 4;
const SETTLE_MS = 2000; // a file must keep the same size this long before it is uploaded

let client = null;
let sdk = null;
const stats = { uploaded: 0, failed: 0, lastError: null, lastReconcile: null, lastReconcileUploaded: 0, watching: false };

function enabled() {
  return Boolean(cfg.endpoint && cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
}

function s3() {
  if (!client) {
    sdk = require('@aws-sdk/client-s3');
    client = new sdk.S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      // S3-compatible providers often reject the SDK's default CRC32 checksum headers
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  return client;
}

/** "products\\a b.jpg" -> "products/a b.jpg"; null if the path escapes UPLOAD_DIR. */
function relPath(absOrRel) {
  const abs = path.resolve(ROOT, absOrRel);
  const rel = path.relative(ROOT, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function isSyncable(rel) {
  if (!rel) return false;
  const parts = rel.split('/');
  if (EXCLUDE.has(parts[0].toLowerCase())) return false;
  const base = parts[parts.length - 1];
  // editor/OS junk and half-written temp files
  return !(base.startsWith('.') || base.endsWith('~') || /\.(tmp|part|crdownload)$/i.test(base));
}

const contentType = (rel) => mime.lookup(rel) || 'application/octet-stream';

/** Upload one file (absolute path or path inside UPLOAD_DIR). Returns the object key. */
async function putFile(file) {
  const rel = relPath(file);
  if (!rel) throw new Error(`storage.putFile: path is outside UPLOAD_DIR: ${file}`);
  const abs = path.join(ROOT, rel);
  const { size } = await fsp.stat(abs);
  const Key = PREFIX + rel;
  await s3().send(new sdk.PutObjectCommand({
    Bucket: cfg.bucket, Key, Body: fs.createReadStream(abs), ContentLength: size, ContentType: contentType(rel),
  }));
  return Key;
}

/** Upload a buffer straight to the bucket (for new code that does not need a local copy). */
async function putBuffer(rel, buffer, type) {
  const clean = relPath(rel);
  if (!clean) throw new Error(`storage.putBuffer: invalid path: ${rel}`);
  const Key = PREFIX + clean;
  await s3().send(new sdk.PutObjectCommand({ Bucket: cfg.bucket, Key, Body: buffer, ContentType: type || contentType(clean) }));
  return Key;
}

async function remove(rel) {
  const clean = relPath(rel);
  if (!clean) return;
  await s3().send(new sdk.DeleteObjectCommand({ Bucket: cfg.bucket, Key: PREFIX + clean }));
}

// ---------------------------------------------------------------- upload queue
const pending = new Map(); // rel -> timer (waiting for the file to settle)
const queue = [];
const queued = new Set();
let active = 0;

function enqueue(rel) {
  if (queued.has(rel)) return;
  queued.add(rel);
  queue.push({ rel, tries: 0 });
  pump();
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const job = queue.shift();
    active++;
    putFile(job.rel)
      .then(() => { stats.uploaded++; queued.delete(job.rel); })
      .catch((e) => {
        if (e.code === 'ENOENT') { queued.delete(job.rel); return; } // deleted before we got to it (temp file)
        if (++job.tries < 3) { setTimeout(() => { queue.push(job); pump(); }, 5000 * job.tries); return; }
        queued.delete(job.rel);
        stats.failed++;
        stats.lastError = `${job.rel}: ${e.name || ''} ${e.message}`;
        console.error('[storage] upload failed (will retry at next re-scan):', stats.lastError);
      })
      .finally(() => { active--; pump(); });
  }
}

/** Called for every change the watcher sees: wait until the file stops growing, then queue it. */
function onChange(rel, lastSize = -1) {
  if (!isSyncable(rel)) return;
  clearTimeout(pending.get(rel));
  pending.set(rel, setTimeout(async () => {
    pending.delete(rel);
    try {
      const st = await fsp.stat(path.join(ROOT, rel));
      if (!st.isFile()) return;
      if (st.size !== lastSize) return onChange(rel, st.size); // still being written
      enqueue(rel);
    } catch { /* gone: temp file or deleted */ }
  }, SETTLE_MS));
}

// ---------------------------------------------------------------- full re-scan
async function listRemote() {
  const sizes = new Map();
  let ContinuationToken;
  do {
    const r = await s3().send(new sdk.ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: PREFIX, ContinuationToken }));
    for (const o of r.Contents || []) sizes.set(o.Key.slice(PREFIX.length), o.Size);
    ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return sizes;
}

async function* walk(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (dir === ROOT && EXCLUDE.has(e.name.toLowerCase())) continue;
      yield* walk(abs);
    } else if (e.isFile()) yield abs;
  }
}

/**
 * Upload every syncable file in UPLOAD_DIR that is missing from the bucket or has a different size.
 * dryRun: only report. Returns { scanned, missing, uploaded, failed, bytes }.
 */
async function reconcile({ dryRun = false, log = null } = {}) {
  if (!enabled()) throw new Error('S3 storage is not configured (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY)');
  s3();
  const remote = await listRemote();
  const res = { scanned: 0, missing: 0, uploaded: 0, failed: 0, bytes: 0 };
  const todo = [];
  for await (const abs of walk(ROOT)) {
    const rel = relPath(abs);
    if (!isSyncable(rel)) continue;
    res.scanned++;
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || remote.get(rel) === st.size) continue;
    res.missing++;
    res.bytes += st.size;
    todo.push(rel);
  }
  if (!dryRun) {
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const rel = todo[i++];
        try { await putFile(rel); res.uploaded++; if (log) log(`uploaded ${rel}`); } catch (e) {
          if (e.code === 'ENOENT') continue;
          res.failed++;
          stats.lastError = `${rel}: ${e.name || ''} ${e.message}`;
          if (log) log(`FAILED ${rel}: ${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    stats.uploaded += res.uploaded;
    stats.failed += res.failed;
  } else if (log) todo.forEach((rel) => log(`would upload ${rel}`));
  stats.lastReconcile = new Date().toISOString();
  stats.lastReconcileUploaded = res.uploaded;
  return res;
}

// ---------------------------------------------------------------- background sync
let watcher = null;
let timer = null;

function startSync() {
  if (!enabled() || !cfg.sync || watcher || timer) return;
  const runReconcile = () => reconcile().then(
    (r) => { if (r.uploaded || r.failed) console.log(`[storage] re-scan: ${r.uploaded} uploaded, ${r.failed} failed (${r.scanned} files)`); },
    (e) => { stats.lastError = `re-scan: ${e.name || ''} ${e.message}`; console.error('[storage] re-scan failed:', e.message); },
  );
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    watcher = fs.watch(ROOT, { recursive: true }, (_evt, name) => { if (name) onChange(relPath(name.toString())); });
    watcher.on('error', (e) => { console.error('[storage] watcher stopped:', e.message); stats.watching = false; watcher = null; });
    stats.watching = true;
  } catch (e) {
    // Node < 20 on Linux has no recursive fs.watch: the periodic re-scan below still uploads everything
    console.warn(`[storage] file watcher unavailable (${e.code || e.message}); relying on the ${cfg.reconcileMinutes}-minute re-scan`);
  }
  console.log(`[storage] S3 sync on: bucket ${cfg.bucket}, prefix "${PREFIX}"`);
  runReconcile();
  timer = setInterval(runReconcile, cfg.reconcileMinutes * 60 * 1000);
  timer.unref();
}

function stopSync() {
  if (watcher) { watcher.close(); watcher = null; }
  if (timer) { clearInterval(timer); timer = null; }
  for (const t of pending.values()) clearTimeout(t);
  pending.clear();
  stats.watching = false;
}

// ---------------------------------------------------------------- serving
/**
 * Express middleware mounted on /uploads after express.static: streams the object from the bucket when the
 * file is not on local disk. Supports HEAD and Range (video/PDF seeking). Falls through to next() when absent.
 */
function serve(req, res, next) {
  if (!enabled() || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  let rel;
  try { rel = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch { return next(); }
  if (!rel || rel.includes('\0') || rel.split('/').some((p) => p === '..' || p === '.')) return next();

  const range = req.headers.range;
  (async () => {
    for (const prefix of READ_PREFIXES) {
      const Key = prefix + rel;
      try {
        if (req.method === 'HEAD') {
          const h = await s3().send(new sdk.HeadObjectCommand({ Bucket: cfg.bucket, Key }));
          setHeaders(res, h, rel);
          res.setHeader('Content-Length', h.ContentLength);
          return res.status(200).end();
        }
        const o = await s3().send(new sdk.GetObjectCommand({ Bucket: cfg.bucket, Key, Range: range }));
        setHeaders(res, o, rel);
        if (o.ContentLength !== undefined) res.setHeader('Content-Length', o.ContentLength);
        if (o.ContentRange) res.setHeader('Content-Range', o.ContentRange);
        res.status(o.ContentRange ? 206 : 200);
        res.on('close', () => { if (!res.writableFinished && o.Body.destroy) o.Body.destroy(); });
        o.Body.on('error', (e) => { console.error('[storage] stream error', Key, e.message); res.destroy(e); });
        return o.Body.pipe(res);
      } catch (e) {
        const status = e.$metadata && e.$metadata.httpStatusCode;
        if (status === 404 || e.name === 'NoSuchKey' || e.name === 'NotFound') continue;
        if (status === 416) return res.status(416).end();
        console.error('[storage] read failed', Key, e.name, e.message);
        return next();
      }
    }
    return next();
  })().catch(next);
}

function setHeaders(res, o, rel) {
  res.setHeader('Content-Type', o.ContentType || contentType(rel));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (o.ETag) res.setHeader('ETag', o.ETag);
  if (o.LastModified) res.setHeader('Last-Modified', new Date(o.LastModified).toUTCString());
}

/** verbose adds bucket/prefix/last error: keep it off for public endpoints such as /health. */
function status({ verbose = false } = {}) {
  if (!enabled()) return { enabled: false };
  const s = {
    enabled: true, sync: cfg.sync, watching: stats.watching, queued: queued.size + pending.size,
    uploaded: stats.uploaded, failed: stats.failed, lastReconcile: stats.lastReconcile,
  };
  return verbose ? { ...s, bucket: cfg.bucket, prefix: PREFIX, lastError: stats.lastError } : s;
}

module.exports = { enabled, putFile, putBuffer, remove, reconcile, startSync, stopSync, serve, status, relPath, isSyncable };
