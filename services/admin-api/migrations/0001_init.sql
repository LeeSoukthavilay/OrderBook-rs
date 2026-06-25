-- 0001_init.sql — initial schema for trading platform
-- Symbols + audit log. TimescaleDB hypertables are added in a later migration.

CREATE TABLE IF NOT EXISTS symbols (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    base_asset      TEXT NOT NULL,
    quote_asset     TEXT NOT NULL,
    tick_size       DOUBLE PRECISION NOT NULL CHECK (tick_size > 0),
    lot_size        DOUBLE PRECISION NOT NULL CHECK (lot_size > 0),
    initial_price   DOUBLE PRECISION NOT NULL CHECK (initial_price > 0),
    volatility      DOUBLE PRECISION NOT NULL DEFAULT 0.0005 CHECK (volatility >= 0),
    spread_bps      DOUBLE PRECISION NOT NULL DEFAULT 2.0   CHECK (spread_bps >= 0),
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS symbols_enabled_idx ON symbols(enabled) WHERE enabled = TRUE;

-- Append-only audit log. Every write through admin-api lands here.
CREATE TABLE IF NOT EXISTS audit_log (
    id          BIGSERIAL PRIMARY KEY,
    ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor       TEXT NOT NULL DEFAULT 'anonymous',
    action      TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
    entity_type TEXT NOT NULL,
    entity_id   TEXT NOT NULL,
    before      JSONB,
    after       JSONB
);

CREATE INDEX IF NOT EXISTS audit_log_entity_idx
    ON audit_log(entity_type, entity_id, ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_ts_idx
    ON audit_log(ts DESC);

-- Seed the two perp symbols matching MVP 1 defaults so the system has data
-- on first boot. Idempotent — INSERT ... ON CONFLICT DO NOTHING.
INSERT INTO symbols (id, name, base_asset, quote_asset, tick_size, lot_size, initial_price, volatility, spread_bps)
VALUES
    ('BTC-USDPERP', 'Bitcoin Perpetual', 'BTC', 'USD', 0.01, 0.0001, 67000.0, 0.0005, 2.0),
    ('ETH-USDPERP', 'Ethereum Perpetual', 'ETH', 'USD', 0.01, 0.001,  3500.0,  0.0007, 2.0)
ON CONFLICT (id) DO NOTHING;