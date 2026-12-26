import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

export const BASE_URL = __ENV.BASE_URL || 'http://nginx-perf';
export const ADMIN_EMAIL = __ENV.ADMIN_EMAIL || 'perf-admin@buyora.local';
export const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || 'PerfAdminPassword!123';
export const CACHE_MODE = __ENV.CACHE_MODE || 'true';
export const RATE = parseInt(__ENV.RATE || '50', 10);
export const WARMUP_SEC = parseInt(__ENV.WARMUP_SEC || '30', 10);
export const MEASURED_SEC = parseInt(__ENV.MEASURED_SEC || '120', 10);
export const RUN_ID = __ENV.RUN_ID || 'manual';
export const OUT_PATH = __ENV.OUT_PATH || '';
export const HOT_ONLY = (__ENV.HOT_ONLY || 'false') === 'true';

export const manifest = JSON.parse(open('/perf/data/product-ids.json'));
export const hotIds = manifest.hotIds; // 2,000 IDs (20%)
export const coldIds = manifest.coldIds; // 8,000 IDs (80%)

const TOTAL_PAGES = Math.ceil(manifest.count / 10); // 1,000 pages
const HOT_PAGE_MAX = 20;
const WRITE_POOL_SIZE = 600; // 1 disjoint ID per VU (maxVUs capped at 600)
const REQUEST_TIMEOUT = '5s';

// Measured-window-only metrics (warm-up and setup are excluded).
const mOverall = new Trend('measured_overall_ms', true);
const mHit = new Trend('measured_hit_ms', true);
const mMiss = new Trend('measured_miss_ms', true);
const mList = new Trend('measured_list_ms', true);
const mDetail = new Trend('measured_detail_ms', true);
const mListHit = new Trend('measured_list_hit_ms', true);
const mListMiss = new Trend('measured_list_miss_ms', true);
const mDetailHit = new Trend('measured_detail_hit_ms', true);
const mDetailMiss = new Trend('measured_detail_miss_ms', true);
const mWrite = new Trend('measured_write_ms', true);

const mIterations = new Counter('measured_iterations');
const mErrors = new Counter('measured_errors');
const mChecksPass = new Counter('measured_checks_pass');
const mChecksFail = new Counter('measured_checks_fail');
const mSourceRedis = new Counter('measured_source_redis');
const mSourceMongo = new Counter('measured_source_mongodb');
const mListRedis = new Counter('measured_list_redis');
const mListMongo = new Counter('measured_list_mongodb');
const mDetailRedis = new Counter('measured_detail_redis');
const mDetailMongo = new Counter('measured_detail_mongodb');
const mWriteCount = new Counter('measured_writes');
const mWritePoolOverflow = new Counter('measured_write_pool_overflow');

// Read-after-update verification metrics (classified strictly; 1 ID per VU -> 0 concurrent writers).
const mRauDetailPass = new Counter('measured_rau_detail_pass');
const mRauDetailHttpErr = new Counter('measured_rau_detail_http_err');
const mRauDetailStaleRedis = new Counter('measured_rau_detail_stale_redis');
const mRauDetailStaleMongo = new Counter('measured_rau_detail_stale_mongo');
const mRauListPass = new Counter('measured_rau_list_pass');
const mRauListHttpErr = new Counter('measured_rau_list_http_err');
const mRauListStaleRedis = new Counter('measured_rau_list_stale_redis');
const mRauListStaleMongo = new Counter('measured_rau_list_stale_mongo');

const mHttpStatus429 = new Counter('measured_status_429');
const mHttpStatus5xx = new Counter('measured_status_5xx');

let loggedStaleSamples = 0;

export function buildOptions(extraThresholds = {}) {
    const preAllocatedVUs = Math.max(20, Math.min(250, Math.ceil(RATE * 0.5)));
    const maxVUs = Math.min(600, Math.max(100, Math.ceil(RATE * 1.5)));
    const scenarios = {};

    if (WARMUP_SEC > 0) {
        scenarios.warmup = {
            executor: 'constant-arrival-rate',
            rate: RATE,
            timeUnit: '1s',
            duration: `${WARMUP_SEC}s`,
            startTime: '0s',
            preAllocatedVUs,
            maxVUs,
            gracefulStop: '2s',
            tags: { phase: 'warmup' },
        };
    }

    scenarios.measured = {
        executor: 'constant-arrival-rate',
        rate: RATE,
        timeUnit: '1s',
        duration: `${MEASURED_SEC}s`,
        startTime: `${WARMUP_SEC}s`,
        preAllocatedVUs,
        maxVUs,
        gracefulStop: '5s',
        tags: { phase: 'measured' },
    };

    return {
        summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)'],
        scenarios,
        thresholds: {
            'dropped_iterations{scenario:measured}': ['count>=0'],
            'http_req_duration{phase:measured}': ['p(99)<60000'],
            ...extraThresholds,
        },
        discardResponseBodies: false,
    };
}

export function loginAdmin() {
    const res = http.post(
        `${BASE_URL}/api/users/admin`,
        JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
        {
            timeout: REQUEST_TIMEOUT,
            headers: { 'Content-Type': 'application/json' },
            tags: { phase: 'setup', endpoint: 'admin_login' },
        }
    );
    const body = safeJson(res);
    if (res.status !== 200 || !body?.success || !body?.token) {
        throw new Error(`Admin login failed: status=${res.status} body=${res.body}`);
    }
    return { token: body.token };
}

export function safeJson(res) {
    try {
        return res.json();
    } catch (_e) {
        return null;
    }
}

export function emitPhaseMarkers() {
    if (exec.scenario.name === 'warmup' && exec.scenario.iterationInTest === 0) {
        console.log(`__PHASE_WARMUP_START__ ${Date.now()}`);
    }
    if (exec.scenario.name === 'measured' && exec.scenario.iterationInTest === 0) {
        console.log(`__PHASE_MEASURED_START__ ${Date.now()}`);
    }
}

export function isMeasured() {
    return exec.scenario.name === 'measured';
}

function pickListPage() {
    if (HOT_ONLY || Math.random() < 0.8) {
        return 1 + Math.floor(Math.random() * HOT_PAGE_MAX); // 1..20
    }
    return 1 + Math.floor(Math.random() * TOTAL_PAGES); // 1..1000
}

function pickDetailId() {
    if (Math.random() < 0.8) {
        return hotIds[Math.floor(Math.random() * hotIds.length)]; // 20% hot IDs (includes 600 write IDs)
    }
    return coldIds[Math.floor(Math.random() * coldIds.length)]; // 80% cold IDs
}

function recordStatus(status) {
    if (status === 429) mHttpStatus429.add(1);
    if (status >= 500) mHttpStatus5xx.add(1);
}

export function doListRead() {
    const measured = isMeasured();
    const page = pickListPage();
    const res = http.get(`${BASE_URL}/api/product/list?page=${page}&limit=10`, {
        timeout: REQUEST_TIMEOUT,
        tags: { phase: measured ? 'measured' : 'warmup', endpoint: 'list' },
    });
    const body = safeJson(res);
    const ok = check(res, {
        'list status 200': (r) => r.status === 200,
        'list body valid': () => body?.success === true && Array.isArray(body?.products) && body.products.length === 10,
        'list source valid': () => {
            if (CACHE_MODE === 'false') return body?.source === 'mongodb';
            return body?.source === 'redis' || body?.source === 'mongodb';
        },
    });

    if (!measured) return;
    mIterations.add(1);
    recordStatus(res.status);
    mOverall.add(res.timings.duration);
    mList.add(res.timings.duration);

    if (ok) {
        mChecksPass.add(1);
    } else {
        mChecksFail.add(1);
        mErrors.add(1);
    }

    if (body?.source === 'redis') {
        mSourceRedis.add(1);
        mListRedis.add(1);
        mHit.add(res.timings.duration);
        mListHit.add(res.timings.duration);
    } else if (body?.source === 'mongodb') {
        mSourceMongo.add(1);
        mListMongo.add(1);
        mMiss.add(res.timings.duration);
        mListMiss.add(res.timings.duration);
    }
}

export function doDetailRead() {
    const measured = isMeasured();
    const id = pickDetailId();
    const res = http.get(`${BASE_URL}/api/product/${id}`, {
        timeout: REQUEST_TIMEOUT,
        tags: { phase: measured ? 'measured' : 'warmup', endpoint: 'detail' },
    });
    const body = safeJson(res);
    const ok = check(res, {
        'detail status 200': (r) => r.status === 200,
        'detail body valid': () => body?.success === true && body?.product?._id === id,
        'detail source valid': () => {
            if (CACHE_MODE === 'false') return body?.source === 'mongodb';
            return body?.source === 'redis' || body?.source === 'mongodb';
        },
    });

    if (!measured) return;
    mIterations.add(1);
    recordStatus(res.status);
    mOverall.add(res.timings.duration);
    mDetail.add(res.timings.duration);

    if (ok) {
        mChecksPass.add(1);
    } else {
        mChecksFail.add(1);
        mErrors.add(1);
    }

    if (body?.source === 'redis') {
        mSourceRedis.add(1);
        mDetailRedis.add(1);
        mHit.add(res.timings.duration);
        mDetailHit.add(res.timings.duration);
    } else if (body?.source === 'mongodb') {
        mSourceMongo.add(1);
        mDetailMongo.add(1);
        mMiss.add(res.timings.duration);
        mDetailMiss.add(res.timings.duration);
    }
}

export function doAdminUpdate(token, checkListEvery = 1) {
    const measured = isMeasured();
    const vuId = exec.vu.idInTest;
    if (measured && vuId > WRITE_POOL_SIZE) {
        mWritePoolOverflow.add(1);
    }
    // Strictly one disjoint product ID per VU -> zero concurrent writers to the same product.
    const idx = (vuId - 1) % WRITE_POOL_SIZE;
    const id = hotIds[idx];
    const iterId = exec.scenario.iterationInTest;
    const markerPrice = 1000 + ((iterId * 37 + vuId * 13) % 89000);

    const res = http.put(
        `${BASE_URL}/api/product/${id}`,
        JSON.stringify({ price: markerPrice }),
        {
            timeout: REQUEST_TIMEOUT,
            headers: { 'Content-Type': 'application/json', token },
            tags: { phase: measured ? 'measured' : 'warmup', endpoint: 'update' },
        }
    );
    const body = safeJson(res);
    const ok = check(res, {
        'update status 200': (r) => r.status === 200,
        'update body valid': () => body?.success === true && body?.product?._id === id && body?.product?.price === markerPrice,
    });

    if (measured) {
        mIterations.add(1);
        mWriteCount.add(1);
        recordStatus(res.status);
        mOverall.add(res.timings.duration);
        mWrite.add(res.timings.duration);
        if (ok) {
            mChecksPass.add(1);
        } else {
            mChecksFail.add(1);
            mErrors.add(1);
        }
    }

    // Read-after-update verification (tagged separately as phase:rau so read latency stays clean).
    if (measured && ok) {
        const rauDetail = http.get(`${BASE_URL}/api/product/${id}`, {
            timeout: REQUEST_TIMEOUT,
            tags: { phase: 'rau', endpoint: 'rau_detail' },
        });
        const rdBody = safeJson(rauDetail);
        if (rauDetail.status !== 200 || rdBody?.success !== true) {
            mRauDetailHttpErr.add(1);
        } else if (rdBody?.product?.price === markerPrice) {
            mRauDetailPass.add(1);
        } else if (rdBody?.source === 'redis') {
            mRauDetailStaleRedis.add(1);
            if (loggedStaleSamples < 5) {
                loggedStaleSamples += 1;
                console.log(`__RAU_STALE_DETAIL_REDIS__ id=${id} expected=${markerPrice} got=${rdBody?.product?.price} vu=${vuId}`);
            }
        } else {
            mRauDetailStaleMongo.add(1);
            if (loggedStaleSamples < 5) {
                loggedStaleSamples += 1;
                console.log(`__RAU_STALE_DETAIL_MONGO__ id=${id} expected=${markerPrice} got=${rdBody?.product?.price} vu=${vuId}`);
            }
        }

        if (checkListEvery > 0 && iterId % checkListEvery === 0) {
            const page = Math.floor(idx / 10) + 1; // pages 1..60
            const rauList = http.get(`${BASE_URL}/api/product/list?page=${page}&limit=10`, {
                timeout: REQUEST_TIMEOUT,
                tags: { phase: 'rau', endpoint: 'rau_list' },
            });
            const rlBody = safeJson(rauList);
            const item = (rlBody?.products || []).find((p) => p._id === id);
            if (rauList.status !== 200 || rlBody?.success !== true) {
                mRauListHttpErr.add(1);
            } else if (item?.price === markerPrice) {
                mRauListPass.add(1);
            } else if (rlBody?.source === 'redis') {
                mRauListStaleRedis.add(1);
                if (loggedStaleSamples < 5) {
                    loggedStaleSamples += 1;
                    console.log(`__RAU_STALE_LIST_REDIS__ id=${id} page=${page} expected=${markerPrice} got=${item?.price} vu=${vuId}`);
                }
            } else {
                mRauListStaleMongo.add(1);
                if (loggedStaleSamples < 5) {
                    loggedStaleSamples += 1;
                    console.log(`__RAU_STALE_LIST_MONGO__ id=${id} page=${page} expected=${markerPrice} got=${item?.price} vu=${vuId}`);
                }
            }
        }
    }
}

export function buildSummaryHandler(scenarioName) {
    return (data) => {
        const m = data.metrics;
        const val = (name, field = 'count') => m[name]?.values?.[field] ?? 0;
        const trend = (name) => m[name]?.values ?? null;

        const iterations = val('measured_iterations');
        const errors = val('measured_errors');
        const sourceRedis = val('measured_source_redis');
        const sourceMongo = val('measured_source_mongodb');
        const readsTotal = sourceRedis + sourceMongo;
        const listRedis = val('measured_list_redis');
        const listMongo = val('measured_list_mongodb');
        const detailRedis = val('measured_detail_redis');
        const detailMongo = val('measured_detail_mongodb'); // FIXED typo (was measured_detail_mongo)
        const droppedMeasured = m['dropped_iterations{scenario:measured}']?.values?.count ?? 0;
        const droppedAll = val('dropped_iterations');
        const expectedIterations = RATE * MEASURED_SEC;

        const summary = {
            runId: RUN_ID,
            scenario: scenarioName,
            hotOnly: HOT_ONLY,
            cacheEnabled: CACHE_MODE !== 'false',
            targetRps: RATE,
            warmupSec: WARMUP_SEC,
            measuredSec: MEASURED_SEC,
            expectedIterations,
            measuredIterations: iterations,
            achievedRps: MEASURED_SEC > 0 ? iterations / MEASURED_SEC : 0,
            droppedIterationsMeasured: droppedMeasured,
            droppedIterationsTotal: droppedAll,
            droppedPct: expectedIterations > 0 ? (droppedMeasured / expectedIterations) * 100 : 0,
            missingIterationsEstimate: Math.max(0, expectedIterations - iterations),
            errors,
            errorRate: iterations > 0 ? errors / iterations : 0,
            status429: val('measured_status_429'),
            status5xx: val('measured_status_5xx'),
            checksPass: val('measured_checks_pass'),
            checksFail: val('measured_checks_fail'),
            sourceRedis,
            sourceMongo,
            appHitRatio: readsTotal > 0 ? sourceRedis / readsTotal : null,
            listHitRatio: (listRedis + listMongo) > 0 ? listRedis / (listRedis + listMongo) : null,
            detailHitRatio: (detailRedis + detailMongo) > 0 ? detailRedis / (detailRedis + detailMongo) : null,
            listRedis,
            listMongo,
            detailRedis,
            detailMongo,
            writes: val('measured_writes'),
            writePoolSize: WRITE_POOL_SIZE,
            writePoolOverflow: val('measured_write_pool_overflow'),
            rau: {
                detailPass: val('measured_rau_detail_pass'),
                detailHttpErr: val('measured_rau_detail_http_err'),
                detailStaleRedis: val('measured_rau_detail_stale_redis'),
                detailStaleMongo: val('measured_rau_detail_stale_mongo'),
                listPass: val('measured_rau_list_pass'),
                listHttpErr: val('measured_rau_list_http_err'),
                listStaleRedis: val('measured_rau_list_stale_redis'),
                listStaleMongo: val('measured_rau_list_stale_mongo'),
            },
            latency: {
                overall: trend('measured_overall_ms'),
                hit: trend('measured_hit_ms'),
                miss: trend('measured_miss_ms'),
                list: trend('measured_list_ms'),
                detail: trend('measured_detail_ms'),
                listHit: trend('measured_list_hit_ms'),
                listMiss: trend('measured_list_miss_ms'),
                detailHit: trend('measured_detail_hit_ms'),
                detailMiss: trend('measured_detail_miss_ms'),
                write: trend('measured_write_ms'),
                httpReqDurationMeasured: trend('http_req_duration{phase:measured}'),
            },
            vusMax: m.vus_max?.values?.max ?? 0,
        };

        const out = {};
        out.stdout = `${JSON.stringify({
            runId: summary.runId,
            scenario: summary.scenario,
            cacheEnabled: summary.cacheEnabled,
            targetRps: summary.targetRps,
            achievedRps: Number(summary.achievedRps.toFixed(2)),
            errorRate: Number(summary.errorRate.toFixed(5)),
            droppedMeasured: summary.droppedIterationsMeasured,
            droppedPct: Number(summary.droppedPct.toFixed(2)),
            appHitRatio: summary.appHitRatio === null ? null : Number(summary.appHitRatio.toFixed(4)),
            detailHitRatio: summary.detailHitRatio === null ? null : Number(summary.detailHitRatio.toFixed(4)),
            p50: summary.latency.overall?.['p(50)'] ?? null,
            p95: summary.latency.overall?.['p(95)'] ?? null,
            p99: summary.latency.overall?.['p(99)'] ?? null,
        })}\n`;

        if (OUT_PATH) {
            out[OUT_PATH] = JSON.stringify(summary, null, 2);
        }
        return out;
    };
}
