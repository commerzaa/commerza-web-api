-- Legacy SQL Server code and migrated procedures use dbo.member_master,
-- while local affiliate seeds currently place member/master lookup tables
-- in public.
-- Apply: node scripts/apply-sql.js database/compat_affiliate_dbo_views.sql

CREATE SCHEMA IF NOT EXISTS dbo;

DO $$
BEGIN
  IF to_regclass('public.member_master') IS NOT NULL THEN
    EXECUTE 'CREATE OR REPLACE VIEW dbo.member_master AS SELECT * FROM public.member_master';
  END IF;

  IF to_regclass('public.tbl_kyctype') IS NOT NULL THEN
    EXECUTE 'CREATE OR REPLACE VIEW dbo.tbl_kyctype AS SELECT * FROM public.tbl_kyctype';
  END IF;
END $$;
