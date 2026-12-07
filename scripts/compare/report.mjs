#!/usr/bin/env node
// One chart for each signal, across loads, from the cost.json files that
// cost.mjs wrote for runs with different STEPS and STEP_MS.
//
// Usage: report.mjs --out report.html [--reference-name <name>]
//          <platform>:<load>=<cost.json> ...
// for example: ios:light=a/cost.json ios:heavy=b/cost.json
// Loads are shown in the order given. A bar is the median over the rounds;
// its line is the lowest to the highest round.
import fs from 'node:fs';

const args = process.argv.slice(2);
const take = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args.splice(i, 2)[1];
};
const out = take('out', 'report.html');
const reference = take('reference-name', 'Reference SDK');
const inputs = args.map((a) => {
  const m = /^([^:]+):([^=]+)=(.+)$/.exec(a);
  if (!m) throw new Error(`Not <platform>:<load>=<cost.json>: ${a}`);
  return { platform: m[1], load: m[2], rows: JSON.parse(fs.readFileSync(m[3], 'utf8')).rows };
});
if (!inputs.length) throw new Error('No cost.json given');

const SDKS = [
  ['none', 'No SDK', '#9aa0a6'],
  ['reference', reference, '#7b4fc9'],
  ['both', `${reference} + Oodle`, '#d97706'],
  ['oodle', 'Oodle only', '#1f6feb'],
];
const SIGNALS = [
  ['js_to_ready_ms', 'Start: JS to ready (ms)'],
  ['first_frame_ms', 'First frame (ms)'],
  ['navigation_ms', 'Screen change (ms)'],
  ['tap_ms', 'Tap to frame (ms)'],
  ['js_fps', 'JS frames per second (higher is better)'],
  ['js_slow_frames', 'Slow JS frames per launch'],
  ['js_frozen_frames', 'Frozen JS frames per launch'],
  ['janky', 'Janky UI frames'],
  ['cpu_ms', 'CPU per launch (ms)'],
  ['js_thread_ms', 'JS thread CPU (ms)'],
  ['main_ms', 'Main thread CPU (ms)'],
  ['mem_kb', 'Memory (KB)'],
  ['request_ms', 'App request time (ms)'],
  ['requests', 'SDK upload requests per launch'],
  ['events_kb', 'SDK event upload (KB)'],
  ['replay_kb', 'SDK replay upload (KB)'],
];
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const round = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);

// An app with no SDK uploads nothing, so its bar says nothing.
const UPLOADS = new Set(['requests', 'events_kb', 'replay_kb']);

function chart(title, field, groups) {
  const sdks = SDKS.filter(([id]) => !(id === 'none' && UPLOADS.has(field))).filter(([id]) => groups.some((g) => g.rows.some((r) => r.provider === id && typeof r[field] === 'number')));
  if (!sdks.length) return '';
  const values = groups.flatMap((g) => g.rows.filter((r) => sdks.some(([id]) => id === r.provider)).map((r) => r[field]));
  if (values.every((v) => !v)) return `<figure><figcaption>${escape(title)}</figcaption>0 in every setup at every load.</figure>`;
  const value = (g, id) => g.rows.find((r) => r.provider === id);
  const max = Math.max(...groups.flatMap((g) => g.rows.map((r) => r[`${field}_range`]?.max ?? r[field] ?? 0)), 1e-9);
  const [w, h, bar] = [Math.max(360, groups.length * (sdks.length * 46 + 30)), 220, 40];
  const y = (v) => h - 30 - (v / max) * (h - 60);
  let svg = '';
  groups.forEach((g, i) => {
    const x0 = i * (w / groups.length) + 15;
    sdks.forEach(([id, name, color], k) => {
      const row = value(g, id);
      if (typeof row?.[field] !== 'number') return;
      const x = x0 + k * (bar + 6);
      const range = row[`${field}_range`];
      svg += `<rect x="${x}" y="${y(row[field])}" width="${bar}" height="${h - 30 - y(row[field])}" fill="${color}"><title>${escape(name)}: ${round(row[field])}</title></rect>`;
      if (range) svg += `<line x1="${x + bar / 2}" x2="${x + bar / 2}" y1="${y(range.min)}" y2="${y(range.max)}" stroke="#222"/>`;
      svg += `<text x="${x + bar / 2}" y="${y(range?.max ?? row[field]) - 4}" text-anchor="middle">${round(row[field])}</text>`;
    });
    svg += `<text x="${x0}" y="${h - 10}">${escape(g.load)}</text>`;
  });
  const legend = sdks.map(([, name, color]) => `<span><i style="background:${color}"></i>${escape(name)}</span>`).join('');
  return `<figure><figcaption>${escape(title)}</figcaption><div>${legend}</div><svg viewBox="0 0 ${w} ${h}" width="${w}">${svg}</svg></figure>`;
}

let body = '';
for (const platform of new Set(inputs.map((i) => i.platform))) {
  for (const replay of new Set(inputs.flatMap((i) => i.rows.map((r) => r.replay)))) {
    const groups = inputs
      .filter((i) => i.platform === platform)
      .map((i) => ({ load: i.load, rows: i.rows.filter((r) => r.replay === replay) }))
      .filter((g) => g.rows.length);
    if (!groups.length) continue;
    body += `<h2>${escape(platform)}, replay ${escape(replay)}</h2>${SIGNALS.filter(([f]) => !(f === 'replay_kb' && replay === 'off')).map(([f, t]) => chart(t, f, groups)).join('')}`;
  }
}
fs.writeFileSync(
  out,
  `<!doctype html><meta charset="utf-8"><title>Mobile RUM SDK cost</title>
<style>body{font:14px system-ui;margin:24px}figure{margin:0 0 28px}figcaption{font-weight:600}span{margin-right:14px;font-size:12px}i{display:inline-block;width:10px;height:10px;margin-right:4px}svg{font-size:11px;max-width:100%;height:auto}</style>
<h1>Mobile RUM SDK cost by load</h1>
<p>Each bar is the median over rounds; its line is the lowest to the highest round. CI emulators and simulators, not phones.</p>
${body}\n`,
);
console.log(`wrote ${out}`);
