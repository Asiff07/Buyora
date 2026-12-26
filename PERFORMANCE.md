# Buyora Redis Cache-Aside Performance Benchmark

> [!IMPORTANT]
> **Scope & Validity Caveats**
> - **Rate limiting is bypassed** (`RATE_LIMIT_BYPASS=true` with `NODE_ENV=test`, and Nginx `limit_req` removed only in `perf/nginx.perf.conf`). Express refuses to activate `RATE_LIMIT_BYPASS` when `NODE_ENV=production`.
> - **Local isolated stack only:** Results were measured against local `mongo:7` and `redis:7-alpine` containers on a single Docker bridge network. They **do not predict latency or throughput with MongoDB Atlas or Upstash Redis**, where internet/TLS round-trips dominate.
> - **Small working set:** The entire seeded dataset (**~8.40 MB uncompressed**, **1.36 MB compressed**) fits inside MongoDB's WiredTiger memory cache, which **favours the uncached MongoDB baseline**.
> - **Pilot excluded:** Pilot runs (`perf/results/pilot/`) were used solely to locate saturation points and validate harness telemetry; they are **not** used in any headline table or claim below.
> - The pre-existing untracked `benchmark/` directory was left untouched and none of its numbers are used here.

---

## 1. Executive Summary & Resume Bullet

Caching Buyora's product read endpoints with Redis cache-aside (600 s TTL, `products:list:version` `INCR` invalidation on writes, `DEL product:<id>` on updates/removes) delivered substantial median latency and MongoDB query reductions under read-heavy and low-write traffic, while exposing a real **tail-latency regression and Redis memory growth under heavy write invalidation (`mixed-5`)**.

**Eligible non-saturated (`OK` vs `OK`) highlights (median of 3 alternating 2-min runs):**
- **`detail` @ 250 RPS (`88.2%` app hit ratio):** `p50` **2.89 → 1.82 ms (-36.9%)**, `p95` **5.71 → 4.23 ms (-25.9%)**, `p99` **42.32 → 11.25 ms (-73.4%)**, MongoDB queries **29,418 → 3,429 per 2 min (-88.3%)**, MongoDB CPU **0.15 → 0.02 cores (-83.2%)**.
- **`listing` @ 50 RPS (`91.7%` app hit ratio):** `p50` **10.84 → 2.72 ms (-74.9%)**, MongoDB queries **5,903 → 488 per 2 min (-91.7%)**, MongoDB CPU **0.46 → 0.06 cores (-87.1%)**; `p95` slightly rose (**12.24 → 13.45 ms, +9.9%**) because tail misses pay Redis lookup + `SETEX` on top of MongoDB.
- **`detail` @ 100 RPS (`84.0%` app hit ratio):** `p50` **3.18 → 2.09 ms (-34.3%)**, MongoDB queries **11,783 → 1,885 (-84.0%)**; `p95` rose (**3.84 → 4.66 ms, +21.1%**) for the same miss-overhead reason against fast in-memory `IDHACK` lookups.
- **`mixed-5` (5% writes) regression:** At **50 RPS** (`OK` vs `OK`), `p50` improved (**6.41 → 4.27 ms, -33.3%**) but tail latency **regressed** (`p95`: **12.23 → 14.04 ms, +14.8%**; `p99`: **14.36 → 17.01 ms, +18.4%**). At **100 RPS**, list hit ratio fell to **22.0%** (`p95`: **14.36 → 20.06 ms**, `p99`: **31.65 → 129.35 ms**). At **200 RPS**, list hit ratio collapsed to **8.6%** and orphaned list versions drove Redis peak memory from **16–19 MiB** (read-only) to **119.5 MiB** in 2.5 minutes.

### Resume Bullet (measured, non-saturated values only)
> Benchmarked Buyora's Express/MongoDB/Redis product APIs across a 10,000-product local Docker Compose catalog using k6 (constant-arrival-rate, 80/20 skew, 3 alternating 2-min runs); at 250 RPS on `GET /api/product/:id`, Redis cache-aside (88.2% hit ratio) cut `p50`/`p95`/`p99` latency by 36.9%/25.9%/73.4% (2.89→1.82 ms, 5.71→4.23 ms, 42.32→11.25 ms) and reduced MongoDB queries by 88.3% (29,418→3,429 per 2 min), while identifying list-version invalidation regression under 5% writes (`p99` +18.4% at 50 RPS).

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
| Branch / base commit | `perf/load-test` (fix commit `630a355`, setup commit `d2d0a23`) |

### Container Resource Limits ([docker-compose.perf.yml](file:///D:/WebDevelopment/Projects/E-Commerce/docker-compose.perf.yml))

| Service | CPU Limit | Memory Limit | Notes |
|---|---:|---:|---|
| `mongo-perf` | `1.5` | `1536m` | `mongosh` healthcheck set to `interval: 1h` post-startup (`start_interval: 2s`) |
| `redis-perf` | `0.5` | `256m` | Persistence disabled (`--save "" --appendonly no`) |
| `backend` | `1.0` | `512m` | `NODE_ENV=test`, dummy payment/Cloudinary keys, no `.env`, `1h` healthcheck |
| `nginx-perf` | `0.5` | `128m` | `gzip on` (`gzip_min_length 1000`), `limit_req` removed, `keepalive 64` |
| `k6` | `2.0` | `1536m` | Targets `http://nginx-perf`, HTTP request timeout `5s`, `maxVUs` capped at `600` |

**Difference from production Nginx ([frontend/nginx.conf](file:///D:/WebDevelopment/Projects/E-Commerce/frontend/nginx.conf) vs [nginx.perf.conf](file:///D:/WebDevelopment/Projects/E-Commerce/perf/nginx.perf.conf)):**
1. `limit_req_zone` and `limit_req` (10 r/s, burst 20) were removed for load testing only.
2. **Upstream `keepalive 64` with `proxy_set_header Connection ""`** was enabled in `nginx.perf.conf` (production `frontend/nginx.conf` sets `Connection 'upgrade'`, which disables upstream keepalive pooling and causes ephemeral port churn at high RPS).
3. `gzip on` with identical `gzip_types` and `gzip_min_length 1000` was kept unchanged.

---

## 3. Dataset, Indexes & Query Plans (`explain()`)

Seeded deterministically and idempotently by [perf/seed.js](file:///D:/WebDevelopment/Projects/E-Commerce/perf/seed.js) into `mongo-perf` (`mongodb://mongo-perf:27017/e-commerce`, leaving `backend/config/mongodb.js` untouched):
- **Idempotency verified:** Run 1 `inserted=10000, alreadyPresent=0`; Run 2 `inserted=0, alreadyPresent=10000`.
- **Collection stats (`products`):** `10,000` docs, `avgObjSizeBytes: 840`, `dataSizeBytes: 8,404,978` (8.40 MB), `storageSizeBytes: 1,355,776` (1.36 MB compressed), `totalIndexSizeBytes: 270,336`.
- **Indexes (identical in both cache modes):** `_id_`, `createdAt_-1`, `category_1`, `subCategory_1`, `category_1_subCategory_1`.
- **Staggered timestamps:** `createdAt` spaced 10 s apart backward from `2026-01-01T00:00:00.000Z` for tie-free pagination.

| Query ([explain.json](file:///D:/WebDevelopment/Projects/E-Commerce/perf/explain.json)) | Winning Plan | `nReturned` | `totalKeysExamined` | `totalDocsExamined` | `executionTimeMillis` (Run 1 / Run 2) |
|---|---|---:|---:|---:|---:|
| `listPage1` (`skip 0, limit 10`) | `LIMIT <- FETCH <- IXSCAN(createdAt_-1)` | 10 | 10 | 10 | 0 / 0 |
| `listPage20` (`skip 190, limit 10`) | `LIMIT <- FETCH <- SKIP <- IXSCAN(createdAt_-1)` | 10 | 200 | 10 | 0 / 0 |
| `listPage500` (`skip 4990, limit 10`) | `LIMIT <- FETCH <- SKIP <- IXSCAN(createdAt_-1)` | 10 | 5000 | 10 | 8 / 4 |
| `countAll` (`count {}`) | `RECORD_STORE_FAST_COUNT` | 0 | 0 | 0 | 0 / 0 |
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
  - Flush Redis (`FLUSHALL`) before every run.
  - Pre-warm hot keys identically across `CACHE_ENABLED=false` and `true` (`listing`: pages `1–20`; `detail`: 2,000 `hotIds`; `mixed-*`: both).
  - Single k6 invocation per run: **30 s warm-up** (excluded from metrics) + **120 s measured** (`constant-arrival-rate`).
  - **3 repeats per cell**, alternating mode order (`r1`: OFF→ON, `r2`: ON→OFF, `r3`: OFF→ON).
  - `CACHE_ENABLED` controls cache reads and fills only; writes **always** invalidate (`DEL product:<id>` + `INCR products:list:version`).
  - MongoDB `opcounters` collected from a **separate unthrottled probe container** (`perf/opcounters.js`) so snapshots never stall inside `mongo-perf`'s cgroup.
  - cgroup v2 `/sys/fs/cgroup/cpu.stat` collected at measured-window start and end for all 5 containers including `k6`.
- **Classification rules:**
  - **`SATURATED`:** `>1%` dropped iterations or `>1%` errors in any repeat → **excluded from latency improvement claims**.
  - **`INVALID`:** `k6` or `nginx-perf` CPU throttling `>=5%` in any repeat → **excluded from cache-comparison improvement claims**.
  - **Primary hit ratio:** App-level (`source: "redis"` ÷ total reads). Redis `INFO stats` hit ratio is **diagnostic only**.

### Cache-Aside Race Documentation
- **Detail (`product:<id>`):** Subject to the classic cache-aside race — an in-flight `GET` miss reading pre-update data from MongoDB can execute `setEx` *after* `updateProduct`/`removeProduct` runs `DEL product:<id>`, re-populating stale data until the 600 s TTL expires.
- **Listing (`products:v<N>:<page>:<limit>`):** Uses `INCR products:list:version` on writes without `SCAN`. An in-flight miss writes under the version it read before the write, which is harmlessly orphaned once `INCR` advances the version; however, orphaned versioned keys stay in Redis until their 600 s TTL expires.

---

## 5. Main Benchmark Matrix (3 Repeats, Median (Min–Max))

Raw JSON: [perf/results/final/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/final/) (`aggregated.json` + 72 `.k6.json` / `.meta.json` pairs).

### 5.1 Throughput, Latency & Hit Ratios

| Scenario | RPS | Cache | Status | Ach RPS | p50 (ms) | p95 (ms) | p99 (ms) | Err % | Drop % | App Hit | List / Detail Hit | Redis Diag |
|---|---:|---|---|---|---:|---:|---:|---:|---:|---:|---|---|
| `listing` | 50 | OFF | **OK** | 50.0 (50.0–50.0) | 10.84 (10.80–10.87) | 12.24 (12.21–14.81) | 14.68 (14.55–21.67) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | 0.0% / — | — |
| `listing` | 50 | ON | **OK** | 50.0 (50.0–50.0) | 2.72 (2.67–2.80) | 13.45 (13.40–13.58) | 14.77 (14.72–15.12) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 91.7% (91.0–91.9) | 91.7% / — | 45.8% |
| `listing` | 100 | OFF | **OK** | 99.9 (99.5–100.0) | 10.98 (10.38–11.51) | 163.31 (17.60–690.10) | 562.68 (53.60–1016.98) | 0.00% (0.00–0.00) | 0.14% (0.00–0.52) | 0.0% | 0.0% / — | — |
| `listing` | 100 | ON | **INVALID**\* | 100.0 (84.0–100.0) | 2.58 (2.58–3.07) | 4.71 (4.63–2689.29) | 14.40 (13.78–5044.35) | 0.00% (0.00–2.90) | 0.00% (0.00–15.97) | 95.8% (95.7–95.9) | 95.8% / — | 47.9% |
| `listing` | 250 | OFF | SATURATED | 118.1 (118.0–119.5) | 3106.06 (3067.80–3110.71) | 3693.18 (3654.59–3734.79) | 4117.24 (4114.09–4185.92) | 0.00% (0.00–0.01) | 52.76% (52.20–52.82) | 0.0% | 0.0% / — | — |
| `listing` | 250 | ON | SATURATED | 250.0 (239.6–250.0) | 2.18 (2.16–2.22) | 4.21 (3.75–152.40) | 26.04 (15.52–889.13) | 0.00% (0.00–0.13) | 0.00% (0.00–4.15) | 99.3% (99.2–99.3) | 99.3% / — | 49.7% |
| `detail` | 100 | OFF | **OK** | 100.0 (100.0–100.0) | 3.18 (3.17–3.21) | 3.84 (3.83–3.86) | 4.64 (4.39–4.64) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — / 0.0% | — |
| `detail` | 100 | ON | **OK** | 100.0 (100.0–100.0) | 2.09 (2.09–2.10) | 4.66 (4.65–4.69) | 5.34 (5.34–5.39) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 84.0% (83.5–84.1) | — / 84.0% | 84.0% |
| `detail` | 250 | OFF | **OK** | 250.0 (250.0–250.0) | 2.89 (2.88–2.94) | 5.71 (5.16–6.73) | 42.32 (40.40–48.88) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | — / 0.0% | — |
| `detail` | 250 | ON | **OK** | 250.0 (250.0–250.0) | 1.82 (1.80–1.83) | 4.23 (4.20–4.26) | 11.25 (9.94–15.01) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 88.2% (88.2–88.4) | — / 88.2% | 88.3% |
| `detail` | 500 | OFF | SATURATED | 328.3 (321.7–339.4) | 504.86 (459.14–522.05) | 5020.54 (5020.52–5115.99) | 5326.13 (5319.93–5545.17) | 21.34% (20.93–23.18) | 34.28% (31.43–35.39) | 0.0% | — / 0.0% | — |
| `detail` | 500 | ON | **INVALID**† | 498.7 (490.6–500.0) | 3.75 (1.97–4.55) | 216.56 (34.04–302.65) | 1180.11 (97.48–1502.74) | 0.00% (0.00–0.52) | 0.27% (0.00–1.89) | 92.8% (92.8–92.9) | — / 92.8% | 92.9% |
| `mixed-0.1` | 100 | OFF | SATURATED | 100.0 (98.8–100.0) | 10.04 (10.02–11.30) | 27.33 (17.38–352.29) | 101.90 (47.39–946.98) | 0.00% (0.00–0.12) | 0.00% (0.00–1.17) | 0.0% | 0.0% / 0.0% | — |
| `mixed-0.1` | 100 | ON | **OK** | 100.0 (100.0–100.0) | 2.58 (2.54–2.82) | 13.42 (13.03–15.69) | 18.90 (14.95–23.30) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 80.2% (79.1–80.9) | 77.9% / 82.5% | 86.8% |
| `mixed-0.1` | 175 | OFF | SATURATED | 173.6 (171.8–175.0) | 11.03 (9.78–32.79) | 771.17 (19.25–981.47) | 1345.13 (62.88–2144.16) | 0.00% (0.00–0.55) | 0.81% (0.00–1.81) | 0.0% | 0.0% / 0.0% | — |
| `mixed-0.1` | 175 | ON | **OK** | 175.0 (175.0–175.0) | 2.28 (2.25–2.34) | 12.43 (12.19–13.16) | 22.14 (21.75–31.79) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 81.3% (80.4–81.5) | 79.2% / 83.3% | 87.4% |
| `mixed-0.1` | 250 | OFF | SATURATED | 196.3 (192.9–198.0) | 1434.20 (774.41–1649.34) | 5000.25 (4999.74–5000.55) | 5001.76 (5000.77–5002.59) | 15.20% (7.18–23.98) | 21.50% (20.80–22.83) | 0.0% | 0.0% / 0.0% | — |
| `mixed-0.1` | 250 | ON | SATURATED | 247.5 (225.7–250.0) | 2.67 (2.64–3.43) | 161.88 (22.38–1094.06) | 857.23 (62.96–5000.65) | 0.00% (0.00–3.25) | 0.99% (0.00–9.73) | 81.4% (80.1–81.5) | 78.3% / 84.4% | 87.5% |
| `mixed-5` | 50 | OFF | **OK** | 50.0 (50.0–50.0) | 6.41 (6.22–6.55) | 12.23 (12.15–12.32) | 14.36 (14.00–15.29) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | 0.0% / 0.0% | — |
| `mixed-5` | 50 | ON | **OK** | 50.0 (50.0–50.0) | 4.27 (4.17–4.36) | 14.04 (13.95–14.20) | 17.01 (15.68–18.34) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 51.4% (51.2–51.8) | 23.5% / 80.5% | 65.6% |
| `mixed-5` | 100 | OFF | **OK** | 100.0 (100.0–100.0) | 6.53 (5.95–6.79) | 14.36 (14.22–16.73) | 31.65 (26.45–52.25) | 0.00% (0.00–0.00) | 0.00% (0.00–0.00) | 0.0% | 0.0% / 0.0% | — |
| `mixed-5` | 100 | ON | SATURATED | 100.0 (95.8–100.0) | 4.85 (4.84–4.93) | 20.06 (16.14–20.11) | 129.35 (33.10–1239.41) | 0.00% (0.00–0.22) | 0.00% (0.00–4.17) | 51.4% (50.5–51.8) | 22.0% / 81.7% | 65.3% |
| `mixed-5` | 200 | OFF | SATURATED | 186.5 (173.5–189.3) | 749.08 (504.32–988.30) | 2216.37 (1839.60–5000.19) | 5000.22 (5000.13–5002.54) | 2.74% (1.59–10.98) | 6.77% (5.38–13.24) | 0.0% | 0.0% / 0.0% | — |
| `mixed-5` | 200 | ON | SATURATED | 197.4 (194.6–200.0) | 45.24 (12.06–317.00) | 1454.95 (83.41–2100.91) | 1913.85 (190.68–2661.64) | 0.00% (0.00–0.00) | 1.31% (0.00–2.73) | 45.6% (42.8–51.3) | 8.6% / 82.8% | 61.6% |

*\*`listing_100rps_cache-on_r3` suffered a transient host/WSL2 stall affecting all 5 containers (`k6=10.5%`, `nginx=4.6%`, `backend=16.9%`, `mongo=5.7%`, `redis=7.6%`, ~8 min wall-clock gap); `r1` and `r2` were spotless (`r1`: `p50=2.58, p95=4.71, p99=14.40`; `r2`: `p50=2.58, p95=4.63, p99=13.78`).*
*†`detail_500rps_cache-on_r1` hit `nginx-perf` throttling of `5.64%` (`1.89%` dropped, `0.52%` errors); `r2` held `500.0` RPS (`0.00%` drop, `p50=1.97, p95=34.04, p99=97.48`) and `r3` held `498.7` RPS (`0.27%` drop, `p50=4.55, p95=216.56, p99=1180.11`).*

### 5.2 Hit vs Miss Latency & MongoDB `opcounters.query` (120 s Window)

| Scenario | RPS | Cache | Hit p50 / p95 (ms) | Miss p50 / p95 (ms) | Mongo `query` (median, min–max) |
|---|---:|---|---|---|---|
| `listing` | 50 | OFF / ON | — / **2.69 / 3.57** | **10.84 / 12.24** / 13.62 / 16.51 | 5,903 (5,880–5,906) → **488 (475–525)** (-91.7%) |
| `listing` | 100 | OFF / ON | — / **2.56 / 3.59** | **10.98 / 163.31** / 13.51 / 16.82 | 11,628 (11,594–11,765) → **472 (424–485)** (-95.9%) |
| `listing` | 250 | OFF / ON | — / **2.18 / 3.76** | **3106.06 / 3692.88** / 12.50 / 26.59 | 13,902 (13,869–13,923) → **196 (186–196)** (-98.6%) |
| `detail` | 100 | OFF / ON | — / **2.04 / 2.68** | **3.18 / 3.84** / 4.46 / 5.40 | 11,783 (11,775–11,818) → **1,885 (1,868–1,952)** (-84.0%) |
| `detail` | 250 | OFF / ON | — / **1.80 / 2.73** | **2.89 / 5.71** / 3.89 / 6.02 | 29,418 (29,371–29,448) → **3,429 (3,376–3,459)** (-88.3%) |
| `detail` | 500 | OFF / ON | — / **3.05 / 200.78** | **400.93 / 1124.82** / 6.25 / 367.41 | 32,969 (32,045–35,119) → **4,069 (4,034–4,157)** (-87.7%) |
| `mixed-0.1` | 100 | OFF / ON | — / **2.45 / 3.93** | **10.04 / 27.32** / 11.91 / 17.79 | 11,741 (11,584–11,742) → **2,347 (2,245–2,481)** (-80.0%) |
| `mixed-0.1` | 175 | OFF / ON | — / **2.20 / 3.86** | **11.03 / 771.66** / 11.39 / 18.05 | 20,325 (20,177–20,509) → **3,882 (3,794–4,088)** (-80.9%) |
| `mixed-0.1` | 250 | OFF / ON | — / **2.48 / 138.70** | **1283.55 / 2159.65** / 13.26 / 236.63 | 22,981 (21,557–23,008) → **5,415 (5,360–5,421)** (-76.4%) |
| `mixed-5` | 50 | OFF / ON | — / **2.23 / 3.19** | **9.99 / 12.26** / 12.69 / 14.97 | 5,902 (5,901–5,914) → **3,029 (3,012–3,044)** (-48.7%) |
| `mixed-5` | 100 | OFF / ON | — / **2.57 / 4.91** | **9.68 / 14.46** / 13.51 / 28.96 | 11,790 (11,722–11,831) → **6,061 (5,756–6,129)** (-48.6%) |
| `mixed-5` | 200 | OFF / ON | — / **9.72 / 140.53** | **741.10 / 1887.39** / 439.27 / 1652.34 | 21,765 (19,756–21,952) → **13,133 (12,018–13,336)** (-39.7%) |

*(Note: Mongoose `findByIdAndUpdate` executes MongoDB `findAndModify`, which increments `opcounters.command` rather than `opcounters.update`.)*

### 5.3 Container CPU, Throttling & Memory (Median: `avgCores / throttle% / maxMemMiB`)

| Scenario | RPS | Cache | `backend` (1.0c/512M) | `mongo-perf` (1.5c/1536M) | `redis-perf` (0.5c/256M) | `nginx-perf` (0.5c/128M) | `k6` (2.0c/1536M) |
|---|---:|---|---|---|---|---|---|
| `listing` | 50 | OFF | 0.21c / 0.6% / 56M | 0.46c / 0.0% / 239M | 0.01c / 0.2% / 9M | 0.03c / 0.0% / 10M | 0.10c / 0.0% / 113M |
| `listing` | 50 | ON | 0.12c / 0.1% / 55M | 0.06c / 0.0% / 239M | 0.03c / 0.1% / 16M | 0.03c / 0.0% / 10M | 0.12c / 0.0% / 113M |
| `listing` | 100 | OFF | 0.44c / 4.7% / 59M | 1.01c / 10.7% / 243M | 0.02c / 1.1% / 11M | 0.05c / 0.0% / 11M | 0.20c / 0.0% / 227M |
| `listing` | 100 | ON | 0.20c / 0.5% / 54M | 0.06c / 0.0% / 240M | 0.04c / 0.2% / 18M | 0.05c / 0.0% / 10M | 0.21c / 0.1% / 203M |
| `listing` | 250 | OFF | 0.62c / 21.3% / 89M | **1.43c / 98.2% / 244M** | 0.01c / 0.3% / 13M | 0.05c / 0.0% / 18M | 0.24c / 0.1% / 1135M |
| `listing` | 250 | ON | 0.41c / 3.1% / 57M | 0.03c / 0.0% / 239M | 0.07c / 0.2% / 19M | 0.11c / 0.1% / 11M | 0.41c / 0.0% / 455M |
| `detail` | 100 | OFF | 0.23c / 0.3% / 56M | 0.07c / 0.0% / 238M | 0.01c / 0.0% / 9M | 0.04c / 0.0% / 10M | 0.18c / 0.0% / 293M |
| `detail` | 100 | ON | 0.18c / 0.2% / 56M | 0.02c / 0.0% / 239M | 0.03c / 0.1% / 14M | 0.04c / 0.0% / 10M | 0.18c / 0.0% / 292M |
| `detail` | 250 | OFF | 0.55c / 4.9% / 59M | 0.15c / 0.0% / 231M | 0.01c / 0.0% / 9M | 0.09c / 0.0% / 11M | 0.34c / 0.1% / 593M |
| `detail` | 250 | ON | 0.38c / 3.1% / 58M | 0.02c / 0.0% / 233M | 0.05c / 0.1% / 16M | 0.08c / 0.1% / 11M | 0.35c / 0.2% / 596M |
| `detail` | 500 | OFF | **0.95c / 88.9% / 65M** | 0.20c / 0.0% / 229M | 0.02c / 1.3% / 10M | 0.13c / 0.2% / 26M | 0.75c / 0.4% / 1536M |
| `detail` | 500 | ON | **0.82c / 34.1% / 61M** | 0.03c / 0.0% / 227M | 0.07c / 0.9% / 18M | 0.21c / 2.0% / 14M | 0.71c / 2.7% / 1104M |
| `mixed-0.1` | 100 | OFF | 0.39c / 3.1% / 60M | 0.59c / 3.2% / 225M | 0.02c / 0.9% / 9M | 0.05c / 0.0% / 10M | 0.22c / 0.1% / 278M |
| `mixed-0.1` | 100 | ON | 0.24c / 1.2% / 59M | 0.16c / 0.0% / 228M | 0.04c / 0.4% / 29M | 0.05c / 0.0% / 10M | 0.20c / 0.0% / 281M |
| `mixed-0.1` | 175 | OFF | 0.66c / 17.6% / 69M | 1.02c / 23.0% / 244M | 0.02c / 1.4% / 11M | 0.08c / 0.0% / 13M | 0.35c / 0.3% / 594M |
| `mixed-0.1` | 175 | ON | 0.38c / 3.1% / 59M | 0.22c / 0.0% / 239M | 0.05c / 0.3% / 42M | 0.07c / 0.0% / 10M | 0.29c / 0.1% / 438M |
| `mixed-0.1` | 250 | OFF | **0.94c / 64.1% / 88M** | **1.42c / 94.1% / 246M** | 0.02c / 1.0% / 9M | 0.09c / 0.1% / 20M | 0.44c / 0.2% / 1262M |
| `mixed-0.1` | 250 | ON | 0.58c / 11.6% / 65M | 0.39c / 2.4% / 242M | 0.07c / 1.7% / 53M | 0.11c / 0.0% / 13M | 0.45c / 1.7% / 841M |
| `mixed-5` | 50 | OFF | 0.19c / 0.3% / 58M | 0.26c / 0.0% / 242M | 0.01c / 0.1% / 9M | 0.03c / 0.0% / 10M | 0.11c / 0.0% / 155M |
| `mixed-5` | 50 | ON | 0.19c / 0.7% / 58M | 0.19c / 0.0% / 241M | 0.03c / 0.3% / **39M** | 0.02c / 0.0% / 10M | 0.11c / 0.0% / 156M |
| `mixed-5` | 100 | OFF | 0.35c / 2.6% / 59M | 0.48c / 0.1% / 238M | 0.02c / 0.2% / 10M | 0.05c / 0.0% / 10M | 0.19c / 0.0% / 275M |
| `mixed-5` | 100 | ON | 0.38c / 3.6% / 61M | 0.40c / 1.1% / 242M | 0.05c / 1.1% / **65M** | 0.05c / 0.0% / 10M | 0.22c / 0.1% / 307M |
| `mixed-5` | 200 | OFF | **0.94c / 58.6% / 82M** | **1.41c / 90.8% / 249M** | 0.02c / 1.4% / 11M | 0.10c / 0.0% / 16M | 0.45c / 0.3% / 965M |
| `mixed-5` | 200 | ON | **0.82c / 34.4% / 77M** | **1.24c / 64.2% / 248M** | 0.05c / 1.1% / **120M** | 0.10c / 0.1% / 13M | 0.40c / 0.2% / 672M |

---

## 6. Latency vs RPS Charts

![listing latency vs RPS](perf/charts/listing-latency-vs-rps.svg)
![detail latency vs RPS](perf/charts/detail-latency-vs-rps.svg)
![mixed-0.1 latency vs RPS](perf/charts/mixed-0.1-latency-vs-rps.svg)
![mixed-5 latency vs RPS](perf/charts/mixed-5-latency-vs-rps.svg)

---

## 7. Read-After-Update (RAU) Consistency Results

Across all **12 `mixed-*` cells** (summed over 3 repeats each):
- **`CACHE_ENABLED=true`:** `6,389` detail RAU checks (`0` `httpErr`, **`0` `staleRedis`**, **`0` `staleMongo`**) and `484` list RAU checks (`0` `httpErr`, **`0` `staleRedis`**, **`0` `staleMongo`**).
- **`CACHE_ENABLED=false`:** `5,934` detail RAU checks (`6` `httpErr` under saturation, `1` `staleMongo` — see forensic trace below) and `468` list RAU checks (`0` errors, `0` stale).
- **Forensic trace of the single `detailStaleMongo` event (`mixed-5_200rps_cache-off_r1`):**
  - Log: `id=6700000000000000000001ee expected=74265 got=15450 vu=494`.
  - Solving `1000 + (iterId * 37 + 494 * 13) mod 89000` maps `15450` → **`iterId=12,244`** and `74265` → **`iterId=16,239`**, **both on the same VU (`494`)**.
  - This occurred during a `SATURATED` cache-OFF run (`10.98%` errors, `13.24%` dropped, `backend` `78.5%` throttled, `mongo-perf` `76.1%` throttled): the client-side 5 s timeout aborted waiting on `PUT(15450)`, while Express/MongoDB kept it queued and committed it after `PUT(74265)` returned `200`, overwriting the newer price before `GET` ran.
- **Note on `writePoolOverflow`:** Only `mixed-0.1_250rps_cache-off` recorded `33` overflow checks (`vusMax=750`) because `warmup` (375 maxVUs, `gracefulStop: 2s`) overlapped `measured` (375 maxVUs) under saturation; zero stale reads occurred in that cell.

---

## 8. Cold-Cache Behaviour (`50 RPS × 60 s`, `FLUSHALL`, No Pre-Warm, 3 Repeats)

![cold-cache warm-up curve](perf/charts/cold-cache-warmup.svg)

| Target | App Hit (Overall) | p50 (ms) | p95 (ms) | p99 (ms) | Miss p50 (ms) | Hit p50 (ms) | 0–5 s Hit % | 55–60 s Hit % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `listing` | 85.2% (84.6–85.4) | 2.79 (2.73–2.91) | 13.64 (13.46–14.22) | 15.21 (14.61–34.93) | 13.37 (13.20–13.66) | 2.73 (2.68–2.80) | 76.8% | 89.2% |
| `detail` | 34.5% (34.0–34.6) | 4.75 (4.74–4.77) | 5.76 (5.70–9.67) | 6.73 (6.20–1290.80) | 4.99 (4.96–5.05) | 2.36 (2.35–2.40) | 2.4% | 55.6% |

- `listing` fills its 20 hot pages within the first ~1–2 s (`0–5 s`: `76.8%` hits → `55–60 s`: `89.2%`).
- `detail` warms gradually across 2,000 hot IDs (`0–5 s`: `2.4%` hits → `55–60 s`: `55.6%`); `r1` also saw a transient `p99=1290.80 ms` cold spike (`r2`/`r3` held `6.73`/`6.20 ms`).

---

## 9. Deep-`skip()` Diagnostic (`listing`, `CACHE_ENABLED=false`, 15 s Warm + 45 s Measured)

Raw JSON: [perf/results/diag-skip/](file:///D:/WebDevelopment/Projects/E-Commerce/perf/results/diag-skip/).

| Page Mix | Target RPS | Ach RPS | p50 (ms) | p95 (ms) | p99 (ms) | Drop % | Mongo Cores / Thr | Backend Thr | Mongo `query` | Status |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|
| pages 1–20 only | 50 | 50.0 | 10.95 | 12.63 | 14.46 | 0.00% | 0.42c / 0.0% | 0.4% | 2,148 | OK |
| 80% 1–20 / 20% 1–1000 | 50 | 50.0 | 11.02 | 12.30 | 14.74 | 0.00% | 0.43c / 0.0% | 0.2% | 2,157 | OK |
| pages 1–20 only | 100 | 100.0 | 10.20 | 14.27 | 21.98 | 0.00% | 0.81c / 0.2% | 2.2% | 4,280 | OK |
| 80% 1–20 / 20% 1–1000 | 100 | 100.0 | 10.16 | 14.96 | 27.95 | 0.00% | 0.88c / 0.2% | 2.9% | 4,277 | OK |
| pages 1–20 only | 150 | **129.4** | 1565.14 | 2123.66 | 2397.64 | 13.76% | 1.34c / 94.3% | 21.9% | 5,392 | SATURATED |
| 80% 1–20 / 20% 1–1000 | 150 | **116.1** | 1818.57 | 2389.17 | 2806.15 | 22.64% | 1.29c / 94.8% | 18.2% | 4,732 | SATURATED |

The 20% tail pages (scanning up to ~10,000 `createdAt_-1` index keys via `SKIP`) added ~8.6% MongoDB CPU at 100 RPS (`0.81c → 0.88c`) and lowered MongoDB's saturated `listing` throughput ceiling by **10.3%** (`129.4 → 116.1 RPS`).

---

## 10. Bottleneck Analysis & Main Findings

1. **`mixed-5` regression (main negative finding):** Global versioned invalidation (`INCR products:list:version` on every write) works cleanly at 0.1% writes (`mixed-0.1` @ 175 RPS: `79.2%` list hit ratio, `p50=2.28 ms`, `0` dropped), but degrades sharply at 5% writes:
   - At 50 RPS (`~2.5 writes/s`), list hit ratio falls to **23.5%**, causing `p95` **+14.8%** and `p99` **+18.4%** regressions vs uncached MongoDB.
   - At 100 RPS (`~5 writes/s`), list hit ratio drops to **22.0%**, pushing `p99` to **129.35 ms** (vs `31.65 ms` OFF).
   - At 200 RPS (`~10 writes/s`), list hit ratio collapses to **8.6%** (`3.6–19.7%`); both modes saturate on MongoDB + backend (`OFF`: `186.5 RPS`, `mongo 90.8%` thr; `ON`: `197.4 RPS`, `mongo 64.2%` thr).
   - **Redis memory amplification:** Orphaned `products:vN:<page>:<limit>` keys linger for the full **600 s TTL** after each `INCR`, pushing `redis-perf` peak memory in just 2.5 minutes from **16–19 MiB** (`listing`) to **39.0 MiB** (`mixed-5` 50 RPS), **65.1 MiB** (100 RPS), and **119.5 MiB** (`115.8–119.7 MiB`, 200 RPS — nearly half of the `256 MiB` limit).
2. **Redis `INFO stats` hit ratio diagnostic anomaly:** Before any write occurs after `FLUSHALL`, `products:list:version` does not exist, so every list read triggers 1 Redis miss (version lookup) + 1 Redis hit (page key), making `INFO stats` report **~45–50%** when true app hit ratio is **91–99%**. Once a write creates the key (e.g., `mixed-0.1`), version lookups become Redis hits and inflate `INFO stats` **above** app hit ratio (`87.4%` vs `81.3%`).
3. **Different bottlenecks per endpoint:**
   - `listing` OFF is **MongoDB-bound** (`1.01c / 10.7%` thr at 100 RPS; `1.43c / 98.2%` thr at 250 RPS → ~118 RPS ceiling).
   - `detail` OFF is **Node.js backend-bound** (`0.95c / 88.9%` thr at 500 RPS while `mongo-perf` sits at `0.20c / 0.0%` thr → ~328 RPS ceiling).
   - Cache ON shifts both endpoints' ceilings up substantially (`listing` holds 250 RPS on clean repeats; `detail` approaches 500 RPS where `backend` hits `0.82c / 34.1%` thr and `JSON.parse` + `res.json` re-serialization dominate).
4. **Why Redis hits help `p50` more than `p95` at low load:** When `listing` or `detail` misses hit an unloaded in-memory MongoDB (3–11 ms), the ~8–16% cache misses pay Redis `GET` (2× on list) + `SETEX` overhead on top of MongoDB, nudging low-load `p95` slightly above OFF until MongoDB/backend queueing kicks in.

---

## 11. Limitations

- Dataset (~8.4 MB uncompressed) fits entirely inside MongoDB WiredTiger RAM; disk-bound datasets would show much larger gains on cache misses.
- Both Express and Nginx rate limiters are bypassed in perf mode.
- Local Docker bridge networking eliminates TLS, DNS, and cross-region WAN latency present with Atlas and Upstash.
- Running `k6` and the stack on the same Windows 11 / WSL2 host introduced two transient multi-container stalls (`listing_100rps_cache-on_r3`, `detail_500rps_cache-on_r1`), both caught and flagged `INVALID` via cgroup throttling.
- Nginx uses upstream `keepalive 64` in perf mode rather than `Connection 'upgrade'` as in `frontend/nginx.conf`.
- `backend` is capped at 1 CPU (`node:20-alpine` single process) and parses/re-serializes cached JSON strings on every hit rather than serving raw JSON buffers.

---

## 12. Reproducing (One-Command Runners)

```powershell
# 1. Start isolated stack & seed 10,000 products (idempotent)
docker compose -p buyora-perf -f docker-compose.perf.yml up -d --build --wait
docker compose -p buyora-perf -f docker-compose.perf.yml --profile tools run --rm seed

# 2. Run flag-safety and invalidation unit tests (no Atlas/Upstash access)
cd backend
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/productInvalidation.test.js tests/perfFlags.test.js --runInBand
cd ..

# 3. Run cold-cache & deep-skip diagnostics
.\perf\run-cold-and-diag.ps1

# 4. Run 72-run 3-rate matrix (supports -Resume) and regenerate summaries + SVG charts
.\perf\run.ps1 -OutSubDir final -Scenarios @("listing","detail","mixed-0.1","mixed-5") -Modes @("false","true") -Repeats 3 -WarmupSec 30 -MeasuredSec 120 -Resume
node .\perf\analyze-final.mjs
```
