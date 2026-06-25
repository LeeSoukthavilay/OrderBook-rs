//! hedger — Reads internal net position, sends mirror orders to mock-venue
//!
//! MVP 0: skeleton with /healthz only.
//! MVP 7+: read net position from trading-engine, mirror-hedge on mock-venue.

use axum::{Json, Router, routing::get};
use serde::Serialize;
use std::net::SocketAddr;
use tracing::info;

#[derive(Serialize)]
struct Health {
    status: &'static str,
    service: &'static str,
    version: &'static str,
}

async fn healthz() -> Json<Health> {
    Json(Health {
        status: "ok",
        service: "hedger",
        version: env!("CARGO_PKG_VERSION"),
    })
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,hedger=debug".into()),
        )
        .init();

    let app = Router::new().route("/healthz", get(healthz));

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8006);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));

    info!("hedger listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}