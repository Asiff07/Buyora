import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

const BASE_URL = __ENV.BASE_URL || 'http://nginx-perf';
const TARGET = __ENV.PREWARM_TARGET || 'both'; // 'listing' | 'detail' | 'both'
const manifest = JSON.parse(open('/perf/data/product-ids.json'));
const hotIds = manifest.hotIds;

const tasks = [];
if (TARGET === 'listing' || TARGET === 'both') {
    for (let p = 1; p <= 20; p += 1) {
        tasks.push(`/api/product/list?page=${p}&limit=10`);
    }
}
if (TARGET === 'detail' || TARGET === 'both') {
    for (let i = 0; i < hotIds.length; i += 1) {
        tasks.push(`/api/product/${hotIds[i]}`);
    }
}

export const options = {
    scenarios: {
        prewarm: {
            executor: 'shared-iterations',
            vus: Math.min(20, tasks.length),
            iterations: tasks.length,
            maxDuration: '120s',
        },
    },
    thresholds: {
        http_req_failed: ['rate==0'],
    },
};

export default function () {
    const idx = exec.scenario.iterationInTest;
    const url = `${BASE_URL}${tasks[idx]}`;
    const res = http.get(url, { timeout: '5s' });
    check(res, {
        'prewarm status 200': (r) => r.status === 200,
    });
}
