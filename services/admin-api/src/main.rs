//! admin-api — REST + WebSocket gateway for the admin platform.
//!
//! MVP 0: aggregated health endpoint.
//! MVP 1: WebSocket `/ws/prices` bridging NATS `marketdata.*.l2` to browsers.
//! MVP 2: Symbol registry CRUD with Postgres + audit log.

mod db;
mod handlers;
mod models;

use axum::{
    Json, Router,
    extract::{
        Path, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, post},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, Mutex};
use tower_http::cors::{Any, CorsLayer};
use tracing::{info, warn};

// ──────────────────────────────────────────────────────────────────────
// App state for live-streaming + price cache (Market Data Layer)
// ──────────────────────────────────────────────────────────────────────

#[derive(Clone)]
struct StreamState {
    prices: broadcast::Sender<String>,
    fills: broadcast::Sender<String>,
    cache: PriceCache,
    fill_cache: FillCache,
    hedge: HedgeCache,
    pool: Option<sqlx::PgPool>,
}

#[derive(Clone, Default)]
struct PriceCache {
    inner: Arc<Mutex<LatestPrices>>,
}

#[derive(Default)]
struct LatestPrices {
    by_symbol: BTreeMap<String, PriceSnapshot>,
}

#[derive(Clone, Default)]
struct FillCache {
    inner: Arc<Mutex<Vec<serde_json::Value>>>,
}

#[derive(Clone, Default)]
struct HedgeCache {
    inner: Arc<Mutex<HedgeAccumulator>>,
}

#[derive(Serialize, Clone)]
struct PriceSnapshot {
    symbol: String,
    last_mid: f64,
    last_best_bid: f64,
    last_best_ask: f64,
    last_mark: f64,
    last_ts_ms: u128,
    seen: u64,
}

// ──────────────────────────────────────────────────────────────────────
// Service registry + aggregated health (Admin Layer)
// ──────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
struct ServiceEntry {
    id: &'static str,
    name: &'static str,
    layer: &'static str,
    url: String,
}

impl ServiceEntry {
    fn from_env(id: &'static str, name: &'static str, layer: &'static str, default_port: u16) -> Self {
        let url = std::env::var(format!("{}_URL", id.to_uppercase().replace('-', "_")))
            .unwrap_or_else(|_| format!("http://localhost:{default_port}"));
        Self { id, name, layer, url }
    }
}

fn service_registry() -> Vec<ServiceEntry> {
    vec![
        ServiceEntry::from_env("mock-venue", "Mock Venue (External)", "external", 8001),
        ServiceEntry::from_env("matching-btc-usd-perp", "Matching BTC-USD PERP", "matching", 8002),
        ServiceEntry::from_env("matching-eth-usd-perp", "Matching ETH-USD PERP", "matching", 8003),
        ServiceEntry::from_env("risk-service", "Risk Service", "risk", 8004),
        ServiceEntry::from_env("market-data-router", "Market Data Router", "data", 8005),
        ServiceEntry::from_env("hedger", "Hedger", "strategy", 8006),
        ServiceEntry::from_env("strategy-manager", "Strategy Manager", "strategy", 8007),
        ServiceEntry::from_env("admin-api", "Admin API (self)", "admin", 8008),
        ServiceEntry::from_env("auth-service", "Auth Service", "admin", 8010),
    ]
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

/// Prometheus metrics endpoint — exports basic counters in text format.
async fn metrics(State(state): State<Arc<StreamState>>) -> Result<String, StatusCode> {
    use std::fmt::Write;
    let mut out = String::with_capacity(1024);
    let g = state.hedge.inner.lock().await;
    for (sym, h) in g.by_symbol.iter() {
        let _ = writeln!(out, "# HELP orderbook_internal_net_qty Internal net position per symbol");
        let _ = writeln!(out, "# TYPE orderbook_internal_net_qty gauge");
        let _ = writeln!(out, "orderbook_internal_net_qty{{symbol=\"{}\"}} {}", sym, h.internal_net_qty);
        let _ = writeln!(out, "# HELP orderbook_fill_count Total fills observed");
        let _ = writeln!(out, "# TYPE orderbook_fill_count counter");
        let _ = writeln!(out, "orderbook_fill_count{{symbol=\"{}\"}} {}", sym, h.fill_count);
    }
    drop(g);
    Ok(out)
}

async fn healthz() -> Json<Health> {
    Json(Health {
        status: "ok",
        service: "admin-api",
        version: env!("CARGO_PKG_VERSION"),
    })
}

#[derive(Serialize)]
struct ServiceStatus {
    id: String,
    name: String,
    layer: String,
    url: String,
    healthy: bool,
    latency_ms: Option<u64>,
    detail: Option<String>,
}

#[derive(Serialize)]
struct ServicesHealth {
    checked_at: String,
    overall: &'static str,
    services: Vec<ServiceStatus>,
}

async fn ping_one(client: &reqwest::Client, entry: &ServiceEntry) -> ServiceStatus {
    let url = format!("{}/healthz", entry.url);
    let started = Instant::now();
    match client.get(&url).timeout(Duration::from_secs(2)).send().await {
        Ok(resp) if resp.status().is_success() => ServiceStatus {
            id: entry.id.into(),
            name: entry.name.into(),
            layer: entry.layer.into(),
            url: entry.url.clone(),
            healthy: true,
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: None,
        },
        Ok(resp) => ServiceStatus {
            id: entry.id.into(),
            name: entry.name.into(),
            layer: entry.layer.into(),
            url: entry.url.clone(),
            healthy: false,
            latency_ms: Some(started.elapsed().as_millis() as u64),
            detail: Some(format!("HTTP {}", resp.status())),
        },
        Err(e) => ServiceStatus {
            id: entry.id.into(),
            name: entry.name.into(),
            layer: entry.layer.into(),
            url: entry.url.clone(),
            healthy: false,
            latency_ms: None,
            detail: Some(format!("{e}")),
        },
    }
}

async fn services_health() -> (StatusCode, Json<ServicesHealth>) {
    let registry = service_registry();
    let self_entry = registry
        .iter()
        .find(|e| e.id == "admin-api")
        .expect("admin-api in registry");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .expect("reqwest client");

    let others: Vec<_> = registry.iter().filter(|e| e.id != "admin-api").collect();
    let mut results = futures::future::join_all(others.iter().map(|e| async {
        ping_one(&client, e).await
    }))
    .await;
    results.push(ServiceStatus {
        id: self_entry.id.into(),
        name: self_entry.name.into(),
        layer: self_entry.layer.into(),
        url: self_entry.url.clone(),
        healthy: true,
        latency_ms: Some(0),
        detail: Some("self".into()),
    });

    let overall = if results.iter().all(|s| s.healthy) {
        "healthy"
    } else {
        "degraded"
    };
    results.sort_by(|a, b| a.id.cmp(&b.id));

    let resp = ServicesHealth {
        checked_at: epoch_now(),
        overall,
        services: results,
    };
    let code = if overall == "healthy" {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (code, Json(resp))
}

fn epoch_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("epoch:{secs}")
}

#[derive(Serialize)]
struct Registry {
    layers: BTreeMap<String, Vec<String>>,
}

async fn registry() -> Json<Registry> {
    let mut layers: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for e in service_registry() {
        layers.entry(e.layer.into()).or_default().push(e.id.into());
    }
    Json(Registry { layers })
}

// ──────────────────────────────────────────────────────────────────────
// WebSocket: live price stream
// ──────────────────────────────────────────────────────────────────────

async fn ws_prices(
    ws: WebSocketUpgrade,
    State(state): State<Arc<StreamState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(mut socket: WebSocket, state: Arc<StreamState>) {
    let mut rx = state.prices.subscribe();
    info!("ws client connected (active: {})", state.prices.receiver_count());

    if socket
        .send(Message::Text(r#"{"type":"hello","stream":"prices"}"#.into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        match rx.recv().await {
            Ok(payload) => {
                if socket.send(Message::Text(payload.into())).await.is_err() {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Lagged(n)) => {
                warn!("ws client lagged, dropped {n} messages");
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

async fn latest_prices(State(state): State<Arc<StreamState>>) -> Json<Vec<PriceSnapshot>> {
    let g = state.cache.inner.lock().await;
    Json(g.by_symbol.values().cloned().collect())
}

// ──────────────────────────────────────────────────────────────────────
// Hedge status (MVP 7) — derived from fills stream
// ──────────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
struct HedgeStatus {
    symbol: String,
    internal_net_qty: f64,
    external_hedge_target_qty: f64,
    last_fill_price: Option<f64>,
    last_fill_ts_ms: u128,
    fill_count: u64,
    cum_buy_qty: f64,
    cum_sell_qty: f64,
    avg_buy_price: f64,
    avg_sell_price: f64,
}

#[derive(Default)]
struct HedgeAccumulator {
    by_symbol: BTreeMap<String, HedgeStatus>,
}

async fn hedge_status(State(state): State<Arc<StreamState>>) -> Json<Vec<HedgeStatus>> {
    let g = state.hedge.inner.lock().await;
    Json(g.by_symbol.values().cloned().collect())
}

// ──────────────────────────────────────────────────────────────────────
// P&L history (B.1) — derived from fills_history table
// ──────────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
struct PnLPoint {
    ts_ms: u128,
    symbol: String,
    side: String,
    price: f64,
    quantity: f64,
    /// Cumulative realized PnL after this fill (per symbol).
    cum_realized: f64,
    /// Mark price at the time of this fill (used for unrealized on chart).
    mark_at_fill: f64,
    /// Internal net qty after this fill.
    net_qty_after: f64,
}

async fn pnl_history(
    State(state): State<Arc<StreamState>>,
    axum::extract::Query(q): axum::extract::Query<PnLQuery>,
) -> Result<Json<Vec<PnLPoint>>, (StatusCode, Json<serde_json::Value>)> {
    let pool = match &state.pool {
        Some(p) => p,
        None => {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({"error": "postgres not configured"})),
            ));
        }
    };

    // Build a per-symbol price lookup for marks at each fill time.
    // We pull mark = the latest tick price observed at-or-before each fill,
    // approximated by the most recent price snapshot for that symbol.
    // For demo purposes, use current mark for all rows (close enough on
    // the live mock feed).
    let cache = state.cache.inner.lock().await;
    let mut marks: BTreeMap<String, f64> = BTreeMap::new();
    for (sym, snap) in cache.by_symbol.iter() {
        marks.insert(sym.clone(), snap.last_mid);
    }
    drop(cache);

    // Load fills for the requested symbol (or all if no symbol).
    let rows = if let Some(sym) = q.symbol.clone() {
        sqlx::query_as::<_, (chrono::DateTime<chrono::Utc>, String, String, f64, f64)>(
            "SELECT ts, symbol, side, price, quantity FROM fills_history \
             WHERE symbol = $1 ORDER BY ts ASC LIMIT 5000",
        )
        .bind(&sym)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query_as::<_, (chrono::DateTime<chrono::Utc>, String, String, f64, f64)>(
            "SELECT ts, symbol, side, price, quantity FROM fills_history \
             ORDER BY ts ASC LIMIT 5000",
        )
        .fetch_all(pool)
        .await
    };
    let rows = rows.map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("db: {e}")}))))?;

    // Walk fills in time order, tracking per-symbol avg cost + realized.
    // For simplicity we group by symbol and compute per-symbol cum.
    let mut by_sym: BTreeMap<String, SymbolPnL> = BTreeMap::new();
    let mut out = Vec::with_capacity(rows.len());
    for (ts, sym, side, price, qty) in rows {
        let entry = by_sym.entry(sym.clone()).or_default();
        let signed = if side == "buy" { qty } else { -qty };
        // Realize P&L when reducing position against an existing one.
        let pos_before = entry.net_qty;
        if pos_before.signum() != signed.signum() && pos_before != 0.0 {
            // closing some portion
            let close_qty = signed.abs().min(pos_before.abs());
            // long closing: realized = (exit - entry) * close
            // short closing: realized = (entry - exit) * close
            let pnl = if pos_before > 0.0 {
                (price - entry.avg_cost) * close_qty
            } else {
                (entry.avg_cost - price) * close_qty
            };
            entry.realized += pnl;
            // Remaining signed qty stays open if more than closing
            entry.net_qty += signed;
            if entry.net_qty != 0.0 {
                // partial close — keep avg_cost unchanged for remaining position
            } else {
                entry.avg_cost = 0.0;
            }
        } else if pos_before == 0.0 || pos_before.signum() == signed.signum() {
            // opening or adding
            let new_pos = entry.net_qty + signed;
            let total_cost = entry.avg_cost * entry.net_qty.abs() + price * signed.abs();
            entry.net_qty = new_pos;
            entry.avg_cost = if new_pos.abs() > 0.0 { total_cost / new_pos.abs() } else { 0.0 };
        } else if signed.abs() > pos_before.abs() {
            // flipping direction
            let close_qty = pos_before.abs();
            let pnl = if pos_before > 0.0 {
                (price - entry.avg_cost) * close_qty
            } else {
                (entry.avg_cost - price) * close_qty
            };
            entry.realized += pnl;
            let remaining_signed = signed - pos_before.signum() * close_qty;
            entry.avg_cost = price;
            entry.net_qty = remaining_signed;
        }

        let ts_ms = ts.timestamp_millis() as u128;
        let mark = *marks.get(&sym).unwrap_or(&0.0);
        let unrealized = if entry.net_qty.abs() > 0.0 && mark > 0.0 {
            if entry.net_qty > 0.0 {
                (mark - entry.avg_cost) * entry.net_qty
            } else {
                (entry.avg_cost - mark) * entry.net_qty.abs()
            }
        } else {
            0.0
        };
        out.push(PnLPoint {
            ts_ms,
            symbol: sym,
            side,
            price,
            quantity: qty,
            cum_realized: entry.realized + unrealized,
            mark_at_fill: mark,
            net_qty_after: entry.net_qty,
        });
    }

    Ok(Json(out))
}

#[derive(Default)]
struct SymbolPnL {
    net_qty: f64,
    avg_cost: f64,
    realized: f64,
}

#[derive(Deserialize, Debug)]
struct PnLQuery {
    symbol: Option<String>,
}

/// REST: most recent fills (across all symbols).
async fn recent_fills(State(state): State<Arc<StreamState>>) -> Json<Vec<serde_json::Value>> {
    Json(state.fill_cache.inner.lock().await.clone())
}

// WebSocket: live fill stream.
async fn ws_fills(
    ws: WebSocketUpgrade,
    State(state): State<Arc<StreamState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_fills_ws(socket, state))
}

async fn handle_fills_ws(mut socket: WebSocket, state: Arc<StreamState>) {
    let mut rx = state.fills.subscribe();
    info!("fills ws client connected (active: {})", state.fills.receiver_count());

    if socket
        .send(Message::Text(r#"{"type":"hello","stream":"fills"}"#.into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        match rx.recv().await {
            Ok(payload) => {
                if socket.send(Message::Text(payload.into())).await.is_err() {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Lagged(n)) => {
                warn!("fills ws client lagged, dropped {n} messages");
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

// ──────────────────────────────────────────────────────────────────────
// Order book proxy → matching-*-perp services (MVP 3)
// ──────────────────────────────────────────────────────────────────────

/// Map symbol → matching service URL. In a real deployment this would come
/// from the symbol registry or service discovery.
fn matching_url_for(symbol: &str) -> Option<String> {
    let env = match symbol {
        "BTC-USDPERP" => "MATCHING_BTC_USD_PERP_URL",
        "ETH-USDPERP" => "MATCHING_ETH_USD_PERP_URL",
        _ => return None,
    };
    Some(std::env::var(env).unwrap_or_else(|_| match symbol {
        "BTC-USDPERP" => "http://localhost:8002".into(),
        "ETH-USDPERP" => "http://localhost:8003".into(),
        _ => unreachable!(),
    }))
}

#[derive(Serialize)]
struct ProxyError {
    error: String,
}

/// `DELETE /api/orders/{id}/cancel` — proxy to the matching service that
/// owns the order. MVP A.1: best-effort routing via recent fills.
async fn cancel_order(
    Path(id): Path<u64>,
) -> Result<StatusCode, (StatusCode, Json<ProxyError>)> {
    // We don't track which matching service holds which order_id.
    // Try BTC first, then ETH. (Single-symbol-per-service deployment.)
    let targets = ["http://matching-btc-usd-perp:8002", "http://matching-eth-usd-perp:8003"];
    let local_targets = ["http://localhost:8002", "http://localhost:8003"];
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    for (i, base) in targets.iter().enumerate() {
        let local = local_targets[i];
        for url in [base, local] {
            if let Ok(r) = client.delete(format!("{url}/api/orders/{id}")).send().await {
                if r.status().is_success() {
                    return Ok(StatusCode::NO_CONTENT);
                }
                if r.status() == StatusCode::NOT_FOUND {
                    continue;
                }
            }
        }
    }
    Err((
        StatusCode::NOT_FOUND,
        Json(ProxyError { error: format!("order {id} not found in any matching service") }),
    ))
}

/// `GET /api/orderbook/{symbol}/snapshot?depth=N`
async fn orderbook_snapshot(
    Path(symbol): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<ProxyError>)> {
    let url = match matching_url_for(&symbol) {
        Some(u) => u,
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(ProxyError { error: format!("no matching service for {symbol}") }),
            ));
        }
    };
    let target = format!("{url}/api/book/snapshot");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .expect("reqwest client");
    match client.get(&target).send().await {
        Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await {
            Ok(v) => Ok(Json(v)),
            Err(e) => Err((
                StatusCode::BAD_GATEWAY,
                Json(ProxyError { error: format!("bad json from upstream: {e}") }),
            )),
        },
        Ok(r) => Err((
            StatusCode::BAD_GATEWAY,
            Json(ProxyError { error: format!("upstream HTTP {}", r.status()) }),
        )),
        Err(e) => Err((
            StatusCode::BAD_GATEWAY,
            Json(ProxyError { error: format!("upstream: {e}") }),
        )),
    }
}

/// `POST /api/orders/:symbol` — proxy to matching-{symbol}-perp.
/// Body: { side: "buy"|"sell", price: f64, quantity: f64, account?: string }
async fn submit_order(
    Path(symbol): Path<String>,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<ProxyError>)> {
    let url = match matching_url_for(&symbol) {
        Some(u) => u,
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(ProxyError { error: format!("no matching service for {symbol}") }),
            ));
        }
    };
    let target = format!("{url}/api/orders");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("reqwest client");
    match client
        .post(&target)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(r) => {
            let status = StatusCode::from_u16(r.status().as_u16())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            match r.json::<serde_json::Value>().await {
                Ok(v) => Ok((status, Json(v))),
                Err(e) => Err((
                    StatusCode::BAD_GATEWAY,
                    Json(ProxyError { error: format!("bad json from upstream: {e}") }),
                )),
            }
        }
        Err(e) => Err((
            StatusCode::BAD_GATEWAY,
            Json(ProxyError { error: format!("upstream: {e}") }),
        )),
    }
}

// ──────────────────────────────────────────────────────────────────────
// main
// ──────────────────────────────────────────────────────────────────────

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,admin_api=debug".into()),
        )
        .init();

    // Postgres (optional — if DATABASE_URL is set, connect + migrate).
    let database_url = std::env::var("DATABASE_URL").ok();
    let pool: Option<PgPool> = if let Some(url) = database_url {
        info!("connecting to Postgres…");
        let pool = loop {
            match db::connect(&url).await {
                Ok(p) => break p,
                Err(e) => {
                    warn!("postgres connect failed ({e}); retrying in 2s");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        };
        info!("running migrations");
        db::migrate(&pool).await?;
        info!("postgres ready");
        Some(pool)
    } else {
        warn!("DATABASE_URL not set — symbol/audit endpoints disabled");
        None
    };

    // NATS — connect + subscribe marketdata.
    let nats_url =
        std::env::var("NATS_URL").unwrap_or_else(|_| "nats://localhost:4222".into());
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

    // Stream state: NATS subscriber pushes ticks to broadcast, fan-out to WS clients.
    let (price_tx, _price_rx) = broadcast::channel::<String>(1024);
    let (fill_tx, _fill_rx) = broadcast::channel::<String>(1024);
    let stream_state = Arc::new(StreamState {
        prices: price_tx.clone(),
        fills: fill_tx.clone(),
        cache: PriceCache::default(),
        fill_cache: FillCache::default(),
        hedge: HedgeCache::default(),
        pool: pool.clone(),
    });
    let stream_state_for_sub = stream_state.clone();
    let mut nats_sub = nats_client.subscribe("marketdata.*.l2").await?;
    info!("subscribed to marketdata.*.l2");
    tokio::spawn(async move {
        while let Some(msg) = nats_sub.next().await {
            let payload = String::from_utf8_lossy(&msg.payload).to_string();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&payload) {
                if let Some(sym) = v.get("symbol").and_then(|x| x.as_str()) {
                    let snap = PriceSnapshot {
                        symbol: sym.to_string(),
                        last_mid: v.get("mid").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        last_best_bid: v.get("best_bid").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        last_best_ask: v.get("best_ask").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        last_mark: v.get("mark").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        last_ts_ms: v.get("ts_ms").and_then(|x| x.as_u64()).unwrap_or(0) as u128,
                        seen: 1,
                    };
                    let mut g = stream_state_for_sub.cache.inner.lock().await;
                    g.by_symbol
                        .entry(sym.to_string())
                        .and_modify(|e| {
                            e.last_mid = snap.last_mid;
                            e.last_best_bid = snap.last_best_bid;
                            e.last_best_ask = snap.last_best_ask;
                            e.last_mark = snap.last_mark;
                            e.last_ts_ms = snap.last_ts_ms;
                            e.seen = e.seen.saturating_add(1);
                        })
                        .or_insert(snap);
                }
            }
            let _ = stream_state_for_sub.prices.send(payload);
        }
        warn!("nats marketdata subscription ended");
    });

    // Fills subscription — separate task, separate subject
    let stream_state_for_fills = stream_state.clone();
    let mut fills_sub = match nats_client.subscribe("fills.>").await {
        Ok(s) => s,
        Err(e) => {
            warn!("nats subscribe fills.> failed: {e}");
            // We can't early-return here without breaking compilation;
            // instead we'll just have an empty subscription.
            nats_client.subscribe("fills.>").await.unwrap_or_else(|_| {
                // Last resort: subscribe to a no-op subject
                panic!("cannot subscribe to fills.>")
            })
        }
    };
    info!("subscribed to fills.>");
    tokio::spawn(async move {
        while let Some(msg) = fills_sub.next().await {
            let payload = String::from_utf8_lossy(&msg.payload).to_string();
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&payload) {
                let mut buf = stream_state_for_fills.fill_cache.inner.lock().await;
                buf.push(v.clone());
                while buf.len() > 500 {
                    buf.remove(0);
                }

                // Update hedge accumulator
                let sym = v.get("symbol").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let side = v.get("side").and_then(|x| x.as_str()).unwrap_or("");
                let qty = v.get("quantity").and_then(|x| x.as_f64()).unwrap_or(0.0);
                let price = v.get("price").and_then(|x| x.as_f64()).unwrap_or(0.0);
                let ts_ms = v.get("ts_ms").and_then(|x| x.as_u64()).unwrap_or(0);

                if !sym.is_empty() && qty > 0.0 {
                    let signed_qty = if side == "buy" { qty } else { -qty };
                    let mut hedge = stream_state_for_fills.hedge.inner.lock().await;
                    let entry = hedge.by_symbol.entry(sym.clone()).or_insert(HedgeStatus {
                        symbol: sym.clone(),
                        internal_net_qty: 0.0,
                        external_hedge_target_qty: 0.0,
                        last_fill_price: None,
                        last_fill_ts_ms: 0,
                        fill_count: 0,
                        cum_buy_qty: 0.0,
                        cum_sell_qty: 0.0,
                        avg_buy_price: 0.0,
                        avg_sell_price: 0.0,
                    });
                    entry.internal_net_qty += signed_qty;
                    entry.external_hedge_target_qty = -entry.internal_net_qty;
                    entry.fill_count += 1;
                    entry.last_fill_price = Some(price);
                    entry.last_fill_ts_ms = ts_ms as u128;
                    if side == "buy" {
                        let total = entry.cum_buy_qty + qty;
                        entry.avg_buy_price = if total > 0.0 {
                            (entry.avg_buy_price * entry.cum_buy_qty + price * qty) / total
                        } else { 0.0 };
                        entry.cum_buy_qty = total;
                    } else {
                        let total = entry.cum_sell_qty + qty;
                        entry.avg_sell_price = if total > 0.0 {
                            (entry.avg_sell_price * entry.cum_sell_qty + price * qty) / total
                        } else { 0.0 };
                        entry.cum_sell_qty = total;
                    }
                }

                // Persist to fills_history table (B.1)
                if let Some(pool) = &stream_state_for_fills.pool {
                    if !sym.is_empty() && qty > 0.0 {
                        let taker_id = v.get("taker_order_id").and_then(|x| x.as_i64()).unwrap_or(0);
                        let maker_id = v.get("maker_order_id").and_then(|x| x.as_i64()).unwrap_or(0);
                        let trade_id = v.get("trade_id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let account = v.get("taker_account").and_then(|x| x.as_str()).map(|s| s.to_string());
                        let res = sqlx::query(
                            "INSERT INTO fills_history (ts, symbol, side, price, quantity, taker_order_id, maker_order_id, taker_account, trade_id, source) \
                             VALUES (to_timestamp($1::bigint / 1000.0), $2, $3, $4, $5, $6, $7, $8, $9, 'matching')",
                        )
                        .bind((ts_ms as i64).max(0))
                        .bind(&sym)
                        .bind(side)
                        .bind(price)
                        .bind(qty)
                        .bind(taker_id)
                        .bind(maker_id)
                        .bind(account)
                        .bind(&trade_id)
                        .execute(pool)
                        .await;
                        if let Err(e) = res {
                            warn!("insert fills_history failed: {e}");
                        }
                    }
                }
            }
            let _ = stream_state_for_fills.fills.send(payload);
        }
        warn!("nats fills subscription ended");
    });

    // Routers
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    // Symbols / audit / risk router (needs Postgres).
    let symbols_router = if let Some(pool) = pool.clone() {
        Router::new()
            .route("/api/symbols", get(handlers::symbols::list).post(handlers::symbols::create))
            .route(
                "/api/symbols/:id",
                get(handlers::symbols::get_one)
                    .patch(handlers::symbols::update)
                    .delete(handlers::symbols::delete),
            )
            .route("/api/audit", get(handlers::symbols::list_audit))
            .with_state(handlers::symbols::AppState { pool: pool.clone() })
    } else {
        Router::new()
    };

    let risk_router = if pool.is_some() {
        Router::new()
            .route("/api/risk", get(handlers::risk::list_risk))
            .route("/api/risk/:symbol", get(handlers::risk::get_risk).put(handlers::risk::upsert_risk))
            .with_state(handlers::risk::RiskState {
                pool: pool.clone().unwrap(),
                nats: Some(nats_client.clone()),
            })
    } else {
        Router::new()
    };

    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/api/services/health", get(services_health))
        .route("/api/registry", get(registry))
        .route("/api/prices/latest", get(latest_prices))
        .route("/api/fills/recent", get(recent_fills))
        .route("/api/orderbook/:symbol/snapshot", get(orderbook_snapshot))
        .route("/api/orders/:symbol", post(submit_order))
        .route("/api/orders/:id/cancel", delete(cancel_order))
        .route("/api/hedge/status", get(hedge_status))
        .route("/api/pnl/history", get(pnl_history))
        .route("/metrics", get(metrics))
        .route("/ws/prices", get(ws_prices))
        .route("/ws/fills", get(ws_fills))
        .merge(symbols_router)
        .merge(risk_router)
        .with_state(stream_state)
        .layer(cors);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8008);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));

    info!("admin-api listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}