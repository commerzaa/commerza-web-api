'use strict';
/**
 * File Upload Product (partner panel): one row per uploaded PDF / Excel / CSV file in commerza_product_file_uploads;
 * commerza_product_meta.upload_id links the products imported from it. Shared by partnerApi (upload, history)
 * and adminApi (Product File Uploads page).
 */
const db = require('../db');

const DB = 'shopping';

let ready = null;
function ensureFileUploadSchema() {
  if (!ready) {
    ready = (async () => {
      await db.exec(DB, `
        CREATE TABLE IF NOT EXISTS dbo.commerza_product_file_uploads (
          id BIGSERIAL PRIMARY KEY,
          pmid BIGINT NOT NULL,
          file_name VARCHAR(255) NOT NULL DEFAULT '',
          product_count INT NOT NULL DEFAULT 0,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          deleted_at TIMESTAMP
        )`);
      await db.exec(DB, 'CREATE INDEX IF NOT EXISTS ix_commerza_product_file_uploads_pmid ON dbo.commerza_product_file_uploads (pmid, id DESC)');
      // Set when a newer upload replaced this file (its products were deleted then).
      await db.exec(DB, 'ALTER TABLE dbo.commerza_product_file_uploads ADD COLUMN IF NOT EXISTS replaced_by BIGINT');
      await db.exec(DB, 'ALTER TABLE dbo.commerza_product_meta ADD COLUMN IF NOT EXISTS upload_id BIGINT');
      await db.exec(DB, 'CREATE INDEX IF NOT EXISTS ix_commerza_product_meta_upload_id ON dbo.commerza_product_meta (upload_id)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** 'pdf' | 'excel' | 'csv' | '' from a file name. */
function fileKind(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'xls' || ext === 'xlsx') return 'excel';
  if (ext === 'csv') return 'csv';
  return '';
}

module.exports = { ensureFileUploadSchema, fileKind };
