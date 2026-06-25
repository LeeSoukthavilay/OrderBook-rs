# OrderBook-rs — การเชื่อมต่อภายนอก (External Connectivity)

เอกสารนี้สรุป **เครื่องมือที่มีในตัว** และ **สิ่งที่ต้องเขียนเอง** สำหรับการเชื่อมต่อ OrderBook engine เข้ากับระบบภายนอก พร้อมแนะนำ protocol ที่เหมาะสมกับแต่ละ use case

---

## 1. ภาพรวม Built-in vs ต้องเขียนเอง

```mermaid
flowchart TB
    subgraph BuiltIn["มีในตัว (Built-in)"]
        NATS["NATS JetStream<br/>feature: nats"]
        WIRE["Binary Wire Protocol<br/>feature: wire"]
        SER["JSON / Bincode<br/>Serializers"]
        JOUR["File Journal<br/>feature: journal"]
        MET["Metrics Facade<br/>feature: metrics"]
    end

    subgraph NeedToWrite["ต้องเขียนเอง (DIY)"]
        HTTP["HTTP/REST Server"]
        WS["WebSocket Server"]
        GRPC["gRPC Service"]
        TCP["TCP Gateway"]
        FIX["FIX Protocol"]
        KAFKA["Kafka / RabbitMQ"]
    end

    subgraph Engine["OrderBook Engine"]
        OB["OrderBook T"]
    end

    BuiltIn --> OB
    OB -.->|ต้องใช้ crate ภายนอก| NeedToWrite
```

| Protocol | มีในตัว? | Feature Flag |
|----------|---------|--------------|
| **NATS JetStream** | ✅ | `nats` |
| **Binary Wire** (encode/decode) | ✅ | `wire` |
| **JSON** | ✅ | default |
| **Bincode** | ✅ | `bincode` |
| **File Journal** (mmap + CRC32) | ✅ | `journal` |
| **Prometheus** (ผ่าน `metrics` facade) | ✅ | `metrics` |
| **HTTP / REST** | ❌ | เขียนเอง |
| **WebSocket** | ❌ | เขียนเอง |
| **gRPC** | ❌ | เขียนเอง |
| **TCP server** | ❌ | เขียนเอง |
| **FIX 4.4/5.0** | ❌ | เขียนเอง |
| **Kafka / RabbitMQ** | ❌ | เขียนเอง |

---

## 2. NATS JetStream (Built-in — `feature = "nats"`)

### Trade Publisher
```rust
use orderbook_rs::NatsTradePublisher;

let nats_pub = NatsTradePublisher::new(jetstream, "trades", tokio_handle);
book.trade_listener = Some(nats_pub.into_listener());
```

### Book Change Publisher (Batched)
```rust
use orderbook_rs::NatsBookChangePublisher;

let book_pub = NatsBookChangePublisher::new(jetstream, "book", tokio_handle);
book.price_level_changed_listener = Some(book_pub.into_listener());
```

### Subject Layout
```mermaid
flowchart LR
    Engine[OrderBook Engine]

    Engine -->|Trade| NTP[NatsTradePublisher]
    Engine -->|Book Change| NBCP[NatsBookChangePublisher]

    NTP -->|prefix.symbol| S1["trades.BTCUSD"]
    NTP -->|prefix.all| S2["trades.all"]

    NBCP -->|prefix.symbol.changes| S3["book.BTCUSD.changes"]
    NBCP -->|prefix.symbol.bid| S4["book.BTCUSD.bid"]
    NBCP -->|prefix.symbol.ask| S5["book.BTCUSD.ask"]

    S1 --> C1[Service A]
    S2 --> C2[Aggregator]
    S3 --> C3[Market Data]
    S4 --> C4[UI Bid Stream]
    S5 --> C5[UI Ask Stream]
```

**คุณสมบัติ:**
- **Non-blocking** บน hot path — serialize + send ไป bounded channel
- Background task drain + batch (default: 1ms window, 100 events/batch)
- Exponential backoff retry (3 ครั้ง, base 10ms)
- Drop counter ถ้า channel เต็ม (10K default)
- JetStream durable — replay ได้หลัง restart

---

## 3. Binary Wire Protocol (Built-in — `feature = "wire"`)

### Framing
```
+--------+--------+----------+
| len    | kind   | payload  |
| u32 LE | u8     | len-1 B  |
| 4 B    | 1 B    | variable |
+--------+--------+----------+
```
- `len` ครอบคลุม `kind + payload` (ไม่รวม `len` prefix)
- Multi-byte integers = **little-endian**
- ไม่มี separator/trailer — frames ต่อกันยาวๆ

### Message Catalog
| Code | Direction | Message | Size |
|------|-----------|---------|------|
| `0x01` | inbound | NewOrder | 48 B |
| `0x02` | inbound | CancelOrder | 24 B |
| `0x03` | inbound | CancelReplace | 40 B |
| `0x04` | inbound | MassCancel | 24 B |
| `0x81` | outbound | ExecReport | 44 B |
| `0x82` | outbound | TradePrint | 48 B |
| `0x83` | outbound | BookUpdate | 32 B |

### Inbound Zero-Copy Flow
```mermaid
flowchart LR
    Buf["u8 socket buffer"] -->|zerocopy cast| Wire["NewOrderWire packed struct"]
    Wire -->|validate fields| Domain["OrderType&lt;()&gt;"]
    Domain -->|submit| OB["OrderBook"]

    OB -->|result| Out["ExecReport / TradePrint / BookUpdate"]
    Out -->|encode_frame| Buf2["Vec&lt;u8&gt;"]
    Buf2 -->|write| Socket[Socket]
```

**ข้อจำกัด:**
- Repo ให้ **encode/decode primitives เท่านั้น**
- **ไม่มี TCP server** — ต้องเขียนเอง
- เหมาะสำหรับ co-located HFT gateway
- ดู byte layout ฉบับเต็มที่ [wire-protocol.md](wire-protocol.md)

---

## 4. Serialization (Built-in)

```mermaid
flowchart LR
    Event["TradeResult /<br/>PriceLevelChangedEvent"]

    Event --> ES["Arc dyn EventSerializer"]

    ES -->|default| JSON["JsonEventSerializer<br/>~80 microsecond"]
    ES -->|feature bincode| BIN["BincodeEventSerializer<br/>~89 microsecond"]
    ES -.->|เขียนเอง| CUST["Custom e.g. Protobuf,<br/>MessagePack, SBE"]
```

**Trait signature:**
```rust
pub trait EventSerializer: Send + Sync {
    fn serialize_trade(&self, trade: &TradeResult) -> Result<Vec<u8>, SerializationError>;
    fn serialize_book_change(&self, event: &PriceLevelChangedEvent) -> Result<Vec<u8>, SerializationError>;
    fn deserialize_trade(&self, data: &[u8]) -> Result<TradeResult, SerializationError>;
    fn deserialize_book_change(&self, data: &[u8]) -> Result<PriceLevelChangedEvent, SerializationError>;
}
```

**ใช้กับ NATS publisher** — เลือก format ตอน construct ได้

---

## 5. File Journal (Built-in — `feature = "journal"`)

```mermaid
flowchart LR
    C1[SeqCmd: NewOrder] --> J[FileJournal]
    C2[SeqCmd: CancelOrder] --> J
    C3[SeqCmd: MarketOrderByAmount] --> J

    J -->|append + CRC32| S1["Segment 1<br/>mmap"]
    J -->|rotate when full| S2["Segment 2<br/>mmap"]
    J -->|rotate| S3["Segment N<br/>mmap"]

    S1 --> RE[ReplayEngine]
    S2 --> RE
    S3 --> RE

    RE -->|replay deterministic| OB[Restore OrderBook State]
```

**คุณสมบัติ:**
- **Memory-mapped** I/O (zero-copy reads)
- **CRC32** checksum ทุก entry
- **Append-only** — เขียนปลาย stream
- Replay throughput: **~1.27M events/sec** (10K events)
- ใช้สำหรับ disaster recovery, audit log, deterministic testing

---

## 6. Prometheus Metrics (Built-in — `feature = "metrics"`)

```mermaid
flowchart LR
    OB[OrderBook Engine] -->|out-of-band| M[metrics facade]

    M -->|counter| R1["orderbook_rejects_total reason=KillSwitchActive"]
    M -->|gauge| R2["orderbook_depth_levels_bid"]
    M -->|gauge| R3["orderbook_depth_levels_ask"]
    M -->|counter| R4["orderbook_trades_total"]

    R1 --> REC["Recorder<br/>e.g. Prometheus"]
    R2 --> REC
    R3 --> REC
    R4 --> REC

    REC -->|/metrics scrape| PROM[Prometheus Server]
    PROM -->|query| GRAF[Grafana Dashboard]
```

**Counter/Gauge catalog:**
| Metric | Type | Description |
|--------|------|-------------|
| `orderbook_rejects_total{reason}` | counter | จำนวน reject พร้อมเหตุผล |
| `orderbook_depth_levels_bid` | gauge | จำนวน bid price levels ปัจจุบัน |
| `orderbook_depth_levels_ask` | gauge | จำนวน ask price levels ปัจจุบัน |
| `orderbook_trades_total` | counter | จำนวน trade ที่เกิดขึ้น (สะสม) |

**หมายเหตุ:**
- Repo ใช้ `metrics` crate facade — **เลือก recorder เอง**
- ไม่มี HTTP server ในตัว — ต้อง expose endpoint เอง
- ดูตัวอย่างใช้ `metrics-exporter-prometheus` ใน [examples/src/bin/prometheus_export.rs](../examples/src/bin/prometheus_export.rs)

---

## 7. สิ่งที่ต้องเขียนเอง (DIY Layer)

```mermaid
flowchart TB
    subgraph App[Application Layer - เขียนเอง]
        A1[axum / hyper]
        A2[tokio-tungstenite]
        A3[tonic gRPC]
        A4[tokio TCP server]
        A5[FIX parser crate]
        A6[rdkafka / lapin]
    end

    subgraph Lib[OrderBook-rs Library]
        L1[OrderBook T]
        L2[EventSerializer trait]
        L3[wire encode/decode]
        L4[TradeListener / PriceLevelChangedListener]
    end

    A1 --> L1
    A2 --> L1
    A3 --> L1
    A4 --> L3
    A5 --> L1
    A6 --> L1

    L1 --> L4
    L4 --> L2
```

| ต้องการ | Crate แนะนำ | ความยาก |
|---------|-------------|---------|
| HTTP/REST | `axum` | ง่าย |
| WebSocket | `axum` + `tokio-tungstenite` | ง่าย |
| gRPC | `tonic` | ปานกลาง |
| TCP gateway | `tokio::net` + `wire` | ปานกลาง |
| FIX 4.4 | `quickfix` (C++ binding) หรือเขียน parser เอง | ยาก |
| Kafka | `rdkafka` | ง่าย (ใช้ NATS แทนง่ายกว่า) |
| RabbitMQ | `lapin` | ง่าย |

---

## 8. Protocol Decision Matrix

```mermaid
flowchart TB
    Start{Client Type?}

    Start -->|Internal Microservice| A[NATS JetStream]
    Start -->|HFT Gateway Co-located| B[Binary Wire + TCP/UDP]
    Start -->|Browser / Dashboard| C[WebSocket]
    Start -->|Public REST API| D[HTTP + JSON]
    Start -->|Bank / Institutional| E[FIX 4.4]
    Start -->|Cross-team typed| F[gRPC + Protobuf]

    A -->|pros| AP[pub/sub, replay, low-latency]
    B -->|pros| BP[zero-copy, 48B msg, sub-microsecond]
    C -->|pros| CP[duplex, real-time push]
    D -->|pros| DP[human-readable, easy debug]
    E -->|pros| EP[industry standard, regulated]
    F -->|pros| FP[schema, streaming, bi-di]

    AP --> DEC{Throughput?}
    BP --> DEC
    CP --> DEC
    DP --> DEC
    EP --> DEC
    FP --> DEC
```

### ตารางแนะนำ

| Use Case | Protocol | เหตุผล |
|----------|----------|--------|
| **Service-to-service ภายใน** | NATS | มีในตัว, low-latency, replay |
| **Trading gateway (co-located)** | Binary Wire + custom TCP | ต่ำสุด, zero-copy, 48B/msg |
| **Web UI / Real-time dashboard** | WebSocket + NATS consumer | real-time push, duplex |
| **Public API / Mobile app** | HTTP/JSON (axum) | ใช้ `JsonEventSerializer` ที่มีอยู่ |
| **HFT sub-microsecond** | Wire + shared memory / DPDK | เขียนเองทั้งหมด |
| **Bank / Custodian** | FIX 4.4/5.0 | เขียน parser เอง (ไม่มีใน repo) |
| **Cross-language typed** | gRPC + Protobuf | เขียนเอง หรือใช้ Bincode |

---

## 9. Integration Pattern (Production-grade)

```mermaid
flowchart TB
    subgraph Engine[OrderBook Process]
        OB["OrderBook T"]

        OB -->|Trade| TL[TradeListener]
        OB -->|Change| PL[PriceLevelChangedListener]
        OB -->|State| OST[OrderStateTracker]

        TL --> SER["Arc dyn EventSerializer"]
        SER -->|JSON/Bincode| NP1[NatsTradePublisher]
        PL --> NP2[NatsBookChangePublisher]

        OB -->|audit| J[FileJournal]
        OB -->|metrics| M[Metrics Facade]
    end

    NP1 -->|trades.BTCUSD| EXT1[External Subscribers]
    NP2 -->|book.BTCUSD.changes| EXT2[Market Data Feed]

    J -->|replay| DR[Disaster Recovery]
    M -->|/metrics| PROM[Prometheus]

    subgraph Gateway[HTTP/WS Gateway - เขียนเอง]
        GW1[axum routes]
        GW2[WS handler]
        GW1 -->|submit_order| OB
        GW2 -->|subscribe| TL
    end

    EXT1 -->|consume| GW2
```

### ตัวอย่าง Wiring Code

```rust
use orderbook_rs::{OrderBook, NatsTradePublisher, NatsBookChangePublisher};
use orderbook_rs::serialization::JsonEventSerializer;
use std::sync::Arc;

// 1. Engine
let book = Arc::new(OrderBook::new("BTC/USD"));

// 2. NATS pub/sub (built-in)
let trade_pub = NatsTradePublisher::new(jetstream, "trades", handle);
book.trade_listener = Some(trade_pub.into_listener());

let book_pub = NatsBookChangePublisher::new(jetstream, "book", handle);
book.price_level_changed_listener = Some(book_pub.into_listener());

// 3. Journal persistence (built-in)
let journal = FileJournal::open("journal.log")?;
let cmd = SequencerCommand::NewOrder { ... };
journal.append(&cmd)?;

// 4. Metrics (built-in facade)
metrics::counter!("orderbook_trades_total").increment(1);
// expose /metrics endpoint via axum (เขียนเอง)

// 5. HTTP/WS gateway (เขียนเอง)
let app = Router::new()
    .route("/orders", post(submit_order))
    .route("/ws", get(ws_handler))
    .with_state(book);
```

---

## 10. Multi-Engine Topology

```mermaid
flowchart TB
    subgraph M1[Machine 1: BTC/USD Engine]
        OB1[OrderBook BTCUSD]
        NP1[NATS Publisher]
        J1[FileJournal]
    end

    subgraph M2[Machine 2: ETH/USD Engine]
        OB2[OrderBook ETHUSD]
        NP2[NATS Publisher]
        J2[FileJournal]
    end

    subgraph M3[Machine 3: Aggregator]
        AGG[BookManager]
        GW[HTTP/WS Gateway]
    end

    OB1 --> NP1
    OB2 --> NP2
    OB1 --> J1
    OB2 --> J2

    NP1 -->|trades.BTCUSD| NS[NATS Server / JetStream]
    NP2 -->|trades.ETHUSD| NS

    NS --> AGG
    AGG --> GW
    GW -->|WS push| UI[Web UI]
    GW -->|REST| API[Public API]

    PROM[Prometheus] -.->|scrape| M1
    PROM -.->|scrape| M2
```

---

## 11. Wire Protocol แบบ Zero-Copy (Performance)

```mermaid
sequenceDiagram
    participant S as Socket
    participant Z as zerocopy cast
    participant W as NewOrderWire
    participant D as Domain OrderType
    participant E as OrderBook

    S->>Z: receive bytes into buffer
    Z->>W: validate-and-cast &bytes to &NewOrderWire
    W->>D: TryFrom copy packed -> stack locals
    D->>E: add_order
    E-->>D: MatchResult
    D-->>S: encode ExecReport -> write to socket

    Note over Z,W: Zero allocation on hot path<br/>Unsafe avoided via zerocopy traits
```

**Performance characteristics:**
- Inbound decode = **pointer cast** (no allocation, no parsing)
- Outbound encode = `Vec<u8> + extend_from_slice` (linear, predictable)
- Total round-trip ≈ nanoseconds ในระดับเดียวกับ direct function call
- เหมาะสำหรับ **single-digit microsecond** trading

---

## 12. เปรียบเทียบ Protocol ในมุม Performance

```mermaid
flowchart LR
    subgraph Lat[Latency ต่ำสุด -> สูง]
        L1["Wire + Shared Memory<br/>~100 ns"]
        L2["Wire + TCP localhost<br/>~1-5 microsecond"]
        L3["NATS JetStream<br/>~10-100 microsecond"]
        L4["gRPC<br/>~100-500 microsecond"]
        L5["HTTP/REST JSON<br/>~500 microsecond - 2 ms"]
        L6["FIX 4.4<br/>~1-5 ms"]
    end

    L1 --> L2 --> L3 --> L4 --> L5 --> L6
```

| Protocol | Latency | Use Case |
|----------|---------|----------|
| **Wire + SHM** | ~100 ns | Co-located HFT |
| **Wire + TCP** | ~1-5 µs | LAN trading gateway |
| **NATS JetStream** | ~10-100 µs | Service mesh |
| **gRPC** | ~100-500 µs | Typed inter-service |
| **HTTP/JSON** | ~500 µs-2 ms | Public API, debugging |
| **FIX 4.4** | ~1-5 ms | Bank integration |

---

## 13. สรุป

### ✅ ที่ repo ให้มา (Production-ready)
- **NATS JetStream** — best-in-class สำหรับ internal pub/sub
- **Wire Protocol** — lowest-latency option
- **File Journal** — durable + replay
- **JSON/Bincode** — flexible serialization
- **Metrics facade** — pluggable exporter

### ❌ ต้องเขียนเอง
- **Transport layer** (HTTP/WS/gRPC/TCP server)
- **FIX / Kafka / RabbitMQ** (ถ้าต้องการ)
- **Prometheus HTTP endpoint**

### 🎯 คำแนะนำ
1. **ใช้ NATS เป็น default** สำหรับ service-to-service
2. **Wire Protocol + custom TCP** สำหรับ HFT co-located gateway
3. **WebSocket gateway** (เขียนเอง) สำหรับ real-time UI
4. **HTTP/REST** (เขียนเอง) สำหรับ public API ใช้ `JsonEventSerializer`
5. **Journal + Snapshot** เปิดใช้เสมอสำหรับ DR
6. **Metrics + Prometheus** เปิดใช้เสมอสำหรับ observability

---

## ไฟล์อ้างอิง

| Path | หน้าที่ |
|------|--------|
| `src/orderbook/nats.rs` | NATS trade publisher |
| `src/orderbook/nats_book_change.rs` | NATS book change publisher (batched) |
| `src/orderbook/serialization.rs` | JSON/Bincode serializer trait |
| `src/wire/` | Binary wire protocol encode/decode |
| `src/orderbook/sequencer/file_journal.rs` | mmap append-only journal |
| `src/orderbook/metrics.rs` | Metrics emission |
| `doc/wire-protocol.md` | Byte layout ของ wire protocol |
| `examples/src/bin/prometheus_export.rs` | ตัวอย่างใช้ metrics-exporter-prometheus |
| `examples/src/bin/wire_roundtrip.rs` | ตัวอย่าง encode/decode wire frame |
