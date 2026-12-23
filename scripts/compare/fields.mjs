#!/usr/bin/env node
// Compares the fields of the RUM events of the reference SDK and of Oodle,
// as the mock collector stored them. parity.mjs compares the events (a
// session, a tap, a request, a crash); this report compares what each
// event holds. field-map.json gives each reference field the Oodle fields
// with the same data, or a gap (Oodle does not send it), or the reason
// that Oodle needs no such field.
//
// The report gives:
//   gaps          the gaps of field-map.json, with the reference fields of
//                 this run that show each one
//   less often    a mapped field that Oodle sends on less than half as many
//                 views or events as the reference SDK (a view counts once,
//                 with the values of all its updates)
//   crashes       for each kind of crash and hang: the reports with a
//                 stack, with other threads, with binary images
//   long tasks    the long tasks of the JS thread and of the main thread
//   values        the values of both SDKs for the fields that the map
//                 marks with `values`
//   not classified  a reference field that no entry of the map matches
//
// The report fails nothing: the gaps are known. With --strict, a field
// that is not classified fails it, so the map stays complete.
//
// Usage: fields.mjs --out <dir> [--strict]
// Reads each reference-events.ndjson and events.ndjson under <dir> (a run
// of run.sh or of crash-reporters.sh). Writes <dir>/fields.json and
// <dir>/fields.md (and the GitHub step summary).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flag, outDir, readNdjson } from '../ci/collector-lib.mjs';
import { writeReport } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** A share of the units at most this far below the reference share is not reported. */
const LESS_OFTEN_FACTOR = 0.5;
/** A reference field on fewer than this share of its units is not compared. */
const MIN_REFERENCE_SHARE = 0.2;
/** How many values the values table gives for each field. */
const TOP_VALUES = 6;

/** The files with this name under a directory. */
export function findFiles(dir, name) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(p, name));
    else if (entry.name === name) found.push(p);
  }
  return found.sort();
}

/**
 * The fields of an event as a map from path to value. An object gives the
 * paths under it; an array of objects gives `<path>[]` (the array) and the
 * paths of its items under `<path>[]`. Other arrays and values are leaves.
 */
export function flatten(value, prefix = '', into = new Map()) {
  if (Array.isArray(value)) {
    into.set(prefix, value);
    if (value.length && value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      // The paths of the items: a path has the value of the first item that has it.
      const items = new Map();
      for (const item of value) for (const [k, v] of flatten(item, `${prefix}`)) if (!items.has(k)) items.set(k, v);
      for (const [k, v] of items) into.set(k, v);
    }
  } else if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length && prefix) into.set(prefix, value);
    for (const k of keys) {
      const p = prefix ? `${prefix}.${k}` : k;
      flatten(value[k], Array.isArray(value[k]) && value[k].some((v) => v && typeof v === 'object') ? `${p}[]` : p, into);
    }
  } else if (prefix) {
    into.set(prefix, value);
  }
  return into;
}

/** True when a value holds no data: null, '', [], {}, and 0 or false when zero counts as missing. */
export function isEmpty(v, zeroIsMissing = false) {
  if (v === null || v === undefined || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return zeroIsMissing && (v === 0 || v === false);
}

const underOrAt = (p, root) => p === root || p.startsWith(`${root}.`) || p.startsWith(`${root}[`);

/** The entry of the map for a reference field: the longest match, or undefined. */
export function matchEntry(map, refPath, refType) {
  let best;
  for (const e of map.fields) {
    if (e.types && !e.types.includes(refType)) continue;
    if (!underOrAt(refPath, e.reference)) continue;
    if (!best || e.reference.length > best.reference.length) best = e;
  }
  return best;
}

/** The Oodle event type with the data of a reference event type, or undefined. */
const OODLE_TYPE = { view: 'view', view_update: 'view', action: 'action', error: 'error', resource: 'resource', long_task: 'long_task' };
/** The reference types are compared as Oodle's: a view_update is an update of its view. */
const refGroup = (type) => (type === 'view_update' ? 'view' : type);

/** A view counts once, with all its updates; another event counts by itself. */
function refUnit(e, i) {
  return e.type === 'view' || e.type === 'view_update' ? `v:${e.view?.id}` : `e:${i}`;
}
function oodleUnit(e, i) {
  return e.event_type === 'view' ? `v:${e.view_id}` : `e:${i}`;
}

/**
 * The kind of a crash or hang report, or undefined for another error. The
 * SDKs name an iOS crash in different ways (the reference SDK gives an ObjC
 * exception as its SIGABRT), so iOS has one kind of native crash. Android
 * keeps a crash in native code (NDK) apart from a JVM exception.
 */
const nativeKind = (platform, signal) =>
  platform === 'iOS' ? 'native crash' : signal ? 'native signal (NDK)' : 'JVM exception';

export function refCrashKind(e) {
  const err = e.error ?? {};
  if (err.category === 'ANR') return 'ANR';
  if (err.category === 'App Hang') return 'app hang';
  if (!err.is_crash) return undefined;
  // React Native ends the app with a native exception after a JS fatal.
  // Oodle reports the JS error and drops this copy on purpose.
  if (/RCTFatalException|JavascriptException/.test(`${err.type} ${err.message}`)) return 'JS crash, native copy';
  if (err.source_type === 'react-native') return 'JS crash';
  return nativeKind(e.os?.name, err.source_type === 'ndk' || /^SIG/.test(err.type ?? ''));
}

export function oodleCrashKind(e) {
  if (e.error_source === 'anr') return 'ANR';
  if (e.error_source === 'app_hang') return 'app hang';
  if (e.error_is_crash !== 1) return undefined;
  if (e.error_source === 'native') return nativeKind(e.os_name, /^SIG/.test(e.exception_type ?? ''));
  return 'JS crash';
}

const inc = (obj, key, n = 1) => (obj[key] = (obj[key] ?? 0) + n);
const nested = (obj, ...keys) => keys.reduce((o, k) => (o[k] ??= {}), obj);
const addTo = (obj, key, unit) => (obj[key] ??= new Set()).add(unit);
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};
const stackLines = (s) => (typeof s === 'string' && s.trim() ? s.trim().split('\n').length : 0);
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const shortValue = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
};

/**
 * The events of each directory under `dir` that has events of an SDK, with
 * `both` on each event: true when both SDKs ran in its launch. A launch of
 * one SDK alone (a cost run, a crash case without Oodle) has no events of
 * the other to compare, so the counts of crashes and long tasks leave it
 * out. A launch is found by its session's action `scenario:<name>` and its
 * provider in launches.ndjson; a directory without launches.ndjson counts
 * as one launch of the SDKs that have events in it.
 */
export function readRuns(dir) {
  const dirs = new Set(
    [...findFiles(dir, 'reference-events.ndjson'), ...findFiles(dir, 'events.ndjson')].map((f) => path.dirname(f)),
  );
  const reference = [];
  const oodle = [];
  for (const d of [...dirs].sort()) {
    const ref = readNdjson(path.join(d, 'reference-events.ndjson'));
    const ood = readNdjson(path.join(d, 'events.ndjson'));
    const provider = new Map(readNdjson(path.join(d, 'launches.ndjson')).map((l) => [l.name, l.provider]));
    const single = new Set();
    const mark = (session, name) => {
      if (typeof name !== 'string' || !name.startsWith('scenario:')) return;
      const p = provider.get(name.slice('scenario:'.length));
      if (p && p !== 'both') single.add(session);
    };
    for (const e of ref) if (e.type === 'action') mark(e.session?.id, e.action?.target?.name);
    for (const e of ood) if (e.event_type === 'action') mark(e.session_id, e.action_name);
    const both = ref.length > 0 && ood.length > 0;
    for (const e of ref) reference.push({ e, both: both && !single.has(e.session?.id) });
    for (const e of ood) oodle.push({ e, both: both && !single.has(e.session_id) });
  }
  return { reference, oodle };
}

/** The items of a list that Oodle sends as JSON in a string. */
function jsonList(text) {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Reads the events and builds the report data. */
export function analyze(dir, map) {
  const runs = readRuns(dir);
  const reference = runs.reference.map((r) => r.e);
  const oodle = runs.oodle.map((r) => r.e);

  // Per platform and type: the units, and the units that have each field with a value.
  const ref = {};
  const ood = {};
  // Reference paths that no entry matches: path -> { types, count, example }.
  const unclassified = new Map();
  // Gap -> path -> events with the field.
  const gapFields = {};
  // Platform | entry index -> value -> count, both SDKs.
  const refValues = {};
  const oodleValues = {};
  const crashes = {};
  const longTasks = {};
  // Oodle fields seen, to find the ones that the map does not name.
  const oodleFieldsSeen = new Map();

  reference.forEach((e, i) => {
    const platform = e.os?.name ?? 'unknown';
    const type = e.type ?? 'unknown';
    const group = refGroup(type);
    const unit = refUnit(e, i);
    const units = nested(ref, platform, group);
    addTo(units, '$units', unit);
    for (const [p, v] of flatten(e)) {
      const entry = matchEntry(map, p, type);
      if (!entry) {
        if (isEmpty(v)) continue;
        const u = unclassified.get(p) ?? { types: new Set(), count: 0, example: v };
        u.types.add(type);
        u.count++;
        unclassified.set(p, u);
        continue;
      }
      if (isEmpty(v, entry.zero_is_missing)) continue;
      addTo(units, p, unit);
      if (entry.gap) inc(nested(gapFields, entry.gap), p);
      if (entry.values && !Array.isArray(v) && typeof v !== 'object') {
        inc(nested(refValues, platform, map.fields.indexOf(entry)), String(v));
      } else if (entry.values && Array.isArray(v)) {
        inc(nested(refValues, platform, map.fields.indexOf(entry)), v.join(','));
      }
    }
    const kind = type === 'error' && runs.reference[i].both ? refCrashKind(e) : undefined;
    if (kind) {
      const c = nested(crashes, platform, kind, 'reference');
      inc(c, 'reports');
      const lines = stackLines(e.error?.stack);
      if (lines) inc(c, 'with_stack');
      (c.lines ??= []).push(lines);
      const threads = Array.isArray(e.error?.threads) ? e.error.threads.filter((t) => !t?.crashed).length : 0;
      if (threads) inc(c, 'with_threads');
      if (Array.isArray(e.error?.binary_images) && e.error.binary_images.length) inc(c, 'with_images');
    }
    if (type === 'long_task' && runs.reference[i].both) {
      const target = e.context?.['long_task.target'] ?? e.context?.long_task?.target;
      inc(nested(longTasks, platform, 'reference'), target === 'javascript' ? 'js' : 'main');
    }
  });

  oodle.forEach((e, i) => {
    const platform = e.os_name ?? 'unknown';
    const type = e.event_type ?? 'unknown';
    const unit = oodleUnit(e, i);
    const units = nested(ood, platform, type);
    addTo(units, '$units', unit);
    for (const [p, v] of flatten(e)) {
      const top = p.split('.')[0];
      oodleFieldsSeen.set(top, (oodleFieldsSeen.get(top) ?? 0) + 1);
      if (isEmpty(v)) continue;
      addTo(units, top, unit);
      if (v !== 0) addTo(units, `${top}\u0000nonzero`, unit);
    }
    map.fields.forEach((entry, idx) => {
      const field = entry.values && entry.oodle?.[0];
      if (!field || isEmpty(e[field])) return;
      // A field of every event (connectivity) has no type of its own.
      const wanted = entry.oodle_type ?? OODLE_TYPE[entry.types?.[0] ?? typeOfPath(entry.reference)];
      if (wanted && type !== wanted) return;
      inc(nested(oodleValues, platform, idx), String(e[field]));
    });
    const kind = type === 'error' && runs.oodle[i].both ? oodleCrashKind(e) : undefined;
    if (kind) {
      const c = nested(crashes, platform, kind, 'oodle');
      inc(c, 'reports');
      const lines = stackLines(e.exception_stacktrace);
      if (lines) inc(c, 'with_stack');
      (c.lines ??= []).push(lines);
      if (jsonList(e.error_threads).some((t) => !t?.crashed)) inc(c, 'with_threads');
      if (jsonList(e.error_binary_images).length) inc(c, 'with_images');
    }
    if (type === 'long_task' && runs.oodle[i].both) {
      inc(nested(longTasks, platform, 'oodle'), e.thread_name === 'main' ? 'main' : 'js');
    }
  });

  // Mapped fields that Oodle sends less often.
  const lessOften = [];
  for (const [platform, groups] of Object.entries(ref)) {
    for (const [group, fields] of Object.entries(groups)) {
      const total = fields.$units.size;
      for (const [p, set] of Object.entries(fields)) {
        if (p === '$units') continue;
        const entry = matchEntry(map, p, group);
        if (!entry?.oodle) continue;
        // A field under a mapped object (context.step) is compared at the entry.
        if (p !== entry.reference) continue;
        const oodleType = entry.oodle_type ?? OODLE_TYPE[group];
        if (!oodleType || entry.oodle_type) continue;
        const refShare = set.size / total;
        if (refShare < MIN_REFERENCE_SHARE) continue;
        const o = ood[platform]?.[oodleType];
        if (!o) continue;
        const oTotal = o.$units.size;
        const key = (f) => (entry.zero_is_missing ? `${f}\u0000nonzero` : f);
        const oHave = new Set(entry.oodle.flatMap((f) => [...(o[key(f)] ?? [])]));
        const oShare = oHave.size / oTotal;
        if (oShare < refShare * LESS_OFTEN_FACTOR) {
          lessOften.push({
            platform,
            type: group,
            reference: p,
            reference_share: `${set.size}/${total}`,
            oodle: entry.oodle.join(', '),
            oodle_share: `${oHave.size}/${oTotal}`,
            zero_is_missing: Boolean(entry.zero_is_missing),
          });
        }
      }
    }
  }

  // The fields of the map's gaps that this run shows.
  const gaps = Object.entries(map.gaps)
    .map(([id, g]) => ({
      id,
      priority: g.priority,
      what: g.what,
      fields: Object.entries(gapFields[id] ?? {})
        .sort((a, b) => b[1] - a[1])
        .map(([p, n]) => ({ path: p, events: n })),
    }))
    .sort((a, b) => a.priority.localeCompare(b.priority) || b.fields.length - a.fields.length);

  const values = [];
  for (const platform of Object.keys({ ...refValues, ...oodleValues }).sort()) {
    map.fields.forEach((entry, idx) => {
      if (!entry.values) return;
      const r = refValues[platform]?.[idx];
      const o = oodleValues[platform]?.[idx];
      if (!r && !o) return;
      values.push({
        platform,
        reference: entry.reference,
        reference_values: r ?? {},
        oodle: entry.oodle?.[0] ?? null,
        oodle_values: o ?? {},
      });
    });
  }

  const named = new Set([...map.fields.flatMap((e) => e.oodle ?? []), ...map.oodle_only.fields]);
  const oodleNotInMap = [...oodleFieldsSeen.keys()].filter((f) => !named.has(f)).sort();

  return {
    reference_events: reference.length,
    oodle_events: oodle.length,
    platforms: [...new Set([...Object.keys(ref), ...Object.keys(ood)])].sort(),
    gaps,
    less_often: lessOften,
    crashes: Object.fromEntries(
      Object.entries(crashes).map(([platform, kinds]) => [
        platform,
        Object.fromEntries(
          Object.entries(kinds).map(([kind, sdks]) => [
            kind,
            Object.fromEntries(
              Object.entries(sdks).map(([sdk, c]) => [
                sdk,
                {
                  reports: c.reports ?? 0,
                  with_stack: c.with_stack ?? 0,
                  median_stack_lines: median(c.lines ?? []),
                  with_threads: c.with_threads ?? 0,
                  with_images: c.with_images ?? 0,
                },
              ]),
            ),
          ]),
        ),
      ]),
    ),
    long_tasks: longTasks,
    values,
    unclassified: [...unclassified.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([p, u]) => ({ path: p, types: [...u.types].sort(), events: u.count, example: u.example })),
    oodle_not_in_map: oodleNotInMap,
  };
}

/** The event type that a reference path belongs to, from its first part (view.x -> view). */
function typeOfPath(p) {
  const first = p.split('.')[0].replace('[]', '');
  return OODLE_TYPE[first] ? first : undefined;
}

const topValues = (counts) =>
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_VALUES)
    .map(([v, n]) => `\`${cell(shortValue(v))}\` x${n}`)
    .join(', ') || '-';

export function markdown(r) {
  const lines = [];
  lines.push(
    `## Fields: Oodle and the reference SDK (${r.platforms.join(', ') || 'no events'}; ${r.reference_events} reference events, ${r.oodle_events} Oodle events)`,
    '',
    'What each event holds, by `scripts/compare/field-map.json`. The events themselves are compared by the parity report.',
    '',
  );

  const seen = r.gaps.filter((g) => g.fields.length);
  lines.push(`### Gaps: the reference SDK sends it, Oodle does not (${seen.length} of ${r.gaps.length} in this run)`, '');
  lines.push('| Priority | Gap | What | Reference fields in this run (events) |', '|---|---|---|---|');
  for (const g of r.gaps) {
    const fields = g.fields.length
      ? g.fields
          .slice(0, 6)
          .map((f) => `\`${f.path}\` ${f.events}`)
          .join(', ') + (g.fields.length > 6 ? `, ${g.fields.length - 6} more` : '')
      : 'not in this run';
    lines.push(`| ${g.priority} | ${g.id} | ${cell(g.what)} | ${fields} |`);
  }
  lines.push('');

  lines.push(
    '### Oodle sends it less often',
    '',
    `A mapped field that Oodle has on less than ${Math.round(LESS_OFTEN_FACTOR * 100)}% of the share of the reference SDK. A view counts once, with all its updates.`,
    '',
  );
  if (r.less_often.length) {
    lines.push('| Platform | Event | Reference field | Reference has it | Oodle field | Oodle has it |', '|---|---|---|---|---|---|');
    for (const l of r.less_often) {
      const zero = l.zero_is_missing ? ' (not 0)' : '';
      lines.push(
        `| ${l.platform} | ${l.type} | \`${l.reference}\`${zero} | ${l.reference_share} (${pct(...l.reference_share.split('/').map(Number))}) | \`${l.oodle}\`${zero} | ${l.oodle_share} (${pct(...l.oodle_share.split('/').map(Number))}) |`,
      );
    }
  } else {
    lines.push('None.');
  }
  lines.push('');

  lines.push(
    '### Crash and hang reports',
    '',
    'Launches with both SDKs only. The detail of each report: a stack, the stacks of the other threads, and the binary images that symbolicate a native stack.',
    '',
    '| Platform | Kind | SDK | Reports | With a stack | Median stack lines | With other threads | With binary images |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const [platform, kinds] of Object.entries(r.crashes).sort()) {
    for (const [kind, sdks] of Object.entries(kinds).sort()) {
      for (const sdk of ['oodle', 'reference']) {
        const c = sdks[sdk];
        if (!c) {
          lines.push(`| ${platform} | ${kind} | ${sdk} | 0 | | | | |`);
          continue;
        }
        const of = (n) => `${n} (${pct(n, c.reports)})`;
        lines.push(
          `| ${platform} | ${kind} | ${sdk} | ${c.reports} | ${of(c.with_stack)} | ${c.median_stack_lines ?? '-'} | ${of(c.with_threads)} | ${of(c.with_images)} |`,
        );
      }
    }
  }
  if (!Object.keys(r.crashes).length) lines.push('| | none in this run | | | | | | |');
  lines.push('');

  lines.push(
    '### Long tasks by thread',
    '',
    'Launches with both SDKs only.',
    '',
    '| Platform | SDK | JS thread | Main thread |',
    '|---|---|---|---|',
  );
  for (const [platform, sdks] of Object.entries(r.long_tasks).sort()) {
    for (const sdk of ['oodle', 'reference']) {
      const t = sdks[sdk] ?? {};
      lines.push(`| ${platform} | ${sdk} | ${t.js ?? 0} | ${t.main ?? 0} |`);
    }
  }
  lines.push('');

  if (r.values.length) {
    lines.push('### Values', '', '| Platform | Reference field | Reference values | Oodle field | Oodle values |', '|---|---|---|---|---|');
    for (const v of r.values) {
      lines.push(
        `| ${v.platform} | \`${v.reference}\` | ${topValues(v.reference_values)} | ${v.oodle ? `\`${v.oodle}\`` : 'none'} | ${topValues(v.oodle_values)} |`,
      );
    }
    lines.push('');
  }

  lines.push(`### Not classified (${r.unclassified.length})`, '');
  if (r.unclassified.length) {
    lines.push(
      'Reference fields that `field-map.json` does not name: a new field of the reference SDK, or a new kind of event in the fixture. Add an entry for each.',
      '',
      '| Reference field | Events | Types | Example |',
      '|---|---|---|---|',
    );
    for (const u of r.unclassified.slice(0, 50)) {
      lines.push(`| \`${u.path}\` | ${u.events} | ${u.types.join(', ')} | \`${cell(shortValue(u.example))}\` |`);
    }
    if (r.unclassified.length > 50) lines.push(`| ${r.unclassified.length - 50} more | | | |`);
  } else {
    lines.push('None: the map names each reference field of this run.');
  }
  lines.push('');
  if (r.oodle_not_in_map.length) {
    lines.push(
      `Oodle fields that \`field-map.json\` does not name (add them to an entry or to \`oodle_only\`): ${r.oodle_not_in_map.map((f) => `\`${f}\``).join(', ')}`,
      '',
    );
  }
  return lines.join('\n');
}

function main() {
  const out = outDir();
  const map = JSON.parse(fs.readFileSync(path.join(here, 'field-map.json'), 'utf8'));
  const report = analyze(out, map);
  fs.writeFileSync(path.join(out, 'fields.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeReport(out, 'fields.md', markdown(report));
  if (flag('strict') && report.unclassified.length) {
    console.error(`fields: ${report.unclassified.length} reference fields are not in field-map.json`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
