//! mock-venue — External exchange simulator
//!
//! MVP 0: skeleton with /healthz only.
//! MVP 1: random-walk price generator publishing to NATS subject
//!        `marketdata.{symbol}.l2` every 100 ms.

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use serde::Deserialize;
use std::sync::atomic::{AtomicU64, Ordering};
use rand::Rng;
use serde::Serialize;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tracing::{info, warn};

#[derive(Clone, Debug)]
struct SymbolConfig {
    symbol: String,        // e.g. "BTC-USDPERP" (used in NATS subject)
    initial: f64,          // starting mid price
    drift: f64,            // per-tick drift (e.g. 0.0)
    volatility: f64,       // per-tick volatility (e.g. 0.0005 = 5 bps)
    spread_bps: f64,       // half-spread in basis points (e.g. 2.0)
}

#[derive(Serialize, Clone, Debug)]
struct PriceTick {
    symbol: String,
    ts_ms: u128,
    mid: f64,
    best_bid: f64,
    best_ask: f64,
    mark: f64,
}

fn default_symbols() -> Vec<SymbolConfig> {
    vec![
        SymbolConfig {
            symbol: "BTC-USDPERP".into(),
            initial: 67_000.0,
            drift: 0.0,
            volatility: 0.0005,
            spread_bps: 2.0,
        },
        SymbolConfig {
            symbol: "ETH-USDPERP".into(),
            initial: 3_500.0,
            drift: 0.0,
            volatility: 0.0007,
            spread_bps: 2.0,
        },
    ]
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

async fn healthz() -> Json<Health> {
    Json(Health {
        status: "ok",
        service: "mock-venue",
        version: env!("CARGO_PKG_VERSION"),
    })
}

// ──────────────────────────────────────────────────────────────────────
// A.2 — POST /api/orders for external hedging flow
// ──────────────────────────────────────────────────────────────────────

#[derive(Deserialize, Debug)]
struct VenueOrderRequest {
    side: String,
    price: f64,
    quantity: f64,
    #[serde(default)]
    account: Option<String>,
}

#[derive(Serialize, Clone)]
struct VenueOrderAck {
    order_id: u64,
    accepted: bool,
    side: String,
    price: f64,
    quantity: f64,
    status: &'static str,
    ts_ms: u128,
}

static NEXT_EXTERNAL_ID: AtomicU64 = AtomicU64::new(1_000_000);

/// Record of an external (hedger) order. We don't actually maintain a
/// matching book here — for the prop-trading demo the external venue is a
/// "fire-and-forget" log of intent that we acknowledge so the hedger can
/// mark its external exposure. A real venue would maintain a book.
#[derive(Default)]
struct VenueOrderLog {
    recent: std::sync::Mutex<Vec<VenueOrderAck>>,
}

#[derive(Clone)]
struct VenueState {
    log: std::sync::Arc<VenueOrderLog>,
}

async fn submit_external_order(
    State(state): State<VenueState>,
    Json(req): Json<VenueOrderRequest>,
) -> Result<(StatusCode, Json<VenueOrderAck>), (StatusCode, Json<serde_json::Value>)> {
    let side = match req.side.to_lowercase().as_str() {
        "buy" | "b" => "buy",
        "sell" | "s" => "sell",
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"error": format!("side must be buy|sell, got {other}")})),
            ));
        }
    };
    if !req.price.is_finite() || req.price <= 0.0 || !req.quantity.is_finite() || req.quantity <= 0.0 {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "price and quantity must be > 0"})),
        ));
    }
    let id = NEXT_EXTERNAL_ID.fetch_add(1, Ordering::Relaxed);
    let ack = VenueOrderAck {
        order_id: id,
        accepted: true,
        side: side.into(),
        price: req.price,
        quantity: req.quantity,
        status: "acknowledged",
        ts_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    };
    info!(
        "external order ack: id={} side={} price={} qty={} account={:?}",
        ack.order_id, ack.side, ack.price, ack.quantity, req.account
    );
    if let Ok(mut log) = state.log.recent.lock() {
        log.push(ack.clone());
        while log.len() > 500 {
            log.remove(0);
        }
    }
    Ok((StatusCode::CREATED, Json(ack)))
}

async fn venue_recent_orders(State(state): State<VenueState>) -> Json<Vec<VenueOrderAck>> {
    Json(state.log.recent.lock().map(|g| g.clone()).unwrap_or_default())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,mock_venue=debug".into()),
        )
        .init();

    let nats_url =
        std::env::var("NATS_URL").unwrap_or_else(|_| "nats://localhost:4222".into());
    let tick_interval_ms: u64 = std::env::var("TICK_INTERVAL_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100);

    let symbols = Arc::new(Mutex::new(default_symbols()));

    // Connect to NATS — retry forever if not up yet.
    let nats_client = loop {
        match async_nats::connect(&nats_url).await {
            Ok(c) => break c,
            Err(e) => {
                warn!("NATS connect failed ({e}); retrying in 1s");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    };
    info!("connected to NATS at {nats_url}");

    // Spawn the price generator
    let nats_for_pub = nats_client.clone();
    let symbols_for_pub = symbols.clone();
    tokio::spawn(async move {
        price_loop(nats_for_pub, symbols_for_pub, tick_interval_ms).await;
    });

    // Spawn an HTTP /healthz server
    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/api/orders", post(submit_external_order))
        .route("/api/orders/recent", get(venue_recent_orders))
        .with_state(VenueState { log: std::sync::Arc::new(VenueOrderLog::default()) });

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8001);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));

    info!("mock-venue HTTP listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

async fn price_loop(
    nc: async_nats::Client,
    symbols: Arc<Mutex<Vec<SymbolConfig>>>,
    interval_ms: u64,
) {
    let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        let mut guard = symbols.lock().await;
        for s in guard.iter_mut() {
            // GBM-like step: mid *= (1 + drift + vol * N(0,1))
            let z: f64 = rand::thread_rng().gen_range(-1.0..=1.0) * (1.0 / 3.0_f64.sqrt());
            let change = s.drift + s.volatility * z;
            s.initial *= 1.0 + change;
            let mid = s.initial.max(0.01);
            let spread = mid * (s.spread_bps / 10_000.0);
            let tick = PriceTick {
                symbol: s.symbol.clone(),
                ts_ms: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0),
                mid,
                best_bid: mid - spread / 2.0,
                best_ask: mid + spread / 2.0,
                mark: mid,
            };
            let subject = format!("marketdata.{}.l2", s.symbol);
            let payload = match serde_json::to_vec(&tick) {
                Ok(p) => p,
                Err(e) => {
                    warn!("serialize tick failed: {e}");
                    continue;
                }
            };
            if let Err(e) = nc.publish(subject.clone(), payload.into()).await {
                warn!("publish to {subject} failed: {e}");
            }
        }
        // Best-effort flush so subscribers see fresh ticks
        if let Err(e) = nc.flush().await {
            warn!("nats flush failed: {e}");
        }
    }
}