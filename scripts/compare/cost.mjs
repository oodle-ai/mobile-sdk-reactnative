#!/usr/bin/env node
// Reports what each SDK costs the app, from the soak runs of cost.sh:
// each provider (none, oodle, reference) walked the same steps in each
// round, on the same device. The report gives, per launch:
//   - CPU time (all threads, the main thread, the JS thread), memory,
//     start time and janky frames of the app process
//   - bytes on the wire and requests of the SDK: events, replay and
//     client spans apart
//   - how late the SDK delivered its events (p50, p95)
// Each value is the median over the rounds of the mean over the launches
// of a round, so one slow round does not move it. The difference from the
// launches with no SDK is found in each round (the same walks, one after
// the other), and the report gives its median and its range over the
// rounds, so a reader can see the noise.
//
// Oodle sends events and replay in one body. Its bytes on the wire are
// split between them in proportion to the size of each section.
//
// Usage: cost.mjs --out <collector dir> --platform android|ios
// Writes <out>/cost.json and <out>/cost.md (and the GitHub step summary).
import fs from 'node:fs';
import path from 'node:path';
import { opt, outDir, readNdjson } from '../ci/collector-lib.mjs';
import { groupBy, median, percentile, readLaunchTimes, readLaunches, readRequests, writeReport } from './lib.mjs';

const out = outDir();
const platform = opt('platform', 'android');
const times = readLaunchTimes(out);
// The responsiveness that the app measured (VITALS=on, soak.sh).
const vitals = new Map(readNdjson(path.join(out, 'vitals.ndjson')).map((v) => [v.name, v]));
const launches = readLaunches(out).map((l) => ({ ...l, ...times.get(l.name), vitals: vitals.get(l.name) }));
const requests = readRequests(out);

const mean = (values) => {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

/** The upload bytes of one request: { events, replay, spans } on the wire. */
function wireBytes(r) {
  if (r.kind === 'traces') return { events: 0, replay: 0, spans: r.raw_bytes };
  if (r.sdk === 'second') return { events: r.raw_bytes, replay: 0, spans: 0 };
  if (r.sdk === 'reference') return r.kind === 'replay' ? { events: 0, replay: r.raw_bytes, spans: 0 } : { events: r.raw_bytes, replay: 0, spans: 0 };
  const s = r.sections ?? {};
  const total = Object.values(s).reduce((a, b) => a + b, 0) || 1;
  const replay = Math.round((r.raw_bytes * (s.replay ?? 0)) / total);
  return { events: r.raw_bytes - replay, replay, spans: 0 };
}

/** The measures of one launch, from outside the app. */
const DEVICE = {
  cpu_ms: (l) => l.cpu_ms,
  main_ms: (l) => l.threads?.main,
  js_thread_ms: (l) => l.threads?.js,
  mem_kb: (l) => l.mem_kb,
  // From the app's read of the scenario to its ready call: the start of
  // the SDKs and the first view. The time before the read (the system
  // starts the app, the JS loads) does not depend on the SDKs, and on the
  // iOS simulator it changes by some 100 ms from one launch to the next.
  js_to_ready_ms: (l) => (typeof l.ready_ms === 'number' && typeof l.js_ms === 'number' ? l.ready_ms - l.js_ms : null),
  ready_ms: (l) => l.ready_ms,
  js_start_ms: (l) => l.js_ms,
  first_frame_ms: (l) => l.start_ms,
  janky: (l) => l.frames?.janky,
  js_fps: (l) => l.vitals?.js_fps,
  js_slow_frames: (l) => l.vitals?.js_slow_frames,
  js_frozen_frames: (l) => l.vitals?.js_frozen_frames,
  navigation_ms: (l) => median(l.vitals?.navigation_ms ?? []),
  request_ms: (l) => median(l.vitals?.request_ms ?? []),
  tap_ms: (l) => median(l.vitals?.tap_ms ?? []),
};
const NETWORK = ['requests', 'events_kb', 'replay_kb', 'span_requests', 'spans_kb'];

/**
 * The start times take the median of the launches of a round, not the
 * mean. On Android the first start after soak.sh clears the app data is
 * at times some 450 ms faster to ready than the others, with any SDK or
 * none. One such launch of five moved the mean of its round by about
 * 90 ms, and the provider that had it looked faster than no SDK. CPU,
 * memory and frames keep the mean: the launches of a round end in
 * different ways (background, return, kill), the same for each provider,
 * and the mean counts each way.
 */
const MEDIAN_OF_LAUNCHES = new Set(['js_to_ready_ms', 'ready_ms', 'js_start_ms', 'first_frame_ms']);
const numbers = (values) => values.filter((x) => typeof x === 'number' && Number.isFinite(x));

/** both, or both with an Oodle feature off (both-no-press: soak.sh). */
const isBoth = (provider) => provider === 'both' || provider.startsWith('both-no-');

/** The values of each round of one provider and replay setting. */
function roundsOf(provider, replay, group) {
  const rounds = new Map();
  for (const [round, ls] of groupBy(group, (l) => l.round)) {
    // The uploads of this round: during its launches and its last start.
    const prefix = `${provider}-${replay}-r${round}`;
    const mine = requests.filter(
      // The second crash reporter runs in the launches of the reference SDK.
      (r) =>
        (isBoth(provider) || r.sdk === provider || (provider === 'reference' && r.sdk === 'second')) &&
        (r.scenario?.startsWith(`soak-${prefix}-`) || r.scenario === `flush-${prefix}`),
    );
    const n = ls.length;
    const spans = mine.filter((r) => r.kind === 'traces');
    const bytes = mine.map(wireBytes);
    const kb = (part) => bytes.reduce((a, b) => a + b[part], 0) / 1024 / n;
    const values = Object.fromEntries(
      Object.entries(DEVICE).map(([k, get]) => [k, MEDIAN_OF_LAUNCHES.has(k) ? median(numbers(ls.map(get))) : mean(ls.map(get))]),
    );
    rounds.set(round, {
      ...values,
      requests: (mine.length - spans.length) / n,
      events_kb: kb('events'),
      replay_kb: kb('replay'),
      span_requests: spans.length / n,
      spans_kb: kb('spans'),
      lags: mine.flatMap((r) => r.lags_ms ?? []),
    });
  }
  return rounds;
}

// With LIVE=1 the SDKs send to their own servers: the collector sees no
// upload, so requests, bytes and lag are not measured.
const live = process.env.LIVE === '1';

const groups = new Map();
for (const [key, group] of groupBy(launches, (l) => `${l.provider}|${l.replay}`)) {
  const [provider, replay] = key.split('|');
  groups.set(key, { provider, replay, launches: group.length, rounds: roundsOf(provider, replay, group) });
}

const present = (values) => values.filter((x) => x !== null && x !== undefined);
const rows = [];
for (const g of groups.values()) {
  const base = groups.get(`none|${g.replay}`);
  const row = { provider: g.provider, replay: g.replay, rounds: g.rounds.size, launches: g.launches };
  for (const field of [...Object.keys(DEVICE), ...NETWORK]) {
    const perRound = present([...g.rounds.values()].map((r) => r[field]));
    row[field] = median(perRound);
    // The spread over the rounds. For the launches with no SDK it is the
    // noise of the device alone, to read the differences against.
    if (field in DEVICE && perRound.length) row[`${field}_range`] = { min: Math.min(...perRound), max: Math.max(...perRound) };
    if (field in DEVICE && base && g.provider !== 'none') {
      // The difference in each round that both ran.
      const deltas = present(
        [...g.rounds.entries()].map(([round, r]) => {
          const b = base.rounds.get(round)?.[field];
          return r[field] === null || b === null || b === undefined ? null : r[field] - b;
        }),
      );
      row[`${field}_delta`] = deltas.length ? { median: median(deltas), min: Math.min(...deltas), max: Math.max(...deltas) } : null;
    }
  }
  const lags = [...g.rounds.values()].flatMap((r) => r.lags);
  // Launches without a measure (the app was not found, or a tool gave
  // nothing). The means leave them out, so the report names them.
  row.missing = Object.fromEntries(
    ['cpu_ms', 'mem_kb'].map((f) => [f, launches.filter((l) => l.provider === g.provider && l.replay === g.replay && typeof DEVICE[f](l) !== 'number').length]),
  );
  row.lag_p50_ms = percentile(lags, 50);
  row.lag_p95_ms = percentile(lags, 95);
  if (live) for (const field of NETWORK) row[field] = null;
  rows.push(row);
}

/**
 * When CI's frames reset (Android: dumpsys gfxinfo reset) ran, against the
 * start of the app: the scenario read (JS runs) and the ready call, all by
 * the host clock, in ms after the scenario was set. The reset makes the
 * app's process do work. If the launches where it ran during the start are
 * slower to ready, the reset is in the measure.
 */
function framesResetSummary() {
  const ls = launches.filter(
    (l) => Array.isArray(l.frames_reset_ms) && typeof l.set === 'number' && typeof l.js_ms === 'number' && typeof l.ready_ms === 'number',
  );
  if (!ls.length) return null;
  const at = ls.map((l) => ({ from: l.frames_reset_ms[0] - l.set, to: l.frames_reset_ms[1] - l.set, read: l.js_ms, ready: l.ready_ms }));
  const during = at.filter((x) => x.to > x.read && x.from < x.ready);
  const outside = at.filter((x) => !(x.to > x.read && x.from < x.ready));
  const toReady = (list) => median(list.map((x) => x.ready - x.read));
  return {
    launches: at.length,
    from_ms: median(at.map((x) => x.from)),
    to_ms: median(at.map((x) => x.to)),
    read_ms: median(at.map((x) => x.read)),
    ready_ms: median(at.map((x) => x.ready)),
    during_start: during.length,
    js_to_ready_ms_during: toReady(during),
    js_to_ready_ms_outside: toReady(outside),
  };
}
const framesReset = platform === 'android' ? framesResetSummary() : null;

// What Oodle adds to an app that already runs the reference SDK: the
// difference between `both` and `reference` in each round. A both-no-*
// row gives what Oodle adds with that feature off.
const added = [];
for (const g of groups.values()) {
  const ref = groups.get(`reference|${g.replay}`);
  if (!isBoth(g.provider) || !ref) continue;
  const row = { provider: g.provider, replay: g.replay };
  for (const field of [...Object.keys(DEVICE), ...NETWORK]) {
    const deltas = present(
      [...g.rounds.entries()].map(([round, r]) => {
        const b = ref.rounds.get(round)?.[field];
        return r[field] === null || b === null || b === undefined ? null : r[field] - b;
      }),
    );
    row[field] = deltas.length ? { median: median(deltas), min: Math.min(...deltas), max: Math.max(...deltas) } : null;
  }
  added.push(row);
}

const ORDER = ['none', 'oodle', 'reference', 'both'];
const rank = (p) => (ORDER.includes(p) ? ORDER.indexOf(p) : ORDER.length);
rows.sort((a, b) => a.replay.localeCompare(b.replay) || rank(a.provider) - rank(b.provider) || a.provider.localeCompare(b.provider));

const num = (v, digits = 0) => (v === null || v === undefined ? '–' : Number(v).toFixed(digits));
const signed = (v, digits) => `${v >= 0 ? '+' : ''}${num(v, digits)}`;
const seconds = (ms) => (ms === null ? '–' : num(ms / 1000, 1));
/** The value, and the median difference from no SDK with its range over the rounds. */
const withDelta = (row, field, digits = 0) => {
  const d = row[`${field}_delta`];
  if (row.provider === 'none') {
    const r = row[`${field}_range`];
    return r && r.min !== r.max ? `${num(row[field], digits)} (${num(r.min, digits)}…${num(r.max, digits)})` : num(row[field], digits);
  }
  if (!d) return num(row[field], digits);
  const range = d.min === d.max ? '' : `; ${signed(d.min, digits)}…${signed(d.max, digits)}`;
  return `${num(row[field], digits)} (${signed(d.median, digits)}${range})`;
};
const sdkName = (r) => (r.provider === 'none' ? 'none (baseline)' : r.provider);
const settings = [...new Set(launches.map((l) => l.settings ?? 'ci'))].join(', ');
// launches.ndjson is in the order of the runs, so it gives the order of
// the SDKs in each round (cost.sh turns it each round).
const roundOrder = [...groupBy(launches, (l) => l.round).entries()]
  .map(([round, ls]) => `${round}: ${[...new Set(ls.map((l) => l.provider))].join(', ')}`)
  .join('; ');

const lines = [
  `## RUM cost: Oodle and the reference SDK (${platform})`,
  '',
  `Per launch: the median over rounds of the mean over the launches of a round (for the start times, of the median: one slow or fast start does not move it). In brackets: the difference from the launches with no SDK (the median over rounds; then the lowest…highest round). For no SDK, in brackets: its lowest…highest round, the noise of the device. SDK settings: ${settings || '–'}. Order of the SDKs in each round: ${roundOrder || '–'}.`,
  '',
  '| Replay | SDK | Launches | CPU ms | Main thread ms | JS thread ms | Memory KB | JS to ready ms | First frame ms | Janky frames |',
  '|---|---|---|---|---|---|---|---|---|---|',
];
for (const r of rows) {
  lines.push(
    `| ${r.replay} | ${sdkName(r)} | ${r.launches} | ${withDelta(r, 'cpu_ms')} | ${withDelta(r, 'main_ms')} | ${withDelta(r, 'js_thread_ms')} | ${withDelta(r, 'mem_kb')} | ${withDelta(r, 'js_to_ready_ms')} | ${withDelta(r, 'first_frame_ms')} | ${withDelta(r, 'janky', 1)} |`,
  );
}
if (vitals.size) {
  lines.push(
    '',
    '| Replay | SDK | JS frames per s | Slow JS frames | Frozen JS frames | Screen change ms | App request ms | Tap to frame ms |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const r of rows) {
    lines.push(
      `| ${r.replay} | ${sdkName(r)} | ${withDelta(r, 'js_fps', 1)} | ${withDelta(r, 'js_slow_frames', 1)} | ${withDelta(r, 'js_frozen_frames', 1)} | ${withDelta(r, 'navigation_ms')} | ${withDelta(r, 'request_ms')} | ${withDelta(r, 'tap_ms')} |`,
    );
  }
}
lines.push(
  '',
  '| Replay | SDK | Requests | Events KB | Replay KB | Span requests | Spans KB | Lag p50 / p95 s |',
  '|---|---|---|---|---|---|---|---|',
);
for (const r of rows.filter((x) => x.provider !== 'none')) {
  lines.push(
    `| ${r.replay} | ${sdkName(r)} | ${num(r.requests, 1)} | ${num(r.events_kb, 1)} | ${num(r.replay_kb, 1)} | ${num(r.span_requests, 1)} | ${num(r.spans_kb, 1)} | ${seconds(r.lag_p50_ms)} / ${seconds(r.lag_p95_ms)} |`,
  );
}
lines.push(
  '',
  '- **JS to ready ms**: from the app\'s read of its scenario (the JS runs) to its call after the SDKs and the first view started, by the clock of the mock collector. It includes one request to the collector and the first render, the same for each SDK. cost.json also has the time from the launch to each of the two (`js_start_ms`, `ready_ms`).',
  '- **First frame ms** (Android): the system\'s time to the first frame of the activity. That is before the JS runs, so it does not include the start of the SDKs.',
  '- **Requests** and **Events KB** leave out client spans, which have their own columns. The reference SDK sends no spans to the collector.',
  '- **Lag**: from the time of each event to its arrival at the collector. For a view update it is the time of the update; the reference SDK gives a view the time of its start, so the collector adds its time spent.',
);
// What Oodle adds next to the reference SDK, round by round. With rows of
// both-no-*, the difference between them and `both` is the cost of that
// feature.
if (added.length) {
  const delta = (d) => (d ? `${signed(d.median)} (${signed(d.min)}…${signed(d.max)})` : '–');
  lines.push(
    '',
    'What Oodle adds to the launches of the reference SDK: the difference from `reference` in each round, the median (lowest…highest round).',
    '',
    '| Replay | SDK | CPU ms | Main thread ms | JS thread ms | Memory KB |',
    '|---|---|---|---|---|---|',
  );
  for (const a of [...added].sort((x, y) => x.replay.localeCompare(y.replay) || rank(x.provider) - rank(y.provider) || x.provider.localeCompare(y.provider))) {
    lines.push(`| ${a.replay} | ${a.provider} | ${delta(a.cpu_ms)} | ${delta(a.main_ms)} | ${delta(a.js_thread_ms)} | ${delta(a.mem_kb)} |`);
  }
}
for (const r of rows) {
  const lost = Object.entries(r.missing ?? {}).filter(([, n]) => n > 0);
  if (lost.length) {
    lines.push(
      '',
      `**${sdkName(r)}, replay ${r.replay}: launches without a measure** (${lost.map(([f, n]) => `${f} ${n} of ${r.launches}`).join(', ')}). The means leave them out.`,
    );
  }
}
if (framesReset) {
  const f = framesReset;
  lines.push(
    '',
    `**CI's frames reset** (dumpsys gfxinfo reset) ran from ${num(f.from_ms)} to ${num(f.to_ms)} ms after the scenario was set (medians of ${f.launches} launches); the app read its scenario at ${num(f.read_ms)} ms and was ready at ${num(f.ready_ms)} ms. It ran during the start of the app in ${f.during_start} launches: JS to ready ${num(f.js_to_ready_ms_during)} ms there, ${num(f.js_to_ready_ms_outside)} ms in the others.`,
  );
}
// An SDK that sent no replay in launches with replay on did no replay
// work, so its numbers there are not comparable with the other SDK's.
for (const r of rows) {
  if (!live && r.provider !== 'none' && r.replay === 'on' && !r.replay_kb) {
    lines.push(
      '',
      `**${r.provider} sent no replay with replay on**, so its CPU, memory and bytes in that row leave out replay work: they are lower than in an app where its replay records.`,
    );
  }
}
lines.push(
  '',
  platform === 'ios'
    ? 'The simulator runs on the host CPU and GPU: compare the SDKs with each other, not with a phone. It gives no frames. The JS thread is the thread that React Native names com.facebook.react.JavaScript (thread-cpu.py).'
    : 'The CI emulator renders in software: janky frames and first frame are rough. Measure them on a real device before quoting them.',
);
if (live) lines.push('', '**Live servers**: both SDKs sent to their own servers, so requests, bytes and lag are not measured.');
if (!rows.length) lines.push('', 'No launches found.');
fs.writeFileSync(path.join(out, 'cost.json'), JSON.stringify({ platform, settings, rows, added, frames_reset: framesReset }, null, 2));
writeReport(out, 'cost.md', lines.join('\n') + '\n');
console.log(lines.join('\n'));
if (!rows.length) process.exit(1);
