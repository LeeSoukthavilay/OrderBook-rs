# OrderBook-rs — Per-Symbol Microservices Design

เอกสารนี้ออกแบบ **สถาปัตยกรรมแบบ per-symbol microservices** โดยใช้ OrderBook-rs เป็น matching engine ต่อ service พร้อมวิเคราะห์ข้อดีข้อเสียอย่างละเอียด

---

## 1. หลักการ (Core Principle)

> **1 Symbol = 1 Process = 1 OrderBook Instance = 1 Service**

OrderBook-rs เก็บ state ในหน่วยความจำ (in-memory) ของ `OrderBook<T>` ดังนั้นการ shard by symbol จึงเป็น **natural sharding key** เพราะ:
- Symbol ไม่มี transaction ข้ามกัน (no cross-symbol atomicity needed)
- แต่ละ symbol มี throughput, latency profile, hot/cold cycle ต่างกัน
- Scale แยกกันได้อิสระ

---

## 2. Architecture Overview

```mermaid
flowchart TB
    subgraph Edge[Edge Layer]
        LB[Load Balancer / API Gateway]
        AUTH[Auth / Risk Gateway]
    end

    subgraph Routing[Service Discovery & Routing]
        REG[Service Registry<br/>e.g. Consul, K8s DNS]
        RT[Symbol Router<br/>symbol -> service instance]
    end

    subgraph Matching[Per-Symbol Matching Services]
        SVC1["matching-engine<br/>BTC-USD"]
        SVC2["matching-engine<br/>ETH-USD"]
        SVC3["matching-engine<br/>SOL-USD"]
        SVCN["matching-engine<br/>..."]
    end

    subgraph Persistence[State & Persistence]
        SNAP1[Snapshot Store]
        JOUR1[Journal Store]
        SNAP2[Snapshot Store]
        JOUR2[Journal Store]
    end

    subgraph Bus[Event Bus - NATS JetStream]
        N1[trades.BTCUSD]
        N2[trades.ETHUSD]
        N3[trades.all]
        N4[book.BTCUSD.changes]
        N5[book.ETHUSD.changes]
    end

    subgraph Downstream[Downstream Consumers]
        MK[Market Data Service]
        RISK[Risk Aggregator]
        UI[WebSocket Gateway]
        AUDIT[Audit / Compliance]
    end

    LB --> AUTH
    AUTH --> RT
    RT --> REG
    RT --> SVC1
    RT --> SVC2
    RT --> SVC3
    RT --> SVCN

    SVC1 --> SNAP1
    SVC1 --> JOUR1
    SVC2 --> SNAP2
    SVC2 --> JOUR2

    SVC1 --> N1
    SVC2 --> N2
    SVC3 -->|trades.SOLUSD| NBUS[...]
    SVC1 --> N4
    SVC2 --> N5
    SVC1 --> N3
    SVC2 --> N3

    N1 --> MK
    N2 --> MK
    N3 --> RISK
    N4 --> UI
    N5 --> UI
    N1 --> AUDIT
```

---

## 3. Matching Service — Internal Architecture

```mermaid
flowchart TB
    subgraph MS[Matching Service Process]
        GW[HTTP/WS Gateway<br/>axum]
        OB["OrderBook&lt;T&gt;"<br/>in-memory"]

        GW -->|submit_order| OB
        OB -->|TradeResult| TL[TradeListener]
        OB -->|LevelChange| PL[PriceLevelChangedListener]
        OB -->|State| OST[OrderStateTracker]

        TL --> SER["Arc dyn<br/>EventSerializer"]
        SER --> JSON[JsonEventSerializer]
        SER --> BIN[BincodeEventSerializer]

        TL --> NP[NatsTradePublisher]
        PL --> NBCP[NatsBookChangePublisher]

        OB --> FJ[FileJournal<br/>mmap + CRC32]
        OB --> SNAP[Snapshot Manager<br/>periodic + on-demand]
        OB --> MET[Metrics<br/>Prometheus facade]

        KSK[Kill Switch] -.->|gates| OB
        RSK[Risk Config] -.->|gates| OB
        CLK[Clock] -.->|stamps| OB
    end

    NP -->|JetStream| EXT1[External NATS]
    NBCP -->|JetStream| EXT2[External NATS]
    FJ -->|append-only| DISK[(Disk)]
    SNAP -->|persist| S3[(Object Store<br/>S3/GCS)]
    MET -->|/metrics| PROM[Prometheus]

    HC[Health Check] -->|GET /healthz| GW
    ADM[Admin] -->|kill switch,<br/>risk config| GW
```

**Service Responsibilities:**
| Component | หน้าที่ |
|-----------|--------|
| HTTP/WS Gateway | รับ orders จาก clients, forward ไป OrderBook |
| OrderBook<T> | Matching engine หลัก |
| NATS Publishers | Broadcast events ออกไปภายนอก |
| FileJournal | Append-only persistence (recovery) |
| Snapshot Manager | Periodic snapshot + restore on startup |
| Metrics | Prometheus counters/gauges |
| Health Check | Liveness/readiness probes |
| Admin API | Kill switch, risk config, mass-cancel |

---

## 4. State Management แต่ละ Service

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Restoring: load snapshot from S3
    Starting --> FreshInit: no snapshot found
    Restoring --> Replaying: replay journal since snapshot
    Replaying --> Ready: caught up to journal head
    FreshInit --> Ready: empty OrderBook

    Ready --> Serving: accept orders
    Serving --> Snapshotting: periodic (e.g. every 60s)
    Snapshotting --> Serving: snapshot uploaded to S3
    Serving --> Draining: SIGTERM / scale-down
    Draining --> FinalSnapshot: upload final state
    Draining --> [*]

    Serving --> Crashed: panic / OOM
    Crashed --> Starting: orchestrator restart
```

**Recovery flow:**
1. Service start → load latest snapshot จาก S3
2. Replay journal ตั้งแต่ snapshot timestamp → current
3. Catch up กับ NATS JetStream consumer offset (สำหรับ events ที่อาจหลุด)
4. Ready → accept orders

---

## 5. Cross-Service Communication

```mermaid
sequenceDiagram
    participant C as Client
    participant LB as Load Balancer
    participant RT as Symbol Router
    participant MS as Matching Service<br/>BTC-USD
    participant NATS as NATS JetStream
    participant DS as Downstream

    C->>LB: POST /orders {symbol: "BTC-USD", ...}
    LB->>RT: route(symbol)
    RT->>MS: forward to BTC-USD instance
    MS->>MS: validate + match
    MS-->>RT: 200 OK + ExecReport
    RT-->>LB: 200 OK + ExecReport
    LB-->>C: response

    MS->>NATS: publish trades.BTCUSD
    MS->>NATS: publish book.BTCUSD.changes
    NATS->>DS: deliver to subscribers
```

**Patterns:**
- **Synchronous (Request/Response)**: Client → Gateway → Matching Service
- **Asynchronous (Pub/Sub)**: Matching Service → NATS → Downstream
- **No cross-symbol sync calls** — symbol ไม่พูดคุยกันเอง

---

## 6. Deployment Topology

### 6.1 Kubernetes Example

```mermaid
flowchart TB
    subgraph K8s[Kubernetes Cluster]
        subgraph NS1[Namespace: trading]
            subgraph Deploy1[Deployment: matching-btc-usd]
                P1[Pod 1]
                P2[Pod 2]
                P3[Pod 3]
            end
            subgraph Deploy2[Deployment: matching-eth-usd]
                P4[Pod 4]
                P5[Pod 5]
            end
            SVC1[Service: matching-btc-usd<br/>ClusterIP]
            SVC2[Service: matching-eth-usd<br/>ClusterIP]
        end
    end

    P1 --> SVC1
    P2 --> SVC1
    P3 --> SVC1
    P4 --> SVC2
    P5 --> SVC2

    SVC1 --> PV1[PVC: btc-usd-journal]
    SVC2 --> PV2[PVC: eth-usd-journal]
```

**Resource pattern:**
- 1 Deployment ต่อ symbol (1:1 mapping)
- HPA (Horizontal Pod Autoscaler) scale ตาม CPU, queue depth, หรือ custom metric
- PVC ต่อ symbol สำหรับ journal (sticky to pod)
- Snapshot ไป S3/GCS (shared)

### 6.2 Hot vs Cold Symbols

```mermaid
flowchart LR
    subgraph Hot[Hot Symbols - HPA scaled]
        H1[matching-btc-usd<br/>3-10 pods]
        H2[matching-eth-usd<br/>2-5 pods]
    end

    subgraph Warm[Warm Symbols - fixed 2 pods]
        W1[matching-sol-usd<br/>2 pods]
        W2[matching-ada-usd<br/>2 pods]
    end

    subgraph Cold[Cold Symbols - scale to zero]
        C1[matching-doge-usd<br/>0 pods idle]
        C2[matching-xrp-usd<br/>0 pods idle]
    end
```

**ข้อดี:** scale hot symbols แยก cold symbols — ประหยัด cost

---

## 7. ข้อดี (Pros)

### ✅ 1. Independent Scaling
```mermaid
flowchart LR
    A[Symbol A] -->|10K ops/s| P1[10 pods]
    B[Symbol B] -->|100 ops/s| P2[2 pods]
    C[Symbol C] -->|1K ops/s| P3[3 pods]
```
แต่ละ symbol scale ตาม load จริง — BTC อาจใช้ 10 pods, XRP แค่ 2 pods

### ✅ 2. Fault Isolation
Symbol หนึ่ง crash/oom ไม่ทำให้ symbols อื่นล่ม — blast radius จำกัด

### ✅ 3. Independent Deployment
Deploy BTC-USD version ใหม่ โดยไม่กระทบ ETH-USD — canary/blue-green ต่อ symbol

### ✅ 4. Hot/Cold Optimization
Symbol ที่ trade เยอะ scale up, symbol เงียบ scale to zero → ประหยัด cost

### ✅ 5. Technology Flexibility
Symbol นึงต้องการ feature X อีก symbol ไม่ต้อง — deploy คนละ version

### ✅ 6. Clear Ownership
ทีม A ดูแล BTC-USD, ทีม B ดูแล ETH-USD — single team per service

### ✅ 7. Natural Sharding
Symbol = natural partition key, ไม่ต้องคิดเรื่อง distributed transactions

### ✅ 8. Geographic Distribution
Symbol นึงรันที่ Asia, อีก symbol ที่ US — colocate กับ matching clients

---

## 8. ข้อเสีย (Cons)

### ❌ 1. Operational Complexity
```mermaid
flowchart TB
    A[Service 1] --> M[Monitor]
    B[Service 2] --> M
    C[Service 3] --> M
    D[Service 4] --> M
    N[Service N] --> M
```
ถ้ามี 100 symbols = 100 services → overhead ของ monitoring, deployment, networking สูงขึ้น

### ❌ 2. Cross-Symbol Queries ยาก
```mermaid
flowchart LR
    A[matching-btc-usd] -.->|impossible| C[Cross-symbol analytics]
    B[matching-eth-usd] -.->|impossible| C
```
- VWAP ข้าม symbols? ต้อง aggregate จาก NATS
- Net position across symbols? ต้อง external service

### ❌ 3. Cross-Symbol Risk Management
```mermaid
flowchart LR
    R[User U123] -->|submit BTC| A[matching-btc]
    R -->|submit ETH| B[matching-eth]
    A -.->|no shared state| B
```
ถ้าต้อง enforce "max exposure รวม 1M USD ทุก symbol" → ต้อง external risk service

### ❌ 4. Latency ข้าม Services
- Local function call: ~10 ns
- In-process via BookManager: ~100 ns
- Cross-process via NATS: ~10-100 µs
- Cross-service via gRPC: ~100-500 µs

### ❌ 5. State Replication Overhead
- Snapshot upload/download ต่อ symbol
- Journal size scales with throughput
- 100 symbols × 60s snapshot = 100 S3 uploads/min

### ❌ 6. Network Failure Modes
- NATS down → events หาย (mitigated ด้วย JetStream durable)
- Network partition → service อาจ split-brain
- Need circuit breaker, retry, timeout

### ❌ 7. Cold Start Latency
- Scale from 0 → 1 pod ต้อง load snapshot + replay journal
- ถ้า journal ใหญ่ → ใช้เวลานาน

### ❌ 8. Cost
- แต่ละ pod overhead (CPU baseline, RAM baseline)
- NATS cluster, S3 storage, monitoring per service

---

## 9. Trade-off Matrix

| หัวข้อ | Single Process + BookManager | Per-Symbol Microservice |
|--------|------------------------------|-------------------------|
| **Latency** | ✅ ดีที่สุด (~100 ns) | ❌ +10-100 µs cross-service |
| **Throughput** | ⚠️ จำกัดด้วย 1 เครื่อง | ✅ Scale ตามต้องการ |
| **Fault isolation** | ❌ 1 symbol crash = ทั้งหมดล่ม | ✅ blast radius จำกัด |
| **Hot symbol scaling** | ❌ scale ทั้งหมด | ✅ scale เฉพาะ hot |
| **Cold symbol cost** | ❌ เปิดตลอด | ✅ scale to zero |
| **Cross-symbol query** | ✅ ง่าย (in-process) | ❌ ต้อง aggregate จาก NATS |
| **Cross-symbol risk** | ✅ ง่าย | ❌ ต้อง external service |
| **Operational cost** | ✅ ต่ำ | ❌ สูง (N services) |
| **Deployment** | ⚠️ 1 unit ต้อง deploy ทั้งหมด | ✅ ต่อ symbol อิสระ |
| **Team ownership** | ⚠️ ทีมเดียว | ✅ แยกทีมได้ |
| **Geo distribution** | ❌ ที่เดียว | ✅ ต่อ symbol ได้ |

---

## 10. เมื่อไหร่ควรใช้

```mermaid
flowchart TD
    Q1{กี่ symbols?}
    Q1 -->|<10| A1[Single Process + BookManager]
    Q1 -->|10-100| A2{Hot/Cold mix?}
    Q1 -->|100+| A3[Per-Symbol Microservice]

    A2 -->|มี cold เยอะ| A3
    A2 -->|ทุก symbol hot ใกล้เคียงกัน| A1

    Q2{ต้องการ fault isolation?}
    Q2 -->|Yes| A3
    Q2 -->|No| A1

    Q3{ทีม > 1?}
    Q3 -->|Yes| A3
    Q3 -->|No| A1
```

### Decision Rule
| สถานการณ์ | คำแนะนำ |
|-----------|---------|
| **< 10 symbols, ทีมเดียว, load ใกล้กัน** | Single process + BookManager |
| **10-50 symbols, มี cold/warm** | Hybrid: hot symbols เป็น services, cold รวม service นึง |
| **50-200 symbols, multi-team** | Per-symbol microservice |
| **200+ symbols, regulated, multi-region** | Per-symbol microservice + dedicated NATS cluster |

---

## 11. Hybrid Architecture (Middle Ground)

```mermaid
flowchart TB
    subgraph H1[Hot Tier - Per-Symbol Service]
        S1["matching-btc-usd<br/>dedicated"]
        S2["matching-eth-usd<br/>dedicated"]
    end

    subgraph H2[Warm Tier - Grouped Service]
        G1["matching-warm-tier<br/>SOL, ADA, DOT, AVAX<br/>(BookManager)"]
    end

    subgraph H3[Cold Tier - Single Service]
        C1["matching-cold-tier<br/>100+ symbols<br/>(BookManager)"]
    end

    subgraph Bus[NATS JetStream]
        N[trades.* / book.*]
    end

    S1 --> N
    S2 --> N
    G1 --> N
    C1 --> N
```

**ข้อดีของ Hybrid:**
- Hot symbols ได้ isolation + low latency
- Cold symbols share resource → ประหยัด
- Scale tier ตามความเหมาะสม

---

## 12. Implementation Roadmap

### Phase 1: Single Process (Week 1-2)
```rust
// ใช้ BookManager
let mut mgr = BookManagerStd::new();
mgr.add_book("BTC-USD");
mgr.add_book("ETH-USD");
mgr.start_trade_processor()?;
```

### Phase 2: Add NATS (Week 3)
```rust
// เปิด feature = "nats"
let trade_pub = NatsTradePublisher::new(jetstream, "trades", handle);
book.trade_listener = Some(trade_pub.into_listener());
```

### Phase 3: Add Persistence (Week 4)
```rust
// เปิด feature = "journal"
let journal = FileJournal::open("journal.log")?;
// periodic snapshot
book.create_snapshot_package();
```

### Phase 4: Containerize (Week 5)
```dockerfile
FROM rust:1.95 AS builder
WORKDIR /app
COPY . .
RUN cargo build --release --features "nats,journal,metrics"

FROM debian:bookworm-slim
COPY --from=builder /app/target/release/matching-engine /usr/local/bin/
ENV SYMBOL=BTC-USD
ENTRYPOINT ["matching-engine"]
```

### Phase 5: K8s Deployment (Week 6-8)
```yaml
# matching-btc-usd.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: matching-btc-usd
spec:
  replicas: 3
  template:
    spec:
      containers:
      - name: engine
        env:
        - name: SYMBOL
          value: "BTC-USD"
        - name: NATS_URL
          value: "nats://nats.trading:4222"
        - name: S3_BUCKET
          value: "matching-snapshots"
        resources:
          requests: {cpu: "2", memory: "8Gi"}
          limits:   {cpu: "8", memory: "16Gi"}
        volumeMounts:
        - name: journal
          mountPath: /var/journal
      volumes:
      - name: journal
        persistentVolumeClaim: {claimName: btc-usd-journal}
```

---

## 13. Failure Modes & Mitigation

```mermaid
flowchart TB
    subgraph Failures[Failure Modes]
        F1[Service Crash]
        F2[Network Partition]
        F3[NATS Down]
        F4[Snapshot Corruption]
        F5[Clock Skew]
    end

    subgraph Mitigation[Mitigation]
        M1[K8s restart + replay journal]
        M2[Circuit breaker + idempotency]
        M3[Local journal buffer + replay]
        M4[CRC32 verify + version fallback]
        M5[NTP + monotonic clock trait]
    end

    F1 --> M1
    F2 --> M2
    F3 --> M3
    F4 --> M4
    F5 --> M5
```

| Failure | Detection | Mitigation |
|---------|-----------|------------|
| Service crash | K8s liveness probe | Auto restart + replay journal |
| OOM | Memory limit | HPA scale + alert |
| NATS down | Health check | Local buffer, retry with backoff |
| Disk full | Disk pressure | Compact journal, offload to S3 |
| Snapshot corrupt | CRC32 mismatch | Use previous snapshot + full journal replay |
| Split brain | Engine seq mismatch | Reject updates, force reconcile |

---

## 14. Observability

```mermaid
flowchart LR
    subgraph Each[Per-Service]
        LOG[Structured Logs]
        MET[Metrics]
        TRC[Traces]
    end

    LOG -->|Fluentd/Loki| S1[Log Store]
    MET -->|Prometheus| S2[TSDB]
    TRC -->|Jaeger/Tempo| S3[Trace Store]

    S1 --> GRAF[Grafana Dashboard]
    S2 --> GRAF
    S3 --> GRAF

    GRAF --> SLO[SLO Dashboard]
    GRAF --> ALERT[Alertmanager]
```

**Per-service metrics (scrape from `/metrics`):**
- `orderbook_trades_total`
- `orderbook_rejects_total{reason}`
- `orderbook_depth_levels_bid/ask`
- `engine_seq` (monotonic per service)
- `nats_publish_count`, `nats_error_count`
- Custom: `submit_order_latency_seconds`, `match_latency_seconds`

---

## 15. Verdict — สรุปคำแนะนำ

### ✅ Per-Symbol Microservice **เหมาะ** เมื่อ
- มี **> 50 symbols** ที่มี load ต่างกันมาก
- **Hot/Cold mix** ชัดเจน (cold symbols scale to zero ได้)
- **Fault isolation** เป็น hard requirement (regulated, mission-critical)
- **Multi-team** ownership
- **Multi-region** deployment
- ต้องการ **independent deployment cadence** ต่อ symbol

### ❌ Per-Symbol Microservice **ไม่เหมาะ** เมื่อ
- < 10 symbols ที่ load ใกล้กัน
- ต้องการ **cross-symbol atomic queries** (e.g. multi-leg orders, basket)
- **Cross-symbol risk** enforcement real-time (margin, exposure)
- **Latency budget** < 10 µs ระหว่าง symbols
- ทีมเล็ก + operational maturity ต่ำ
- **Cost-sensitive** startup (overhead ต่อ pod สูง)

### 🎯 Sweet Spot
> **Hybrid Architecture**: hot symbols → dedicated services, warm symbols → grouped services, cold symbols → shared service

---

## 16. อ้างอิงไฟล์ใน Repo

| Path | ใช้สำหรับ |
|------|----------|
| `src/orderbook/manager.rs` | `BookManager` — single-process multi-symbol |
| `src/orderbook/nats.rs` | NATS trade publisher (cross-service events) |
| `src/orderbook/nats_book_change.rs` | NATS book change publisher (batched) |
| `src/orderbook/snapshot.rs` | Snapshot/Restore (cross-instance state) |
| `src/orderbook/sequencer/file_journal.rs` | Durable journal (recovery) |
| `src/orderbook/sequencer/replay.rs` | ReplayEngine (catch-up) |
| `src/orderbook/risk.rs` | Per-account risk (cross-symbol → external) |
| `doc/CONNECTIVITY_TH.md` | Protocol selection guide |
| `doc/ARCHITECTURE_TH.md` | Engine internals |
