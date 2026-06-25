-- 0002_risk_limits.sql — per-symbol risk configuration
CREATE TABLE IF NOT EXISTS risk_limits (
    symbol              TEXT PRIMARY KEY REFERENCES symbols(id) ON DELETE CASCADE,
    max_open_orders     INTEGER NOT NULL DEFAULT 100  CHECK (max_open_orders > 0),
    max_notional        DOUBLE PRECISION NOT NULL DEFAULT 1000000.0 CHECK (max_notional > 0),
    max_position        DOUBLE PRECISION NOT NULL DEFAULT 100.0    CHECK (max_position > 0),
    kill_switch_active  BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed BTC + ETH defaults
INSERT INTO risk_limits (symbol, max_open_orders, max_notional, max_position)
VALUES
    ('BTC-USDPERP', 200, 1000000.0, 50.0),
    ('ETH-USDPERP', 200, 1000000.0, 500.0)
ON CONFLICT (symbol) DO NOTHING;