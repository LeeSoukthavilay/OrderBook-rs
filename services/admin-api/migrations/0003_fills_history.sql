-- 0003_fills_history.sql — persist fills for analytics (P&L, history, etc.)

CREATE TABLE IF NOT EXISTS fills_history (
    id              BIGSERIAL PRIMARY KEY,
    ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    symbol          TEXT NOT NULL,
    side            TEXT NOT NULL,
    price           DOUBLE PRECISION NOT NULL,
    quantity        DOUBLE PRECISION NOT NULL,
    taker_order_id  BIGINT NOT NULL,
    maker_order_id  BIGINT NOT NULL,
    taker_account   TEXT,
    trade_id        TEXT NOT NULL,
    source          TEXT NOT NULL DEFAULT 'matching'
);

CREATE INDEX IF NOT EXISTS fills_history_symbol_ts ON fills_history (symbol, ts DESC);

-- Latest-tick view for last trade by symbol (used by history UI)
CREATE OR REPLACE VIEW v_recent_fills AS
SELECT * FROM fills_history ORDER BY ts DESC LIMIT 1000;