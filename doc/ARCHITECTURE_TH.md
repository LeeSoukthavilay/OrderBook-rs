# OrderBook-rs — สถาปัตยกรรมระบบเทรด

คู่มือนี้อธิบายการทำงานของ `OrderBook-rs` ซึ่งเป็น **lock-free limit order book engine** ที่เขียนด้วย Rust ออกแบบมาสำหรับ low-latency trading systems โดยเน้น concurrent access และ throughput สูง

---

## 1. ภาพรวมระบบ (System Overview)

OrderBook engine นี้ทำหน้าที่เป็นแกนหลักของระบบเทรด จัดการ **Buy/Sell orders** ตามกลไก **Price-Time Priority** โดยใช้โครงสร้าง lock-free data structures

```mermaid
flowchart TB
    Client[Client / Trader] -->|Submit Order| OB[OrderBook T]
    Client -->|Cancel / Modify| OB
    Client -->|Query Snapshot| OB

    OB -->|Trade Event| TL[TradeListener]
    OB -->|Level Change| PLCL[PriceLevelChangedListener]
    OB -->|State Lifecycle| OST[OrderStateTracker]

    TL -->|NATS JetStream| External[External Consumers]
    PLCL -->|NATS JetStream| External

    OB -.->|Snapshot| Snap[OrderBookSnapshotPackage]
    Snap -.->|Restore| OB
```

---

## 2. โครงสร้างข้อมูลหลัก (Core Data Structure)

`OrderBook<T>` ใช้ 2 skiplist แยกฝั่ง (bid/ask) และเก็บ orders ใน price level แบบ lock-free

```mermaid
flowchart LR
    OB["OrderBook&lt;T&gt;"] --> Bids["SkipMap price -> PriceLevel"]
    OB --> Asks["SkipMap price -> PriceLevel"]
    OB --> OL["DashMap Id to Price,Side"]
    OB --> UO["DashMap user -> orders"]
    OB --> Cache["PriceLevelCache"]
    OB --> RS["RiskState"]
    OB --> KS["AtomicBool kill_switch"]
    OB --> CLK["Arc dyn Clock"]

    Bids --> BB["Best Bid"]
    Asks --> BA["Best Ask"]
    Cache -->|O(1) lookup| BB
    Cache -->|O(1) lookup| BA

    subgraph PriceLevel
        PL1["PriceLevel"] --> DM["DashMap Id to Order"]
        PL1 --> Q["SegQueue Id FIFO"]
    end
```

**Key Points:**
- `SkipMap` (crossbeam-skiplist) → O(log N) insert/lookup + ordered iteration
- `DashMap` ใน `PriceLevel` → O(1) concurrent read/write orders
- `SegQueue<Id>` → รักษา **FIFO order** สำหรับ matching
- `PriceLevelCache` → cache best bid/ask ลด recomputation

---

## 3. ขั้นตอนการรับ Order (Order Admission Flow)

เมื่อ order เข้ามา ระบบจะผ่าน gates ตามลำดับ: `kill_switch → risk → STP → fees → match`

```mermaid
flowchart TD
    Start([New Order Inbound]) --> KS{Kill Switch?}

    KS -->|Engaged| Reject1[Reject: KillSwitchActive]
    KS -->|Released| Validate{Validate}

    Validate -->|Tick / Lot / Size ไม่ผ่าน| Reject2[Reject: OrderBookError]
    Validate -->|ผ่าน| Risk{Risk Check}

    Risk -->|Max Open Orders| Reject3[Reject: RiskMaxOpenOrders]
    Risk -->|Max Notional| Reject4[Reject: RiskMaxNotional]
    Risk -->|Price Band| Reject5[Reject: RiskPriceBand]
    Risk -->|ผ่าน| STP{STP Check}

    STP -->|Same User| STPAction[CancelTaker / CancelMaker / CancelBoth]
    STPAction --> Match
    STP -->|No Conflict| Fees{Fee Configured?}

    Fees -->|Yes| CalcFee[คำนวณ Maker/Taker Fee]
    Fees -->|No| Match
    CalcFee --> Match[Matching Engine]

    Match --> Matched{Match ได้ไหม}
    Matched -->|Yes| Trade[Emit TradeEvent]
    Matched -->|Partial| Rest[Rest ส่วนที่เหลือ]
    Matched -->|No| Rest
    Trade --> Done([Order สมบูรณ์])
    Rest --> Done2([Rest ใน Book])
```

---

## 4. Matching Engine — Two Modes

ใน v0.8.0 เพิ่มโหมด **Quote-Notional** (Binance `quoteOrderQty`) เข้ามา — ใช้ `MatchMode` กับ `StopCondition` แบ่ง 2 paths

```mermaid
flowchart LR
    subgraph IncomingOrder
        O[Order]
    end

    O --> MM{MatchMode}

    MM -->|BaseQty| BQ[BaseQty: quantity, limit_price]
    MM -->|QuoteAmount| QA[QuoteAmount: amount u128]

    BQ --> SC1[StopCondition::BaseQty]
    QA --> SC2[StopCondition::QuoteAmount]

    SC1 --> Walk[Walk Price Levels]
    SC2 --> Walk

    Walk -->|price x qty| LQ[level_qty_cap + lot rounding]
    LQ -->|executed| SC3[StopCondition::consume]
    SC3 -->|is_done| End([Match Complete])
    SC3 -->|not done| Walk
```

**ความแตกต่าง:**
- `BaseQty`: ซื้อขายตามจำนวนหน่วย base asset (เช่น BTC)
- `QuoteAmount`: ซื้อขายตามมูลค่ารวม (เช่น $1,000 ของ BTC) — เดินหา price level จนกว่าจะครบ notional

---

## 5. Price Level & Order Queue (Lock-Free Hybrid)

`OrderQueue` ใช้ **DashMap + SegQueue** เพื่อแก้ปัญหา bottleneck เดิมที่ใช้ SegQueue อย่างเดียว (ต้อง drain ทั้ง queue เพื่อ remove order)

```mermaid
flowchart TB
    subgraph PL["PriceLevel price=10000"]
        DM[("DashMap: Id -> Order")]
        SQ[("SegQueue: Id FIFO")]
    end

    Insert[/Add Order/] --> DM
    Insert --> SQ

    SQ -->|peek next Id| Next{Id ถัดไป}
    Next -->|lookup| DM
    DM -->|Full Order Data| Match[Match FIFO]

    Cancel[/Cancel by Id/] -->|direct O(1)| DM
    Modify[/Modify/] -->|direct| DM

    style Insert fill:#90EE90
    style Cancel fill:#FFB6C1
    style Match fill:#87CEEB
```

**ทำไมต้อง hybrid?**
- `SegQueue` เดิม: drain ทั้ง queue → O(N) ในการ cancel
- ใหม่: `DashMap` random access O(1) + `SegQueue<Id>` เก็บแค่ลำดับ FIFO

---

## 6. Self-Trade Prevention (STP)

เมื่อ matching หากเจอ order ฝั่งตรงข้ามที่มี `user_id` เดียวกัน

```mermaid
flowchart TD
    Match[Matching Engine พบ order] --> Check{user_id เท่ากัน?}

    Check -->|No| Normal[จับคู่ตามปกติ]
    Check -->|Yes| Mode{STPMode}

    Mode -->|CancelTaker| CT[ยกเลิก Taker order]
    Mode -->|CancelMaker| CM[ยกเลิก Maker order ฝั่งตรงข้าม]
    Mode -->|CancelBoth| CB[ยกเลิกทั้ง 2 orders]
    Mode -->|None| Normal

    CT --> Next[หา level ถัดไป]
    CM --> Next
    CB --> Next
```

---

## 7. Order Types ที่รองรับ

| Order Type | คำอธิบาย |
|------------|----------|
| **Standard** | Limit order ปกติ |
| **Iceberg** | แสดง quantity บางส่วน เติมเมื่อ fill |
| **PostOnly** | วางเท่านั้น ห้าม match |
| **FOK** (Fill-or-Kill) | Fill ทั้งหมด หรือ reject |
| **IOC** (Immediate-or-Cancel) | Fill เท่าที่ได้ทันที ที่เหลือ cancel |
| **GTD** (Good-Till-Date) | มีอายุจนถึงเวลาที่กำหนด |
| **TrailingStop** | ตามราคา market ด้วย offset |
| **Pegged** | ผูกกับ reference price |
| **MarketToLimit** | Market order กลายเป็น limit |
| **Reserve** | มี replenishment logic กำหนดเอง |

---

## 8. Order State Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Open
    Open --> PartiallyFilled: partial match
    PartiallyFilled --> PartiallyFilled: partial match
    PartiallyFilled --> Filled: fully matched
    Open --> Filled: fully matched ทันที
    Open --> Cancelled: cancel
    PartiallyFilled --> Cancelled: cancel
    Open --> Rejected: validation/risk fail
    PartiallyFilled --> Rejected: STP/risk fail

    Filled --> [*]
    Cancelled --> [*]
    Rejected --> [*]
```

`OrderStateTracker` บันทึกทุก transition พร้อม timestamp → ใช้สำหรับ audit/compliance

---

## 9. Sequencer / Journal (Disaster Recovery)

ใช้ LMAX Disruptor-style total ordering — บันทึกทุก `SequencerCommand` ลง append-only journal

```mermaid
flowchart LR
    Cmd1[SequencerCommand: NewOrder] --> J[(Journal Append-Only)]
    Cmd2[SequencerCommand: CancelOrder] --> J
    Cmd3[SequencerCommand: MarketOrderByAmount] --> J

    J -->|CRC32 checksum| Seg1[Segment 1]
    J -->|mmap| Seg2[Segment 2]
    J -->|rotate| Seg3[Segment N]

    Seg1 --> RE[ReplayEngine]
    Seg2 --> RE
    Seg3 --> RE

    RE -->|Deterministic Replay| OB[Restore OrderBook State]
```

**ใช้กรณี:**
- Disaster recovery
- Audit & compliance
- Deterministic replay ในการทดสอบ

---

## 10. Analytics & Statistics

```mermaid
flowchart LR
    OB[OrderBook State] -->|Iterate| Stats[Statistics Module]

    Stats --> VWAP[VWAP - Volume Weighted Avg Price]
    Stats --> Spread[Spread Analysis]
    Stats --> MicroP[Micro Price]
    Stats --> Imb[Order Book Imbalance]
    Stats --> Impact[Market Impact Simulation]
    Stats --> Depth[Depth Statistics]
    Stats --> Dist[Depth Distribution]
    Stats --> Press[Buy/Sell Pressure]
    Stats --> Thin[Thin Book Detection]

    OB -->|EnrichedSnapshot| ES[Mid + Spread + VWAP + Imb]
    OB -->|Iterators| IT[levels_with_cumulative_depth, levels_until_depth, levels_in_range]
```

---

## 11. Multi-Book Management (BookManager)

```mermaid
flowchart TB
    BM[BookManager] --> B1[OrderBook BTC/USD]
    BM --> B2[OrderBook ETH/USD]
    BM --> B3[OrderBook SOL/USD]
    BM --> BN[OrderBook ...]

    B1 -->|Trade Events| TL[Centralized TradeListener]
    B2 --> TL
    B3 --> TL
    BN --> TL

    TL --> Router[Event Router]
    Router --> Downstream[Downstream Consumers]

    BM -.->|cancel_all_across_books| B1
    BM -.->|cancel_all_across_books| B2
    BM -.->|cancel_all_across_books| B3
```

---

## 12. Operational Features (Production)

| Feature | คำอธิบาย |
|---------|----------|
| **Kill Switch** | `engage_kill_switch()` หยุด flow ใหม่ทันที (cancel ยังได้) |
| **Pre-trade Risk** | max open orders, max notional, price band per account |
| **Fee Schedule** | maker/taker fee ต่อ orderbook |
| **Tick/Lot Size** | validation ราคาและจำนวนตาม market config |
| **Engine Seq** | monotonic seq ต่อ outbound event → gap detection |
| **Snapshot/Restore** | version 2 format, เก็บ config + risk state + kill switch |
| **Metrics (feature)** | Prometheus counters: `rejects_total`, `depth_levels_*`, `trades_total` |
| **Alloc Counters (feature)** | ติดตาม allocs สำหรับ regression test |
| **Wire Protocol (feature)** | binary zero-copy protocol สำหรับ low-latency |
| **NATS (feature)** | publish trade events + book changes |

---

## 13. Performance Architecture

```mermaid
flowchart LR
    subgraph HotPath[Hot Path Optimized]
        Submit[Submit Order] --> Gate1[Kill Switch Check]
        Gate1 --> Gate2[Risk Check]
        Gate2 --> Gate3[Validate]
        Gate3 --> Match[MATCH - SkipMap walk]
        Match --> Emit[Emit Event]
    end

    subgraph ColdPath[Cold Path Optional]
        Metric[Prometheus]
        NATS[NATS Publisher]
        Snap[Snapshot]
        Journal[Journal Write]
    end

    HotPath -.->|fire and forget| ColdPath
```

**ตัวเลขจาก HFT Simulation (Apple M4 Max):**
- ~200,000 ops/sec รวม add/match/cancel
- ~19M ops/sec ที่ 100% hot spot (cache-friendly)
- 50-100 price levels = sweet spot

---

## 14. สรุป Data Flow ตั้งแต่ Order ถึง Trade

```mermaid
sequenceDiagram
    participant C as Client
    participant OB as OrderBook
    participant PL as PriceLevel
    participant ME as MatchingEngine
    participant TL as TradeListener
    participant ST as StateTracker
    participant NATS as NATS Publisher

    C->>OB: add_limit_order(price, qty, side)
    OB->>OB: kill_switch + risk + validate
    OB->>PL: insert order to bids/asks
    OB->>ME: trigger match
    ME->>PL: peek FIFO (best opposite price)
    PL-->>ME: match result
    ME-->>OB: MatchResult
    OB->>TL: emit TradeEvent
    OB->>ST: record order transition
    OB-->>C: Result
    TL-)NATS: publish (async)
    ST-)NATS: publish (async)
```

---

## 15. ไฟล์สำคัญใน Repository

| Path | หน้าที่ |
|------|--------|
| `src/lib.rs` | Entry point + re-exports |
| `src/orderbook/book.rs` | `OrderBook<T>` struct หลัก |
| `src/orderbook/matching.rs` | Matching engine core |
| `src/orderbook/operations.rs` | Public API: add/cancel/modify |
| `src/orderbook/risk.rs` | Pre-trade risk layer |
| `src/orderbook/stp.rs` | Self-Trade Prevention |
| `src/orderbook/order_state.rs` | Lifecycle state machine |
| `src/orderbook/snapshot.rs` | Snapshot/Restore (v2) |
| `src/orderbook/sequencer/` | LMAX Disruptor-style journal |
| `src/orderbook/nats*.rs` | NATS JetStream publishers |
| `src/orderbook/manager.rs` | Multi-book orchestration |
| `src/orderbook/statistics.rs` | Aggregate analytics |
| `src/orderbook/market_impact.rs` | Slippage simulation |
| `src/orderbook/book_change_event.rs` | Price level events |
| `src/wire/` | Binary wire protocol (feature) |

---

## 16. Use Cases

- **Trading Systems**: core matching engine สำหรับ exchange/broker
- **Market Simulation**: backtest strategy ด้วย realistic market dynamics
- **Research**: ศึกษา market microstructure
- **Education**: reference implementation ของ modern exchange

---

## Features (Optional, Feature-gated)

```toml
[features]
default = []
special_orders = []        # PeggedOrder, TrailingStop
nats = [...]               # NATS JetStream publishers
bincode = [...]            # Bincode serializer
journal = [...]            # FileJournal + memory-mapped segments
alloc-counters = []        # CountingAllocator
metrics = [...]            # Prometheus counters/gauges
wire = [...]               # Zero-copy binary wire protocol
```

ดูเพิ่มเติมที่: [README.md](../README.md), [USER_GUIDE.md](USER_GUIDE.md), [wire-protocol.md](wire-protocol.md), และ examples ใน [examples/src/bin/](../examples/src/bin/)
