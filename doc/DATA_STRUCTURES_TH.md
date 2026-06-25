# OrderBook-rs — Data Structures ทั้งหมดใน Repository

เอกสารนี้รวบรวม **data structures หลัก** ทั้งหมดใน repo แบ่งเป็น 11 หมวด พร้อม mermaid diagrams อธิบายความสัมพันธ์

> **หมายเหตุ:** Types ที่อยู่ใน `pricelevel` crate (เช่น `Id`, `Price`, `Quantity`, `Side`, `TimeInForce`, `OrderType`, `PriceLevel`, `MatchResult`, `Hash32`, `UuidGenerator`, `TimestampMs`) ถือเป็น building blocks ที่ repo นี้ reuse — สรุปสั้นๆ ในหมวด [§2](#2-external-types-จาก-pricelevel)

---

## 1. ภาพรวม Data Structure Categories

```mermaid
mindmap
  root((OrderBook Data Structures))
    Core Engine
      OrderBook T
      PriceLevel
      PriceLevelCache
      MatchingPool
    Orders
      OrderType T variants
      Side
      TimeInForce
    Trading
      TradeResult
      TradeEvent
      TransactionInfo
      TradeInfo
    Risk Validation
      RiskConfig
      ReferencePriceSource
      STPMode
      FeeSchedule
    State Lifecycle
      OrderStatus
      CancelReason
      RejectReason
    Snapshot
      OrderBookSnapshot
      SnapshotPackage
      EnrichedSnapshot
      MetricFlags
    Sequencer
      SequencerCommand
      SequencerEvent
      SequencerResult
      JournalEntry
    NATS Events
      BookChangeBatch
      BookChangeEntry
      PriceLevelChangedEvent
    Wire Protocol
      MessageKind
      NewOrderWire
      CancelOrderWire
      CancelReplaceWire
      MassCancelWire
      ExecReport
      TradePrintWire
      BookUpdateWire
    Time
      Clock trait
      MonotonicClock
      StubClock
    Iterators
      LevelInfo
      iterator types
    Manager
      BookManagerStd
      BookManagerTokio
```

---

## 2. External Types จาก `pricelevel`

Types เหล่านี้ถูก `re-export` ใน `lib.rs` และใช้เป็น building blocks ทั่วทั้ง repo:

| Type | คำอธิบาย |
|------|----------|
| `Id` | Order identifier (UUID-based newtype) |
| `Hash32` | User identifier (32-byte hash) |
| `Price` | Tick-scaled price newtype (u128) |
| `Quantity` | Quantity newtype (u64) |
| `Side` | enum: `Buy`, `Sell` |
| `TimeInForce` | enum: `Gtc`, `Ioc`, `Fok`, `Day`, `Gtd`, `Market` |
| `OrderType<T>` | enum: `Standard`, `Iceberg`, `PostOnly`, ... (รายละเอียดด้านล่าง) |
| `OrderUpdate` | Cancel-replace payload |
| `MatchResult` | Matching engine output |
| `PriceLevel` | Single price level (internal) |
| `PriceLevelSnapshot` | Serializable snapshot ของ price level |
| `UuidGenerator` | Internal UUID minting |
| `TimestampMs` | Millisecond timestamp newtype |

---

## 3. Core Engine

### 3.1 `OrderBook<T>` — Main Struct

**ที่อยู่:** [src/orderbook/book.rs](../../src/orderbook/book.rs)

```mermaid
classDiagram
    class OrderBook~T~ {
        +String symbol
        +SkipMap~u128, Arc~PriceLevel~~ bids
        +SkipMap~u128, Arc~PriceLevel~~ asks
        +DashMap~Id, (u128, Side)~ order_locations
        +DashMap~Hash32, Vec~Id~~ user_orders
        +UuidGenerator transaction_id_generator
        +AtomicU64 next_order_id
        +AtomicU64 engine_seq
        +AtomicBool kill_switch
        +RiskState risk_state
        +AtomicCell~u128~ last_trade_price
        +AtomicBool has_traded
        +AtomicU64 market_close_timestamp
        +AtomicBool has_market_close
        +PriceLevelCache cache
        +Option~TradeListener~ trade_listener
        +Option~PriceLevelChangedListener~ price_level_changed_listener
        +Option~OrderStateTracker~ order_state_tracker
        +Arc~dyn Clock~ clock
        +Option~u128~ tick_size
        +Option~u64~ lot_size
        +Option~u64~ min_order_size
        +Option~u64~ max_order_size
        +STPMode stp_mode
        +Option~FeeSchedule~ fee_schedule
    }
```

**หน้าที่:**
- เก็บ state ทั้งหมดของ order book 1 symbol
- 2 skiplist แยก bid/ask
- 4 index map (order locations, user orders)
- Snapshot/restore, kill switch, risk state
- Listeners, validation config, fee schedule

**Key Invariants:**
- `bids` และ `asks` เป็น `SkipMap` (ordered concurrent map)
- `engine_seq` monotonic — ใช้ gap detection
- `kill_switch` atomic — checked at top of submit

### 3.2 `PriceLevel` (จาก `pricelevel`)

**หน้าที่:** Single price level เก็บ orders ทั้งหมดที่ราคาเดียวกัน

```mermaid
flowchart LR
    subgraph PriceLevel
        DM["DashMap Id to Order<br/>O(1) random access"]
        SQ["SegQueue Id<br/>FIFO order"]
    end

    DM -->|id lookup| O[Order]
    SQ -->|peek next id| DM

    Insert[Insert] --> DM
    Insert --> SQ
    Cancel[Cancel by id] -->|O(1) direct| DM
```

**Hybrid Design:**
- `DashMap<Id, Order>` — O(1) random access สำหรับ cancel/modify
- `SegQueue<Id>` — เก็บลำดับ FIFO สำหรับ matching
- รวมกัน: matching ใช้ SegQueue peek, cancel ใช้ DashMap direct

### 3.3 `PriceLevelCache` (private)

**ที่อยู่:** [src/orderbook/cache.rs](../../src/orderbook/cache.rs)

```mermaid
classDiagram
    class PriceLevelCache {
        -AtomicCell~u128~ best_bid_price
        -AtomicCell~u128~ best_ask_price
        -AtomicBool cache_valid
        +invalidate()
        +get_cached_best_bid() Option~u128~
        +get_cached_best_ask() Option~u128~
        +update_best_prices(bid, ask)
    }
```

**หน้าที่:** Cache best bid/ask เพื่อหลีกเลี่ยง walk skiplist ทุกครั้ง

### 3.4 `MatchingPool` (private)

**ที่อยู่:** [src/orderbook/pool.rs](../../src/orderbook/pool.rs)

```mermaid
classDiagram
    class MatchingPool {
        -RefCell~Vec~Vec~Id~~~~ filled_orders_pool
        -RefCell~Vec~Vec~u128~~~ price_vec_pool
        +get_filled_orders_vec() Vec~Id~
        +return_filled_orders_vec(Vec~Id~)
        +get_price_vec() Vec~u128~
        +return_price_vec(Vec~u128~)
    }
```

**หน้าที่:** Memory pool reuse `Vec` เพื่อลด allocation ใน matching hot path

---

## 4. Order Types

### 4.1 `OrderType<T>` Variants (จาก `pricelevel`)

```mermaid
classDiagram
    class OrderType~T~ {
        <<enum>>
    }
    OrderType~T~ --> Standard
    OrderType~T~ --> IcebergOrder
    OrderType~T~ --> PostOnly
    OrderType~T~ --> TrailingStop
    OrderType~T~ --> PeggedOrder
    OrderType~T~ --> MarketToLimit
    OrderType~T~ --> ReserveOrder

    class Standard {
        +Id id
        +Price price
        +Quantity quantity
        +Side side
        +Hash32 user_id
        +TimestampMs timestamp
        +TimeInForce time_in_force
        +T extra_fields
    }
    class IcebergOrder {
        +Id id
        +Price price
        +Quantity visible_quantity
        +Quantity hidden_quantity
        +Side side
        +Hash32 user_id
        +TimestampMs timestamp
    }
    class PostOnly {
        +Id id
        +Price price
        +Quantity quantity
        +Side side
    }
    class TrailingStop {
        +Id id
        +Price trail_amount
        +Side side
    }
    class PeggedOrder {
        +Id id
        +Price offset
        +Side side
    }
    class MarketToLimit {
        +Id id
        +Quantity quantity
        +Side side
    }
    class ReserveOrder {
        +Id id
        +Price price
        +Quantity visible
        +Quantity hidden
        +Side side
    }
```

| Variant | คำอธิบาย |
|---------|----------|
| `Standard` | Limit order ปกติ พร้อม extra fields T |
| `IcebergOrder` | แสดง visible qty บางส่วน เติมเมื่อ fill |
| `PostOnly` | วางเท่านั้น ห้าม match (reject ถ้า would cross) |
| `TrailingStop` | ตามราคา market ด้วย offset |
| `PeggedOrder` | ผูกกับ reference price |
| `MarketToLimit` | Market order กลายเป็น limit หลัง fill |
| `ReserveOrder` | มี replenishment logic กำหนดเอง |

### 4.2 `Side` & `TimeInForce`

```mermaid
classDiagram
    class Side {
        <<enum>>
        Buy
        Sell
    }
    class TimeInForce {
        <<enum>>
        Gtc
        Ioc
        Fok
        Day
        Gtd
    }
```

---

## 5. Trading & Events

### 5.1 `TradeResult`

**ที่อยู่:** [src/orderbook/trade.rs](../../src/orderbook/trade.rs)

```mermaid
classDiagram
    class TradeResult {
        +String symbol
        +MatchResult match_result
        +i128 total_maker_fees
        +i128 total_taker_fees
        +u64 engine_seq
        +u128 quote_notional
        +new(symbol, match_result)
        +with_fees(symbol, mr, schedule)
        +total_fees() i128
    }

    class MatchResult {
        +Id order_id
        +Vec~Trade~ trades
        +executed_quantity() Option~u64~
        +remaining_quantity() u64
        +add_trade(Trade)
    }

    class Trade {
        +Id taker_order_id
        +Id maker_order_id
        +Id transaction_id
        +Price price
        +Quantity quantity
        +Side side
    }

    TradeResult --> MatchResult
    MatchResult --> Trade
```

**หน้าที่:** Output หลักของ matching — ส่งให้ TradeListener

**Key Fields:**
- `match_result.trades` — array ของ individual fills
- `total_maker_fees` / `total_taker_fees` — คำนวณจาก `FeeSchedule`
- `engine_seq` — monotonic seq สำหรับ gap detection
- `quote_notional` — `Σ price × quantity` across all trades

### 5.2 `TradeEvent`, `TradeInfo`, `TransactionInfo`

```mermaid
classDiagram
    class TradeEvent {
        +String symbol
        +TradeResult trade_result
        +u64 timestamp
        +u64 engine_seq
    }
    class TradeInfo {
        +String symbol
        +String order_id
        +u64 executed_quantity
        +u64 remaining_quantity
        +bool is_complete
        +usize transaction_count
        +Vec~TransactionInfo~ transactions
    }
    class TransactionInfo {
        +u128 price
        +u64 quantity
        +String transaction_id
        +String maker_order_id
        +String taker_order_id
        +i128 maker_fee
        +i128 taker_fee
    }

    TradeEvent --> TradeResult
    TradeInfo --> TransactionInfo
```

| Type | หน้าที่ |
|------|--------|
| `TradeEvent` | Envelope ใส่ timestamp + symbol (สำหรับ NATS/multiplexing) |
| `TradeInfo` | Human-readable display info |
| `TransactionInfo` | Detail ของ 1 fill (price, qty, fees, maker/taker IDs) |

### 5.3 `TradeListener`

```rust
pub type TradeListener = Arc<dyn Fn(&TradeResult) + Send + Sync>;
```

**หน้าที่:** Type alias สำหรับ callback เมื่อเกิด trade

---

## 6. Risk & Validation

### 6.1 `RiskConfig` & `ReferencePriceSource`

**ที่อยู่:** [src/orderbook/risk.rs](../../src/orderbook/risk.rs)

```mermaid
classDiagram
    class RiskConfig {
        +Option~u64~ max_open_orders_per_account
        +Option~u128~ max_notional_per_account
        +Option~u32~ price_band_bps
        +Option~ReferencePriceSource~ reference_price
        +new()
        +with_max_open_orders_per_account(u64)
        +with_max_notional_per_account(u128)
        +with_price_band_bps(u32)
        +with_reference_price(source)
    }

    class ReferencePriceSource {
        <<enum>>
        LastTrade
        Mid
        FixedPrice(u128)
    }

    class RiskState {
        -Option~RiskConfig~ config
        -DashMap~Hash32, RiskCounters~ account_counters
        -DashMap~Id, RiskEntry~ order_entries
        +check_admission(...)
        +check_market_admission(...)
    }

    RiskConfig --> ReferencePriceSource
    RiskState --> RiskConfig
```

**หน้าที่:**
- `RiskConfig` — operator-defined limits (builder pattern)
- `ReferencePriceSource` — เลือก reference price สำหรับ price band check
- `RiskState` — runtime state, per-account counters

**Check ordering:** `kill_switch → risk → STP → fees → match`

### 6.2 `STPMode`

**ที่อยู่:** [src/orderbook/stp.rs](../../src/orderbook/stp.rs)

```mermaid
classDiagram
    class STPMode {
        <<enum>>
        #[repr(u8)]
        None = 0
        CancelTaker = 1
        CancelMaker = 2
        CancelBoth = 3
    }
```

| Mode | พฤติกรรมเมื่อเจอ self-trade |
|------|----------------------------|
| `None` | ปล่อยผ่าน (default, zero overhead) |
| `CancelTaker` | ยกเลิก incoming (taker) order |
| `CancelMaker` | ยกเลิก resting (maker) order, เดิน matching ต่อ |
| `CancelBoth` | ยกเลิกทั้งคู่, matching หยุด |

### 6.3 `FeeSchedule`

**ที่อยู่:** [src/orderbook/fees.rs](../../src/orderbook/fees.rs)

```mermaid
classDiagram
    class FeeSchedule {
        +i32 maker_fee_bps
        +i32 taker_fee_bps
        +new(maker_bps, taker_bps)
        +with_maker_rebate(maker, taker)
        +zero_fee()
        +is_zero_fee() bool
        +calculate_fee(notional, is_maker) i128
    }
```

**หน้าที่:** คำนวณ maker/taker fee เป็น basis points (1 bps = 0.01%)
- `maker_fee_bps` ติดลบได้ (rebate)
- `taker_fee_bps` ต้องไม่ติดลบ

---

## 7. State & Lifecycle

### 7.1 `OrderStatus` & `CancelReason`

**ที่อยู่:** [src/orderbook/order_state.rs](../../src/orderbook/order_state.rs)

```mermaid
classDiagram
    class OrderStatus {
        <<enum>>
        Open
        PartiallyFilled
        Filled
        Cancelled { CancelReason }
        Rejected { RejectReason }
        Expired
    }
    class CancelReason {
        <<enum>>
        UserRequested
        SelfTradePrevention
        TimeInForceExpired
        MassCancelAll
        MassCancelBySide
        MassCancelByUser
        MassCancelByPriceRange
        InsufficientLiquidity
    }

    OrderStatus --> CancelReason
    OrderStatus --> RejectReason

    class OrderStateTracker {
        -DashMap~Id, Vec~timestamp, status~~~~ history
        -Arc~Mutex~VecDeque~OrderStatusEntry~~~ pending
        +record_transition(id, status)
        +get_history(id) Vec~u64, OrderStatus~
        +active_order_count() u64
        +terminal_order_count() u64
        +purge_terminal_states()
    }

    OrderStateTracker --> OrderStatus
```

**State Machine:**
```mermaid
stateDiagram-v2
    [*] --> Open
    Open --> PartiallyFilled: partial match
    PartiallyFilled --> PartiallyFilled
    PartiallyFilled --> Filled
    Open --> Filled: full match ทันที
    Open --> Cancelled: cancel
    PartiallyFilled --> Cancelled: cancel
    Open --> Rejected: validation/risk fail
    PartiallyFilled --> Rejected
    Open --> Expired: GTD/Day expired

    Filled --> [*]
    Cancelled --> [*]
    Rejected --> [*]
    Expired --> [*]
```

### 7.2 `RejectReason` (Closed Taxonomy)

**ที่อยู่:** [src/orderbook/reject_reason.rs](../../src/orderbook/reject_reason.rs)

```mermaid
classDiagram
    class RejectReason {
        <<enum, repr(u16), non_exhaustive>>
        KillSwitchActive = 1
        RiskMaxOpenOrders = 2
        RiskMaxNotional = 3
        RiskPriceBand = 4
        PostOnlyWouldCross = 5
        SelfTradePrevention = 6
        InvalidPrice = 7
        InvalidQuantity = 8
        InvalidPriceLevel = 9
        OrderSizeOutOfRange = 10
        MissingUserId = 11
        DuplicateOrderId = 12
        InsufficientLiquidity = 13
        Other(u16)
    }
```

**หน้าที่:** Wire-side stable reject code (1..13) + `Other(u16)` สำหรับ caller extension (≥1000)
- `#[non_exhaustive]` — เพิ่ม variant ใหม่ได้โดยไม่ break downstream
- `From<&OrderBookError> for RejectReason` — convenience impl

### 7.3 `OrderStateTracker`

**หน้าที่:** บันทึกทุก transition พร้อม timestamp
- ใช้สำหรับ audit, compliance, debugging
- Optional — ไม่มี = zero overhead
- เก็บ history เป็น `Vec<(u64 millis, OrderStatus)>`

---

## 8. Snapshot & Persistence

### 8.1 `OrderBookSnapshot`

**ที่อยู่:** [src/orderbook/snapshot.rs](../../src/orderbook/snapshot.rs)

```mermaid
classDiagram
    class OrderBookSnapshot {
        +String symbol
        +u64 timestamp
        +Vec~PriceLevelSnapshot~ bids
        +Vec~PriceLevelSnapshot~ asks
        +refresh_aggregates()
        +best_bid() Option~(u128, u64)~
        +best_ask() Option~(u128, u64)~
        +mid_price() Option~f64~
        +spread() Option~u128~
    }

    class PriceLevelSnapshot {
        +u128 price
        +u64 total_quantity
        +u64 order_count
        +OrderSide side
    }
```

**หน้าที่:** Plain snapshot ของ bids/asks พร้อม derived metrics

### 8.2 `OrderBookSnapshotPackage` (v2)

```mermaid
classDiagram
    class OrderBookSnapshotPackage {
        +u32 version
        +u64 timestamp
        +String symbol
        +Vec~PriceLevelSnapshot~ bids
        +Vec~PriceLevelSnapshot~ asks
        +Option~FeeSchedule~ fee_schedule
        +STPMode stp_mode
        +Option~u128~ tick_size
        +Option~u64~ lot_size
        +Option~u64~ min_order_size
        +Option~u64~ max_order_size
        +Option~RiskConfig~ risk_config
        +bool kill_switch_engaged
        +u64 engine_seq
        +OrderBookSnapshot orders_snapshot
        +u32 checksum
        +validate() Result
    }

    OrderBookSnapshotPackage --> OrderBookSnapshot
    OrderBookSnapshotPackage --> FeeSchedule
    OrderBookSnapshotPackage --> STPMode
    OrderBookSnapshotPackage --> RiskConfig
```

**หน้าที่:** Full snapshot + config + operational state — restore-from-snapshot ใช้อันนี้
- `version: 2` (v1 ถูก reject)
- `checksum` ป้องกัน corruption
- `engine_seq` resume monotonicity หลัง restore

### 8.3 `EnrichedSnapshot` & `MetricFlags`

```mermaid
classDiagram
    class EnrichedSnapshot {
        +OrderBookSnapshot base
        +Option~f64~ mid_price
        +Option~f64~ spread_bps
        +Option~u64~ bid_depth
        +Option~u64~ ask_depth
        +Option~f64~ vwap_top_n
        +Option~f64~ imbalance
        +u64 generation_time_ns
    }

    class MetricFlags {
        <<bitflags>>
        MidPrice
        SpreadBps
        BidDepth
        AskDepth
        VwapTopN
        Imbalance
        All
    }
```

**หน้าที่:** Pre-calculated metrics ใน snapshot (single-pass) — ลด recomputation

---

## 9. Sequencer & Journal

### 9.1 `SequencerCommand<T>`

**ที่อยู่:** [src/orderbook/sequencer/types.rs](../../src/orderbook/sequencer/types.rs)

```mermaid
classDiagram
    class SequencerCommand~T~ {
        <<enum>>
        AddOrder(OrderType~T~)
        CancelOrder(Id)
        UpdateOrder(OrderUpdate)
        MarketOrder { id, quantity, side }
        MarketOrderByAmount { id, amount, side }
        CancelAll
        CancelBySide { side }
        CancelByUser { user_id }
        CancelByPriceRange { side, min_price, max_price }
    }
```

**หน้าที่:** Commands ที่ส่งเข้า Sequencer (LMAX Disruptor-style total ordering)

### 9.2 `SequencerResult` & `SequencerEvent<T>`

```mermaid
classDiagram
    class SequencerResult {
        <<enum>>
        OrderAdded { order_id }
        OrderCancelled { order_id }
        OrderUpdated { order_id }
        TradeExecuted { trade_result }
        MassCancelled { result }
        Rejected { reason }
    }

    class SequencerEvent~T~ {
        +u64 sequence_num
        +u64 timestamp_ns
        +SequencerCommand~T~ command
        +SequencerResult result
    }

    SequencerEvent~T~ --> SequencerCommand~T~
    SequencerEvent~T~ --> SequencerResult
    SequencerResult --> TradeResult
```

**หน้าที่:**
- `SequencerResult` — outcome ของแต่ละ command
- `SequencerEvent` — event envelope (sequence_num + timestamp + command + result) — เขียน journal ได้

### 9.3 `JournalEntry<T>` & `Journal` Trait

**ที่อยู่:** [src/orderbook/sequencer/journal.rs](../../src/orderbook/sequencer/journal.rs)

```mermaid
classDiagram
    class JournalEntry~T~ {
        +SequencerEvent~T~ event
        +u32 stored_crc
    }

    class Journal~T~ {
        <<trait>>
        +append(event) Result
        +read_from(seq) JournalReadIter
    }

    class InMemoryJournal {
        -Vec~SequencerEvent~ events
    }

    class FileJournal {
        -mmap segments
        -CRC32 checksums
        -segment rotation
    }

    JournalEntry~T~ --> SequencerEvent
    Journal~T~ <|.. InMemoryJournal
    Journal~T~ <|.. FileJournal
```

**On-disk Layout:**
```
+--------+--------+-----------------+--------+
| len    | seqnum | timestamp_ns    | CRC32  |
| u32 LE | u64 LE | u64 LE          | u32 LE |
| 4 B    | 8 B    | 8 B             | 4 B    |
+--------+--------+-----------------+--------+
| payload (SequencerEvent JSON)                    |
+--------------------------------------------------+
```

**Constants:**
- `ENTRY_HEADER_SIZE = 20` (len + seqnum + ts)
- `ENTRY_CRC_SIZE = 4`
- `ENTRY_OVERHEAD = 24` (header + crc)

### 9.4 `ReplayEngine`

```mermaid
classDiagram
    class ReplayEngine {
        -journal: Arc~dyn Journal~
        +replay_from(seq_num) Result
        +replay_from_with_clock(seq_num, clock) Result
        +replay_verify(snapshot) Result~bool~
    }
    class ReplayError {
        <<enum>>
        JournalError
        SnapshotMismatch
        InconsistentState
    }
```

**หน้าที่:** Deterministic replay — disaster recovery, audit, testing

---

## 10. NATS Events

### 10.1 `PriceLevelChangedEvent` & Listener

**ที่อยู่:** [src/orderbook/book_change_event.rs](../../src/orderbook/book_change_event.rs)

```mermaid
classDiagram
    class PriceLevelChangedEvent {
        +Side side
        +u128 price
        +u64 quantity
        +u64 engine_seq
    }

    class PriceLevelChangedListener {
        <<type alias>>
        Arc~dyn Fn(PriceLevelChangedEvent) + Send + Sync~
    }
```

**หน้าที่:** Emit เมื่อ price level เปลี่ยน (add/cancel/match)

### 10.2 `BookChangeBatch` & `BookChangeEntry` (NATS)

**ที่อยู่:** [src/orderbook/nats_book_change.rs](../../src/orderbook/nats_book_change.rs)

```mermaid
classDiagram
    class BookChangeBatch {
        +String symbol
        +u64 sequence
        +u64 timestamp_ms
        +Vec~BookChangeEntry~ entries
    }
    class BookChangeEntry {
        +Side side
        +u128 price
        +u64 quantity
        +u64 engine_seq
    }

    BookChangeBatch --> BookChangeEntry
```

**หน้าที่:** Batched book changes (default 100 events/batch, 1ms window)
- Publish ไป subjects: `{prefix}.{symbol}.changes` / `.bid` / `.ask`

### 10.3 NATS Publisher Configs

```mermaid
classDiagram
    class NatsTradePublisher {
        -jetstream: Context
        -subject_prefix: String
        -runtime: Handle
        -AtomicU64 publish_count
        -AtomicU64 error_count
        -AtomicU64 sequence
        +new(jetstream, prefix, handle)
        +into_listener() (Handle, TradeListener)
    }

    class NatsBookChangePublisher {
        -jetstream: Context
        -subject_prefix: String
        -runtime: Handle
        -mpsc channel (cap 10K)
        -batch_window: 1ms
        -max_batch_size: 100
        +new(jetstream, prefix, handle)
        +into_listener() Handle
    }
```

---

## 11. Wire Protocol (Feature: `wire`)

### 11.1 `MessageKind` Discriminant

**ที่อยู่:** [src/wire/mod.rs](../../src/wire/mod.rs)

```mermaid
classDiagram
    class MessageKind {
        <<enum, repr(u8)>>
        NewOrder = 0x01
        CancelOrder = 0x02
        CancelReplace = 0x03
        MassCancel = 0x04
        ExecReport = 0x81
        TradePrint = 0x82
        BookUpdate = 0x83
        +from_u8(byte) Result
        +as_u8() u8
        +is_inbound() bool
        +is_outbound() bool
    }
```

**Direction:**
- `0x01..=0x7F` — inbound (gateway → engine)
- `0x80..=0xFF` — outbound (engine → gateway)

### 11.2 Inbound Wire Structs (Packed, Zero-Copy)

```mermaid
classDiagram
    class NewOrderWire {
        <<repr(C, packed), 48 B>>
        +u64 client_ts
        +u64 order_id
        +u64 account_id
        +i64 price
        +u64 qty
        +u8 side
        +u8 time_in_force
        +u8 order_type
        +u8x5 _pad
    }
    class CancelOrderWire {
        <<repr(C, packed), 24 B>>
        +u64 client_ts
        +u64 order_id
        +u64 account_id
    }
    class CancelReplaceWire {
        <<repr(C, packed), 40 B>>
        +u64 client_ts
        +u64 order_id
        +u64 account_id
        +i64 new_price
        +u64 new_qty
    }
    class MassCancelWire {
        <<repr(C, packed), 24 B>>
        +u64 client_ts
        +u8 scope
        +u8x7 _pad
        +u64 filter
    }
```

### 11.3 Outbound Wire Structs

```mermaid
classDiagram
    class ExecReport {
        +u8 status
        +u8 _pad
        +u64 order_id
        +u64 filled_qty
        +u64 remaining_qty
        +u64 engine_seq
        +encode(&self, &mut Vec~u8~)
    }
    class TradePrintWire {
        +u64 taker_order_id
        +u64 maker_order_id
        +u64 transaction_id
        +i64 price
        +u64 quantity
        +u64 engine_seq
    }
    class BookUpdateWire {
        +u8 side
        +u8 _pad
        +u64 order_id
        +i64 price
        +u64 quantity
        +u64 engine_seq
    }
```

### 11.4 Framing

```
+--------+--------+----------+
| len    | kind   | payload  |
| u32 LE | u8     | len-1 B  |
| 4 B    | 1 B    | variable |
+--------+--------+----------+
```
- `len` ครอบคลุม `kind + payload` (ไม่รวม prefix)
- Little-endian ทั้งหมด
- ไม่มี separator — frames ต่อกันยาว

---

## 12. Time / Clock

### 12.1 `Clock` Trait

**ที่อยู่:** [src/orderbook/clock.rs](../../src/orderbook/clock.rs)

```mermaid
classDiagram
    class Clock {
        <<trait>>
        +now_millis() TimestampMs
    }
    class MonotonicClock {
        +now_millis() TimestampMs
        default
    }
    class StubClock {
        -AtomicU64 counter
        -u64 start
        -u64 step
        +new(start, step)
        +advance(n)
    }

    Clock <|.. MonotonicClock
    Clock <|.. StubClock
```

**หน้าที่:** Pluggable timestamp source
- `MonotonicClock` — production (wall-clock)
- `StubClock` — deterministic (counter-based) สำหรับ replay/test
- Stored as `Arc<dyn Clock>` ใน OrderBook

---

## 13. Iterators

### 13.1 `LevelInfo` & Iterator Types

**ที่อยู่:** [src/orderbook/iterators.rs](../../src/orderbook/iterators.rs)

```mermaid
classDiagram
    class LevelInfo {
        +u128 price
        +u64 visible_quantity
        +usize order_count
        +Side side
    }
    class LevelsWithCumulativeDepth {
        <<iterator>>
        +next() Option~(LevelInfo, u64)~
    }
    class LevelsUntilDepth {
        <<iterator>>
        -target_depth
        +next() Option~LevelInfo~
    }
    class LevelsInRange {
        <<iterator>>
        -min_price
        -max_price
        +next() Option~LevelInfo~
    }
```

**หน้าที่:** Lazy, composable iterators — zero allocation
- `levels_with_cumulative_depth()` — running totals
- `levels_until_depth(target)` — stop เมื่อถึง depth
- `levels_in_range(min, max)` — filter by price
- `find_level(predicate)` — first match

---

## 14. Multi-Book Manager

### 14.1 `BookManager` Trait & Implementations

**ที่อยู่:** [src/orderbook/manager.rs](../../src/orderbook/manager.rs)

```mermaid
classDiagram
    class BookManager~T~ {
        <<trait>>
        +add_book(symbol)
        +get_book(symbol) Option~OrderBook~T~~~
        +get_book_mut(symbol) Option~mut~
        +symbols() Vec~String~
        +remove_book(symbol) Option~OrderBook~T~~~
        +has_book(symbol) bool
        +book_count() usize
    }
    class BookManagerStd~T~ {
        -HashMap~String, OrderBook~T~~ books
        -mpsc::Sender trade_sender
        -Option~Receiver~ trade_receiver
        +new()
        +start_trade_processor() JoinHandle
    }
    class BookManagerTokio~T~ {
        -HashMap~String, OrderBook~T~~ books
        -tokio::mpsc::Sender trade_sender
        -Option~Receiver~ trade_receiver
        +new()
        +start_trade_processor() JoinHandle
    }

    BookManager~T~ <|.. BookManagerStd~T~
    BookManager~T~ <|.. BookManagerTokio~T~
```

**หน้าที่:** Multi-symbol orchestration ใน 1 process
- `BookManagerStd` — synchronous (`std::mpsc`)
- `BookManagerTokio` — async (`tokio::mpsc`)
- Centralized trade event routing
- Cross-book mass cancel: `cancel_all_across_books`, etc.

---

## 15. Mass Cancel

### 15.1 `MassCancelResult`

**ที่อยู่:** [src/orderbook/mass_cancel.rs](../../src/orderbook/mass_cancel.rs)

```mermaid
classDiagram
    class MassCancelResult {
        +u64 cancelled_count
        +Vec~Id~ cancelled_order_ids
        +String scope_description
    }
```

**Scopes:**
- `cancel_all_orders()` → all sides, all users
- `cancel_orders_by_side(side)`
- `cancel_orders_by_user(user_id)`
- `cancel_orders_by_price_range(side, min, max)`

---

## 16. Implied Volatility (Options Pricing)

**ที่อยู่:** [src/orderbook/implied_volatility/mod.rs](../../src/orderbook/implied_volatility/mod.rs)

```mermaid
classDiagram
    class IVConfig {
        +u32 max_iterations
        +f64 tolerance
        +PriceSource price_source
    }
    class IVParams {
        +f64 spot
        +f64 strike
        +f64 rate
        +f64 time_to_expiry
        +OptionType option_type
    }
    class IVResult {
        +f64 implied_volatility
        +IVQuality quality
        +u32 iterations
    }
    class OptionType {
        <<enum>>
        Call
        Put
    }
    class PriceSource {
        <<enum>>
        Mid
        Bid
        Ask
    }

    IVConfig --> PriceSource
    IVResult --> IVQuality
    IVParams --> OptionType
```

**หน้าที่:** คำนวณ implied volatility จาก order book prices (Black-Scholes)

---

## 17. Statistics & Analytics

### 17.1 `DepthStats` & `DistributionBin`

**ที่อยู่:** [src/orderbook/statistics.rs](../../src/orderbook/statistics.rs)

```mermaid
classDiagram
    class DepthStats {
        +u64 total_bid_volume
        +u64 total_ask_volume
        +f64 average_bid_size
        +f64 average_ask_size
        +f64 weighted_bid_price
        +f64 weighted_ask_price
        +f64 std_dev_bid
    }
    class DistributionBin {
        +u128 price_min
        +u128 price_max
        +u64 total_quantity
        +usize level_count
    }
```

**ใช้กับ:** `depth_statistics()`, `buy_sell_pressure()`, `is_thin_book()`, `depth_distribution()`, `order_book_imbalance()`

---

## 18. Market Impact

### 18.1 `MarketImpact` & `OrderSimulation`

**ที่อยู่:** [src/orderbook/market_impact.rs](../../src/orderbook/market_impact.rs)

```mermaid
classDiagram
    class MarketImpact {
        +f64 expected_slippage
        +f64 expected_cost_bps
        +u64 filled_quantity
        +u64 unfilled_quantity
        +f64 average_fill_price
    }
    class OrderSimulation {
        +Side side
        +u64 quantity
        +Option~u128~ limit_price
        +MarketImpact impact
    }
    OrderSimulation --> MarketImpact
```

**หน้าที่:** Pre-trade simulation — ประมาณ slippage, fill price, market impact

---

## 19. Error Types

### 19.1 `OrderBookError`

**ที่อยู่:** [src/orderbook/error.rs](../../src/orderbook/error.rs)

```mermaid
classDiagram
    class OrderBookError {
        <<enum, non_exhaustive>>
        InvalidPrice
        InvalidQuantity
        InvalidPriceLevel
        OrderSizeOutOfRange
        DuplicateOrderId(Id)
        OrderNotFound(Id)
        UserNotFound
        MissingUserId
        InvalidFeeRate
        InsufficientLiquidity
        InsufficientLiquidityNotional
        PostOnlyWouldCross
        SelfTradePrevention
        KillSwitchActive
        RiskMaxOpenOrders
        RiskMaxNotional
        RiskPriceBand
        IoError(String)
        SerializationError
        SnapshotError
        JournalError
    }
```

### 19.2 `ManagerError` & `JournalError`

```mermaid
classDiagram
    class ManagerError {
        <<enum, non_exhaustive>>
        ProcessorAlreadyStarted
        BookNotFound(String)
        BookAlreadyExists(String)
    }
    class JournalError {
        <<enum, non_exhaustive>>
        IoError
        SerializationError
        ChecksumMismatch
        Truncated
        OutOfRange
    }
```

### 19.3 `SerializationError` & `WireError`

```mermaid
classDiagram
    class SerializationError {
        +String message
    }
    class WireError {
        <<enum, non_exhaustive>>
        Truncated
        InvalidLength
        UnknownKind(u8)
        InvalidPayload
    }
```

---

## 20. Book Change Event Publisher (NATS)

### 20.1 Sequence Diagram — Full Event Flow

```mermaid
sequenceDiagram
    participant Client
    participant OB as OrderBook
    participant TL as TradeListener
    participant PL as PriceLevelListener
    participant NATS as NATS Publisher
    participant N1 as trades.BTCUSD
    participant N2 as book.BTCUSD.changes

    Client->>OB: add_limit_order(price, qty, side)
    OB->>OB: kill_switch check
    OB->>OB: risk check
    OB->>OB: validate
    OB->>OB: STP check
    OB->>OB: match (if any)
    OB->>PL: emit PriceLevelChangedEvent
    PL->>NATS: send to channel
    OB->>TL: call TradeListener
    TL->>NATS: serialize + send to channel
    NATS->>N2: publish batch
    NATS->>N1: publish trade
    OB-->>Client: Result
```

---

## 21. Data Structure Relationships

```mermaid
flowchart TB
    subgraph Core[Core Engine]
        OB["OrderBook T"]
        PL[PriceLevel]
        PLC[PriceLevelCache]
        MP[MatchingPool]
    end

    subgraph Order[Order & State]
        OT[OrderType T]
        OS[OrderStatus]
        CR[CancelReason]
        RR[RejectReason]
        OST[OrderStateTracker]
    end

    subgraph Trading[Trading Output]
        TR[TradeResult]
        TE[TradeEvent]
        TI[TransactionInfo]
    end

    subgraph Risk[Risk & Validation]
        RC[RiskConfig]
        RPS[ReferencePriceSource]
        STPM[STPMode]
        FS[FeeSchedule]
        RS[RiskState]
    end

    subgraph Snapshot[Snapshot & Persistence]
        OBS[OrderBookSnapshot]
        OBSP[OrderBookSnapshotPackage]
        ES[EnrichedSnapshot]
        MF[MetricFlags]
    end

    subgraph Seq[Sequencer]
        SC[SequencerCommand]
        SE[SequencerEvent]
        SR[SequencerResult]
        J[Journal]
        JE[JournalEntry]
        RE[ReplayEngine]
    end

    subgraph NATS[NATS Events]
        PLE[PriceLevelChangedEvent]
        BCB[BookChangeBatch]
        BCE[BookChangeEntry]
    end

    subgraph Wire[Wire Protocol]
        MK[MessageKind]
        NOW[NewOrderWire]
        COW[CancelOrderWire]
        ER[ExecReport]
        TPW[TradePrintWire]
        BUW[BookUpdateWire]
    end

    subgraph Time[Time]
        CLK[Clock trait]
        MC[MonotonicClock]
        SC2[StubClock]
    end

    OB --> PL
    OB --> PLC
    OB --> MP
    OB --> OT
    OB --> OS
    OB --> RC
    OB --> STPM
    OB --> FS
    OB --> RS
    OB --> CLK
    OB --> PLE

    OST --> OS
    OS --> CR
    OS --> RR

    OB --> TR
    TR --> TE
    TE --> TI

    OB --> OBS
    OBS --> OBSP
    OBSP --> ES
    ES --> MF

    OB --> SC
    SC --> SE
    SE --> SR
    SE --> J
    J --> JE
    J --> RE

    PLE --> BCB
    BCB --> BCE

    OT -.->|encode| NOW
    OT -.->|encode| COW
    TR -.->|encode| ER
    TR -.->|encode| TPW
    PLE -.->|encode| BUW
    NOW --> MK
    COW --> MK
    ER --> MK
    TPW --> MK
    BUW --> MK

    CLK <|.. MC
    CLK <|.. SC2

    RC --> RPS
    RS --> RC
```

---

## 22. Memory Footprint (per-component estimate)

| Component | Per-unit Size | Notes |
|-----------|--------------|-------|
| `OrderBook<T>` | ~500 B (struct overhead) + maps | ขึ้นกับ # symbols / # orders |
| `PriceLevel` (Arc) | ~200 B + DashMap + SegQueue | scales with orders at that price |
| `Order` (in DashMap) | ~100-200 B | depends on `OrderType<T>` variant |
| `TradeResult` | ~200 B + Vec<Trade> | per trade emission |
| `JournalEntry` | ~24 B header + payload | JSON serialized event |
| `NewOrderWire` | 48 B (fixed) | packed struct |
| `TradePrintWire` | 48 B (fixed) | packed struct |
| `BookUpdateWire` | 32 B (fixed) | packed struct |

**Hot-path allocation (per `add_order`):**
- 17.76 allocs/op (mixed workload, per `BENCH.md`)
- 4,926 bytes/op

---

## 23. สรุปหมวดหมู่

| หมวด | จำนวน types หลัก | ใช้สำหรับ |
|------|----------------|----------|
| **Core Engine** | 4 (OrderBook, PriceLevel, Cache, Pool) | matching core |
| **Orders** | 7+ variants | order input |
| **Trading** | 4 types | trade output |
| **Risk & Validation** | 5 types | admission control |
| **State & Lifecycle** | 3 enums + tracker | audit, reject codes |
| **Snapshot** | 4 types | persistence, recovery |
| **Sequencer** | 4 types | journaling, replay |
| **NATS Events** | 4 types | event distribution |
| **Wire Protocol** | 8 types | binary I/O |
| **Time** | 3 types | timestamps |
| **Iterators** | 4 types | lazy analysis |
| **Manager** | 3 types | multi-book |
| **Mass Cancel** | 1 type | bulk operations |
| **IV / Options** | 5 types | implied volatility |
| **Statistics** | 2 types | analytics |
| **Market Impact** | 2 types | simulation |
| **Errors** | 5 types | error handling |

**Total:** ~60+ public types across 18 modules

---

## 24. ไฟล์อ้างอิง

| Path | Types |
|------|-------|
| `src/orderbook/book.rs` | `OrderBook<T>` |
| `src/orderbook/cache.rs` | `PriceLevelCache` |
| `src/orderbook/pool.rs` | `MatchingPool` |
| `src/orderbook/matching.rs` | `MatchMode`, `StopCondition` |
| `src/orderbook/operations.rs` | public API |
| `src/orderbook/modifications.rs` | internal mutation logic |
| `src/orderbook/trade.rs` | `TradeResult`, `TradeEvent`, `TradeListener` |
| `src/orderbook/stp.rs` | `STPMode` |
| `src/orderbook/fees.rs` | `FeeSchedule` |
| `src/orderbook/risk.rs` | `RiskConfig`, `ReferencePriceSource`, `RiskState` |
| `src/orderbook/order_state.rs` | `OrderStatus`, `CancelReason`, `OrderStateTracker` |
| `src/orderbook/reject_reason.rs` | `RejectReason` |
| `src/orderbook/snapshot.rs` | `OrderBookSnapshot`, `OrderBookSnapshotPackage`, `EnrichedSnapshot`, `MetricFlags` |
| `src/orderbook/book_change_event.rs` | `PriceLevelChangedEvent`, `PriceLevelChangedListener` |
| `src/orderbook/nats.rs` | `NatsTradePublisher` |
| `src/orderbook/nats_book_change.rs` | `BookChangeBatch`, `BookChangeEntry`, `NatsBookChangePublisher` |
| `src/orderbook/sequencer/types.rs` | `SequencerCommand`, `SequencerEvent`, `SequencerResult` |
| `src/orderbook/sequencer/journal.rs` | `Journal`, `JournalEntry` |
| `src/orderbook/sequencer/in_memory_journal.rs` | `InMemoryJournal` |
| `src/orderbook/sequencer/file_journal.rs` | `FileJournal` |
| `src/orderbook/sequencer/replay.rs` | `ReplayEngine` |
| `src/orderbook/clock.rs` | `Clock`, `MonotonicClock`, `StubClock` |
| `src/orderbook/iterators.rs` | `LevelInfo`, iterators |
| `src/orderbook/manager.rs` | `BookManager`, `BookManagerStd`, `BookManagerTokio` |
| `src/orderbook/mass_cancel.rs` | `MassCancelResult` |
| `src/orderbook/error.rs` | `OrderBookError`, `ManagerError` |
| `src/orderbook/serialization.rs` | `EventSerializer`, `JsonEventSerializer`, `SerializationError` |
| `src/orderbook/statistics.rs` | `DepthStats`, `DistributionBin` |
| `src/orderbook/market_impact.rs` | `MarketImpact`, `OrderSimulation` |
| `src/orderbook/implied_volatility/` | IV-related types |
| `src/wire/` | `MessageKind`, wire structs |
