use orderbook_rs::OrderBook;
use pricelevel::{Id, Side, TimeInForce};

fn main() {
    let mut book = OrderBook::<()>::with_tick_size("TEST", 1);

    println!("=== Step 1: Add 10 bid levels (best first descending) ===");
    for i in 0..10 {
        let price: u128 = (100 - i).into();
        let qty: u64 = 10;
        let _ = book.add_limit_order(Id::from_u64(i+1), price, qty, Side::Buy, TimeInForce::Gtc, None);
    }

    println!("=== Step 2: Add 10 ask levels ===");
    for i in 0..10 {
        let price: u128 = (200 + i).into();
        let qty: u64 = 10;
        let _ = book.add_limit_order(Id::from_u64(100+i+1), price, qty, Side::Sell, TimeInForce::Gtc, None);
    }

    let snap = book.create_snapshot(20);
    println!("  best_bid: {:?}", snap.best_bid());
    println!("  best_ask: {:?}", snap.best_ask());

    println!("\n=== Step 3: SELL at 99999 (way above best bid 100) ===");
    let result = book.add_limit_order(Id::from_u64(999), 99999, 5, Side::Sell, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (5=rest, 0=filled)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }
    let snap = book.create_snapshot(20);
    let in_asks = snap.asks.iter().any(|l| l.price() == 99999);
    println!("  SELL @ 99999 in asks? {}", in_asks);

    println!("\n=== Step 4a: BUY at 200 (EXACT best ask) — should fully match ===");
    let result = book.add_limit_order(Id::from_u64(1000), 200, 5, Side::Buy, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (0=filled, 5=rest)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 4b: BUY at 199 (below best ask 200) — should rest ===");
    let result = book.add_limit_order(Id::from_u64(1001), 199, 5, Side::Buy, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (5=rest, 0=filled)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 4c: BUY at 201 (above best ask 200) — should match ===");
    let result = book.add_limit_order(Id::from_u64(1002), 201, 5, Side::Buy, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (0=filled, 5=rest)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 5: BUY at 201 (just above best ask 200) — should match ===");
    let result = book.add_limit_order(Id::from_u64(1001), 201, 5, Side::Buy, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (0=filled, 5=rest)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 6: BUY at 50 (below best bid 100) — should rest ===");
    let result = book.add_limit_order(Id::from_u64(1002), 50, 5, Side::Buy, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (5=rest, 0=filled)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 7: SELL at 99 (below best bid 100) — should match ===");
    let result = book.add_limit_order(Id::from_u64(1003), 99, 5, Side::Sell, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (0=filled, 5=rest)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }

    println!("\n=== Step 8: SELL at 50 (way below best bid 100) — should rest ===");
    let result = book.add_limit_order(Id::from_u64(1004), 50, 5, Side::Sell, TimeInForce::Gtc, None);
    match result {
        Ok(order) => println!("  Ok, visible_quantity: {} (5=rest, 0=filled)", order.visible_quantity()),
        Err(e) => println!("  Err: {e}"),
    }
}
