import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FINAL_DIR = path.join(__dirname, 'results', 'final');
const COLD_DIR = path.join(__dirname, 'results', 'cold');
const DIAG_DIR = path.join(__dirname, 'results', 'diag-skip');
const CHARTS_DIR = path.join(__dirname, 'charts');
fs.mkdirSync(CHARTS_DIR, { recursive: true });

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

const median = (arr) => {
    const valid = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!valid.length) return null;
    const mid = Math.floor(valid.length / 2);
    return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
};

const stats = (arr) => {
    const valid = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!valid.length) return null;
    return {
        median: median(valid),
        min: valid[0],
        max: valid[valid.length - 1],
        values: valid,
    };
};

const loadRuns = (dir) => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
        .filter((f) => f.endsWith('.k6.json'))
        .sort()
        .map((file) => {
            const base = file.replace(/\.k6\.json$/, '');
            const k6 = readJson(path.join(dir, file));
            const metaPath = path.join(dir, `${base}.meta.json`);
            const meta = fs.existsSync(metaPath) ? readJson(metaPath) : null;
            const droppedPct = k6.droppedPct ?? (k6.expectedIterations > 0 ? ((k6.droppedIterationsMeasured ?? 0) / k6.expectedIterations) * 100 : 0);
            const errPct = (k6.errorRate ?? 0) * 100;
            const k6Thr = meta?.containers?.k6?.cgroup?.throttlePct ?? 0;
            const nginxThr = meta?.containers?.['nginx-perf']?.cgroup?.throttlePct ?? 0;
            const saturated = droppedPct > 1.0 || errPct > 1.0;
            const invalid = k6Thr >= 5.0 || nginxThr >= 5.0;
            return { k6, meta, droppedPct, errPct, k6Thr, nginxThr, saturated, invalid };
        });
};

const fmtRange = (s, digits = 2, suffix = '') => {
    if (!s) return '—';
    return `${s.median.toFixed(digits)}${suffix} (${s.min.toFixed(digits)}–${s.max.toFixed(digits)})`;
};

const aggregateFinal = (runs) => {
    const groups = new Map();
    for (const r of runs) {
        const key = `${r.k6.scenario}|${r.k6.targetRps}|${r.k6.cacheEnabled ? 'ON' : 'OFF'}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }

    const out = [];
    for (const [key, items] of groups.entries()) {
        const [scenario, rpsStr, cache] = key.split('|');
        const rps = Number(rpsStr);
        const satCount = items.filter((i) => i.saturated).length;
        const invCount = items.filter((i) => i.invalid).length;
        const status = invCount > 0 ? 'INVALID' : satCount > 0 ? 'SATURATED' : 'OK';
        const sumField = (fn) => items.reduce((a, b) => a + (fn(b) || 0), 0);

        out.push({
            scenario,
            rps,
            cache,
            n: items.length,
            status,
            saturatedCount: satCount,
            invalidCount: invCount,
            achievedRps: stats(items.map((i) => i.k6.achievedRps)),
            p50: stats(items.map((i) => i.k6.latency?.overall?.['p(50)'])),
            p95: stats(items.map((i) => i.k6.latency?.overall?.['p(95)'])),
            p99: stats(items.map((i) => i.k6.latency?.overall?.['p(99)'])),
            hitP50: stats(items.map((i) => i.k6.latency?.hit?.['p(50)'])),
            hitP95: stats(items.map((i) => i.k6.latency?.hit?.['p(95)'])),
            missP50: stats(items.map((i) => i.k6.latency?.miss?.['p(50)'])),
            missP95: stats(items.map((i) => i.k6.latency?.miss?.['p(95)'])),
            errPct: stats(items.map((i) => i.errPct)),
            droppedPct: stats(items.map((i) => i.droppedPct)),
            droppedCount: stats(items.map((i) => i.k6.droppedIterationsMeasured ?? 0)),
            appHitRatio: stats(items.map((i) => i.k6.appHitRatio == null ? null : i.k6.appHitRatio * 100)),
            listHitRatio: stats(items.map((i) => i.k6.listHitRatio == null ? null : i.k6.listHitRatio * 100)),
            detailHitRatio: stats(items.map((i) => i.k6.detailHitRatio == null ? null : i.k6.detailHitRatio * 100)),
            redisDiagHitRatio: stats(items.map((i) => i.meta?.redisDelta?.hitRatio == null ? null : i.meta.redisDelta.hitRatio * 100)),
            mongoQuery: stats(items.map((i) => i.meta?.mongoDelta?.query)),
            mongoUpdate: stats(items.map((i) => i.meta?.mongoDelta?.update)),
            mongoCommand: stats(items.map((i) => i.meta?.mongoDelta?.command)),
            containers: Object.fromEntries(
                ['mongo-perf', 'redis-perf', 'backend', 'nginx-perf', 'k6'].map((name) => [
                    name,
                    {
                        avgCores: stats(items.map((i) => i.meta?.containers?.[name]?.cgroup?.avgCoresUsed)),
                        throttlePct: stats(items.map((i) => i.meta?.containers?.[name]?.cgroup?.throttlePct)),
                        maxMemMiB: stats(items.map((i) => i.meta?.containers?.[name]?.maxMemMiB)),
                    },
                ])
            ),
            writes: sumField((i) => i.k6.writes),
            writePoolOverflow: sumField((i) => i.k6.writePoolOverflow),
            rau: {
                detailPass: sumField((i) => i.k6.rau?.detailPass),
                detailHttpErr: sumField((i) => i.k6.rau?.detailHttpErr),
                detailStaleRedis: sumField((i) => i.k6.rau?.detailStaleRedis),
                detailStaleMongo: sumField((i) => i.k6.rau?.detailStaleMongo),
                listPass: sumField((i) => i.k6.rau?.listPass),
                listHttpErr: sumField((i) => i.k6.rau?.listHttpErr),
                listStaleRedis: sumField((i) => i.k6.rau?.listStaleRedis),
                listStaleMongo: sumField((i) => i.k6.rau?.listStaleMongo),
            },
        });
    }

    return out.sort((a, b) => a.scenario.localeCompare(b.scenario) || a.rps - b.rps || a.cache.localeCompare(b.cache));
};

const makeLineChartSvg = ({ title, subtitle, xValues, series, yLabel = 'Latency (ms)', logScale = true, outFile }) => {
    const W = 760;
    const H = 380;
    const pad = { top: 58, right: 32, bottom: 56, left: 68 };
    const iw = W - pad.left - pad.right;
    const ih = H - pad.top - pad.bottom;

    const allY = series.flatMap((s) => s.points.map((p) => p.y)).filter((v) => v != null && v > 0);
    if (!allY.length) return;
    const minYRaw = Math.min(...allY);
    const maxYRaw = Math.max(...allY);
    const yMin = logScale ? Math.pow(10, Math.floor(Math.log10(Math.max(0.5, minYRaw)))) : 0;
    const yMax = logScale ? Math.pow(10, Math.ceil(Math.log10(maxYRaw * 1.15))) : maxYRaw * 1.15;

    const xMin = Math.min(...xValues);
    const xMax = Math.max(...xValues);
    const xPos = (x) => pad.left + (xMax === xMin ? iw / 2 : ((x - xMin) / (xMax - xMin)) * iw);
    const yPos = (y) => {
        if (logScale) {
            const t = (Math.log10(Math.max(yMin, y)) - Math.log10(yMin)) / (Math.log10(yMax) - Math.log10(yMin));
            return pad.top + ih - t * ih;
        }
        return pad.top + ih - ((y - yMin) / (yMax - yMin)) * ih;
    };

    const yTicks = [];
    if (logScale) {
        for (let p = Math.floor(Math.log10(yMin)); p <= Math.ceil(Math.log10(yMax)); p += 1) {
            yTicks.push(Math.pow(10, p));
        }
    } else {
        for (let i = 0; i <= 5; i += 1) yTicks.push((yMax * i) / 5);
    }

    const lines = [];
    lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background:#0f172a; border-radius:10px;">`);
    lines.push(`<text x="${pad.left}" y="28" fill="#f8fafc" font-size="16" font-weight="600">${title}</text>`);
    lines.push(`<text x="${pad.left}" y="46" fill="#94a3b8" font-size="11">${subtitle}</text>`);

    for (const yt of yTicks) {
        const y = yPos(yt);
        lines.push(`<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#1e293b" stroke-width="1"/>`);
        lines.push(`<text x="${pad.left - 10}" y="${y + 4}" fill="#94a3b8" font-size="11" text-anchor="end">${yt >= 1 ? yt.toFixed(0) : yt.toFixed(1)}</text>`);
    }
    for (const xt of xValues) {
        const x = xPos(xt);
        lines.push(`<line x1="${x}" y1="${pad.top}" x2="${x}" y2="${pad.top + ih}" stroke="#1e293b" stroke-dasharray="3,4"/>`);
        lines.push(`<text x="${x}" y="${pad.top + ih + 20}" fill="#94a3b8" font-size="11" text-anchor="middle">${xt}</text>`);
    }

    lines.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ih}" stroke="#475569"/>`);
    lines.push(`<line x1="${pad.left}" y1="${pad.top + ih}" x2="${W - pad.right}" y2="${pad.top + ih}" stroke="#475569"/>`);
    lines.push(`<text x="${pad.left + iw / 2}" y="${H - 12}" fill="#cbd5e1" font-size="12" text-anchor="middle">Target RPS</text>`);
    lines.push(`<text transform="translate(18 ${pad.top + ih / 2}) rotate(-90)" fill="#cbd5e1" font-size="12" text-anchor="middle">${yLabel}${logScale ? ' (log)' : ''}</text>`);

    for (const s of series) {
        const pts = s.points.filter((p) => p.y != null && p.y > 0);
        if (!pts.length) continue;
        const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xPos(p.x).toFixed(1)} ${yPos(p.y).toFixed(1)}`).join(' ');
        lines.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.5"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`);
        for (const p of pts) {
            const cx = xPos(p.x).toFixed(1);
            const cy = yPos(p.y).toFixed(1);
            if (p.sat) {
                lines.push(`<rect x="${cx - 4.5}" y="${cy - 4.5}" width="9" height="9" fill="${s.color}" stroke="#f8fafc" stroke-width="1.2"/>`);
            } else {
                lines.push(`<circle cx="${cx}" cy="${cy}" r="4" fill="${s.color}" stroke="#0f172a" stroke-width="1"/>`);
            }
        }
    }

    // Legend
    let lx = pad.left;
    const ly = H - 30;
    for (const s of series) {
        lines.push(`<line x1="${lx}" y1="${ly - 4}" x2="${lx + 18}" y2="${ly - 4}" stroke="${s.color}" stroke-width="2.5"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`);
        lines.push(`<text x="${lx + 24}" y="${ly}" fill="#e2e8f0" font-size="11">${s.label}</text>`);
        lx += Math.max(120, s.label.length * 6.8 + 38);
    }
    lines.push(`<text x="${W - pad.right}" y="${pad.top - 12}" fill="#94a3b8" font-size="10" text-anchor="end">● OK   ■ SATURATED (&gt;1% dropped or &gt;1% errors)</text>`);
    lines.push('</svg>');
    fs.writeFileSync(path.join(CHARTS_DIR, outFile), lines.join('\n'));
};

const finalRuns = loadRuns(FINAL_DIR);
const aggregated = aggregateFinal(finalRuns);

if (finalRuns.length) {
    fs.writeFileSync(path.join(FINAL_DIR, 'aggregated.json'), JSON.stringify(aggregated, null, 2));
    const scenarios = [...new Set(aggregated.map((a) => a.scenario))];
    for (const sc of scenarios) {
        const rows = aggregated.filter((a) => a.scenario === sc);
        const xValues = [...new Set(rows.map((r) => r.rps))].sort((a, b) => a - b);
        const pts = (cache, metric) =>
            xValues
                .map((x) => {
                    const row = rows.find((r) => r.rps === x && r.cache === cache);
                    return row ? { x, y: row[metric]?.median, sat: row.status !== 'OK' } : null;
                })
                .filter(Boolean);
        makeLineChartSvg({
            title: `${sc} — Latency vs Target RPS (Cache OFF vs ON)`,
            subtitle: 'Median of 3 alternating runs (30 s warm-up + 120 s measured, local Docker Compose)',
            xValues,
            series: [
                { label: 'Cache OFF p50', color: '#f97316', points: pts('OFF', 'p50') },
                { label: 'Cache OFF p95', color: '#ef4444', dash: '6,4', points: pts('OFF', 'p95') },
                { label: 'Cache ON p50', color: '#38bdf8', points: pts('ON', 'p50') },
                { label: 'Cache ON p95', color: '#22c55e', dash: '6,4', points: pts('ON', 'p95') },
            ],
            logScale: true,
            outFile: `${sc}-latency-vs-rps.svg`,
        });
    }
    console.log(`=== FINAL MATRIX AGGREGATED (${finalRuns.length} runs, ${aggregated.length} groups) ===`);
    console.table(aggregated.map((a) => ({
        scenario: a.scenario,
        rps: a.rps,
        cache: a.cache,
        n: a.n,
        status: a.status,
        achRps: fmtRange(a.achievedRps, 1),
        p50: fmtRange(a.p50, 2),
        p95: fmtRange(a.p95, 2),
        p99: fmtRange(a.p99, 2),
        errPct: fmtRange(a.errPct, 2, '%'),
        dropPct: fmtRange(a.droppedPct, 2, '%'),
        appHit: fmtRange(a.appHitRatio, 1, '%'),
        redisDiag: fmtRange(a.redisDiagHitRatio, 1, '%'),
    })));
}

// Cold-cache aggregation
if (fs.existsSync(COLD_DIR)) {
    const coldFiles = fs.readdirSync(COLD_DIR).filter((f) => f.endsWith('.k6.json')).sort();
    const coldRuns = coldFiles.map((f) => readJson(path.join(COLD_DIR, f)));
    const byTarget = new Map();
    for (const r of coldRuns) {
        if (!byTarget.has(r.target)) byTarget.set(r.target, []);
        byTarget.get(r.target).push(r);
    }
    const coldSummary = [];
    for (const [target, items] of byTarget.entries()) {
        const numBuckets = items[0].buckets.length;
        const buckets = Array.from({ length: numBuckets }, (_, i) => ({
            window: items[0].buckets[i].window,
            hitRatio: median(items.map((it) => it.buckets[i].hitRatio == null ? null : it.buckets[i].hitRatio * 100)),
            p50: median(items.map((it) => it.buckets[i].p50)),
            p95: median(items.map((it) => it.buckets[i].p95)),
            p99: median(items.map((it) => it.buckets[i].p99)),
        }));
        coldSummary.push({
            target,
            n: items.length,
            appHitRatio: stats(items.map((i) => i.appHitRatio == null ? null : i.appHitRatio * 100)),
            p50: stats(items.map((i) => i.latency?.overall?.['p(50)'])),
            p95: stats(items.map((i) => i.latency?.overall?.['p(95)'])),
            p99: stats(items.map((i) => i.latency?.overall?.['p(99)'])),
            hitP50: stats(items.map((i) => i.latency?.hit?.['p(50)'])),
            missP50: stats(items.map((i) => i.latency?.miss?.['p(50)'])),
            buckets,
        });
    }
    fs.writeFileSync(path.join(COLD_DIR, 'aggregated.json'), JSON.stringify(coldSummary, null, 2));
    // Cold-cache warm-up SVG chart
    if (coldSummary.length) {
        const W = 760, H = 360, pad = { top: 56, right: 32, bottom: 56, left: 60 };
        const iw = W - pad.left - pad.right, ih = H - pad.top - pad.bottom;
        const xPos = (x) => pad.left + ((x - 5) / 55) * iw;
        const yHit = (y) => pad.top + ih - (y / 100) * ih;
        const lines = [
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f172a;border-radius:10px;">`,
            `<text x="${pad.left}" y="28" fill="#f8fafc" font-size="16" font-weight="600">Cold-Cache Warm-Up Curve (50 RPS, FLUSHALL, No Pre-Warm)</text>`,
            `<text x="${pad.left}" y="45" fill="#94a3b8" font-size="11">Median app-level hit ratio per 5 s bucket across 3 runs (CACHE_ENABLED=true)</text>`,
        ];
        for (const yt of [0, 20, 40, 60, 80, 100]) {
            lines.push(`<line x1="${pad.left}" y1="${yHit(yt)}" x2="${W - pad.right}" y2="${yHit(yt)}" stroke="#1e293b"/>`);
            lines.push(`<text x="${pad.left - 10}" y="${yHit(yt) + 4}" fill="#94a3b8" font-size="11" text-anchor="end">${yt}%</text>`);
        }
        for (const xt of [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]) {
            lines.push(`<text x="${xPos(xt)}" y="${pad.top + ih + 20}" fill="#94a3b8" font-size="11" text-anchor="middle">${xt}s</text>`);
        }
        const palette = { listing: '#22c55e', detail: '#38bdf8' };
        for (const c of coldSummary) {
            const d = c.buckets.map((b, i) => `${i === 0 ? 'M' : 'L'} ${xPos((i + 1) * 5).toFixed(1)} ${yHit(b.hitRatio).toFixed(1)}`).join(' ');
            lines.push(`<path d="${d}" fill="none" stroke="${palette[c.target] || '#f59e0b'}" stroke-width="2.6"/>`);
            c.buckets.forEach((b, i) => lines.push(`<circle cx="${xPos((i + 1) * 5).toFixed(1)}" cy="${yHit(b.hitRatio).toFixed(1)}" r="3.5" fill="${palette[c.target] || '#f59e0b'}"/>`));
        }
        lines.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + ih}" stroke="#475569"/>`);
        lines.push(`<line x1="${pad.left}" y1="${pad.top + ih}" x2="${W - pad.right}" y2="${pad.top + ih}" stroke="#475569"/>`);
        lines.push(`<text x="${pad.left + iw / 2}" y="${H - 12}" fill="#cbd5e1" font-size="12" text-anchor="middle">Elapsed Time Since FLUSHALL</text>`);
        lines.push(`<text transform="translate(18 ${pad.top + ih / 2}) rotate(-90)" fill="#cbd5e1" font-size="12" text-anchor="middle">App Hit Ratio (%)</text>`);
        lines.push(`<line x1="${pad.left}" y1="${H - 30}" x2="${pad.left + 18}" y2="${H - 30}" stroke="#22c55e" stroke-width="2.6"/><text x="${pad.left + 24}" y="${H - 26}" fill="#e2e8f0" font-size="11">listing (20 hot pages)</text>`);
        lines.push(`<line x1="${pad.left + 185}" y1="${H - 30}" x2="${pad.left + 203}" y2="${H - 30}" stroke="#38bdf8" stroke-width="2.6"/><text x="${pad.left + 209}" y="${H - 26}" fill="#e2e8f0" font-size="11">detail (2,000 hot IDs)</text>`);
        lines.push('</svg>');
        fs.writeFileSync(path.join(CHARTS_DIR, 'cold-cache-warmup.svg'), lines.join('\n'));
    }
    console.log('\n=== COLD-CACHE SUMMARY ===');
    console.table(coldSummary.map((c) => ({
        target: c.target,
        n: c.n,
        appHit: fmtRange(c.appHitRatio, 1, '%'),
        p50: fmtRange(c.p50, 2),
        p95: fmtRange(c.p95, 2),
        p99: fmtRange(c.p99, 2),
        missP50: fmtRange(c.missP50, 2),
        hitP50: fmtRange(c.hitP50, 2),
        first5sHit: `${c.buckets[0]?.hitRatio?.toFixed(1)}%`,
        last5sHit: `${c.buckets[c.buckets.length - 1]?.hitRatio?.toFixed(1)}%`,
    })));
}

// Deep-skip diagnostic
const diagRuns = loadRuns(DIAG_DIR);
if (diagRuns.length) {
    const diagRows = diagRuns.map((r) => ({
        mix: r.k6.hotOnly ? 'pages 1-20 only' : '80% 1-20 / 20% 1-1000',
        rps: r.k6.targetRps,
        achRps: Number(r.k6.achievedRps.toFixed(1)),
        p50: r.k6.latency?.overall?.['p(50)']?.toFixed(2),
        p95: r.k6.latency?.overall?.['p(95)']?.toFixed(2),
        p99: r.k6.latency?.overall?.['p(99)']?.toFixed(2),
        droppedPct: `${r.droppedPct.toFixed(2)}%`,
        mongoCores: r.meta?.containers?.['mongo-perf']?.cgroup?.avgCoresUsed?.toFixed(2),
        mongoThr: `${r.meta?.containers?.['mongo-perf']?.cgroup?.throttlePct?.toFixed(1)}%`,
        backendThr: `${r.meta?.containers?.backend?.cgroup?.throttlePct?.toFixed(1)}%`,
        mongoQ: r.meta?.mongoDelta?.query ?? 'n/a',
        status: r.saturated ? 'SATURATED' : 'OK',
    })).sort((a, b) => a.rps - b.rps || a.mix.localeCompare(b.mix));
    fs.writeFileSync(path.join(DIAG_DIR, 'aggregated.json'), JSON.stringify(diagRows, null, 2));
    console.log('\n=== DEEP-SKIP DIAGNOSTIC (listing, cache OFF) ===');
    console.table(diagRows);
}
