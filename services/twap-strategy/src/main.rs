//! twap-strategy — demo TWAP (time-weighted average price) strategy.
//!
//! Buys `TARGET_QTY` of `SYMBOL` over `INTERVAL_SECS` by placing one slice
//! every `TICK_SECS`. The strategy subscribes to NATS market data, registers
//! itself via the `strategy.register` subject, and submits orders directly
//! to the matching service via REST.

use axum::{
    Json, Router,
    extract::State as AxumState,
    routing::get,
};
use serde::Serialize;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::interval;
use tracing::{info, warn};

const SYMBOL: &str = "BTC-USDPERP";
const TARGET_QTY: f64 = 0.05;     // total target quantity
const SLICE_QTY: f64 = 0.005;    // per-tick slice
const TICK_SECS: u64 = 2;        // place slice every N seconds
const PRICE_OFFSET_BPS: f64 = 5.0; // buy at mid + 5bps (willing to chase)
const STRATEGY_ID: &str = "twap-btc-001";

#[derive(Serialize, Clone, Default)]
struct Status {
    strategy_id: &'static str,
    symbol: &'static str,
    target_qty: f64,
    filled_qty: f64,
    avg_fill_price: f64,
    slices_placed: u64,
    slices_filled: u64,
    last_mid: f64,
    last_action_ts_ms: u128,
    status: &'static str,
}

struct State {
    status: Mutex<Status>,
    client: reqwest::Client,
}

async fn healthz(AxumState(state): AxumState<Arc<State>>) -> Json<Status> {
    Json(state.status.lock().await.clone())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,twap_strategy=debug".into()),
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
    info!("twap-strategy connected to NATS at {nats_url}");

    let state = Arc::new(State {
        status: Mutex::new(Status {
            strategy_id: STRATEGY_ID,
            symbol: SYMBOL,
            target_qty: TARGET_QTY,
            status: "starting".into(),
            ..Default::default()
        }),
        client: reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()?,
    });

    // Register via NATS subject strategy.register
    let registration = serde_json::json!({
        "strategy_id": STRATEGY_ID,
        "kind": "twap",
        "symbol": SYMBOL,
        "target_qty": TARGET_QTY,
        "interval_secs": TICK_SECS,
    });
    let payload = serde_json::to_vec(&registration)?;
    if let Err(e) = nats.publish("strategy.register", payload.into()).await {
        warn!("register publish failed: {e}");
    }
    info!("strategy registered via NATS");

    // Subscribe to market data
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
    tokio::spawn(async move {
        use futures_util::StreamExt;
        while let Some(msg) = sub.next().await {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&msg.payload) {
                if let Some(mid) = v.get("mid").and_then(|x| x.as_f64()) {
                    let mut s = state_for_sub.status.lock().await;
                    s.last_mid = mid;
                }
            }
        }
    });

    // TWAP slice loop
    let state_for_loop = state.clone();
    let matching_url_for_loop = matching_url.clone();
    tokio::spawn(async move {
        let mut ticker = interval(Duration::from_secs(TICK_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let mut s = state_for_loop.status.lock().await;
            if s.filled_qty >= TARGET_QTY {
                if s.status != "complete" {
                    info!(
                        "TWAP complete: filled {}/{} @ avg {}",
                        s.filled_qty, s.target_qty, s.avg_fill_price
                    );
                    s.status = "complete";
                }
                continue;
            }
            if s.last_mid <= 0.0 {
                warn!("no mid price yet, skipping slice");
                continue;
            }
            let slice_qty = SLICE_QTY.min(TARGET_QTY - s.filled_qty);
            // Place a buy at mid + small premium (chase the market)
            let price = s.last_mid * (1.0 + PRICE_OFFSET_BPS / 10_000.0);
            s.slices_placed += 1;
            s.last_action_ts_ms = chrono::Utc::now().timestamp_millis() as u128;
            if s.status == "starting" {
                s.status = "active";
            }
            drop(s);
            // Submit order via REST
            let req = serde_json::json!({
                "side": "buy",
                "price": price,
                "quantity": slice_qty,
                "account": STRATEGY_ID,
            });
            let url = format!("{}/api/orders", matching_url_for_loop);
            match state_for_loop
                .client
                .post(&url)
                .json(&req)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    if let Ok(ack) = r.json::<serde_json::Value>().await {
                        let filled = ack
                            .get("filled_quantity")
                            .and_then(|x| x.as_f64())
                            .unwrap_or(0.0)
                            / 10_000.0; // convert units -> display qty
                        let price = ack
                            .get("average_fill_price")
                            .and_then(|x| x.as_f64())
                            .unwrap_or(0.0);
                        let mut s = state_for_loop.status.lock().await;
                        s.filled_qty += filled;
                        if filled > 0.0 && price > 0.0 {
                            s.slices_filled += 1;
                            s.avg_fill_price = if s.slices_filled == 1 {
                                price
                            } else {
                                (s.avg_fill_price * (s.slices_filled - 1) as f64 + price) / s.slices_filled as f64
                            };
                        }
                        info!(
                            "TWAP slice: filled={:.4} avg_price={} total_filled={:.4}/{}",
                            filled, price, s.filled_qty, s.target_qty
                        );
                    }
                }
                Ok(r) => warn!("order HTTP {}", r.status()),
                Err(e) => warn!("order post failed: {e}"),
            }
        }
    });

    let app = Router::new().route("/healthz", get(healthz)).with_state(state);
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8020);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("twap-strategy listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}