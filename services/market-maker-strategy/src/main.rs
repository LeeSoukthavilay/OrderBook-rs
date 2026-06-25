//! market-maker-strategy — demo market maker.
//!
//! Maintains a 2-sided quote around mid on `SYMBOL`. On every NATS tick:
//!  1. cancel previous quotes (track our order IDs)
//!  2. place new bid at mid - spread_bps
//!  3. place new ask at mid + spread_bps
//! Fills accumulate via the matching engine fills stream.

use axum::{
    Json, Router,
    extract::State as AxumState,
    routing::get,
};
use futures_util::StreamExt;
use serde::Serialize;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tracing::{info, warn};

const SYMBOL: &str = "BTC-USDPERP";
const QUOTE_SIZE: f64 = 0.01;     // size per side
const SPREAD_BPS: f64 = 8.0;      // half-spread in basis points
const STRATEGY_ID: &str = "mm-btc-001";

#[derive(Serialize, Clone, Default)]
struct Status {
    strategy_id: &'static str,
    symbol: &'static str,
    quote_size: f64,
    spread_bps: f64,
    mid: f64,
    our_bid_id: u64,
    our_ask_id: u64,
    net_filled_qty: f64,
    avg_buy_price: f64,
    avg_sell_price: f64,
    quote_count: u64,
    cancel_count: u64,
    fill_count: u64,
    last_action_ts_ms: u128,
}

struct State {
    status: Mutex<Status>,
    client: reqwest::Client,
}

async fn healthz(AxumState(state): AxumState<Arc<State>>) -> Json<Status> {
    Json(state.status.lock().await.clone())
}

async fn try_cancel(state: &State, matching_url: &str, order_id: u64) {
    if order_id == 0 {
        return;
    }
    let _ = state
        .client
        .delete(format!("{}/api/orders/{}", matching_url, order_id))
        .send()
        .await;
}

async fn place_quote(
    state: &State,
    matching_url: &str,
    side: &str,
    price: f64,
    qty: f64,
) -> u64 {
    let req = serde_json::json!({
        "side": side,
        "price": price,
        "quantity": qty,
        "account": STRATEGY_ID,
    });
    match state
        .client
        .post(format!("{}/api/orders", matching_url))
        .json(&req)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            if let Ok(ack) = r.json::<serde_json::Value>().await {
                return ack
                    .get("order_id")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0);
            }
            0
        }
        _ => 0,
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,market_maker=debug".into()),
        )
        .init();

    let nats_url = std::env::var("NATS_URL").unwrap_or_else(|_| "nats://localhost:4222".into());
    let matching_url = std::env::var("MATCHING_URL")
        .unwrap_or_else(|_| "http://localhost:8002".into());

    let nats = loop {
        match async_nats::connect(&nats_url).await {
            Ok(c) => break c,
            Err(e) => {
                warn!("NATS connect failed ({e}); retrying");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    };
    info!("market-maker connected to NATS at {nats_url}");

    let state = Arc::new(State {
        status: Mutex::new(Status {
            strategy_id: STRATEGY_ID,
            symbol: SYMBOL,
            quote_size: QUOTE_SIZE,
            spread_bps: SPREAD_BPS,
            ..Default::default()
        }),
        client: reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()?,
    });

    // Register
    let registration = serde_json::json!({
        "strategy_id": STRATEGY_ID,
        "kind": "market_maker",
        "symbol": SYMBOL,
        "quote_size": QUOTE_SIZE,
        "spread_bps": SPREAD_BPS,
    });
    if let Ok(payload) = serde_json::to_vec(&registration) {
        let _ = nats.publish("strategy.register", payload.into()).await;
        info!("strategy registered via NATS");
    }

    // Subscribe to fills
    let state_for_fills = state.clone();
    let nats_for_fills = nats.clone();
    let matching_for_fills = matching_url.clone();
    tokio::spawn(async move {
        let mut sub = match nats_for_fills
            .subscribe(format!("fills.{SYMBOL}"))
            .await
        {
            Ok(s) => s,
            Err(e) => {
                warn!("fills subscribe failed: {e}");
                return;
            }
        };
        while let Some(msg) = sub.next().await {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&msg.payload) {
                let taker = v.get("taker_order_id").and_then(|x| x.as_u64()).unwrap_or(0);
                let account = v
                    .get("taker_account")
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                // Only count fills where WE are the taker (i.e. our orders got hit)
                if account == STRATEGY_ID && taker > 0 {
                    let side = v.get("side").and_then(|x| x.as_str()).unwrap_or("");
                    let price = v.get("price").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    let qty = v.get("quantity").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    let mut s = state_for_fills.status.lock().await;
                    s.fill_count += 1;
                    if side == "buy" {
                        s.net_filled_qty += qty;
                        let total = s.avg_buy_price * (s.fill_count.saturating_sub(1)) as f64 + price;
                        s.avg_buy_price = total / s.fill_count as f64;
                    } else {
                        s.net_filled_qty -= qty;
                        let total = s.avg_sell_price * (s.fill_count.saturating_sub(1)) as f64 + price;
                        s.avg_sell_price = total / s.fill_count as f64;
                    }
                    info!(
                        "fill #{}: {} {} @ {} (net={})",
                        s.fill_count, side, qty, price, s.net_filled_qty
                    );
                }
            }
        }
    });

    // Subscribe to market data and requote
    let subject = format!("marketdata.{SYMBOL}.l2");
    let mut sub = match nats.subscribe(subject.clone()).await {
        Ok(s) => s,
        Err(e) => {
            warn!("nats subscribe {subject} failed: {e}");
            return Err(e.into());
        }
    };
    info!("subscribed to {subject}");

    let state_for_sub = state.clone();
    let matching_url_for_sub = matching_url.clone();
    tokio::spawn(async move {
        // Throttle: re-quote at most every 500ms
        let mut last_quote = std::time::Instant::now() - std::time::Duration::from_secs(10);
        while let Some(msg) = sub.next().await {
            if last_quote.elapsed() < Duration::from_millis(500) {
                continue;
            }
            let v: serde_json::Value = match serde_json::from_slice(&msg.payload) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let mid = match v.get("mid").and_then(|x| x.as_f64()) {
                Some(m) if m > 0.0 => m,
                _ => continue,
            };
            {
                let mut s = state_for_sub.status.lock().await;
                s.mid = mid;
            }
            last_quote = std::time::Instant::now();

            // 1) cancel previous quotes
            let (prev_bid, prev_ask) = {
                let mut s = state_for_sub.status.lock().await;
                let b = s.our_bid_id;
                let a = s.our_ask_id;
                s.our_bid_id = 0;
                s.our_ask_id = 0;
                s.cancel_count += 2;
                (b, a)
            };
            if prev_bid > 0 {
                try_cancel(&state_for_sub, &matching_url_for_sub, prev_bid).await;
            }
            if prev_ask > 0 {
                try_cancel(&state_for_sub, &matching_url_for_sub, prev_ask).await;
            }

            // 2) place new bid/ask
            let half_spread = mid * (SPREAD_BPS / 10_000.0) / 2.0;
            let bid_price = mid - half_spread;
            let ask_price = mid + half_spread;
            let bid_id = place_quote(&state_for_sub, &matching_url_for_sub, "buy", bid_price, QUOTE_SIZE).await;
            let ask_id = place_quote(&state_for_sub, &matching_url_for_sub, "sell", ask_price, QUOTE_SIZE).await;
            let mut s = state_for_sub.status.lock().await;
            s.our_bid_id = bid_id;
            s.our_ask_id = ask_id;
            s.quote_count += 1;
            s.last_action_ts_ms = chrono::Utc::now().timestamp_millis() as u128;
            info!(
                "MM requote #{}: mid={:.2} bid={:.2} (id={}) ask={:.2} (id={})",
                s.quote_count, mid, bid_price, bid_id, ask_price, ask_id
            );
        }
    });

    let app = Router::new().route("/healthz", get(healthz)).with_state(state);
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8021);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("market-maker-strategy listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}