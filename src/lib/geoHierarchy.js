'use strict';
const db = require('../db');

const DB = 'shopping';
let schemaPromise = null;

function ensureGeoSchema() {
  if (!schemaPromise) {
    schemaPromise = db.exec(
      DB,
      `
      CREATE TABLE IF NOT EXISTS dbo.geo_countries (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        code VARCHAR(16) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_states (
        id BIGSERIAL PRIMARY KEY,
        country_id BIGINT NOT NULL REFERENCES dbo.geo_countries(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        code VARCHAR(16) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (country_id, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_zones (
        id BIGSERIAL PRIMARY KEY,
        state_id BIGINT NOT NULL REFERENCES dbo.geo_states(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (state_id, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_districts (
        id BIGSERIAL PRIMARY KEY,
        state_id BIGINT NOT NULL REFERENCES dbo.geo_states(id) ON DELETE CASCADE,
        zone_id BIGINT REFERENCES dbo.geo_zones(id) ON DELETE SET NULL,
        name VARCHAR(120) NOT NULL,
        lgd_code INTEGER,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (state_id, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_taluks (
        id BIGSERIAL PRIMARY KEY,
        district_id BIGINT NOT NULL REFERENCES dbo.geo_districts(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (district_id, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_local_bodies (
        id BIGSERIAL PRIMARY KEY,
        district_id BIGINT NOT NULL REFERENCES dbo.geo_districts(id) ON DELETE CASCADE,
        taluk_id BIGINT REFERENCES dbo.geo_taluks(id) ON DELETE SET NULL,
        local_body_type VARCHAR(60) NOT NULL DEFAULT 'Grama Panchayat',
        name VARCHAR(160) NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (district_id, local_body_type, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_towns (
        id BIGSERIAL PRIMARY KEY,
        district_id BIGINT NOT NULL REFERENCES dbo.geo_districts(id) ON DELETE CASCADE,
        local_body_id BIGINT REFERENCES dbo.geo_local_bodies(id) ON DELETE SET NULL,
        name VARCHAR(140) NOT NULL,
        pincode VARCHAR(12) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (district_id, name, pincode)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_wards (
        id BIGSERIAL PRIMARY KEY,
        local_body_id BIGINT NOT NULL REFERENCES dbo.geo_local_bodies(id) ON DELETE CASCADE,
        town_id BIGINT REFERENCES dbo.geo_towns(id) ON DELETE SET NULL,
        ward_no VARCHAR(30) NOT NULL DEFAULT '',
        name VARCHAR(140) NOT NULL,
        pincode VARCHAR(12) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (local_body_id, ward_no, name)
      );

      CREATE TABLE IF NOT EXISTS dbo.geo_localities (
        id BIGSERIAL PRIMARY KEY,
        ward_id BIGINT REFERENCES dbo.geo_wards(id) ON DELETE CASCADE,
        town_id BIGINT REFERENCES dbo.geo_towns(id) ON DELETE CASCADE,
        name VARCHAR(160) NOT NULL,
        pincode VARCHAR(12) NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_geo_towns_pincode ON dbo.geo_towns (pincode);
      CREATE INDEX IF NOT EXISTS idx_geo_wards_pincode ON dbo.geo_wards (pincode);
      CREATE INDEX IF NOT EXISTS idx_geo_localities_pincode ON dbo.geo_localities (pincode);
      `
    ).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

async function getGeoSummary() {
  await ensureGeoSchema();
  const row = await db.queryOne(
    DB,
    `SELECT
       (SELECT COUNT(*)::int FROM dbo.geo_countries) AS countries,
       (SELECT COUNT(*)::int FROM dbo.geo_states) AS states,
       (SELECT COUNT(*)::int FROM dbo.geo_zones) AS zones,
       (SELECT COUNT(*)::int FROM dbo.geo_districts) AS districts,
       (SELECT COUNT(*)::int FROM dbo.geo_taluks) AS taluks,
       (SELECT COUNT(*)::int FROM dbo.geo_local_bodies) AS "localBodies",
       (SELECT COUNT(*)::int FROM dbo.geo_towns) AS towns,
       (SELECT COUNT(*)::int FROM dbo.geo_wards) AS wards,
       (SELECT COUNT(*)::int FROM dbo.geo_localities) AS localities`
  );
  return row || {};
}

module.exports = {
  DB,
  ensureGeoSchema,
  getGeoSummary,
};
