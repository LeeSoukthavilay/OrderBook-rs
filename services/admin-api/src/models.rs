//! Shared types.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Symbol specification as stored in Postgres + exposed via REST.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Symbol {
    pub id: String,
    pub name: String,
    pub base_asset: String,
    pub quote_asset: String,
    pub tick_size: f64,
    pub lot_size: f64,
    pub initial_price: f64,
    pub volatility: f64,
    pub spread_bps: f64,
    pub enabled: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Partial-update payload (PATCH). `None` = keep current value.
#[derive(Debug, Clone, Deserialize)]
pub struct SymbolPatch {
    pub name: Option<String>,
    pub base_asset: Option<String>,
    pub quote_asset: Option<String>,
    pub tick_size: Option<f64>,
    pub lot_size: Option<f64>,
    pub initial_price: Option<f64>,
    pub volatility: Option<f64>,
    pub spread_bps: Option<f64>,
    pub enabled: Option<bool>,
}

/// Create payload (POST).
#[derive(Debug, Clone, Deserialize)]
pub struct SymbolCreate {
    pub id: String,
    pub name: String,
    pub base_asset: String,
    pub quote_asset: String,
    pub tick_size: f64,
    pub lot_size: f64,
    pub initial_price: f64,
    #[serde(default = "default_volatility")]
    pub volatility: f64,
    #[serde(default = "default_spread_bps")]
    pub spread_bps: f64,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_volatility() -> f64 {
    0.0005
}
fn default_spread_bps() -> f64 {
    2.0
}
fn default_enabled() -> bool {
    true
}

/// Audit log row.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct AuditEntry {
    pub id: i64,
    pub ts: DateTime<Utc>,
    pub actor: String,
    pub action: String,
    pub entity_type: String,
    pub entity_id: String,
    pub before: Option<serde_json::Value>,
    pub after: Option<serde_json::Value>,
}