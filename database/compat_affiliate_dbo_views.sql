-- Legacy SQL Server code and migrated procedures use dbo.member_master,
-- while local affiliate seeds currently place member/master lookup tables
-- in public.
-- Apply: node scripts/apply-sql.js database/compat_affiliate_dbo_views.sql

CREATE SCHEMA IF NOT EXISTS dbo;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  IF to_regclass('public.member_master') IS NOT NULL THEN
    EXECUTE 'CREATE OR REPLACE VIEW dbo.member_master AS SELECT * FROM public.member_master';
  END IF;

  -- Register Shop checks that the partner password is not the member's own password (src/lib/memberAccount.js).
  IF to_regclass('public.member_login') IS NOT NULL THEN
    EXECUTE 'CREATE OR REPLACE VIEW dbo.member_login AS SELECT * FROM public.member_login';
  END IF;

  IF to_regclass('public.tbl_kyctype') IS NOT NULL THEN
    EXECUTE 'CREATE OR REPLACE VIEW dbo.tbl_kyctype AS SELECT * FROM public.tbl_kyctype';
  END IF;
  -- SaveGST (src/modules/member/kyc-check.js) adds these itself, but a view cannot be altered: add them to the table first.
  IF to_regclass('public.tbl_member_kyc_details') IS NOT NULL THEN
    ALTER TABLE public.tbl_member_kyc_details ADD COLUMN IF NOT EXISTS gstno VARCHAR(15);
    ALTER TABLE public.tbl_member_kyc_details ADD COLUMN IF NOT EXISTS gstimg VARCHAR(200);
    -- GST review status / remark (src/lib/member/kycGst.js)
    ALTER TABLE public.tbl_member_kyc_details ADD COLUMN IF NOT EXISTS gststatus INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE public.tbl_member_kyc_details ADD COLUMN IF NOT EXISTS gstremark VARCHAR(500);
  END IF;

  -- Other tables the API reads or writes as dbo.<name>. Skipped when dbo already has its own table of that name.
  FOREACH tbl IN ARRAY ARRAY[
    'country', 'cppoint', 'directincomes', 'kit_master', 'level_income', 'member_performance', 'money_statements', 'state',
    'tbl_allsubscriptionmaster', 'tbl_cpointdistribute', 'tbl_deposit_request', 'tbl_fund_transfer_log',
    'tbl_member_kyc_details', 'tbl_merchanttranferincomewallet'
  ] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'dbo' AND c.relname = tbl AND c.relkind <> 'v'
    ) THEN
      EXECUTE format('CREATE OR REPLACE VIEW dbo.%I AS SELECT * FROM public.%I', tbl, tbl);
    END IF;
  END LOOP;
END $$;
