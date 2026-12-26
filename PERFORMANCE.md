# Buyora Redis Cache-Aside Performance Benchmark

> [!IMPORTANT]
> **Scope & Validity Caveats**
> - **Rate limiting is bypassed** (`RATE_LIMIT_BYPASS=true` with `NODE_ENV=test`, and Nginx `limit_req` removed only in `perf/nginx.perf.conf`). Express refuses to activate `RATE_LIMIT_BYPASS` when `NODE_ENV=production`.
> - **Local isolated stack only:** Results were measured against local `mongo:7` and `redis:7-alpine` containers on a single Docker bridge network. They **do not predict latency or throughput with MongoDB Atlas or Upstash Redis**, where internet/TLS round-trips dominate.
> - **Small working set:** The entire seeded dataset (**8.40 MB uncompressed**, **1.36 MB compressed**) fits inside MongoDB's WiredTiger memory cache, which **favours the uncached MongoDB baseline**.
> - **Pilot excluded:** Pilot runs (`perf/results/pilot/`) were used solely to locate saturation points and validate harness telemetry; none appear in the tables or claims below.
> - **Pre- vs post-`estimatedDocumentCount()` scope:** Commit `1b70a26` replaced `countDocuments()` with `estimatedDocumentCount()` for unfiltered listing. Only the 18-run `listing` matrix was re-run on `1b70a26` ([perf/results/listing-estcount/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/listing-estcount/)). `detail` does not call count, so it is unaffected. `mixed-0.1`, `mixed-5`, `cold-cache` (`listing`), and `diag-skip` ran **before** `1b70a26` (with `countDocuments()` issuing a 10,000-doc `COLLSCAN` on every listing miss) and are labeled accordingly.
> - The pre-existing untracked `benchmark/` directory was left untouched and none of its numbers are used here.

---

## 1. Executive Summary & Resume Bullet

Two separate optimizations mattered on Buyora's product APIs:
1. **Fixing `countDocuments()` → `estimatedDocumentCount()` (`1b70a26`):** Mongoose 8's `countDocuments()` sent an aggregation `$match` + `$group` pipeline executing a full **10,000-doc `COLLSCAN`** (`7 ms`) on every listing miss. Switching to `estimatedDocumentCount()` (`{ count: "products" }`, `RECORD_STORE_FAST_COUNT`, `0` docs examined, `0 ms`) cut uncached `listing` `p50` by **59.1%** at 50 RPS (`10.84 → 4.43 ms`) and **64.5%** at 100 RPS (`10.98 → 3.90 ms`), and cut `mongo-perf` CPU by **77.6% / 82.8%** (`0.46c → 0.10c` at 50 RPS, `1.01c → 0.17c` at 100 RPS) before Redis was even enabled.
2. **Redis cache-aside (600 s TTL):** Evaluated only on **eligible non-saturated, non-invalidated (`OK` vs `OK`) pairs**:
   - **`listing` @ 50 RPS (post-`1b70a26`, `91.6%` app hit):** `p50` **4.43 → 2.75 ms (-38.0%)**, `p95` **9.93 → 9.66 ms (-2.7%)**, `p99` **11.31 → 12.94 ms (+14.4%)**, MongoDB queries **5,895 → 488 (-91.7%)**, Mongo CPU **0.10c → 0.03c (-72.6%)**.
   - **`listing` @ 100 RPS (post-`1b70a26`, `96.0%` app hit):** `p50` **3.90 → 2.52 ms (-35.4%)**, `p95` **8.67 → 3.97 ms (-54.2%)**, `p99` **10.16 → 11.51 ms (+13.3%)**, MongoDB queries **11,779 → 464 (-96.1%)**, Mongo CPU **0.17c → 0.03c (-85.0%)**.
   - **`detail` @ 100 RPS (`84.0%` app hit):** `p50` **3.18 → 2.09 ms (-34.3%)**, `p95` **3.84 → 4.66 ms (+21.1%)**, `p99` **4.64 → 5.34 ms (+15.2%)**, MongoDB queries **11,783 → 1,885 (-84.0%)**, Mongo CPU **0.07c → 0.02c (-74.0%)**.
   - **`detail` @ 250 RPS (`88.2%` app hit):** `p50` **2.89 → 1.82 ms (-36.9%)**, `p95` **5.71 → 4.23 ms (-25.9%)**, `p99` **42.32 → 11.25 ms (-73.4%)**, MongoDB queries **29,418 → 3,429 (-88.3%)**, Mongo CPU **0.15c → 0.02c (-83.2%)**.
   - **`mixed-5` @ 50 RPS (pre-`1b70a26`, 5% writes, `51.4%` app hit / `23.5%` list hit):** `p50` **6.41 → 4.27 ms (-33.3%)**, while tail latency **regressed** (`p95`: **12.23 → 14.04 ms, +14.8%**; `p99`: **14.36 → 17.01 ms, +18.4%**). MongoDB queries **5,902 → 3,029 (-48.7%)**, Mongo CPU **0.26c → 0.19c (-24.1%)**.

*(No latency improvement claims are made for any `SATURATED` or `INVALID` cell — including `listing` 250 OFF, `detail` 500 OFF/ON, `mixed-0.1` 100/175/250 OFF, and `mixed-5` 100 ON / 200 OFF/ON.)*

### Resume Bullet (measured, non-saturated `OK` vs `OK` values only)
> Benchmarked Buyora's Express/MongoDB/Redis product APIs across a 10,000-product local Docker Compose catalog with k6 (constant-arrival-rate, 80/20 skew, 3 alternating 2-min runs); caught a `countDocuments()` full `COLLSCAN` (10,000 docs/req) and replaced it with `estimatedDocumentCount()` (`-64.5%` uncached listing `p50` and `-82.8%` Mongo CPU at 100 RPS), then measured Redis cache-aside cutting `GET /api/product/:id` latency at 250 RPS (`88.2%` hit) by 36.9%/25.9%/73.4% (`p50`/`p95`/`p99`: 2.89→1.82, 5.71→4.23, 42.32→11.25 ms) and MongoDB queries by 88.3% (29,418→3,429 per 2 min), while surfacing a `p99` +18.4% regression under 5% writes at 50 RPS.

---

## 2. Environment & Hardware

| Component | Measured Specification |
|---|---|
| Host OS | Microsoft Windows 11 Home Single Language |
| Host CPU / RAM | AMD Ryzen 5 3550H with Radeon Vega Mobile Gfx (4C / 8T), 13.88 GB RAM |
| Docker Desktop | Server `29.9.2`, allocated `8 CPUs`, `7,205,457,920 bytes` (~6.71 GiB RAM) |
| Backend runtime | Node.js `v20.20.2` (`node:20-alpine`), Express 5, Mongoose 8 (`NODE_ENV=test`) |
| Database | MongoDB `v7.0.50` (`mongo:7`), isolated container DB `e-commerce` |
| Cache | Redis `v7.4.12` (`redis:7-alpine`, `--save "" --appendonly no`) |
| Reverse proxy | Nginx `1.31.11` (`nginx:alpine`) |
| Load generator | `grafana/k6:2.4.0` (`go1.27.3`, `linux/amd64`) on Compose network → `http://nginx-perf` |
| Branch / commits | `perf/load-test`: `630a355` (PUT + invalidation), `d2d0a23` (perf flags + Compose), `02624f7` (initial matrix), `1b70a26` (`estimatedDocumentCount()`) |

### Container Resource Limits ([docker-compose.perf.yml](file:///D:/WebDevelopment/Projects/E-Commerce/docker-compose.perf.yml))

| Service | CPU Limit | Memory Limit | Notes |
|---|---:|---:|---|
| `mongo-perf` | `1.5` | `1536m` | `mongosh` healthcheck set to `interval: 1h` post-startup (`start_interval: 2s`) |
| `redis-perf` | `0.5` | `256m` | Persistence disabled (`--save "" --appendonly no`) |
| `backend` | `1.0` | `512m` | `NODE_ENV=test`, dummy payment/Cloudinary keys, no `.env`, `1h` healthcheck |
| `nginx-perf` | `0.5` | `128m` | `gzip on` (`gzip_min_length 1000`), `limit_req` removed, `keepalive 64` |
| `k6` | `2.0` | `1536m` | Targets `http://nginx-perf`, HTTP request timeout `5s`, `maxVUs` capped at `600` |

**Difference from production Nginx ([frontend/nginx.conf](file:///D:/WebDevelopment/Projects/E-Commerce/frontend/nginx.conf) vs [nginx.perf.conf](file:///D:/WebDevelopment/Projects/E-Commerce/perf/nginx.perf.conf)):**
1. `limit_req_zone` and `limit_req` (10 r/s, burst 20) removed for load testing only.
2. **Upstream `keepalive 64` with `proxy_set_header Connection ""`** enabled in `nginx.perf.conf` (production `frontend/nginx.conf` sets `Connection 'upgrade'`, disabling upstream keepalive pooling).
3. `gzip on` with identical `gzip_types` and `gzip_min_length 1000` kept unchanged.

---

## 3. Dataset, Indexes & Query Plans (`explain("executionStats")`)

Seeded deterministically and idempotently by [perf/seed.js](file:///D:/WebDevelopment/Projects/E-Commerce/perf/seed.js) into `mongo-perf` (`mongodb://mongo-perf:27017/e-commerce`, leaving `backend/config/mongodb.js` untouched):
- **Idempotency verified:** Run 1 `inserted=10000, alreadyPresent=0`; Run 2 `inserted=0, alreadyPresent=10000`.
- **Collection stats (`products`):** `10,000` docs, `avgObjSizeBytes: 840`, `dataSizeBytes: 8,404,978` (8.40 MB), `storageSizeBytes: 1,355,776` (1.36 MB compressed), `totalIndexSizeBytes: 270,336`.
- **Indexes (identical in both cache modes):** `_id_`, `createdAt_-1`, `category_1`, `subCategory_1`, `category_1_subCategory_1`.
- **Staggered timestamps:** `createdAt` spaced 10 s apart backward from `2026-01-01T00:00:00.000Z` for tie-free pagination.

### Exact Count Command Correction ([explain-count.mjs](file:///D:/WebDevelopment/Projects/E-Commerce/perf/explain-count.mjs), [explain-count.raw.txt](file:///D:/WebDevelopment/Projects/E-Commerce/perf/explain-count.raw.txt))

An earlier audit mistakenly ran `explain` on `{ count: "products", query: {} }` instead of the command Mongoose 8 actually sends. Capturing wire commands with `monitorCommands: true` revealed:

| Mongoose Method | Actual Wire Command | Winning Plan | `nReturned` | `totalKeysExamined` | `totalDocsExamined` | `executionTimeMillis` |
|---|---|---|---:|---:|---:|---:|
| `productModel.countDocuments()` *(pre-`1b70a26`)* | `{ aggregate: "products", pipeline: [{ $match: {} }, { $group: { _id: 1, n: { $sum: 1 } } }], cursor: {} }` | **`COLLSCAN`** → `$group` | 10,000 (cursor) / 1 (`$group`) | 0 | **10,000** | **7 ms** (`works: 10,001`) |
| `productModel.estimatedDocumentCount()` *(`1b70a26`+)* | `{ count: "products" }` | **`RECORD_STORE_FAST_COUNT`** | 0 (count in `nCounted: 10000`) | 0 | **0** | **0 ms** (`works: 1`) |

*Tradeoff:* `estimatedDocumentCount()` reads collection metadata and can be slightly approximate after unclean shutdowns or during chunk migrations on sharded clusters; it is appropriate for Buyora's unfiltered storefront pagination.

### Read Query Plans ([explain.json](file:///D:/WebDevelopment/Projects/E-Commerce/perf/explain.json))

| Query | Winning Plan | `nReturned` | `totalKeysExamined` | `totalDocsExamined` | `executionTimeMillis` (Run 1 / Run 2) |
|---|---|---:|---:|---:|---:|
| `listPage1` (`skip 0, limit 10`) | `LIMIT <- FETCH <- IXSCAN(createdAt_-1)` | 10 | 10 | 10 | 0 / 0 |
| `listPage20` (`skip 190, limit 10`) | `LIMIT <- FETCH <- SKIP <- IXSCAN(createdAt_-1)` | 10 | 200 | 10 | 0 / 0 |
| `listPage500` (`skip 4990, limit 10`) | `LIMIT <- FETCH <- SKIP <- IXSCAN(createdAt_-1)` | 10 | 5,000 | 10 | 8 / 4 |
| `detailById` (`_id`) | `IDHACK` | 1 | 1 | 1 | 0 / 0 |

---

## 4. Methodology & Validity Rules

- **Workloads ([perf/k6/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/k6/)):**
  - `listing`: `GET /api/product/list?page=P&limit=10` — 80% pages `1–20`, 20% pages `1–1000`.
  - `detail`: `GET /api/product/:id` — 80% `hotIds` (2,000 IDs, 20%), 20% `coldIds` (8,000 IDs, 80%).
  - `mixed-0.1`: 99.9% reads (50/50 skewed listing + detail), 0.1% `PUT /api/product/:id` admin updates.
  - `mixed-5`: 95% reads (50/50 skewed listing + detail), 5% `PUT /api/product/:id` admin updates.
  - **Disjoint write pool:** 600 IDs (`hotIds[0..599]`), mapped 1 per VU (`(vu.idInTest - 1) % 600`). Reads still hit those IDs. Read-after-update (RAU) checks classify failures into `httpErr`, `staleRedis`, and `staleMongo` (tagged `phase:rau` so read latency distributions stay clean).
- **Execution protocol:**
  - `FLUSHALL` on Redis before every run.
  - Hot keys pre-warmed identically across `CACHE_ENABLED=false` and `true`.
  - Single k6 invocation per run: **30 s warm-up** (excluded from metrics) + **120 s measured** (`constant-arrival-rate`).
  - **3 repeats per cell**, alternating mode order (`r1`: OFF→ON, `r2`: ON→OFF, `r3`: OFF→ON).
  - `CACHE_ENABLED` controls cache reads and fills only; writes **always** invalidate (`DEL product:<id>` + `INCR products:list:version`).
  - MongoDB `opcounters` collected from a **separate unthrottled probe container** ([opcounters.js](file:///D:/WebDevelopment/Projects/E-Commerce/perf/opcounters.js)).
  - cgroup v2 `/sys/fs/cgroup/cpu.stat` collected at measured-window start and end for all 5 containers including `k6`.
- **Classification rules:**
  - **`SATURATED`:** `>1%` dropped iterations or `>1%` errors in any repeat → **excluded from latency improvement claims**.
  - **`INVALID`:** `k6` or `nginx-perf` CPU throttling `>=5%` in any repeat → **excluded from cache-comparison improvement claims**.
  - **Primary hit ratio:** App-level (`source: "redis"` ÷ total reads). Redis `INFO stats` hit ratio is **diagnostic only**.

### Cache-Aside Race Documentation
- **Detail (`product:<id>`):** Subject to the classic cache-aside race — an in-flight `GET` miss reading pre-update data from MongoDB can execute `setEx` *after* `updateProduct`/`removeProduct` runs `DEL product:<id>`, re-populating stale data until the 600 s TTL expires.
- **Listing (`products:v<N>:<page>:<limit>`):** Uses `INCR products:list:version` on writes without `SCAN`. An in-flight miss writes under the version it read before the write, which is harmlessly orphaned once `INCR` advances the version; orphaned keys remain until the 600 s TTL expires.

---

## 5. `listing` Before vs After `estimatedDocumentCount()` (`1b70a26`)

Comparing original `listing` runs ([perf/results/final/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/final/), `countDocuments()` = 10,000-doc `COLLSCAN`) against the 18-run re-run ([perf/results/listing-estcount/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/listing-estcount/), `estimatedDocumentCount()` = `RECORD_STORE_FAST_COUNT`). Median of 3 runs:

| RPS | Cache | Status (Before → After) | Ach RPS (Before → After) | p50 ms (Before → After) | p95 ms (Before → After) | p99 ms (Before → After) | Mongo Cores / Thr % (Before → After) |
|---:|---|---|---|---|---|---|---|
| 50 | OFF | OK → **OK** | 50.0 → 50.0 | 10.84 → **4.43** (-59.1%) | 12.24 → **9.93** (-18.8%) | 14.68 → **11.31** (-23.0%) | 0.46c / 0.0% → **0.10c / 0.0%** (-77.6%) |
| 50 | ON | OK → **OK** | 50.0 → 50.0 | 2.72 → 2.75 | 13.45 → **9.66** | 14.77 → **12.94** | 0.06c / 0.0% → 0.03c / 0.0% |
| 100 | OFF | OK → **OK** | 99.9 → 100.0 | 10.98 → **3.90** (-64.5%) | 163.31 → **8.67** (-94.7%) | 562.68 → **10.16** (-98.2%) | 1.01c / 10.7% → **0.17c / 0.0%** (-82.8%) |
| 100 | ON | INVALID\* → **OK** | 100.0 → 100.0 | 2.58 → 2.52 | 4.71 → 3.97 | 14.40 → 11.51 | 0.06c / 0.0% → 0.03c / 0.0% |
| 250 | OFF | SATURATED → SATURATED | 118.1 → 242.2 | *(SATURATED: 3106.06 → 443.09)* | *(SATURATED: 3693.18 → 5000.37)* | *(SATURATED: 4117.24 → 5001.00)* | 1.43c / 98.2% → **0.38c / 0.0%** *(now backend-bound: 0.96c / 96.4%)* |
| 250 | ON | SATURATED → **OK** | 250.0 → 250.0 | 2.18 → 2.20 | 4.21 → 3.79 | 26.04 → 20.45 | 0.03c / 0.0% → 0.01c / 0.0% |

*Key insight:* Removing the 10,000-doc `COLLSCAN` **shifted `listing` 250 RPS OFF's bottleneck completely from MongoDB (`98.2%` throttled) to Node.js `backend` (`96.4%` throttled)** and raised achieved throughput from `118.1` to `242.2` RPS (still `SATURATED` at `18.97%` errors, `3.11%` dropped — no latency improvement claimed).

![listing count fix before vs after](perf/charts/listing-count-fix-before-after.svg)

---

## 6. Main Benchmark Matrix (3 Repeats, Median (Min–Max))

- **`listing` rows** are from the **post-`1b70a26`** re-run ([perf/results/listing-estcount/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/listing-estcount/)).
- **`detail`, `mixed-0.1`, `mixed-5` rows** are from [perf/results/final/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/final/) (`detail` is unaffected by `1b70a26`; **`mixed-0.1` and `mixed-5` ran pre-`1b70a26` with `countDocuments()`**).

### 6.1 Throughput, Overall Latency & Hit Ratios

| Scenario | RPS | Cache | Count Query | Status | Ach RPS | p50 (ms) | p95 (ms) | p99 (ms) | Err % | Drop % | App Hit | Redis Diag |
|---|---:|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| `listing` | 50 | OFF | `estimated` | **OK** | 50.0 (50.0–50.0) | 4.43 (4.35–4.46) | 9.93 (9.93–9.95) | 11.31 (11.23–11.35) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `listing` | 50 | ON | `estimated` | **OK** | 50.0 (50.0–50.0) | 2.75 (2.73–2.78) | 9.66 (9.59–10.14) | 12.94 (12.91–13.09) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 91.6% (91.5–91.7) | 45.9% |
| `listing` | 100 | OFF | `estimated` | **OK** | 100.0 (100.0–100.0) | 3.90 (3.87–3.90) | 8.67 (8.67–8.72) | 10.16 (10.11–10.26) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `listing` | 100 | ON | `estimated` | **OK** | 100.0 (100.0–100.0) | 2.52 (2.51–2.54) | 3.97 (3.85–4.03) | 11.51 (11.48–11.52) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 96.0% (95.9–96.1) | 48.0% |
| `listing` | 250 | OFF | `estimated` | SATURATED | 242.2 (242.2–244.3) | 443.09 (436.55–584.09) | 5000.37 (5000.33–5000.38) | 5001.00 (5000.93–5001.12) | 18.97% (18.77–19.16) | 3.11% (2.29–3.13) | 0.0% | — |
| `listing` | 250 | ON | `estimated` | **OK** | 250.0 (250.0–250.0) | 2.20 (2.18–2.24) | 3.79 (3.75–3.94) | 20.45 (16.57–22.86) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 99.3% (99.3–99.3) | 49.7% |
| `detail` | 100 | OFF | n/a | **OK** | 100.0 (100.0–100.0) | 3.18 (3.17–3.21) | 3.84 (3.83–3.86) | 4.64 (4.39–4.64) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `detail` | 100 | ON | n/a | **OK** | 100.0 (100.0–100.0) | 2.09 (2.09–2.10) | 4.66 (4.65–4.69) | 5.34 (5.34–5.39) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 84.0% (83.5–84.1) | 84.0% |
| `detail` | 250 | OFF | n/a | **OK** | 250.0 (250.0–250.0) | 2.89 (2.88–2.94) | 5.71 (5.16–6.73) | 42.32 (40.40–48.88) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `detail` | 250 | ON | n/a | **OK** | 250.0 (250.0–250.0) | 1.82 (1.80–1.83) | 4.23 (4.20–4.26) | 11.25 (9.94–15.01) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 88.2% (88.2–88.4) | 88.3% |
| `detail` | 500 | OFF | n/a | SATURATED | 328.3 (321.7–339.4) | 504.86 (459.14–522.05) | 5020.54 (5020.52–5115.99) | 5326.13 (5319.93–5545.17) | 21.34% (20.93–23.18) | 34.28% (31.43–35.39) | 0.0% | — |
| `detail` | 500 | ON | n/a | INVALID† | 498.7 (490.6–500.0) | 3.75 (1.97–4.55) | 216.56 (34.04–302.65) | 1180.11 (97.48–1502.74) | 0.00% (0.00–0.52) | 0.27% (0.00–1.89) | 92.8% (92.8–92.9) | 92.9% |
| `mixed-0.1` | 100 | OFF | `COLLSCAN` | SATURATED | 100.0 (98.8–100.0) | 10.04 (10.02–11.30) | 27.33 (17.38–352.29) | 101.90 (47.39–946.98) | 0.00% (0.00–0.12) | 0.00% (0.00–1.17) | 0.0% | — |
| `mixed-0.1` | 100 | ON | `COLLSCAN` | **OK** | 100.0 (100.0–100.0) | 2.58 (2.54–2.82) | 13.42 (13.03–15.69) | 18.90 (14.95–23.30) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 80.2% (L:77.9% / D:82.5%) | 86.8% |
| `mixed-0.1` | 175 | OFF | `COLLSCAN` | SATURATED | 173.6 (171.8–175.0) | 11.03 (9.78–32.79) | 771.17 (19.25–981.47) | 1345.13 (62.88–2144.16) | 0.00% (0.00–0.55) | 0.81% (0.00–1.81) | 0.0% | — |
| `mixed-0.1` | 175 | ON | `COLLSCAN` | **OK** | 175.0 (175.0–175.0) | 2.28 (2.25–2.34) | 12.43 (12.19–13.16) | 22.14 (21.75–31.79) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 81.3% (L:79.2% / D:83.3%) | 87.4% |
| `mixed-0.1` | 250 | OFF | `COLLSCAN` | SATURATED | 196.3 (192.9–198.0) | 1434.20 (774.41–1649.34) | 5000.25 (4999.74–5000.55) | 5001.76 (5000.77–5002.59) | 15.20% (7.18–23.98) | 21.50% (20.80–22.83) | 0.0% | — |
| `mixed-0.1` | 250 | ON | `COLLSCAN` | SATURATED | 247.5 (225.7–250.0) | 2.67 (2.64–3.43) | 161.88 (22.38–1094.06) | 857.23 (62.96–5000.65) | 0.00% (0.00–3.25) | 0.99% (0.00–9.73) | 81.4% (L:78.3% / D:84.4%) | 87.5% |
| `mixed-5` | 50 | OFF | `COLLSCAN` | **OK** | 50.0 (50.0–50.0) | 6.41 (6.22–6.55) | 12.23 (12.15–12.32) | 14.36 (14.00–15.29) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `mixed-5` | 50 | ON | `COLLSCAN` | **OK** | 50.0 (50.0–50.0) | 4.27 (4.17–4.36) | 14.04 (13.95–14.20) | 17.01 (15.68–18.34) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 51.4% (L:23.5% / D:80.5%) | 65.6% |
| `mixed-5` | 100 | OFF | `COLLSCAN` | **OK** | 100.0 (100.0–100.0) | 6.53 (5.95–6.79) | 14.36 (14.22–16.73) | 31.65 (26.45–52.25) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — |
| `mixed-5` | 100 | ON | `COLLSCAN` | SATURATED | 100.0 (95.8–100.0) | 4.85 (4.84–4.93) | 20.06 (16.14–20.11) | 129.35 (33.10–1239.41) | 0.00% (0.00–0.22) | 0.00% (0.00–4.17) | 51.4% (L:22.0% / D:81.7%) | 65.3% |
| `mixed-5` | 200 | OFF | `COLLSCAN` | SATURATED | 186.5 (173.5–189.3) | 749.08 (504.32–988.30) | 2216.37 (1839.60–5000.19) | 5000.22 (5000.13–5002.54) | 2.74% (1.59–10.98) | 6.77% (5.38–13.24) | 0.0% | — |
| `mixed-5` | 200 | ON | `COLLSCAN` | SATURATED | 197.4 (194.6–200.0) | 45.24 (12.06–317.00) | 1454.95 (83.41–2100.91) | 1913.85 (190.68–2661.64) | 0.00% (0.00–0.00) | 1.31% (0.00–2.73) | 45.6% (L:8.6% / D:82.8%) | 61.6% |

*\*Pre-`1b70a26` `listing_100rps_cache-on_r3` saw all 5 containers throttle together (`k6=10.5%`, `nginx=4.6%`, `backend=16.9%`, `mongo=5.7%`, `redis=7.6%`, ~8 min wall-clock gap — suspected host/WSL2 stall, host CPU unprofiled).*
*†`detail_500rps_cache-on_r1` hit `nginx-perf=5.64%` throttling (`1.89%` dropped, `0.52%` errors); `r2` held `500.0` RPS (`p50=1.97`, `p95=34.04`, `p99=97.48 ms`) and `r3` held `498.7` RPS (`p50=4.55`, `p95=216.56`, `p99=1180.11 ms`).*

### 6.2 Hit Latency, Miss Latency & MongoDB `opcounters.query` (120 s Window)

Separate row per mode. Miss latency only records responses with a valid JSON `source` field; timed-out `5s` requests on `SATURATED` runs have no `source` and appear in overall latency only (which is why `miss p95 < overall p95` on `listing` 250 OFF, `detail` 500 OFF, and `mixed-0.1` 250 OFF).

| Scenario | RPS | Cache | Status | Hit p50 (ms) | Hit p95 (ms) | Miss p50 (ms) | Miss p95 (ms) | Mongo `query` (median, min–max) |
|---|---:|---|---|---:|---:|---:|---:|---:|
| `listing` | 50 | OFF | OK | — | — | 4.43 (4.35–4.46) | 9.93 (9.93–9.95) | 5,895 (5,872–5,908) |
| `listing` | 50 | ON | OK | 2.72 (2.69–2.75) | 3.39 (3.36–3.45) | 10.36 (10.15–10.66) | 13.58 (13.56–13.63) | 488 (486–495) |
| `listing` | 100 | OFF | OK | — | — | 3.90 (3.87–3.90) | 8.67 (8.67–8.72) | 11,779 (11,762–11,814) |
| `listing` | 100 | ON | OK | 2.51 (2.50–2.53) | 3.22 (3.18–3.22) | 9.75 (9.62–9.90) | 13.36 (13.27–13.37) | 464 (450–465) |
| `listing` | 250 | OFF | SATURATED | — | — | 414.01 (404.39–562.32) | 611.62 (575.27–697.62) | 24,427 (24,369–24,585) |
| `listing` | 250 | ON | OK | 2.20 (2.18–2.24) | 3.54 (3.49–3.66) | 9.78 (9.52–10.01) | 17.13 (15.90–19.24) | 190 (189–203) |
| `detail` | 100 | OFF | OK | — | — | 3.18 (3.17–3.21) | 3.84 (3.83–3.86) | 11,783 (11,775–11,818) |
| `detail` | 100 | ON | OK | 2.04 (2.04–2.04) | 2.68 (2.67–2.68) | 4.46 (4.43–4.46) | 5.40 (5.39–5.42) | 1,885 (1,868–1,952) |
| `detail` | 250 | OFF | OK | — | — | 2.89 (2.88–2.94) | 5.71 (5.16–6.73) | 29,418 (29,371–29,448) |
| `detail` | 250 | ON | OK | 1.80 (1.78–1.81) | 2.73 (2.67–2.86) | 3.89 (3.88–3.92) | 6.02 (5.94–6.83) | 3,429 (3,376–3,459) |
| `detail` | 500 | OFF | SATURATED | — | — | 400.93 (245.16–424.51) | 1124.82 (820.88–1467.48) | 32,969 (32,045–35,119) |
| `detail` | 500 | ON | INVALID | 3.05 (1.90–3.84) | 200.78 (32.32–285.00) | 6.25 (4.74–10.99) | 367.41 (58.08–418.16) | 4,069 (4,034–4,157) |
| `mixed-0.1` | 100 | OFF | SATURATED | — | — | 10.04 (10.02–11.32) | 27.32 (17.39–346.70) | 11,741 (11,584–11,742) |
| `mixed-0.1` | 100 | ON | OK | 2.45 (2.41–2.63) | 3.93 (3.55–4.27) | 11.91 (11.86–12.72) | 17.79 (14.81–20.64) | 2,347 (2,245–2,481) |
| `mixed-0.1` | 175 | OFF | SATURATED | — | — | 11.03 (9.78–31.33) | 771.66 (19.26–938.62) | 20,325 (20,177–20,509) |
| `mixed-0.1` | 175 | ON | OK | 2.20 (2.17–2.23) | 3.86 (3.57–4.57) | 11.39 (11.23–11.49) | 18.05 (16.49–19.36) | 3,882 (3,794–4,088) |
| `mixed-0.1` | 250 | OFF | SATURATED | — | — | 1283.55 (613.41–1618.72) | 2159.65 (1534.17–2844.99) | 22,981 (21,557–23,008) |
| `mixed-0.1` | 250 | ON | SATURATED | 2.48 (2.44–2.71) | 138.70 (11.93–227.86) | 13.26 (12.82–14.71) | 236.63 (42.68–978.90) | 5,415 (5,360–5,421) |
| `mixed-5` | 50 | OFF | OK | — | — | 9.99 (6.67–10.07) | 12.26 (12.18–12.34) | 5,902 (5,901–5,914) |
| `mixed-5` | 50 | ON | OK | 2.23 (2.22–2.27) | 3.19 (3.15–3.29) | 12.69 (12.67–12.88) | 14.97 (14.56–15.60) | 3,029 (3,012–3,044) |
| `mixed-5` | 100 | OFF | OK | — | — | 9.68 (8.37–9.78) | 14.46 (14.39–16.83) | 11,790 (11,722–11,831) |
| `mixed-5` | 100 | ON | SATURATED | 2.57 (2.39–2.58) | 4.91 (4.22–5.03) | 13.51 (12.79–13.56) | 28.96 (18.18–45.35) | 6,061 (5,756–6,129) |
| `mixed-5` | 200 | OFF | SATURATED | — | — | 741.10 (389.62–976.60) | 1887.39 (1702.74–1887.40) | 21,765 (19,756–21,952) |
| `mixed-5` | 200 | ON | SATURATED | 9.72 (2.96–38.06) | 140.53 (44.05–269.65) | 439.27 (16.82–1074.19) | 1652.34 (118.88–2336.40) | 13,133 (12,018–13,336) |

*(Note: Mongoose `findByIdAndUpdate` executes MongoDB `findAndModify`, which increments `opcounters.command` rather than `opcounters.update`.)*

### 6.3 Container CPU, Throttling & Memory (Median: `avgCores / throttle% / maxMemMiB`)

| Scenario | RPS | Cache | `backend` (1.0c/512M) | `mongo-perf` (1.5c/1536M) | `redis-perf` (0.5c/256M) | `nginx-perf` (0.5c/128M) | `k6` (2.0c/1536M) |
|---|---:|---|---|---|---|---|---|
| `listing` *(post-`1b70a26`)* | 50 | OFF | 0.20c / 0.2% / 56M | 0.10c / 0.0% / 241M | 0.01c / 0.0% / 13M | 0.03c / 0.0% / 10M | 0.12c / 0.0% / 114M |
| `listing` *(post-`1b70a26`)* | 50 | ON | 0.12c / 0.1% / 53M | 0.03c / 0.0% / 242M | 0.03c / 0.2% / 18M | 0.03c / 0.0% / 10M | 0.12c / 0.0% / 113M |
| `listing` *(post-`1b70a26`)* | 100 | OFF | 0.33c / 1.7% / 55M | 0.17c / 0.0% / 238M | 0.01c / 0.1% / 10M | 0.05c / 0.0% / 10M | 0.19c / 0.0% / 202M |
| `listing` *(post-`1b70a26`)* | 100 | ON | 0.19c / 0.2% / 56M | 0.03c / 0.0% / 239M | 0.04c / 0.1% / 19M | 0.05c / 0.0% / 10M | 0.20c / 0.0% / 203M |
| `listing` *(post-`1b70a26`)* | 250 | OFF | **0.96c / 96.4% / 62M** | 0.38c / 0.0% / 240M | 0.02c / 0.5% / 14M | 0.11c / 0.0% / 21M | 0.47c / 0.8% / 1209M |
| `listing` *(post-`1b70a26`)* | 250 | ON | 0.41c / 3.2% / 55M | 0.01c / 0.0% / 236M | 0.07c / 0.2% / 24M | 0.11c / 0.2% / 11M | 0.41c / 0.2% / 455M |
| `detail` | 100 | OFF | 0.23c / 0.3% / 56M | 0.07c / 0.0% / 238M | 0.01c / 0.0% / 9M | 0.04c / 0.0% / 10M | 0.18c / 0.0% / 293M |
| `detail` | 100 | ON | 0.18c / 0.2% / 56M | 0.02c / 0.0% / 239M | 0.03c / 0.1% / 14M | 0.04c / 0.0% / 10M | 0.18c / 0.0% / 292M |
| `detail` | 250 | OFF | 0.55c / 4.9% / 59M | 0.15c / 0.0% / 231M | 0.01c / 0.0% / 9M | 0.09c / 0.0% / 11M | 0.34c / 0.1% / 593M |
| `detail` | 250 | ON | 0.38c / 3.1% / 58M | 0.02c / 0.0% / 233M | 0.05c / 0.1% / 16M | 0.08c / 0.1% / 11M | 0.35c / 0.2% / 596M |
| `detail` | 500 | OFF | **0.95c / 88.9% / 65M** | 0.20c / 0.0% / 229M | 0.02c / 1.3% / 10M | 0.13c / 0.2% / 26M | 0.75c / 0.4% / 1536M |
| `detail` | 500 | ON | **0.82c / 34.1% / 61M** | 0.03c / 0.0% / 227M | 0.07c / 0.9% / 18M | 0.21c / 2.0% / 14M | 0.71c / 2.7% / 1104M |
| `mixed-0.1` *(pre-`1b70a26`)* | 100 | OFF | 0.39c / 3.1% / 60M | 0.59c / 3.2% / 225M | 0.02c / 0.9% / 9M | 0.05c / 0.0% / 10M | 0.22c / 0.1% / 278M |
| `mixed-0.1` *(pre-`1b70a26`)* | 100 | ON | 0.24c / 1.2% / 59M | 0.16c / 0.0% / 228M | 0.04c / 0.4% / 29M | 0.05c / 0.0% / 10M | 0.20c / 0.0% / 281M |
| `mixed-0.1` *(pre-`1b70a26`)* | 175 | OFF | 0.66c / 17.6% / 69M | 1.02c / 23.0% / 244M | 0.02c / 1.4% / 11M | 0.08c / 0.0% / 13M | 0.35c / 0.3% / 594M |
| `mixed-0.1` *(pre-`1b70a26`)* | 175 | ON | 0.38c / 3.1% / 59M | 0.22c / 0.0% / 239M | 0.05c / 0.3% / 42M | 0.07c / 0.0% / 10M | 0.29c / 0.1% / 438M |
| `mixed-0.1` *(pre-`1b70a26`)* | 250 | OFF | **0.94c / 64.1% / 88M** | **1.42c / 94.1% / 246M** | 0.02c / 1.0% / 9M | 0.09c / 0.1% / 20M | 0.44c / 0.2% / 1262M |
| `mixed-0.1` *(pre-`1b70a26`)* | 250 | ON | 0.58c / 11.6% / 65M | 0.39c / 2.4% / 242M | 0.07c / 1.7% / 53M | 0.11c / 0.0% / 13M | 0.45c / 1.7% / 841M |
| `mixed-5` *(pre-`1b70a26`)* | 50 | OFF | 0.19c / 0.3% / 58M | 0.26c / 0.0% / 242M | 0.01c / 0.1% / 9M | 0.03c / 0.0% / 10M | 0.11c / 0.0% / 155M |
| `mixed-5` *(pre-`1b70a26`)* | 50 | ON | 0.19c / 0.7% / 58M | 0.19c / 0.0% / 241M | 0.03c / 0.3% / **39M** | 0.02c / 0.0% / 10M | 0.11c / 0.0% / 156M |
| `mixed-5` *(pre-`1b70a26`)* | 100 | OFF | 0.35c / 2.6% / 59M | 0.48c / 0.1% / 238M | 0.02c / 0.2% / 10M | 0.05c / 0.0% / 10M | 0.19c / 0.0% / 275M |
| `mixed-5` *(pre-`1b70a26`)* | 100 | ON | 0.38c / 3.6% / 61M | 0.40c / 1.1% / 242M | 0.05c / 1.1% / **65M** | 0.05c / 0.0% / 10M | 0.22c / 0.1% / 307M |
| `mixed-5` *(pre-`1b70a26`)* | 200 | OFF | **0.94c / 58.6% / 82M** | **1.41c / 90.8% / 249M** | 0.02c / 1.4% / 11M | 0.10c / 0.0% / 16M | 0.45c / 0.3% / 965M |
| `mixed-5` *(pre-`1b70a26`)* | 200 | ON | **0.82c / 34.4% / 77M** | **1.24c / 64.2% / 248M** | 0.05c / 1.1% / **120M** | 0.10c / 0.1% / 13M | 0.40c / 0.2% / 672M |

---

## 7. Latency vs RPS Charts

![listing estcount latency vs RPS](perf/charts/listing-estcount-latency-vs-rps.svg)
![detail latency vs RPS](perf/charts/detail-latency-vs-rps.svg)
![mixed-0.1 latency vs RPS (pre-1b70a26)](perf/charts/mixed-0.1-latency-vs-rps.svg)
![mixed-5 latency vs RPS (pre-1b70a26)](perf/charts/mixed-5-latency-vs-rps.svg)

---

## 8. Read-After-Update (RAU) Consistency Results (`pre-1b70a26` `mixed-*` runs)

- **`CACHE_ENABLED=true`:** `6,389` detail RAU checks (`0` `httpErr`, **`0` `staleRedis`**, **`0` `staleMongo`**) and `484` list RAU checks (`0` `httpErr`, **`0` `staleRedis`**, **`0` `staleMongo`**).
- **`CACHE_ENABLED=false`:** `5,934` detail RAU checks (`6` `httpErr` under saturation, `1` `staleMongo`) and `468` list RAU checks (`0` errors, `0` stale).
- **Single `detailStaleMongo` event (`mixed-5_200rps_cache-off_r1`, `SATURATED`):**
  - Log: `id=6700000000000000000001ee expected=74265 got=15450 vu=494`.
  - Solving `1000 + (iterId * 37 + 494 * 13) mod 89000` maps `15450` → `iterId=12,244` and `74265` → `iterId=16,239`, both on `vu=494`.
  - *Hypothesis consistent with the `iterId` match (server-side commit order was not logged directly):* `vu=494`'s earlier 5 s timed-out `PUT(15450)` stayed queued in the saturated backend/MongoDB and committed after `PUT(74265)` returned `200`, overwriting the newer price before `GET` ran.
- **`writePoolOverflow`:** Only `mixed-0.1_250rps_cache-off` recorded `33` overflow checks (`vusMax=750`) because `warmup` (375 maxVUs, `gracefulStop: 2s`) overlapped `measured` (375 maxVUs) under saturation; zero stale reads occurred in that cell.

---

## 9. Cold-Cache Behaviour (`50 RPS × 60 s`, `FLUSHALL`, No Pre-Warm, 3 Repeats, `listing` pre-`1b70a26`)

![cold-cache warm-up curve](perf/charts/cold-cache-warmup.svg)

| Target | App Hit (Overall) | p50 (ms) | p95 (ms) | p99 (ms) | Miss p50 (ms) | Hit p50 (ms) | 0–5 s Hit % | 55–60 s Hit % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `listing` *(pre-`1b70a26`)* | 85.2% (84.6–85.4) | 2.79 (2.73–2.91) | 13.64 (13.46–14.22) | 15.21 (14.61–34.93) | 13.37 (13.20–13.66) | 2.73 (2.68–2.80) | 76.8% | 89.2% |
| `detail` | 34.5% (34.0–34.6) | 4.75 (4.74–4.77) | 5.76 (5.70–9.67) | 6.73 (6.20–1290.80)\* | 4.99 (4.96–5.05) | 2.36 (2.35–2.40) | 2.4% | 55.6% |

*\*Single-run outlier (`1` of `3` runs, unprofiled): `cold_detail_50rps_r1` hit `p99=1290.80 ms`; `r2` and `r3` measured `6.73 ms` and `6.20 ms`.*

---

## 10. Deep-`skip()` Diagnostic (`single-run n=1`, **pre-`1b70a26` `countDocuments()`**, cache OFF)

> [!NOTE]
> Captured with **1 run per cell** (`15 s` warm + `45 s` measured) **before** commit `1b70a26`. Absolute throughput ceilings below reflect `countDocuments()` (`COLLSCAN` of 10,000 docs) **plus** `skip()` — re-running on `estimatedDocumentCount()` would be required to measure `skip()` overhead in isolation at the new ~242 RPS backend-bound ceiling.

Raw JSON: [perf/results/diag-skip/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/diag-skip/).

| Page Mix | Target RPS | Ach RPS | p50 (ms) | p95 (ms) | p99 (ms) | Drop % | Mongo Cores / Thr | Backend Thr | Mongo `query` | Status |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|
| pages 1–20 only | 50 | 50.0 | 10.95 | 12.63 | 14.46 | 0.00% | 0.42c / 0.0% | 0.4% | 2,148 | OK |
| 80% 1–20 / 20% 1–1000 | 50 | 50.0 | 11.02 | 12.30 | 14.74 | 0.00% | 0.43c / 0.0% | 0.2% | 2,157 | OK |
| pages 1–20 only | 100 | 100.0 | 10.20 | 14.27 | 21.98 | 0.00% | 0.81c / 0.2% | 2.2% | 4,280 | OK |
| 80% 1–20 / 20% 1–1000 | 100 | 100.0 | 10.16 | 14.96 | 27.95 | 0.00% | 0.88c / 0.2% | 2.9% | 4,277 | OK |
| pages 1–20 only | 150 | 129.4 | 1565.14 | 2123.66 | 2397.64 | 13.76% | 1.34c / 94.3% | 21.9% | 5,392 | SATURATED |
| 80% 1–20 / 20% 1–1000 | 150 | 116.1 | 1818.57 | 2389.17 | 2806.15 | 22.64% | 1.29c / 94.8% | 18.2% | 4,732 | SATURATED |

---

## 11. Bottleneck Analysis & Main Findings

1. **Hidden `countDocuments()` `COLLSCAN` dominated the original uncached `listing` baseline:** Mongoose 8's aggregation pipeline scanned all 10,000 docs on every request (`7 ms`), capping `listing` OFF at `~118 RPS` (`mongo-perf` `98.2%` throttled). After `1b70a26` (`estimatedDocumentCount()`), MongoDB CPU dropped to `0.38c / 0.0%` throttled even at 250 RPS, shifting the bottleneck to Node.js `backend` (`0.96c / 96.4%` throttled).
2. **`mixed-5` regression *(measured pre-`1b70a26`)*:** Global versioned invalidation (`INCR products:list:version` on every write) worked at `0.1%` writes (`mixed-0.1` @ 175 RPS ON: `79.2%` list hit ratio, `p50=2.28 ms`, `0` dropped), but degraded sharply at `5%` writes:
   - **50 RPS (`OK` vs `OK`):** `listHit` fell to **23.5%**; `p95` regressed **+14.8%** (`12.23 → 14.04 ms`) and `p99` regressed **+18.4%** (`14.36 → 17.01 ms`).
   - **100 RPS (`ON` `SATURATED` on `r2`):** `listHit` fell to **22.0%**.
   - **200 RPS (both `SATURATED`):** `listHit` collapsed to **8.6%** (`3.6–19.7%`).
   - **Redis memory growth (measured over 2.5 min):** Orphaned `products:vN:<page>:<limit>` keys linger for the 600 s TTL after each `INCR`, driving `redis-perf` peak memory from **16–19 MiB** (read-only) to **39.0 MiB** (`mixed-5` 50 RPS), **65.1 MiB** (100 RPS), and **119.5 MiB** (`115.8–119.7 MiB`, 200 RPS). *(Any steady-state time-to-OOM beyond 2.5 min is an unmeasured extrapolation and is not claimed here.)*
3. **Redis `INFO stats` diagnostic anomaly:** After `FLUSHALL` with zero writes, `products:list:version` does not exist, so every list read triggers 1 Redis miss + 1 Redis hit, reporting `~46–50%` when app hit ratio is `91–99%`. Once a write creates `products:list:version` (e.g., `mixed-0.1`), version lookups become Redis hits and inflate `INFO stats` above app hit ratio (`87.4%` vs `81.3%`).
4. **Why low-load `p99` can rise with Redis ON:** Against an unloaded in-memory MongoDB (`listing` 50/100 RPS post-`1b70a26`, `detail` 100 RPS), the ~4–16% cache misses pay Redis `GET` (2× on list) + `SETEX` on top of MongoDB (`listing` 50 miss `p50=10.36 ms` vs OFF `4.43 ms`), nudging `p99` above OFF (`listing` 50: `+14.4%`, `listing` 100: `+13.3%`, `detail` 100: `+15.2%`).
5. **Unprofiled backend CPU hypothesis:** At 250–500 RPS, `backend` (`node:20-alpine`, 1.0 CPU cap) becomes the bottleneck even on cache hits (`detail` 500 ON: `0.82c / 34.1%` throttled; `listing` 250 ON: `0.41c / 3.2%` throttled). *Hypothesis (unprofiled — no Node CPU flamegraph was collected):* `JSON.parse(cachedData)` + `res.json(...)` re-serialization, Express middleware, and gzip negotiation/buffering dominate per-request CPU.

---

## 12. Limitations

- Dataset (~8.4 MB uncompressed) fits entirely inside MongoDB WiredTiger RAM; disk-bound datasets would show much larger miss penalties.
- Both Express and Nginx rate limiters are bypassed in perf mode.
- Local Docker bridge networking eliminates TLS, DNS, and cross-region WAN latency present with Atlas and Upstash.
- `mixed-0.1`, `mixed-5`, `cold-cache` (`listing`), and `diag-skip` ran **before** commit `1b70a26` (`countDocuments()` `COLLSCAN`).
- `diag-skip` used `n=1` per cell (no repeat range).
- `cold_detail_50rps_r1` `p99=1290.80 ms` spike, `listing_100rps_cache-on_r3` host stall, and `detail_500rps_cache-on_r1` Nginx throttle were not independently CPU-profiled on the Windows/WSL2 host.
- Backend CPU breakdown (`JSON.parse` / `res.json`) is unprofiled.
- Nginx uses upstream `keepalive 64` in perf mode rather than `Connection 'upgrade'` as in `frontend/nginx.conf`.
- Running `k6` and the stack on the same host can introduce transient multi-container contention (caught via cgroup throttling).

---

## 13. Reproducing (One-Command Runners)

```powershell
# 1. Start isolated stack & seed 10,000 products (idempotent)
docker compose -p buyora-perf -f docker-compose.perf.yml up -d --build --wait
docker compose -p buyora-perf -f docker-compose.perf.yml --profile tools run --rm seed

# 2. Verify Mongoose countDocuments() vs estimatedDocumentCount() plans
docker compose -p buyora-perf -f docker-compose.perf.yml --profile tools run --rm --no-deps seed node /app/perf/explain-count.mjs

# 3. Run unit tests (no Atlas/Upstash access)
cd backend
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/productInvalidation.test.js tests/perfFlags.test.js --runInBand
cd ..

# 4. Run 18-run listing matrix on estimatedDocumentCount()
.\perf\run.ps1 -OutSubDir listing-estcount -Scenarios @("listing") -Rates @(50,100,250) -Modes @("false","true") -Repeats 3 -WarmupSec 30 -MeasuredSec 120 -Resume

# 5. Run full matrix (all 4 scenarios) or cold-cache / deep-skip diagnostics
.\perf\run-cold-and-diag.ps1
.\perf\run.ps1 -OutSubDir final -Scenarios @("listing","detail","mixed-0.1","mixed-5") -Modes @("false","true") -Repeats 3 -WarmupSec 30 -MeasuredSec 120 -Resume
node .\perf\analyze-final.mjs
```
