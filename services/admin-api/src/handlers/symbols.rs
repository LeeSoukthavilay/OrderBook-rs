//! CRUD handlers for `/api/symbols/*` and `/api/audit`.
//!
//! Every write is wrapped in a transaction that:
//!   1. fetches the prior row (for audit `before`)
//!   2. performs the write
//!   3. inserts an audit_log row

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use tracing::{info, warn};

use crate::models::{AuditEntry, Symbol, SymbolCreate, SymbolPatch};

const ACTOR: &str = "admin-web"; // MVP 2: hardcoded; JWT subject in MVP 4+

#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
}

// ──────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err("id must not be empty".into());
    }
    if id.len() > 64 {
        return Err("id too long (max 64 chars)".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("id must be [A-Za-z0-9_-] only".into());
    }
    if !id.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
        return Err("id must start with [A-Za-z0-9]".into());
    }
    Ok(())
}

fn err(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
    (
        status,
        Json(json!({ "error": msg.into() })),
    )
}

// ──────────────────────────────────────────────────────────────────────
// Handlers
// ──────────────────────────────────────────────────────────────────────

/// `GET /api/symbols` — list all symbols.
pub async fn list(State(state): State<AppState>) -> Result<Json<Vec<Symbol>>, impl IntoResponse> {
    let rows = sqlx::query_as::<_, Symbol>(
        "SELECT id, name, base_asset, quote_asset, tick_size, lot_size, \
         initial_price, volatility, spread_bps, enabled, created_at, updated_at \
         FROM symbols ORDER BY id",
    )
    .fetch_all(&state.pool)
    .await;

    match rows {
        Ok(v) => Ok(Json(v)),
        Err(e) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}")).0),
    }
}

/// `GET /api/symbols/:id` — fetch one symbol.
pub async fn get_one(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Symbol>, (StatusCode, Json<serde_json::Value>)> {
    let row = sqlx::query_as::<_, Symbol>(
        "SELECT id, name, base_asset, quote_asset, tick_size, lot_size, \
         initial_price, volatility, spread_bps, enabled, created_at, updated_at \
         FROM symbols WHERE id = $1",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await;
    match row {
        Ok(Some(s)) => Ok(Json(s)),
        Ok(None) => Err(err(StatusCode::NOT_FOUND, format!("symbol {id} not found"))),
        Err(e) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    }
}

/// `POST /api/symbols` — create.
pub async fn create(
    State(state): State<AppState>,
    Json(body): Json<SymbolCreate>,
) -> Result<(StatusCode, Json<Symbol>), (StatusCode, Json<serde_json::Value>)> {
    if let Err(e) = validate_id(&body.id) {
        return Err(err(StatusCode::BAD_REQUEST, e));
    }
    if body.tick_size <= 0.0 || body.lot_size <= 0.0 || body.initial_price <= 0.0 {
        return Err(err(StatusCode::BAD_REQUEST, "tick/lot/initial_price must be > 0"));
    }
    if body.volatility < 0.0 || body.spread_bps < 0.0 {
        return Err(err(StatusCode::BAD_REQUEST, "volatility/spread_bps must be >= 0"));
    }

    let mut tx = match state.pool.begin().await {
        Ok(t) => t,
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    let inserted = sqlx::query_as::<_, Symbol>(
        "INSERT INTO symbols (id, name, base_asset, quote_asset, tick_size, lot_size, \
         initial_price, volatility, spread_bps, enabled) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) \
         RETURNING id, name, base_asset, quote_asset, tick_size, lot_size, \
                   initial_price, volatility, spread_bps, enabled, created_at, updated_at",
    )
    .bind(&body.id)
    .bind(&body.name)
    .bind(&body.base_asset)
    .bind(&body.quote_asset)
    .bind(body.tick_size)
    .bind(body.lot_size)
    .bind(body.initial_price)
    .bind(body.volatility)
    .bind(body.spread_bps)
    .bind(body.enabled)
    .fetch_one(&mut *tx)
    .await;

    let inserted = match inserted {
        Ok(s) => s,
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            return Err(err(
                StatusCode::CONFLICT,
                format!("symbol {} already exists", body.id),
            ));
        }
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    let after = serde_json::to_value(&inserted).unwrap_or(serde_json::Value::Null);
    if let Err(e) = sqlx::query(
        "INSERT INTO audit_log (actor, action, entity_type, entity_id, before, after) \
         VALUES ($1, 'create', 'symbol', $2, NULL, $3)",
    )
    .bind(ACTOR)
    .bind(&inserted.id)
    .bind(&after)
    .execute(&mut *tx)
    .await
    {
        warn!("audit insert failed: {e}");
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("audit: {e}")));
    }

    if let Err(e) = tx.commit().await {
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("commit: {e}")));
    }
    info!("symbol created: {}", inserted.id);
    Ok((StatusCode::CREATED, Json(inserted)))
}

/// `PATCH /api/symbols/:id` — partial update.
pub async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<SymbolPatch>,
) -> Result<Json<Symbol>, (StatusCode, Json<serde_json::Value>)> {
    let mut tx = match state.pool.begin().await {
        Ok(t) => t,
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    let prior = sqlx::query_as::<_, Symbol>(
        "SELECT id, name, base_asset, quote_asset, tick_size, lot_size, \
         initial_price, volatility, spread_bps, enabled, created_at, updated_at \
         FROM symbols WHERE id = $1 FOR UPDATE",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await;
    let prior = match prior {
        Ok(Some(s)) => s,
        Ok(None) => return Err(err(StatusCode::NOT_FOUND, format!("symbol {id} not found"))),
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    // Apply patch
    let new_name = patch.name.unwrap_or(prior.name.clone());
    let new_base = patch.base_asset.unwrap_or(prior.base_asset.clone());
    let new_quote = patch.quote_asset.unwrap_or(prior.quote_asset.clone());
    let new_tick = patch.tick_size.unwrap_or(prior.tick_size);
    let new_lot = patch.lot_size.unwrap_or(prior.lot_size);
    let new_init = patch.initial_price.unwrap_or(prior.initial_price);
    let new_vol = patch.volatility.unwrap_or(prior.volatility);
    let new_spread = patch.spread_bps.unwrap_or(prior.spread_bps);
    let new_enabled = patch.enabled.unwrap_or(prior.enabled);

    if new_tick <= 0.0 || new_lot <= 0.0 || new_init <= 0.0 {
        return Err(err(StatusCode::BAD_REQUEST, "tick/lot/initial_price must be > 0"));
    }
    if new_vol < 0.0 || new_spread < 0.0 {
        return Err(err(StatusCode::BAD_REQUEST, "volatility/spread_bps must be >= 0"));
    }

    let updated = sqlx::query_as::<_, Symbol>(
        "UPDATE symbols SET \
            name = $1, base_asset = $2, quote_asset = $3, \
            tick_size = $4, lot_size = $5, initial_price = $6, \
            volatility = $7, spread_bps = $8, enabled = $9, \
            updated_at = NOW() \
         WHERE id = $10 \
         RETURNING id, name, base_asset, quote_asset, tick_size, lot_size, \
                   initial_price, volatility, spread_bps, enabled, created_at, updated_at",
    )
    .bind(&new_name)
    .bind(&new_base)
    .bind(&new_quote)
    .bind(new_tick)
    .bind(new_lot)
    .bind(new_init)
    .bind(new_vol)
    .bind(new_spread)
    .bind(new_enabled)
    .bind(&id)
    .fetch_one(&mut *tx)
    .await;
    let updated = match updated {
        Ok(s) => s,
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    let before_v = serde_json::to_value(&prior).unwrap_or(serde_json::Value::Null);
    let after_v = serde_json::to_value(&updated).unwrap_or(serde_json::Value::Null);
    if let Err(e) = sqlx::query(
        "INSERT INTO audit_log (actor, action, entity_type, entity_id, before, after) \
         VALUES ($1, 'update', 'symbol', $2, $3, $4)",
    )
    .bind(ACTOR)
    .bind(&id)
    .bind(&before_v)
    .bind(&after_v)
    .execute(&mut *tx)
    .await
    {
        warn!("audit insert failed: {e}");
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("audit: {e}")));
    }

    if let Err(e) = tx.commit().await {
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("commit: {e}")));
    }
    info!("symbol updated: {id}");
    Ok(Json(updated))
}

/// `DELETE /api/symbols/:id` — hard delete.
pub async fn delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let mut tx = match state.pool.begin().await {
        Ok(t) => t,
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    let prior = sqlx::query_as::<_, Symbol>(
        "SELECT id, name, base_asset, quote_asset, tick_size, lot_size, \
         initial_price, volatility, spread_bps, enabled, created_at, updated_at \
         FROM symbols WHERE id = $1 FOR UPDATE",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await;
    let prior = match prior {
        Ok(Some(s)) => s,
        Ok(None) => return Err(err(StatusCode::NOT_FOUND, format!("symbol {id} not found"))),
        Err(e) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    };

    if let Err(e) = sqlx::query("DELETE FROM symbols WHERE id = $1")
        .bind(&id)
        .execute(&mut *tx)
        .await
    {
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}")));
    }

    let before_v = serde_json::to_value(&prior).unwrap_or(serde_json::Value::Null);
    if let Err(e) = sqlx::query(
        "INSERT INTO audit_log (actor, action, entity_type, entity_id, before, after) \
         VALUES ($1, 'delete', 'symbol', $2, $3, NULL)",
    )
    .bind(ACTOR)
    .bind(&id)
    .bind(&before_v)
    .execute(&mut *tx)
    .await
    {
        warn!("audit insert failed: {e}");
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("audit: {e}")));
    }

    if let Err(e) = tx.commit().await {
        return Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("commit: {e}")));
    }
    info!("symbol deleted: {id}");
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/audit?entity_type=symbol&entity_id=BTC-USDPERP&limit=50`
pub async fn list_audit(
    State(state): State<AppState>,
    Query(params): Query<AuditQuery>,
) -> Result<Json<Vec<AuditEntry>>, (StatusCode, Json<serde_json::Value>)> {
    let rows = sqlx::query_as::<_, AuditEntry>(
        "SELECT id, ts, actor, action, entity_type, entity_id, before, after \
         FROM audit_log \
         WHERE ($1::text IS NULL OR entity_type = $1) \
           AND ($2::text IS NULL OR entity_id = $2) \
         ORDER BY ts DESC \
         LIMIT $3",
    )
    .bind(params.entity_type)
    .bind(params.entity_id)
    .bind(params.limit.unwrap_or(50).min(500))
    .fetch_all(&state.pool)
    .await;
    match rows {
        Ok(v) => Ok(Json(v)),
        Err(e) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, format!("db: {e}"))),
    }
}

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    pub limit: Option<i64>,
}