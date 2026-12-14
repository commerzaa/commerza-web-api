-- Fix "duplicate key value violates unique constraint pk_..." on INSERT.
--
-- Rows were imported with explicit ids, so some auto-id (serial / identity) counters are behind the
-- highest existing id and the next INSERT reuses a taken id. This moves every such counter in the
-- dbo and public schemas up to the column's current maximum. It only ever moves a counter FORWARD,
-- changes no rows, and is safe to run again at any time.
--
-- Run it once on EACH database (db_affiliate and db_shopping). It prints one NOTICE per counter fixed.

DO $$
DECLARE
  r record;
  v_max bigint;
  v_next bigint;
BEGIN
  FOR r IN
    SELECT n.nspname AS sch, c.relname AS tbl, a.attname AS col,
           pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS seq
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('dbo', 'public') AND a.attnum > 0 AND NOT a.attisdropped
      AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL
  LOOP
    EXECUTE format('SELECT max(%I)::bigint FROM %I.%I', r.col, r.sch, r.tbl) INTO v_max;
    CONTINUE WHEN v_max IS NULL;
    EXECUTE format('SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END FROM %s', r.seq) INTO v_next;
    IF v_next <= v_max THEN
      PERFORM setval(r.seq, v_max, true);
      RAISE NOTICE 'fixed %.%.%: next id was %, now %', r.sch, r.tbl, r.col, v_next, v_max + 1;
    END IF;
  END LOOP;
END $$;
