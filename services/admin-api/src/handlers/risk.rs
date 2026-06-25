//! Risk limits handlers (MVP 6).

use axum::{Json, extract::{Path, State}, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Clone, Debug, Serialize, Deserialize, sqlx::FromRow)]
pub struct RiskLimit {
    pub symbol: String,
    pub max_open_orders: i32,
    pub max_notional: f64,
    pub max_position: f64,
    pub kill_switch_active: bool,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Clone, Debug)]
pub struct RiskState {
    pub pool: PgPool,
    pub nats: Option<async_nats::Client>,
}

#[derive(Deserialize, Debug)]
pub struct RiskUpdate {
    pub max_open_orders: Option<i32>,
    pub max_notional: Option<f64>,
    pub max_position: Option<f64>,
    pub kill_switch_active: Option<bool>,
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({ "error": msg.into() })))
}

/// GET /api/risk — list all
pub async fn list_risk(State(state): State<RiskState>) -> Result<Json<Vec<RiskLimit>>, (StatusCode, Json<serde_json::Value>)> {
    let rows = sqlx::query_as::<_, RiskLimit>(
        "SELECT symbol, max_open_orders, max_notional, max_position, kill_switch_active, updated_at \
         FROM risk_limits ORDER BY symbol",
    )
    .fetch_all(&state.pool)
    .await;
    match rows {
        Ok(v) => Ok(Json(v)),
        Err(e) => Err(json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    }
}

/// GET /api/risk/:symbol
pub async fn get_risk(
    State(state): State<RiskState>,
    Path(symbol): Path<String>,
) -> Result<Json<RiskLimit>, (StatusCode, Json<serde_json::Value>)> {
    let row = sqlx::query_as::<_, RiskLimit>(
        "SELECT symbol, max_open_orders, max_notional, max_position, kill_switch_active, updated_at \
         FROM risk_limits WHERE symbol = $1",
    )
    .bind(&symbol)
    .fetch_optional(&state.pool)
    .await;
    match row {
        Ok(Some(r)) => Ok(Json(r)),
        Ok(None) => Err(json_err(StatusCode::NOT_FOUND, format!("risk config for {symbol} not found"))),
        Err(e) => Err(json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    }
}

/// PUT /api/risk/:symbol — upsert (partial)
pub async fn upsert_risk(
    State(state): State<RiskState>,
    Path(symbol): Path<String>,
    Json(body): Json<RiskUpdate>,
) -> Result<(StatusCode, Json<RiskLimit>), (StatusCode, Json<serde_json::Value>)> {
    // Validate ranges
    if let Some(n) = body.max_open_orders {
        if n <= 0 {
            return Err(json_err(StatusCode::BAD_REQUEST, "max_open_orders must be > 0"));
        }
    }
    if let Some(n) = body.max_notional {
        if n <= 0.0 {
            return Err(json_err(StatusCode::BAD_REQUEST, "max_notional must be > 0"));
        }
    }
    if let Some(n) = body.max_position {
        if n <= 0.0 {
            return Err(json_err(StatusCode::BAD_REQUEST, "max_position must be > 0"));
        }
    }

    // Ensure symbol exists in symbols table first
    let sym_exists: Option<(String,)> = sqlx::query_as("SELECT id FROM symbols WHERE id = $1")
        .bind(&symbol)
        .fetch_optional(&state.pool)
        .await
        .unwrap_or(None);
    if sym_exists.is_none() {
        return Err(json_err(StatusCode::NOT_FOUND, format!("symbol {symbol} not in symbols table")));
    }

    // Upsert
    sqlx::query(
        "INSERT INTO risk_limits (symbol, max_open_orders, max_notional, max_position, kill_switch_active, updated_at) \
         VALUES ($1, COALESCE($2, 100), COALESCE($3, 1000000.0), COALESCE($4, 100.0), COALESCE($5, FALSE), NOW()) \
         ON CONFLICT (symbol) DO UPDATE SET \
            max_open_orders = COALESCE($2, risk_limits.max_open_orders), \
            max_notional = COALESCE($3, risk_limits.max_notional), \
            max_position = COALESCE($4, risk_limits.max_position), \
            kill_switch_active = COALESCE($5, risk_limits.kill_switch_active), \
            updated_at = NOW()",
    )
    .bind(&symbol)
    .bind(body.max_open_orders)
    .bind(body.max_notional)
    .bind(body.max_position)
    .bind(body.kill_switch_active)
    .execute(&state.pool)
    .await
    .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}")))?;

    // Re-read to publish the canonical row
    let row: RiskLimit = sqlx::query_as(
        "SELECT symbol, max_open_orders, max_notional, max_position, kill_switch_active, updated_at \
         FROM risk_limits WHERE symbol = $1",
    )
    .bind(&symbol)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("db re-read: {e}")))?;

    // Publish to NATS subject `risk.changed.{symbol}` so matching services
    // can hot-reload their OrderBook.set_risk_config.
    if let Some(nc) = &state.nats {
        let subject = format!("risk.changed.{}", symbol);
        match serde_json::to_vec(&row) {
            Ok(payload) => {
                if let Err(e) = nc.publish(subject.clone(), payload.into()).await {
                    tracing::warn!("publish {} failed: {}", subject, e);
                } else {
                    tracing::info!("published risk change for {}", symbol);
                }
            }
            Err(e) => tracing::warn!("serialize risk row failed: {}", e),
        }
    }

    Ok((StatusCode::OK, Json(row)))
}