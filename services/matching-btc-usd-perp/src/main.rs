//! matching-btc-usd-perp — per-symbol matching engine.
//!
//! MVP 0: skeleton with /healthz only.
//! MVP 3: subscribes NATS, holds OrderBook<()>, seeds synthetic liquidity.
//! MVP 5: persists user orders, publishes fills to NATS `fills.{symbol}`.

use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use std::sync::Arc as StdArc;
use futures_util::StreamExt;
use orderbook_rs::OrderBook;
use orderbook_rs::TradeListener;
use pricelevel::{Hash32, Id, Side, TimeInForce};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tracing::{info, warn};

const SYMBOL: &str = "BTC-USDPERP";
const TICK_SIZE: u128 = 1; // 1 tick = $0.01
const PRICE_SCALE: f64 = 100.0;
const QTY_SCALE: f64 = 10_000.0; // 1 unit = 0.0001 BTC
const NUM_LEVELS: usize = 10;
const BASE_QTY: f64 = 0.01;
const QTY_STEP: f64 = 0.01;

fn seed_account() -> Hash32 {
    let mut bytes = [0u8; 32];
    bytes[0] = 0xFE;
    bytes[1] = 0xED;
    Hash32::new(bytes)
}

fn price_to_ticks(p: f64) -> u64 {
    (p * PRICE_SCALE).round().max(0.0) as u64
}
fn ticks_to_price(t: u128) -> f64 {
    t as f64 / PRICE_SCALE
}
fn qty_to_units(q: f64) -> u64 {
    (q * QTY_SCALE).round().max(0.0) as u64
}
fn units_to_qty(u: u64) -> f64 {
    u as f64 / QTY_SCALE
}
fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

static NEXT_ORDER_ID: AtomicU64 = AtomicU64::new(1);
fn next_order_id() -> u64 {
    NEXT_ORDER_ID.fetch_add(1, Ordering::Relaxed)
}

// ──────────────────────────────────────────────────────────────────────
// Order Book Snapshot (REST)
// ──────────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
struct BookLevel {
    price: f64,
    quantity: f64,
    order_count: usize,
}

#[derive(Serialize, Clone, Debug)]
struct BookSnapshot {
    symbol: String,
    ts_ms: u128,
    mid: f64,
    spread: f64,
    best_bid: f64,
    best_ask: f64,
    bid_levels: usize,
    ask_levels: usize,
    last_mid_seed: f64,
    last_seed_ts_ms: u128,
    seed_count: usize,
    total_orders: usize,
    bids: Vec<BookLevel>,
    asks: Vec<BookLevel>,
}

#[derive(Deserialize, Debug)]
struct PriceTick {
    symbol: String,
    ts_ms: u128,
    mid: f64,
    best_bid: f64,
    best_ask: f64,
    mark: f64,
}

struct AppState {
    book: Arc<Mutex<OrderBook<()>>>,
    last_mid_seed: Arc<Mutex<f64>>,
    last_seed_ts_ms: Arc<Mutex<u128>>,
    seed_count: Arc<Mutex<usize>>,
    /// Order IDs placed by the synthetic seeder — we cancel ONLY these
    /// on each tick, preserving user-submitted orders. (MVP 5 fix)
    seeded_ids: Arc<Mutex<Vec<Id>>>,
    recent_fills: Arc<Mutex<Vec<InternalFill>>>,
    /// NATS client for direct fill publishing (bypasses the listener)
    nats: async_nats::Client,
}

fn build_snapshot(book: &OrderBook<()>, last_mid: f64, last_seed_ts: u128, seed_count: usize) -> BookSnapshot {
    let snap = book.create_snapshot(NUM_LEVELS);
    let mid = snap.mid_price().map(|m| m / PRICE_SCALE).unwrap_or(0.0);
    let spread = snap.spread().map(|s| s as f64 / PRICE_SCALE).unwrap_or(0.0);
    let best_bid = snap.best_bid().map(|(p, _)| ticks_to_price(p)).unwrap_or(0.0);
    let best_ask = snap.best_ask().map(|(p, _)| ticks_to_price(p)).unwrap_or(0.0);
    let bids: Vec<BookLevel> = snap.bids.iter().map(|l| BookLevel {
        price: ticks_to_price(l.price()),
        quantity: units_to_qty(l.visible_quantity()),
        order_count: l.order_count(),
    }).collect();
    let asks: Vec<BookLevel> = snap.asks.iter().map(|l| BookLevel {
        price: ticks_to_price(l.price()),
        quantity: units_to_qty(l.visible_quantity()),
        order_count: l.order_count(),
    }).collect();
    BookSnapshot {
        symbol: SYMBOL.into(),
        ts_ms: now_ms(),
        mid,
        spread,
        best_bid,
        best_ask,
        bid_levels: bids.len(),
        ask_levels: asks.len(),
        last_mid_seed: last_mid,
        last_seed_ts_ms: last_seed_ts,
        seed_count,
        total_orders: snap.bids.iter().map(|l| l.order_count()).sum::<usize>()
            + snap.asks.iter().map(|l| l.order_count()).sum::<usize>(),
        bids,
        asks,
    }
}

async fn reseed_book(state: &AppState, mid_dollars: f64, tick_ts_ms: u128) {
    let book = state.book.lock().await;
    let acct = seed_account();

    // Cancel only SEED orders (not user orders). MVP 5 preserves user state.
    {
        let mut seeded = state.seeded_ids.lock().await;
        for id in seeded.drain(..) {
            let _ = book.cancel_order(id);
        }
    }

    let mid_ticks = price_to_ticks(mid_dollars) as u128;
    let mut placed = 0usize;
    let mut new_seeded: Vec<Id> = Vec::with_capacity(NUM_LEVELS * 2);

    for i in 1..=NUM_LEVELS {
        let offset = i as u128;
        let qty_units = qty_to_units(BASE_QTY + (i as f64 - 1.0) * QTY_STEP);

        let bid_price = mid_ticks.saturating_sub(offset);
        if bid_price > 0 {
            let id = Id::from_u64(next_order_id());
            if book.add_limit_order_with_user(
                id, bid_price, qty_units, Side::Buy, TimeInForce::Gtc, acct, None,
            ).is_ok() {
                placed += 1;
                new_seeded.push(id);
            }
        }
        let ask_price = mid_ticks.saturating_add(offset);
        let id = Id::from_u64(next_order_id());
        if book.add_limit_order_with_user(
            id, ask_price, qty_units, Side::Sell, TimeInForce::Gtc, acct, None,
        ).is_ok() {
            placed += 1;
            new_seeded.push(id);
        }
    }

    *state.last_mid_seed.lock().await = mid_dollars;
    *state.last_seed_ts_ms.lock().await = tick_ts_ms;
    *state.seed_count.lock().await = placed;
    *state.seeded_ids.lock().await = new_seeded;
}

trait IterAllOrderIds {
    fn iter_all_order_ids(&self) -> Box<dyn Iterator<Item = Id> + '_>;
}
impl IterAllOrderIds for OrderBook<()> {
    fn iter_all_order_ids(&self) -> Box<dyn Iterator<Item = Id> + '_> {
        let snap = self.create_snapshot(NUM_LEVELS * 4);
        let mut ids: Vec<Id> = Vec::new();
        for lvl in snap.bids.iter().chain(snap.asks.iter()) {
            for ord in lvl.orders() {
                ids.push(ord.id());
            }
        }
        Box::new(ids.into_iter())
    }
}

/// `DELETE /api/orders/:id` — cancel a resting order.
async fn cancel_order(
    State(state): State<Arc<AppState>>,
    Path(id): Path<u64>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let book = state.book.lock().await;
    let oid = Id::from_u64(id);
    match book.cancel_order(oid) {
        Ok(_cancelled) => {
            info!("order cancelled: id={id}");
            // also remove from seed list if present
            let mut seeded = state.seeded_ids.lock().await;
            seeded.retain(|x| x.as_u64() != Some(id));
            Ok(StatusCode::NO_CONTENT)
        }
        Err(e) => {
            warn!("order cancel failed: id={id} err={e}");
            Err(json_err(
                StatusCode::NOT_FOUND,
                format!("cancel failed: {e}"),
            ))
        }
    }
}

async fn healthz(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let book_locked = state.book.try_lock().is_ok();
    let mid = *state.last_mid_seed.lock().await;
    Json(serde_json::json!({
        "status": "ok",
        "service": "matching-btc-usd-perp",
        "symbol": SYMBOL,
        "version": env!("CARGO_PKG_VERSION"),
        "book_locked_clean": book_locked,
        "last_mid_seed": mid,
    }))
}

async fn snapshot(State(state): State<Arc<AppState>>) -> Json<BookSnapshot> {
    let book = state.book.lock().await;
    let mid = *state.last_mid_seed.lock().await;
    let last_seed_ts = *state.last_seed_ts_ms.lock().await;
    let seed_count = *state.seed_count.lock().await;
    Json(build_snapshot(&book, mid, last_seed_ts, seed_count))
}

// ──────────────────────────────────────────────────────────────────────
// Order entry (MVP 4/5)
// ──────────────────────────────────────────────────────────────────────

#[derive(Deserialize, Debug)]
struct OrderRequest {
    side: String,
    price: f64,
    quantity: f64,
    client_order_id: Option<String>,
    account: Option<String>,
}

#[derive(Serialize, Debug)]
struct OrderAck {
    order_id: u64,
    accepted: bool,
    side: String,
    price: f64,
    quantity: f64,
    filled_quantity: u64,
    remaining_quantity: u64,
    average_fill_price: Option<f64>,
    ts_ms: u128,
    message: String,
    trades: Vec<Fill>,
}

#[derive(Serialize, Clone, Debug)]
struct Fill {
    trade_id: String,
    price: f64,
    quantity: f64,
    side: String,
    taker_order_id: u64,
    maker_order_id: u64,
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({ "error": msg.into() })))
}

/// Helper: extract u64 from an `Id`. OrderBook-rs IDs can be UUID/u64 etc.
fn id_to_u64(id: Id) -> u64 {
    id.as_u64().unwrap_or(0)
}

async fn submit_order(
    State(state): State<Arc<AppState>>,
    Json(req): Json<OrderRequest>,
) -> Result<(StatusCode, Json<OrderAck>), (StatusCode, Json<serde_json::Value>)> {
    let side = match req.side.to_lowercase().as_str() {
        "buy" | "b" | "bid" => Side::Buy,
        "sell" | "s" | "ask" | "offer" => Side::Sell,
        other => return Err(json_err(StatusCode::BAD_REQUEST, format!("side must be buy|sell, got '{other}'"))),
    };
    if !req.price.is_finite() || req.price <= 0.0 {
        return Err(json_err(StatusCode::BAD_REQUEST, "price must be > 0"));
    }
    if !req.quantity.is_finite() || req.quantity <= 0.0 {
        return Err(json_err(StatusCode::BAD_REQUEST, "quantity must be > 0"));
    }

    let price_ticks = price_to_ticks(req.price);
    let qty_units = qty_to_units(req.quantity);
    if price_ticks == 0 {
        return Err(json_err(StatusCode::BAD_REQUEST, "price below tick resolution"));
    }
    if qty_units == 0 {
        return Err(json_err(StatusCode::BAD_REQUEST, "quantity below lot resolution"));
    }

    let order_id = next_order_id();
    let id = Id::from_u64(order_id);

    let acct = match req.account.as_deref() {
        Some(s) if !s.is_empty() => {
            let mut bytes = [0u8; 32];
            for (i, b) in s.as_bytes().iter().take(32).enumerate() {
                bytes[i] = *b;
            }
            Hash32::new(bytes)
        }
        _ => {
            let mut bytes = [0u8; 32];
            bytes[0] = 0xCC;
            bytes[1] = 0x01;
            Hash32::new(bytes)
        }
    };

    let ts_ms = now_ms();
    let book = state.book.lock().await;
    if let Some(ref cid) = req.client_order_id {
        tracing::debug!("client_order_id={cid}");
    }
    let pre_snap = book.create_snapshot(20);
    let best_ask_t = pre_snap.best_ask().map(|(p, _)| p).unwrap_or(0);
    let best_bid_t = pre_snap.best_bid().map(|(p, _)| p).unwrap_or(0);
    info!(
        "submit id={} side={:?} p={} q={} (ticks: p={} q={}); book best_bid_t={} best_ask_t={} mid_t={:?} bid_levels={} ask_levels={}",
        order_id, side, req.price, req.quantity, price_ticks, qty_units,
        best_bid_t, best_ask_t,
        pre_snap.mid_price().map(|m| m as u128),
        pre_snap.bids.len(), pre_snap.asks.len(),
    );

    // Snapshot the recent_fills size BEFORE add_order so we can compute fills from deltas.
    let fills_before = state.recent_fills.lock().await.len();

    // Try matching first as a market order (will consume up to qty_units of liquidity).
    let market_result = book.match_market_order_with_user(
        Id::from_u64(order_id), qty_units, side, acct,
    );
    drop(book);

    let filled_units = match &market_result {
        Ok(mr) => qty_units.saturating_sub(mr.remaining_quantity()),
        Err(e) => {
            warn!("market order failed: {e}");
            0
        }
    };

    // Add remaining as a resting limit order (no extra matching)
    let remaining_units = qty_units.saturating_sub(filled_units);
    if remaining_units > 0 {
        let book = state.book.lock().await;
        if let Err(e) = book.add_limit_order_with_user(
            Id::from_u64(order_id), price_ticks as u128, remaining_units,
            side, TimeInForce::Gtc, acct, None,
        ) {
            warn!("resting order add failed: {e}");
        }
    }

    // Publish fills to NATS directly (the trade listener emits IDs of 0 due
    // to a quirk in orderbook-rs 0.8.0 — we patch here so downstream consumers
    // see the actual taker order id).
    if filled_units > 0 {
        if let Ok(ref mr) = market_result {
            for tx in mr.trades().as_vec() {
                let fill_pub = PublicFill {
                    trade_id: format!("{SYMBOL}:{}:{}", tx.maker_order_id().as_u64().unwrap_or(0), order_id),
                    symbol: SYMBOL.into(),
                    ts_ms: now_ms(),
                    side: match tx.taker_side() {
                        Side::Buy => "buy".into(),
                        Side::Sell => "sell".into(),
                    },
                    price: tx.price().as_u128() as f64 / PRICE_SCALE,
                    quantity: tx.quantity().as_u64() as f64 / QTY_SCALE,
                    taker_order_id: order_id,
                    maker_order_id: tx.maker_order_id().as_u64().unwrap_or(0),
                    taker_account: req.account.clone().unwrap_or_default(),
                };
                let subject = format!("fills.{SYMBOL}");
                let payload = match serde_json::to_vec(&fill_pub) {
                    Ok(p) => p,
                    Err(_) => continue,
                };
                let nc = state.nats.clone();
                tokio::spawn(async move {
                    if let Err(e) = nc.publish(subject, payload.into()).await {
                        warn!("publish fill failed: {e}");
                    }
                });
            }
        }
    }

    // Extract trades directly from the market_result (synchronous, accurate).
    // NOTE: in orderbook-rs 0.8.0, MatchResult::trades() reports maker/taker
    // order IDs of 0 because the trade events are generated via internal
    // tx IDs rather than user-supplied ones. We patch the taker_order_id
    // here to our actual order_id so downstream consumers (UI position
    // tracking, NATS fill events) see the correct value.
    let my_trades: Vec<Fill> = match &market_result {
        Ok(mr) => {
            mr.trades().as_vec().iter().map(|tx| {
                Fill {
                    trade_id: format!("{}:{}:{}", SYMBOL, tx.maker_order_id().as_u64().unwrap_or(0), order_id),
                    price: tx.price().as_u128() as f64 / PRICE_SCALE,
                    quantity: tx.quantity().as_u64() as f64 / QTY_SCALE,
                    side: match tx.taker_side() {
                        Side::Buy => "buy".into(),
                        Side::Sell => "sell".into(),
                    },
                    taker_order_id: order_id,
                    maker_order_id: tx.maker_order_id().as_u64().unwrap_or(0),
                }
            }).collect()
        }
        Err(_) => Vec::new(),
    };

    let avg_fill_price = if filled_units > 0 && !my_trades.is_empty() {
        let total_notional: u128 = my_trades
            .iter()
            .map(|t| (t.price * PRICE_SCALE) as u128 * t.quantity as u128)
            .sum();
        Some(total_notional as f64 / (filled_units as f64 * PRICE_SCALE))
    } else {
        None
    };

    let side_str = match side { Side::Buy => "buy", Side::Sell => "sell" };
    let msg = if filled_units > 0 {
        format!(
            "{} filled: {} of {} units at avg ${}",
            side_str.to_uppercase(),
            filled_units,
            qty_units,
            avg_fill_price.map(|p| format!("{p:.2}")).unwrap_or_else(|| "?".into())
        )
    } else {
        "resting on book".to_string()
    };

    info!(
        "order accepted id={} side={:?} requested={} filled={} remaining={} trades={}",
        order_id, side, qty_units, filled_units, remaining_units, my_trades.len(),
    );

    let ack = OrderAck {
        order_id,
        accepted: true,
        side: side_str.into(),
        price: req.price,
        quantity: req.quantity,
        filled_quantity: filled_units,
        remaining_quantity: remaining_units,
        average_fill_price: avg_fill_price,
        ts_ms,
        message: msg,
        trades: my_trades,
    };
    Ok((StatusCode::CREATED, Json(ack)))
}

// ──────────────────────────────────────────────────────────────────────
// Fill tracking + NATS publish (MVP 5)
// ──────────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
struct InternalFill {
    trade_id: String,
    symbol: String,
    ts_ms: u128,
    side: String,           // "buy" or "sell" (taker side)
    price: f64,
    quantity: f64,
    taker_order_id: u64,
    maker_order_id: u64,
    /// Owner of taker order (from the TradeResult context — best-effort)
    taker_account: String,
}

impl InternalFill {
    fn from_trade_result(tr: &orderbook_rs::TradeResult) -> Vec<Self> {
        let mut out = Vec::new();
        let sym = tr.symbol.clone();
        for tx in tr.match_result.trades().as_vec() {
            let price_u = tx.price().as_u128();
            let qty_u = tx.quantity().as_u64();
            let taker_side = tx.taker_side();
            let taker_id = id_to_u64(tx.taker_order_id());
            let maker_id = id_to_u64(tx.maker_order_id());
            out.push(Self {
                trade_id: format!("{sym}:{maker_id}:{taker_id}"),
                symbol: sym.clone(),
                ts_ms: 0, // stamped by caller
                side: match taker_side { Side::Buy => "buy".into(), Side::Sell => "sell".into() },
                price: price_u as f64 / PRICE_SCALE,
                quantity: qty_u as f64 / QTY_SCALE,
                taker_order_id: taker_id,
                maker_order_id: maker_id,
                taker_account: String::new(),
            });
        }
        out
    }
}

#[derive(Clone)]
#[allow(dead_code)]
struct FillState {
    /// Recent fills capped at 500
    recent: Arc<Mutex<Vec<InternalFill>>>,
    /// NATS client for publish
    nats: async_nats::Client,
}

async fn list_fills(State(state): State<Arc<AppState>>) -> Json<Vec<InternalFill>> {
    Json(state.recent_fills.lock().await.clone())
}

#[derive(Serialize)]
struct PublicFill {
    trade_id: String,
    symbol: String,
    ts_ms: u128,
    side: String,
    price: f64,
    quantity: f64,
    taker_order_id: u64,
    maker_order_id: u64,
    taker_account: String,
}

impl From<&InternalFill> for PublicFill {
    fn from(f: &InternalFill) -> Self {
        Self {
            trade_id: f.trade_id.clone(),
            symbol: f.symbol.clone(),
            ts_ms: f.ts_ms,
            side: f.side.clone(),
            price: f.price,
            quantity: f.quantity,
            taker_order_id: f.taker_order_id,
            maker_order_id: f.maker_order_id,
            taker_account: f.taker_account.clone(),
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,matching_btc_usd_perp=debug".into()),
        )
        .init();

    let nats_url =
        std::env::var("NATS_URL").unwrap_or_else(|_| "nats://localhost:4222".into());

    // Connect NATS
    let nats = loop {
        match async_nats::connect(&nats_url).await {
            Ok(c) => break c,
            Err(e) => {
                warn!("NATS connect failed ({e}); retrying in 1s");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    };
    info!("connected to NATS at {nats_url}");

    let book = OrderBook::with_tick_size(SYMBOL, TICK_SIZE);
    let recent_fills: Arc<Mutex<Vec<InternalFill>>> = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::new(AppState {
        book: Arc::new(Mutex::new(book)),
        last_mid_seed: Arc::new(Mutex::new(0.0)),
        last_seed_ts_ms: Arc::new(Mutex::new(0)),
        seed_count: Arc::new(Mutex::new(0)),
        seeded_ids: Arc::new(Mutex::new(Vec::new())),
        recent_fills: recent_fills.clone(),
        nats: nats.clone(),
    });

    // ── Wire TradeListener — every match publishes to NATS ──
    let recent_for_listener = recent_fills.clone();
    let nats_for_listener = nats.clone();
    let listener: TradeListener = Arc::new(move |trade_result: &orderbook_rs::TradeResult| {
        info!("LISTENER FIRED: trades={} symbol={}", trade_result.match_result.trades().as_vec().len(), trade_result.symbol);
        let ts = now_ms();
        let mut fills = InternalFill::from_trade_result(trade_result);
        for f in &mut fills {
            f.ts_ms = ts;
        }
        let nc = nats_for_listener.clone();
        let fills_for_publish = fills.clone();
        let recent_clone = recent_for_listener.clone();
        tokio::spawn(async move {
            {
                let mut buf = recent_clone.lock().await;
                for f in &fills_for_publish {
                    buf.push(f.clone());
                }
                while buf.len() > 500 {
                    buf.remove(0);
                }
            }
            for f in &fills_for_publish {
                let subject = format!("fills.{}", f.symbol);
                let payload = match serde_json::to_vec(&PublicFill::from(f)) {
                    Ok(p) => p,
                    Err(_) => continue,
                };
                if let Err(e) = nc.publish(subject.clone(), payload.into()).await {
                    warn!("publish {} failed: {e}", subject);
                }
            }
            let _ = nc.flush().await;
        });
    });
    state.book.lock().await.set_trade_listener(listener);
    info!(
        "trade listener installed (has_listener={})",
        state.book.lock().await.trade_listener.is_some()
    );

    // ── Subscribe NATS marketdata.{symbol}.l2 ──
    let subject = format!("marketdata.{SYMBOL}.l2");
    let mut sub = match nats.subscribe(subject.clone()).await {
        Ok(s) => s,
        Err(e) => {
            warn!("nats subscribe to {subject} failed: {e}");
            return Err(e.into());
        }
    };
    info!("subscribed to {subject}");

    let state_for_sub = state.clone();
    tokio::spawn(async move {
        while let Some(msg) = sub.next().await {
            match serde_json::from_slice::<PriceTick>(&msg.payload) {
                Ok(tick) if tick.symbol == SYMBOL => {
                    if tick.mid > 0.0 {
                        tracing::debug!(
                            "tick {} mid={} bid={} ask={} mark={}",
                            tick.ts_ms, tick.mid, tick.best_bid, tick.best_ask, tick.mark,
                        );
                        reseed_book(&state_for_sub, tick.mid, tick.ts_ms).await;
                    }
                }
                Ok(other) => warn!("tick for unexpected symbol: {}", other.symbol),
                Err(e) => warn!("bad tick payload: {e}"),
            }
        }
        warn!("nats subscription ended");
    });

    // A.3: Subscribe NATS risk.changed.{symbol} — hot-reload risk limits + kill switch
    let risk_subject = format!("risk.changed.{SYMBOL}");
    let book_for_risk = state.book.clone();
    match nats.subscribe(risk_subject.clone()).await {
        Ok(mut risk_sub) => {
            info!("subscribed to {risk_subject}");
            tokio::spawn(async move {
                while let Some(msg) = risk_sub.next().await {
                    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&msg.payload) {
                        let max_open = v.get("max_open_orders").and_then(|x| x.as_i64()).unwrap_or(100) as u64;
                        let max_notional = v.get("max_notional").and_then(|x| x.as_f64()).unwrap_or(1_000_000.0);
                        let kill_switch = v.get("kill_switch_active").and_then(|x| x.as_bool()).unwrap_or(false);
                        let config = orderbook_rs::orderbook::risk::RiskConfig::new()
                            .with_max_open_orders_per_account(max_open)
                            .with_max_notional_per_account(max_notional as u128);
                        {
                            let mut book = book_for_risk.lock().await;
                            book.set_risk_config(config);
                            if kill_switch {
                                warn!("kill switch ACTIVATED for {SYMBOL}");
                                book.engage_kill_switch();
                            } else {
                                book.release_kill_switch();
                            }
                        }
                        info!("applied risk config for {SYMBOL}: max_open={max_open} max_notional={max_notional} kill_switch={kill_switch}");
                    }
                }
                warn!("risk subscription ended");
            });
        }
        Err(e) => warn!("nats subscribe to {risk_subject} failed: {e}"),
    }

    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/api/book/snapshot", get(snapshot))
        .route("/api/fills/recent", get(list_fills))
        .route("/api/orders", post(submit_order))
        .route("/api/orders/:id", delete(cancel_order))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8002);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("matching-btc-usd-perp HTTP listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}