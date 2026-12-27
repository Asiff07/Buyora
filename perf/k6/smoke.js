import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://nginx-perf';
const ADMIN_EMAIL = __ENV.ADMIN_EMAIL || 'perf-admin@buyora.local';
const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || 'PerfAdminPassword!123';
const EXPECTED_MODE = __ENV.EXPECTED_MODE || 'any'; // 'redis' | 'mongodb' | 'any'

const manifest = JSON.parse(open('/perf/data/product-ids.json'));
const hotIds = manifest.hotIds;

const sourceRedis = new Counter('source_redis');
const sourceMongo = new Counter('source_mongodb');
const hitLatency = new Trend('latency_hit_ms', true);
const missLatency = new Trend('latency_miss_ms', true);

export const options = {
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(90)', 'p(95)', 'p(99)'],
    scenarios: {
        smoke_load: {
            executor: 'constant-arrival-rate',
            rate: 50,
            timeUnit: '1s',
            duration: '10s',
            preAllocatedVUs: 20,
            maxVUs: 60,
        },
    },
    thresholds: {
        http_req_failed: ['rate==0'],
        checks: ['rate==1'],
    },
};

export function setup() {
    const loginRes = http.post(
        `${BASE_URL}/api/users/admin`,
        JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
        { headers: { 'Content-Type': 'application/json' } }
    );
    const loginBody = loginRes.json();
    if (loginRes.status !== 200 || !loginBody?.success || !loginBody?.token) {
        throw new Error(`Admin login failed: status=${loginRes.status} body=${loginRes.body}`);
    }
    const token = loginBody.token;

    // Functional check: read -> PUT update -> read-after-update (detail & page 1) -> restore
    const targetId = hotIds[0];
    const origRes = http.get(`${BASE_URL}/api/product/${targetId}`);
    const origPrice = origRes.json()?.product?.price;
    const newPrice = origPrice === 999 ? 998 : 999;

    const putRes = http.put(
        `${BASE_URL}/api/product/${targetId}`,
        JSON.stringify({ price: newPrice }),
        { headers: { 'Content-Type': 'application/json', token } }
    );
    const afterDetail = http.get(`${BASE_URL}/api/product/${targetId}`);
    const afterList = http.get(`${BASE_URL}/api/product/list?page=1&limit=10`);

    const putOk = putRes.status === 200 && putRes.json()?.success === true && putRes.json()?.product?.price === newPrice;
    const detailUpdated = afterDetail.status === 200 && afterDetail.json()?.product?.price === newPrice;
    const listProduct0 = (afterList.json()?.products || []).find((p) => p._id === targetId);
    const listUpdated = afterList.status === 200 && listProduct0?.price === newPrice;

    if (!putOk || !detailUpdated || !listUpdated) {
        throw new Error(`Read-after-update check failed: putOk=${putOk} detailUpdated=${detailUpdated} listUpdated=${listUpdated}`);
    }

    // Restore original price
    http.put(
        `${BASE_URL}/api/product/${targetId}`,
        JSON.stringify({ price: origPrice }),
        { headers: { 'Content-Type': 'application/json', token } }
    );

    // Pre-warm pages 1-20 and first 20 hot IDs so smoke verifies hits cleanly when CACHE_ENABLED=true
    for (let p = 1; p <= 20; p += 1) {
        http.get(`${BASE_URL}/api/product/list?page=${p}&limit=10`);
    }
    for (let i = 0; i < 20; i += 1) {
        http.get(`${BASE_URL}/api/product/${hotIds[i]}`);
    }

    return { token, targetId, origPrice, newPrice, readAfterUpdateOk: true };
}

export default function () {
    const isList = Math.random() < 0.5;
    let res;
    if (isList) {
        const page = 1 + Math.floor(Math.random() * 20);
        res = http.get(`${BASE_URL}/api/product/list?page=${page}&limit=10`, {
            tags: { endpoint: 'list' },
        });
    } else {
        const id = hotIds[Math.floor(Math.random() * 20)];
        res = http.get(`${BASE_URL}/api/product/${id}`, {
            tags: { endpoint: 'detail' },
        });
    }

    const body = res.json();
    check(res, {
        'status is 200': (r) => r.status === 200,
        'body success is true': () => body?.success === true,
        'expected source': () => {
            if (EXPECTED_MODE === 'mongodb') return body?.source === 'mongodb';
            if (EXPECTED_MODE === 'redis') return body?.source === 'redis';
            return body?.source === 'redis' || body?.source === 'mongodb';
        },
    });

    if (body?.source === 'redis') {
        sourceRedis.add(1);
        hitLatency.add(res.timings.duration);
    } else if (body?.source === 'mongodb') {
        sourceMongo.add(1);
        missLatency.add(res.timings.duration);
    }
}

export function handleSummary(data) {
    const summary = {
        mode: EXPECTED_MODE,
        iterations: data.metrics.iterations?.values?.count ?? 0,
        rps: data.metrics.http_reqs?.values?.rate ?? 0,
        droppedIterations: data.metrics.dropped_iterations?.values?.count ?? 0,
        errorRate: data.metrics.http_req_failed?.values?.rate ?? 0,
        checksPassRate: data.metrics.checks?.values?.rate ?? 0,
        sourceRedis: data.metrics.source_redis?.values?.count ?? 0,
        sourceMongo: data.metrics.source_mongodb?.values?.count ?? 0,
        httpReqDuration: data.metrics.http_req_duration?.values ?? {},
        hitLatency: data.metrics.latency_hit_ms?.values ?? {},
        missLatency: data.metrics.latency_miss_ms?.values ?? {},
    };
    return {
        stdout: `${JSON.stringify(summary, null, 2)}\n`,
    };
}
