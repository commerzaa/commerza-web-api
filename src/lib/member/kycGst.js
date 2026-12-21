'use strict';
/**
 * Optional GST on the member KYC (tbl_member_kyc_details.gstno / gstimg / gststatus / gstremark).
 * gststatus uses the same codes as the other KYC documents: 0 not added, 4 saved (not sent), 2 sent to Admin / approved by Admin,
 * 3 rejected, 5 an approved member's change sent to Admin. Used by member/kyc-check.js, my-account.js (/api/KYC) and adminApi.js.
 */
const { exec } = require('../../db');

let ready = null;
/** Adds the GST columns once. Where dbo.tbl_member_kyc_details is a view over public (database/compat_affiliate_dbo_views.sql),
 *  the table gets them and the view is rebuilt so it shows them. */
function ensureGstColumns() {
  if (!ready) {
    ready = exec('affiliate', `
      DO $$
      DECLARE
        is_view boolean := EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                    WHERE n.nspname = 'dbo' AND c.relname = 'tbl_member_kyc_details' AND c.relkind = 'v');
        tbl text := CASE WHEN is_view THEN 'public.tbl_member_kyc_details' ELSE 'dbo.tbl_member_kyc_details' END;
        had_status boolean;
      BEGIN
        had_status := EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = tbl::regclass AND attname = 'gststatus' AND NOT attisdropped);
        IF (SELECT COUNT(*) FROM pg_attribute WHERE attrelid = tbl::regclass
              AND attname IN ('gstno', 'gstimg', 'gststatus', 'gstremark') AND NOT attisdropped) < 4 THEN
          EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS gstno VARCHAR(15)', tbl);
          EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS gstimg VARCHAR(200)', tbl);
          EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS gststatus INTEGER NOT NULL DEFAULT 0', tbl);
          EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS gstremark VARCHAR(500)', tbl);
          IF is_view THEN
            EXECUTE 'CREATE OR REPLACE VIEW dbo.tbl_member_kyc_details AS SELECT * FROM public.tbl_member_kyc_details';
          END IF;
        END IF;
        -- GST saved before it needed approval: saved, waiting to be sent to Admin
        IF NOT had_status THEN
          EXECUTE format('UPDATE %s SET gststatus = 4 WHERE COALESCE(TRIM(gstno), '''') <> '''' AND gststatus = 0', tbl);
        END IF;
      END $$;
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** GSTSTATUS word for the member page; '' when no GST is added. */
function gstStatusWord(row, memberApproved) {
  if (!String(row?.gstno || '').trim()) return '';
  const v = Number(row?.gststatus) || 0;
  if (v === 1) return 'APPROVED';
  if (v === 2) return memberApproved ? 'APPROVED' : 'INPROCESS';
  if (v === 3) return 'REJECTED';
  if (v === 5) return 'INPROCESS';
  return 'SAVED';
}

module.exports = { ensureGstColumns, gstStatusWord };
