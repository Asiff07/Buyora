import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://nginx-perf';
const TARGET = __ENV.COLD_TARGET || 'listing'; // 'listing' | 'detail'
const RATE = parseInt(__ENV.RATE || '50', 10);
const MEASURED_SEC = parseInt(__ENV.MEASURED_SEC || '60', 10);
const RUN_ID = __ENV.RUN_ID || 'cold';
const OUT_PATH = __ENV.OUT_PATH || '';

const manifest = JSON.parse(open('/perf/data/product-ids.json'));
const hotIds = manifest.hotIds;
const coldIds = manifest.coldIds;
const TOTAL_PAGES = Math.ceil(manifest.count / 10);

const BUCKET_SEC = 5;
const NUM_BUCKETS = Math.ceil(MEASURED_SEC / BUCKET_SEC);
const bucketTrends = Array.from({ length: NUM_BUCKETS }, (_, i) => new Trend(`cold_b${String(i * BUCKET_SEC).padStart(2, '0')}_ms`, true));
const bucketRedis = Array.from({ length: NUM_BUCKETS }, (_, i) => new Counter(`cold_b${String(i * BUCKET_SEC).padStart(2, '0')}_redis`));
const bucketMongo = Array.from({ length: NUM_BUCKETS }, (_, i) => new Counter(`cold_b${String(i * BUCKET_SEC).padStart(2, '0')}_mongo`));

const mOverall = new Trend('cold_overall_ms', true);
const mHit = new Trend('cold_hit_ms', true);
const mMiss = new Trend('cold_miss_ms', true);
const mRedis = new Counter('cold_redis');
const mMongo = new Counter('cold_mongo');
const mErrors = new Counter('cold_errors');
const mTotal = new Counter('cold_total');

export const options = {
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)'],
    scenarios: {
        cold: {
            executor: 'constant-arrival-rate',
            rate: RATE,
            timeUnit: '1s',
            duration: `${MEASURED_SEC}s`,
            preAllocatedVUs: 25,
            maxVUs: 150,
            gracefulStop: '5s',
        },
    },
    thresholds: {
        dropped_iterations: ['count>=0'],
    },
};

function safeJson(res) {
    try { return res.json(); } catch (_e) { return null; }
}

export default function () {
    const startMs = exec.scenario.startTime;
    const elapsedSec = Math.max(0, (Date.now() - startMs) / 1000);
    const bIdx = Math.min(NUM_BUCKETS - 1, Math.floor(elapsedSec / BUCKET_SEC));

    let res;
    let id = null;
    if (TARGET === 'listing') {
        const page = Math.random() < 0.8 ? 1 + Math.floor(Math.random() * 20) : 1 + Math.floor(Math.random() * TOTAL_PAGES);
        res = http.get(`${BASE_URL}/api/product/list?page=${page}&limit=10`, { timeout: '5s' });
    } else {
        id = Math.random() < 0.8 ? hotIds[Math.floor(Math.random() * hotIds.length)] : coldIds[Math.floor(Math.random() * coldIds.length)];
        res = http.get(`${BASE_URL}/api/product/${id}`, { timeout: '5s' });
    }

    const body = safeJson(res);
    const ok = check(res, {
        'status 200': (r) => r.status === 200,
        'body valid': () => body?.success === true && (TARGET === 'listing' ? Array.isArray(body?.products) && body.products.length === 10 : body?.product?._id === id),
    });

    mTotal.add(1);
    mOverall.add(res.timings.duration);
    bucketTrends[bIdx].add(res.timings.duration);
    if (!ok) mErrors.add(1);

    if (body?.source === 'redis') {
        mRedis.add(1);
        bucketRedis[bIdx].add(1);
        mHit.add(res.timings.duration);
    } else if (body?.source === 'mongodb') {
        mMongo.add(1);
        bucketMongo[bIdx].add(1);
        mMiss.add(res.timings.duration);
    }
}

export function handleSummary(data) {
    const m = data.metrics;
    const buckets = [];
    for (let i = 0; i < NUM_BUCKETS; i += 1) {
        const tag = String(i * BUCKET_SEC).padStart(2, '0');
        const hits = m[`cold_b${tag}_redis`]?.values?.count ?? 0;
        const misses = m[`cold_b${tag}_mongo`]?.values?.count ?? 0;
        const t = m[`cold_b${tag}_ms`]?.values ?? {};
        buckets.push({
            window: `${i * BUCKET_SEC}-${(i + 1) * BUCKET_SEC}s`,
            hits,
            misses,
            hitRatio: (hits + misses) > 0 ? hits / (hits + misses) : null,
            p50: t['p(50)'] ?? null,
            p95: t['p(95)'] ?? null,
            p99: t['p(99)'] ?? null,
        });
    }
    const total = m.cold_total?.values?.count ?? 0;
    const redis = m.cold_redis?.values?.count ?? 0;
    const mongo = m.cold_mongo?.values?.count ?? 0;
    const errors = m.cold_errors?.values?.count ?? 0;
    const summary = {
        runId: RUN_ID,
        target: TARGET,
        targetRps: RATE,
        measuredSec: MEASURED_SEC,
        totalIterations: total,
        achievedRps: total / MEASURED_SEC,
        droppedIterations: m.dropped_iterations?.values?.count ?? 0,
        errors,
        errorRate: total > 0 ? errors / total : 0,
        sourceRedis: redis,
        sourceMongo: mongo,
        appHitRatio: (redis + mongo) > 0 ? redis / (redis + mongo) : null,
        latency: {
            overall: m.cold_overall_ms?.values ?? null,
            hit: m.cold_hit_ms?.values ?? null,
            miss: m.cold_miss_ms?.values ?? null,
        },
        buckets,
    };
    const out = { stdout: `${JSON.stringify({ runId: RUN_ID, target: TARGET, appHitRatio: summary.appHitRatio, p50: summary.latency.overall?.['p(50)'], p95: summary.latency.overall?.['p(95)'], p99: summary.latency.overall?.['p(99)'], first5sHit: buckets[0]?.hitRatio, last5sHit: buckets[buckets.length - 1]?.hitRatio })}\n` };
    if (OUT_PATH) out[OUT_PATH] = JSON.stringify(summary, null, 2);
    return out;
}
