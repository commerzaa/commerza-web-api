# commerza-web-api

The Express API listens on port **3001** by default (`PORT` in `.env`). The frontend development server listens on port **3000** and proxies API and health requests to this service.

This service uses the existing PostgreSQL databases configured as `PG_AFFILIATE_*` and `PG_SHOPPING_*`. It lazily creates/extends its `dbo.commerza_*` feature tables, but does not bootstrap the legacy affiliate/shopping base schemas. Product catalog procedures and tables are described in the frontend README. Verify both connections at `GET /health`, which returns per-database ping results.

For local development against live databases, keep `BACKGROUND_JOBS_ENABLED=false`. The API otherwise starts jobs that can change database records or send queued email. PostgreSQL TLS verification is enabled with `PG_SSL=true` and `PG_SSL_CA_PATH`; keep the CA certificate available at that path. The local `.env` is ignored by Git; never put real credentials in `.env.example`.

The health endpoint verifies database connectivity with a `SELECT 1`; it does not verify that catalog procedures or data are present.
# Referral bill cashback

The member QR bill submission, member-configured commission rate, bill review, and customer wallet credit flow is documented in [docs/REFERRAL_BILL_CASHBACK.md](docs/REFERRAL_BILL_CASHBACK.md).
