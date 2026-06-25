# OrderBook-rs — Persistence & Recovery

เอกสารนี้อธิบายกลไก **persistence + recovery** ของ OrderBook-rs เมื่อ service ดับ orders จะหายหรือไม่ และต้องทำอย่างไร

---

## 1. คำตอบสั้นๆ

> **โดย default → orders หายหมด** เพราะ state ทั้งหมดอยู่ใน RAM (in-memory)
>
> repo นี้มีเครื่องมือ persistence 2 ชั้น (Snapshot + Journal) ให้เปิดใช้ — แต่ต้อง wire เอง ไม่ auto-recover

```mermaid
flowchart LR
    Default[Default: in-memory only] -->|crash| Lost[Orders lost]
    Wire[Wire Snapshot + Journal] -->|crash| Recover[Auto recover]
```

| Setup | Crash Behavior | ต้องเขียนเอง? |
|-------|---------------|--------------|
| **Default (ไม่มี persistence)** | ❌ orders หายหมด | ไม่ต้อง (แต่ก็ไม่ recover) |
| **Snapshot อย่างเดียว** | ⚠️ หายเฉพาะที่เกิดหลัง snapshot ล่าสุด | ใช้ `create_snapshot_package` + `restore_from_snapshot_package` |
| **Snapshot + Journal** | ✅ recover ได้ครบ (ถ้า journal ไม่ corrupt) | wire `FileJournal` + `ReplayEngine` |
| **Snapshot + Journal + Replication** | ✅ ปลอดภัยสูง | เพิ่ม replica process |

---

## 2. Default Behavior — In-Memory Only

```mermaid
flowchart TB
    subgraph Process[OrderBook Process]
        OB["OrderBook T<br/>in-memory state"]
        SkipMap1[SkipMap bids]
        SkipMap2[SkipMap asks]
        DashMap1[DashMap order_locations]
        DashMap2[DashMap user_orders]
    end

    OB --> SkipMap1
    OB --> SkipMap2
    OB --> DashMap1
    OB --> DashMap2

    Crash[Service Crash / OOM / Restart] -->|RAM lost| Lost[All state gone]
    Lost -->|nothing persisted| NoRecover[ไม่มีอะไร restore ได้]
```

**State ที่อยู่ใน RAM เท่านั้น:**
- `SkipMap<u128, Arc<PriceLevel>>` — bids/asks
- `DashMap<Id, (u128, Side)>` — order locations
- `DashMap<Hash32, Vec<Id>>` — user orders
- `engine_seq`, `kill_switch`, `risk_state`, `fee_schedule`, `stp_mode` — operational state
- `OrderStateTracker` — lifecycle history (ถ้าเปิดใช้)

**ไม่มี auto-persist** — ต้อง enable เอง

---

## 3. Layer 1: Snapshot (Built-in)

### 3.1 `OrderBookSnapshotPackage` (v2)

**ที่อยู่:** [src/orderbook/snapshot.rs](../../src/orderbook/snapshot.rs)

```mermaid
classDiagram
    class OrderBookSnapshotPackage {
        +u32 version
        +OrderBookSnapshot snapshot
        +String checksum
        +Option~FeeSchedule~ fee_schedule
        +STPMode stp_mode
        +Option~u128~ tick_size
        +Option~u64~ lot_size
        +Option~u64~ min_order_size
        +Option~u64~ max_order_size
        +u64 engine_seq
        +bool kill_switch_engaged
        +Option~RiskConfig~ risk_config
        +new(snapshot) Result
        +to_json() Result~String~
        +from_json(&str) Result
        +validate() Result
        +compute_checksum(snapshot) Result
    }
```

**เก็บอะไรบ้าง:**
- ✅ All resting orders (price levels + qty)
- ✅ Best bid/ask snapshot
- ✅ Config: `fee_schedule`, `stp_mode`, `tick_size`, `lot_size`, `min/max_order_size`
- ✅ Operational: `kill_switch_engaged`, `engine_seq`
- ✅ Risk: `risk_config`
- ✅ SHA-256 checksum ป้องกัน corruption
- ❌ **ไม่เก็บ**: `OrderStateTracker` history, `trade_listener`, `price_level_changed_listener`

### 3.2 Snapshot Flow

```mermaid
sequenceDiagram
    participant App as Application
    participant OB as OrderBook
    participant SS as Snapshot System
    participant Store as Snapshot Store<br/>(S3/disk)

    App->>OB: create_snapshot_package(depth=ALL)
    OB->>OB: walk SkipMap, collect levels
    OB->>OB: refresh_aggregates()
    OB->>SS: serialize + checksum
    SS->>Store: upload JSON/binary
    Note over Store: snapshot_v1.json<br/>sha256:abc123...

    App->>App: Periodic timer /<br/>every 60s / on-demand
```

### 3.3 Restore Flow

```mermaid
sequenceDiagram
    participant App as Application
    participant Store as Snapshot Store
    participant OB as New OrderBook

    App->>Store: download latest snapshot
    Store-->>App: JSON/binary + checksum
    App->>App: deserialize + validate checksum
    App->>OB: OrderBook::new(symbol)
    App->>OB: restore_from_snapshot_package(pkg)
    OB->>OB: rebuild SkipMap + DashMaps
    OB->>OB: rebuild risk_counters
    OB->>OB: restore engine_seq
    OB->>OB: restore kill_switch state
    Note over OB: เปิด trading ได้<br/>(แต่ orders หลัง snapshot หาย)
```

### 3.4 Snapshot Performance

| Orders | create | restore |
|--------|--------|---------|
| 100 | 127 µs | 189 µs |
| 1,000 | 147 µs | 308 µs |
| 10,000 | 329 µs | 1.43 ms |

**Sub-linear scaling** เพราะ SkipMap iteration มี cache locality

---

## 4. Layer 2: Journal (Append-Only Log)

### 4.1 `FileJournal` (Feature: `journal`)

**ที่อยู่:** [src/orderbook/sequencer/file_journal.rs](../../src/orderbook/sequencer/file_journal.rs)

```mermaid
classDiagram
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
        -CRC32 per entry
        -segment rotation
        +open(path) Result
        +append(event) Result
    }
    class JournalEntry~T~ {
        +SequencerEvent~T~ event
        +u32 stored_crc
    }

    Journal~T~ <|.. InMemoryJournal
    Journal~T~ <|.. FileJournal
```

**On-disk layout (per entry):**
```
+--------+--------+-----------------+--------+
| len    | seqnum | timestamp_ns    | CRC32  |
| u32 LE | u64 LE | u64 LE          | u32 LE |
| 4 B    | 8 B    | 8 B             | 4 B    |
+--------+--------+-----------------+--------+
| payload (JSON-serialized SequencerEvent)    |
+--------------------------------------------+
```

**Constants:**
- `ENTRY_HEADER_SIZE = 20` bytes
- `ENTRY_CRC_SIZE = 4` bytes
- `ENTRY_OVERHEAD = 24` bytes

### 4.2 `SequencerEvent<T>`

```mermaid
classDiagram
    class SequencerEvent~T~ {
        +u64 sequence_num
        +u64 timestamp_ns
        +SequencerCommand~T~ command
        +SequencerResult result
    }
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
        CancelByPriceRange { side, min, max }
    }

    SequencerEvent~T~ --> SequencerCommand~T~
    SequencerEvent~T~ --> SequencerResult
```

**ทุก command ที่ส่งผ่าน Sequencer จะถูกบันทึกเป็น event** (LMAX Disruptor pattern — total ordering)

### 4.3 Journal Performance

| Events | journal_append | replay |
|--------|----------------|--------|
| 100 | 3.7 µs | 84 µs |
| 1,000 | 22.6 µs | 722 µs |
| 10,000 | 562 µs | 7.88 ms |

**Throughput:** ~1.27M events/sec at 10K events

---

## 5. Layer 3: Replay Engine (Recovery from Journal)

**ที่อยู่:** [src/orderbook/sequencer/replay.rs](../../src/orderbook/sequencer/replay.rs)

```mermaid
classDiagram
    class ReplayEngine~T~ {
        +replay_from(seq) Result~(OrderBook, u64)~
        +replay_from_with_clock(seq, clock) Result
        +replay_verify(snapshot) Result~bool~
    }
    class ReplayError {
        <<enum, thiserror>>
        EmptyJournal
        InvalidSequence
        SequenceGap
        OrderBookError
        SnapshotMismatch
        JournalError
    }

    class snapshots_match {
        <<function>>
        +verify state equivalence
    }

    ReplayEngine~T~ --> Journal~T~
```

**คุณสมบัติ:**
- **Stateless** — associated functions, ไม่มี internal state
- **Deterministic** — `replay_from_with_clock(StubClock)` ให้ byte-identical state
- **Only successful commands** — `Rejected` events ถูก skip
- **Snapshot verification** — `replay_verify()` เทียบ replayed state กับ snapshot

---

## 6. Full Recovery Flow (Snapshot + Journal Combined)

```mermaid
flowchart TB
    Start([Service Start]) --> Load[Load latest snapshot from S3]
    Load -->|success| Restore[restore_from_snapshot_package]
    Load -->|not found| Fresh[Fresh OrderBook]

    Restore --> GetSeq[snapshot.engine_seq = N]
    Fresh --> GetSeq0[engine_seq = 0]

    GetSeq --> Replay[ReplayEngine::replay_from N+1]
    GetSeq0 --> Replay

    Replay --> ReadJournal[FileJournal::read_from N+1]
    ReadJournal --> VerifyCRC[Verify CRC32 each entry]
    VerifyCRC -->|fail| Skip[Skip + log warning]
    VerifyCRC -->|ok| Apply[Apply SequencerCommand to fresh book]
    Skip --> NextEntry
    Apply --> NextEntry[Next entry]
    NextEntry -->|more entries| Apply
    NextEntry -->|done| Catchup[Caught up to journal head]

    Catchup --> Ready([Ready: accept orders])
```

### 6.1 ในแง่ Performance

```mermaid
flowchart LR
    Snap[Snapshot<br/>10K orders<br/>1.43ms] --> Journal[Journal<br/>replay 1K events<br/>722 microseconds]
    Journal --> Ready[Ready to serve]
```

Total recovery time ≈ **~2 ms** สำหรับ 10K orders + 1K journal events (cold start)

---

## 7. Operational Recovery Patterns

### 7.1 Periodic Snapshot + Continuous Journal

```mermaid
sequenceDiagram
    participant App
    participant OB as OrderBook
    participant J as FileJournal
    participant S3 as Snapshot Store
    participant SEQ as Sequencer

    Note over App: Steady state

    loop Every order/command
        App->>SEQ: submit SequencerCommand
        SEQ->>OB: apply to OrderBook
        SEQ->>J: append SequencerEvent
        J-->>SEQ: ack (durable)
        SEQ-->>App: SequencerResult
    end

    loop Every 60 seconds
        App->>OB: create_snapshot_package(ALL)
        OB-->>App: package + checksum
        App->>S3: upload snapshot_v{timestamp}.json
    end

    Note over App: Service crash

    App->>S3: download latest snapshot
    App->>J: read from last_seq_in_snapshot + 1
    J-->>App: replay events
    App->>App: rebuild state
```

### 7.2 Crash Recovery Decision Tree

```mermaid
flowchart TB
    Crash[Service Crashed] --> Q1{snapshot exists?}
    Q1 -->|no| Fresh[Start fresh OrderBook]
    Q1 -->|yes| Q2{journal exists?}

    Q2 -->|no| FromSnap[Restore from snapshot only<br/>lose orders since snapshot]
    Q2 -->|yes| Both[Restore snapshot + replay journal]

    Both --> Q3{Journal corrupt?}
    Q3 -->|yes| Fallback[Use latest valid snapshot<br/>log warning]
    Q3 -->|no| FullRecover[Full recovery]

    Fresh --> Ready
    FromSnap --> Ready
    Fallback --> Ready
    FullRecover --> Ready
    Ready([Resume trading])
```

---

## 8. Failure Modes & Mitigation

```mermaid
flowchart TB
    subgraph Failures[Failure Modes]
        F1[Service Crash]
        F2[OOM Kill]
        F3[Disk Full]
        F4[Snapshot Corrupt]
        F5[Journal Truncated]
        F6[Disk Failure]
        F7[Network Partition]
    end

    subgraph Impact[Impact]
        I1[State in RAM lost]
        I2[Same as F1]
        I3[Cannot write journal<br/>cannot snapshot]
        I4[Cannot restore]
        I5[Lost tail events]
        I6[Total data loss]
        I7[Service unreachable]
    end

    subgraph Mitigation[Mitigation]
        M1[Snapshot + Journal replay]
        M2[Same as F1]
        M3[Alert + cleanup old logs]
        M4[Use previous snapshot<br/>+ full journal replay]
        M5[Detect gap, use last good seq]
        M6[Replicate to other node<br/>offsite backup]
        M7[Health check + restart]
    end

    F1 --> I1 --> M1
    F2 --> I2 --> M2
    F3 --> I3 --> M3
    F4 --> I4 --> M4
    F5 --> I5 --> M5
    F6 --> I6 --> M6
    F7 --> I7 --> M7
```

| Failure | Detection | Recovery |
|---------|-----------|----------|
| **Service crash** | K8s liveness probe | Auto restart → restore snapshot + replay journal |
| **OOM** | Memory limit + alert | Restart → restore from last snapshot |
| **Disk full** | Disk pressure | Compact journal + upload to S3 |
| **Snapshot corrupt** | SHA-256 checksum | Use previous snapshot + full journal replay |
| **Journal truncated** | Sequence gap detection | Use last good seq, log warning |
| **Disk failure** | I/O error | Replica + offsite backup |
| **Network partition** | Health check | Circuit breaker + retry |

---

## 9. เขียน Recovery เอง (ตัวอย่าง)

### 9.1 Setup Periodic Snapshot

```rust
use orderbook_rs::{DefaultOrderBook, OrderBookSnapshotPackage};
use std::time::Duration;

let book = Arc::new(DefaultOrderBook::new("BTC-USD"));

// Background task: snapshot every 60s
let snap_book = Arc::clone(&book);
tokio::spawn(async move {
    let mut interval = tokio::time::interval(Duration::from_secs(60));
    loop {
        interval.tick().await;
        match snap_book.create_snapshot_package(usize::MAX) {
            Ok(pkg) => {
                if let Ok(json) = pkg.to_json() {
                    // upload to S3 / write to disk
                    upload_snapshot("s3://bucket/snap.json", &json).await;
                }
            }
            Err(e) => tracing::error!("snapshot failed: {e}"),
        }
    }
});
```

### 9.2 Recovery on Startup

```rust
use orderbook_rs::{
    DefaultOrderBook, OrderBookSnapshotPackage,
    sequencer::{FileJournal, ReplayEngine, Journal},
};
use orderbook_rs::orderbook::sequencer::SequencerCommand;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 1. Load latest snapshot
    let snapshot_json = download_latest_snapshot().await?;
    let package = OrderBookSnapshotPackage::from_json(&snapshot_json)?;
    package.validate()?;  // SHA-256 check

    let start_seq = package.engine_seq;
    let mut book = DefaultOrderBook::new("BTC-USD");
    book.restore_from_snapshot_package(package)?;

    // 2. Replay journal from snapshot seq + 1
    let journal: Arc<dyn Journal<()>> = Arc::new(
        FileJournal::open("journal.log")?
    );
    ReplayEngine::<()>::replay_from_with_clock(
        start_seq + 1,
        &journal,
        &mut book,
        book.clock(),
    )?;

    tracing::info!("Recovered to sequence {}", start_seq);
    Ok(())
}
```

### 9.3 Continuous Journal Writes

```rust
use orderbook_rs::orderbook::sequencer::{SequencerEvent, Journal};

// ใน hot path ทุกครั้งที่มี command
let event = SequencerEvent {
    sequence_num: next_seq,
    timestamp_ns: now_ns,
    command: SequencerCommand::AddOrder(order),
    result: SequencerResult::OrderAdded { order_id },
};
journal.append(&event)?;  // synchronous, durable before ack
```

---

## 10. Snapshot + Journal — When to Use Each

```mermaid
flowchart TD
    Q{Recovery goal?}

    Q -->|Best-effort<br/>RPO = minutes| A1[Periodic snapshot only<br/>simple, low overhead]
    Q -->|Zero data loss<br/>RPO = 0| A2[Snapshot + Journal<br/>+ sync writes]
    Q -->|Disaster recovery<br/>RPO/RTO strict| A3[+ Replica + S3 offsite]

    A1 -->|pros| P1[Simple<br/>~1.4 ms / 10K orders]
    A1 -->|cons| C1[Lose minutes of orders]

    A2 -->|pros| P2[Full recovery<br/>1.27M events/sec journal]
    A2 -->|cons| C2[More code to write<br/>sync I/O on hot path]

    A3 -->|pros| P3[Production-grade<br/>failover]
    A3 -->|cons| C3[Complex ops]
```

| Use Case | Strategy | Overhead |
|----------|----------|----------|
| **Backtesting / Dev** | ไม่ต้อง persist | 0 |
| **Demo / Single-node** | Periodic snapshot (1-5 min) | low |
| **Production single-node** | Snapshot + sync journal | medium |
| **Production HA** | + Replica + NATS | high |

---

## 11. Trade-offs

```mermaid
flowchart LR
    subgraph Pros[Snapshot+Journal Pros]
        P1[Full state recovery]
        P2[Audit trail]
        P3[Deterministic replay]
        P4[Disaster recovery]
        P5[Compliance / regulatory]
    end

    subgraph Cons[Snapshot+Journal Cons]
        C1[Sync I/O on hot path<br/>journal.append blocks]
        C2[Disk space grows]
        C3[Recovery time<br/>~2-10 ms cold start]
        C4[Must implement cleanup]
        C5[Not distributed<br/>replica = manual]
    end

    P1 --> T1{Throughput trade-off}
    P2 --> T1
    P3 --> T1
    P4 --> T1
    P5 --> T1

    C1 --> T1
    C2 --> T1
    C3 --> T1
    C4 --> T1
    C5 --> T1

    T1 --> Choice{Right for your workload?}
```

---

## 12. Limitations (ที่ repo ไม่มี)

```mermaid
flowchart TB
    subgraph Missing[ไม่มีใน repo - ต้องทำเอง]
        M1[Auto-snapshot scheduler<br/>ต้องเขียน timer เอง]
        M2[Auto-journal writer<br/>ต้อง hook ทุก command]
        M3[Snapshot rotation<br/>keep last N versions]
        M4[Compression / encryption]
        M5[Built-in replica protocol]
        M6[Health check endpoint]
        M7[Graceful shutdown<br/>final snapshot flush]
    end
```

**สิ่งที่ต้องเขียนเองทั้งหมด:**
1. **Snapshot timer** — periodic upload to S3/disk
2. **Journal wiring** — hook ทุก `add_order`/`cancel` เข้า `journal.append()`
3. **Snapshot rotation** — เก็บแค่ N versions ล่าสุด
4. **Compression** — snapshot JSON ใหญ่
5. **Replica process** — secondary ที่ consume จาก journal
6. **Health check** — `/healthz` endpoint
7. **Graceful shutdown** — SIGTERM → final snapshot + flush journal

---

## 13. Production Pattern (Complete)

```mermaid
flowchart TB
    subgraph Primary[Primary Service]
        OB1["OrderBook T"]
        Seq1[Sequencer]
        J1["FileJournal<br/>sync write"]
        Snap1[Snapshot Manager]
        S3a[S3 / Object Store]
    end

    subgraph Replica[Replica Service]
        OB2["OrderBook T<br/>(read-only optional)"]
        J2["FileJournal<br/>(read-only)"]
        Snap2[Snapshot Loader]
    end

    subgraph Recovery[On Startup]
        Load1[Load snapshot]
        Load2[Replay journal]
        Ready1[Ready]
    end

    OB1 --> Seq1
    Seq1 --> J1
    J1 -->|every 60s| Snap1
    Snap1 --> S3a
    S3a -.->|restore| Recovery
    J1 -.->|replay on restart| Recovery
    Recovery --> Ready1

    S3a -.->|async copy| Replica
    J1 -.->|tail -f| Replica
```

**Production-grade pattern:**
1. **Primary** writes journal synchronously ทุก command
2. **Primary** snapshots ทุก 60s → S3
3. **Replica** downloads snapshot + tails journal (read replica)
4. **On primary crash** → K8s restarts pod → restore snapshot + replay journal
5. **On permanent failure** → promote replica

---

## 14. ตอบคำถามตรงๆ

> "service มันดับ orders ก็หายหมดสิ?"

**คำตอบ:** ถ้าใช้ default — **ใช่ครับ หายหมด** เพราะ state อยู่ใน RAM ล้วน

**แต่ repo มีเครื่องมือแก้:**

| ระดับ | วิธี | Data Loss Window |
|-------|------|------------------|
| **0** (default) | ไม่ทำอะไร | ❌ หายทั้งหมด |
| **1** | เปิด `feature = "journal"` + เขียน `journal.append()` ในทุก command | ~0 (sync write) |
| **2** | + periodic snapshot (เขียน timer เอง) | 0 (worst case: 1 snapshot interval) |
| **3** | + replica process | 0 (failover) |

**สิ่งที่ต้องทำเพิ่ม:**
1. Wire `journal.append()` ในทุก command path
2. เขียน snapshot timer (60s)
3. เขียน recovery code ใน startup
4. Setup S3/disk storage
5. (optional) Setup replica

**ข้อดีของ repo:** มี primitives ครบ (Snapshot + Journal + ReplayEngine + CRC32 + checksum)
**ข้อเสีย:** ต้อง wire เองหมด ไม่มี auto-recover แบบ turnkey

ถ้าต้องการ disaster recovery ที่ทำงานทันที — **ต้องเขียนประมาณ 100-200 บรรทัด** ของ orchestration code (timer + startup recovery + storage backend) แต่ matching engine logic ไม่ต้องแตะเลย

---

## 15. ไฟล์อ้างอิง

| Path | หน้าที่ |
|------|--------|
| `src/orderbook/snapshot.rs` | `OrderBookSnapshot`, `OrderBookSnapshotPackage`, `EnrichedSnapshot` |
| `src/orderbook/sequencer/journal.rs` | `Journal` trait, `JournalEntry` |
| `src/orderbook/sequencer/file_journal.rs` | `FileJournal` (mmap + CRC32) |
| `src/orderbook/sequencer/in_memory_journal.rs` | `InMemoryJournal` |
| `src/orderbook/sequencer/replay.rs` | `ReplayEngine`, `ReplayError` |
| `src/orderbook/sequencer/types.rs` | `SequencerCommand`, `SequencerEvent`, `SequencerResult` |
| `src/orderbook/book.rs` | `create_snapshot_package`, `restore_from_snapshot_package` |
| `examples/src/bin/orderbook_snapshot_restore.rs` | ตัวอย่าง snapshot/restore |
| `doc/ARCHITECTURE_TH.md` | engine internals |
| `doc/MICROSERVICES_DESIGN_TH.md` | deployment patterns |
