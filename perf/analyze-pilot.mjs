import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const subDir = process.argv[2] || 'pilot';
const dir = path.join(__dirname, 'results', subDir);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.k6.json')).sort();

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

const rows = files.map((file) => {
    const base = file.replace(/\.k6\.json$/, '');
    const k6 = readJson(path.join(dir, file));
    const metaPath = path.join(dir, `${base}.meta.json`);
    const meta = fs.existsSync(metaPath) ? readJson(metaPath) : null;
    const ov = k6.latency?.overall || {};
    const c = meta?.containers || {};
    const thr = (name) => {
        const g = c[name]?.cgroup;
        if (!g) return 'n/a';
        return `${g.throttlePct.toFixed(1)}% (${g.avgCoresUsed?.toFixed(2) ?? '?'}c)`;
    };
    const k6Thr = c.k6?.cgroup?.throttlePct ?? 0;
    const nginxThr = c['nginx-perf']?.cgroup?.throttlePct ?? 0;
    const invalidReason = [];
    if (k6Thr >= 5) invalidReason.push(`k6-thr=${k6Thr.toFixed(1)}%`);
    if (nginxThr >= 5) invalidReason.push(`nginx-thr=${nginxThr.toFixed(1)}%`);

    return {
        scenario: k6.scenario,
        rps: k6.targetRps,
        cache: k6.cacheEnabled ? 'ON' : 'OFF',
        achRps: Number(k6.achievedRps.toFixed(1)),
        p50: ov['p(50)'] != null ? Number(ov['p(50)'].toFixed(2)) : null,
        p95: ov['p(95)'] != null ? Number(ov['p(95)'].toFixed(2)) : null,
        p99: ov['p(99)'] != null ? Number(ov['p(99)'].toFixed(2)) : null,
        errPct: Number((k6.errorRate * 100).toFixed(2)),
        dropped: k6.droppedIterationsMeasured ?? k6.droppedIterationsTotal ?? 0,
        appHit: k6.appHitRatio != null ? `${(k6.appHitRatio * 100).toFixed(1)}%` : 'n/a',
        redisHit: meta?.redisDelta?.hitRatio != null ? `${(meta.redisDelta.hitRatio * 100).toFixed(1)}%` : 'n/a',
        mongoQ: meta?.mongoDelta?.query ?? 'n/a',
        backendThr: thr('backend'),
        mongoThr: thr('mongo-perf'),
        redisThr: thr('redis-perf'),
        nginxThr: thr('nginx-perf'),
        k6Thr: thr('k6'),
        valid: invalidReason.length === 0 ? 'YES' : `INVALID(${invalidReason.join(',')})`,
        rau: k6.writes > 0 ? `D:${k6.rauDetailPass}/${k6.rauDetailFail} L:${k6.rauListPass}/${k6.rauListFail}` : '-',
    };
});

console.log(`Loaded ${rows.length} runs from ${dir}`);
console.table(rows);
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(rows, null, 2));
