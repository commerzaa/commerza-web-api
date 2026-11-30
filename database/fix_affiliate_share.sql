-- Affiliate Share Report table and stored procedure in affiliate DB

BEGIN;

CREATE TABLE IF NOT EXISTS dbo.tbl_affiliate_share_log (
  id SERIAL PRIMARY KEY,
  share_by_id BIGINT NOT NULL,
  share_to_id BIGINT DEFAULT 0,
  share_to_name VARCHAR(100) DEFAULT '',
  bonus_value NUMERIC(18,2) DEFAULT 0,
  sprid BIGINT DEFAULT 0,
  created_on TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW(),
  last_updated_on TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW(),
  complete_flag INTEGER DEFAULT 1,
  remark VARCHAR(255) DEFAULT '',
  redeem_flag INTEGER DEFAULT 0,
  producttitle VARCHAR(300) DEFAULT '',
  fname VARCHAR(150) DEFAULT '',
  link TEXT DEFAULT '',
  ready_for_redeem_on VARCHAR(100) DEFAULT '',
  admin_receive_amt NUMERIC(18,2) DEFAULT 0,
  user_receive_amt NUMERIC(18,2) DEFAULT 0
);

CREATE OR REPLACE FUNCTION dbo.affiliate_share_report(
  page integer DEFAULT 1,
  maxrow integer DEFAULT 50,
  plid bigint DEFAULT 0,
  searchtext text DEFAULT ''::text,
  clicked_date text DEFAULT ''::text,
  status text DEFAULT ''::text
)
RETURNS TABLE(
  share_by_id bigint,
  share_to_id bigint,
  share_to_name text,
  bonus_value numeric,
  sprid bigint,
  created_on timestamp without time zone,
  last_updated_on timestamp without time zone,
  complete_flag integer,
  remark text,
  redeem_flag integer,
  producttitle text,
  fname text,
  link text,
  ready_for_redeem_on text,
  admin_receive_amt numeric,
  user_receive_amt numeric
)
LANGUAGE sql
AS $function$
  SELECT
    l.share_by_id::bigint,
    COALESCE(l.share_to_id, 0)::bigint,
    COALESCE(l.share_to_name, '')::text,
    COALESCE(l.bonus_value, 0)::numeric,
    COALESCE(l.sprid, 0)::bigint,
    COALESCE(l.created_on, NOW()),
    COALESCE(l.last_updated_on, NOW()),
    COALESCE(l.complete_flag, 1)::int,
    COALESCE(l.remark, '')::text,
    COALESCE(l.redeem_flag, 0)::int,
    COALESCE(l.producttitle, '')::text,
    COALESCE(l.fname, '')::text,
    COALESCE(l.link, '')::text,
    COALESCE(l.ready_for_redeem_on, '')::text,
    COALESCE(l.admin_receive_amt, 0)::numeric,
    COALESCE(l.user_receive_amt, 0)::numeric
  FROM dbo.tbl_affiliate_share_log l
  WHERE l.share_by_id = affiliate_share_report.plid
    AND (
      TRIM(COALESCE(affiliate_share_report.searchtext, '')) = ''
      OR lower(COALESCE(l.producttitle, '')) LIKE '%' || lower(TRIM(affiliate_share_report.searchtext)) || '%'
      OR lower(COALESCE(l.share_to_name, '')) LIKE '%' || lower(TRIM(affiliate_share_report.searchtext)) || '%'
      OR lower(COALESCE(l.fname, '')) LIKE '%' || lower(TRIM(affiliate_share_report.searchtext)) || '%'
    )
    AND (
      TRIM(COALESCE(affiliate_share_report.status, '')) = ''
      OR COALESCE(l.complete_flag, 1)::text = TRIM(affiliate_share_report.status)
    )
  ORDER BY l.created_on DESC, l.id DESC
  LIMIT COALESCE(NULLIF(affiliate_share_report.maxrow, 0), 50)
  OFFSET GREATEST(0, COALESCE(affiliate_share_report.page, 1) - 1) * COALESCE(NULLIF(affiliate_share_report.maxrow, 0), 50);
$function$;

COMMIT;
