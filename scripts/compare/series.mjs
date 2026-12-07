#!/usr/bin/env node
// Line charts of CPU and memory over time, from the series.ndjson that
// soak.sh writes with SERIES_S.
//
// Usage: series.mjs --out series.html [--reference-name <name>] <series.ndjson> ...
// CPU is the share of one core between two readings (it can be over 100%).
import fs from 'node:fs';

const args = process.argv.slice(2);
const take = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args.splice(i, 2)[1];
};
const out = take('out', 'series.html');
const reference = take('reference-name', 'Reference SDK');
const samples = args.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
if (!samples.length) throw new Error('No readings given');

const SDKS = [
  ['none', 'No SDK', '#9aa0a6'],
  ['reference', reference, '#7b4fc9'],
  ['both', `${reference} + Oodle`, '#d97706'],
  ['oodle', 'Oodle only', '#1f6feb'],
];
const rate = (get) => (s, prev) => {
  if (!prev || typeof get(s) !== 'number' || typeof get(prev) !== 'number' || s.t_s <= prev.t_s) return null;
  return (get(s) - get(prev)) / (s.t_s - prev.t_s) / 10;
};
const SIGNALS = [
  ['CPU, all threads (% of one core)', rate((s) => s.cpu_ms)],
  ['JavaScript thread CPU (% of one core)', rate((s) => s.threads?.js)],
  ['Main thread CPU (% of one core)', rate((s) => s.threads?.main)],
  ['Memory (MB)', (s) => (typeof s.mem_kb === 'number' ? s.mem_kb / 1024 : null)],
];
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const [W, H, LEFT, BOTTOM] = [720, 240, 44, 28];

function chart(title, value, rows) {
  const lines = SDKS.map(([id, name, color]) => {
    const own = rows.filter((r) => r.provider === id).sort((a, b) => a.t_s - b.t_s);
    const points = own.map((s, i) => [s.t_s, value(s, own[i - 1])]).filter(([, v]) => v !== null);
    return { name, color, points };
  }).filter((l) => l.points.length);
  if (!lines.length) return '';
  const end = Math.max(...lines.flatMap((l) => l.points.map(([t]) => t)));
  const max = Math.max(...lines.flatMap((l) => l.points.map(([, v]) => v)), 1) * 1.05;
  const x = (t) => LEFT + (t / end) * (W - LEFT - 8);
  const y = (v) => H - BOTTOM - (v / max) * (H - BOTTOM - 8);
  let svg = '';
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    svg += `<line x1="${LEFT}" x2="${W - 8}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e5e5"/><text x="${LEFT - 6}" y="${y(v) + 4}" text-anchor="end">${max < 10 ? v.toFixed(1) : Math.round(v)}</text>`;
    const t = (end * i) / 4;
    svg += `<text x="${x(t)}" y="${H - 8}" text-anchor="${i === 4 ? 'end' : 'middle'}">${Math.round(t / 6) / 10} min</text>`;
  }
  for (const l of lines) {
    svg += `<polyline fill="none" stroke="${l.color}" stroke-width="2" points="${l.points.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"><title>${escape(l.name)}</title></polyline>`;
  }
  const legend = lines.map((l) => `<span><i style="background:${l.color}"></i>${escape(l.name)}</span>`).join('');
  return `<figure><figcaption>${escape(title)}</figcaption><div>${legend}</div><svg viewBox="0 0 ${W} ${H}" width="100%">${svg}</svg></figure>`;
}

const platforms = [...new Set(samples.map((s) => s.platform))];
const body = platforms
  .map((p) => {
    const rows = samples.filter((s) => s.platform === p);
    return `<h2>${p === 'ios' ? 'iOS' : 'Android'}</h2>${SIGNALS.map(([title, value]) => chart(title, value, rows)).join('')}`;
  })
  .join('');
fs.writeFileSync(
  out,
  `<!doctype html><meta charset="utf-8"><title>Performance over time</title><style>
body{font:14px system-ui;max-width:760px;margin:24px auto;color:#1a1a1a}svg text{font-size:11px;fill:#555}
figure{margin:0 0 20px;break-inside:avoid}figcaption{font-weight:600}span{margin-right:14px}
i{display:inline-block;width:10px;height:10px;margin-right:5px}</style>
<h1>Performance over time</h1><p>One launch for each setup, so small differences between lines can be noise.</p>${body}`,
);
