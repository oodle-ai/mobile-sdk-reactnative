#!/usr/bin/env node
// Checks what the mock collector received during scripts/ci/scenarios.sh.
//
// For each crash scenario: the SDK reports exactly one crash, on the
// session that the crash ended, from the right source. A crash reported
// twice (by the JS handler and by native code, or from disk after a send
// that got through) doubles the crash count, and a crash on the wrong
// session hides what the user did before it. The reference SDK, installed
// next to Oodle, must report the crash too. For js-fatal, it can report it
// in a retry (js-fatal-retry, js-fatal-retry-2): scenarios.sh runs one
// only when the runs before it lost the reference crash, and it tells the
// reference SDK's own write race from a crash chain that the Oodle SDK
// broke. With --lose-reference-crash 1 the collector dropped the reference
// uploads of the first run, so a retry must have run and must have the
// crash: that tests the path of the retries.
//
// For the launches scenario (Android): the kind of each app start and the
// time that it is measured from.
//
// For the offline scenario: each action made while offline arrives once,
// after the app was killed and started again.
//
// For the collector-garbage scenario: while the collector answered each
// upload with garbage, the app ran its walk to the end and still ran
// after it, and neither SDK reported a crash.
//
// Usage: check-scenarios.mjs --out <collector dir> --platform android|ios
//   [--scenarios "<names that scenarios.sh ran>"] [--lose-reference-crash 0|1]
//   [--reference-signal-crash 0|1]
import fs from 'node:fs';
import path from 'node:path';
import { check, checkCollectorFields, finish, opt, outDir, readNdjson } from './collector-lib.mjs';

const out = outDir();
const platform = opt('platform', 'android');

// Keep in sync with fixtures/fieldwork/src/scenario.ts.
const JS_FATAL_MESSAGE = 'Fixture JS fatal';
const OFFLINE_ACTIONS = 3;

const events = readNdjson(path.join(out, 'events.ndjson'));
const reference = readNdjson(path.join(out, 'reference.ndjson'));
const scenariosFile = path.join(out, 'scenarios.txt');
const ran = fs.existsSync(scenariosFile) ? fs.readFileSync(scenariosFile, 'utf8').split('\n').filter(Boolean) : [];

const GARBAGE = 'collector-garbage';
const LAUNCHES = 'launches';
const JS_FATAL_RETRY = 'js-fatal-retry';
// Keep in sync with fixtures/fieldwork/src/scenario.ts.
const isJsFatal = (name) => /^js-fatal(-retry(-\d+)?)?$/.test(name);
const referenceCrash = (name) => /"is_crash"\s*:\s*true/.test(referenceBodies(name));
const asked = opt('scenarios', 'js-fatal jvm-crash signal-crash launches offline collector-garbage').split(/\s+/);
const loseReferenceCrash = opt('lose-reference-crash', '0') === '1';
// 0: the reference SDK in the app cannot report a signal (scenarios.sh).
const referenceSignalCrash = opt('reference-signal-crash', '1') === '1';
// Android emulator images without root cannot run signal-crash.
const required = ['js-fatal', 'offline', GARBAGE, ...(platform === 'android' ? ['jvm-crash', LAUNCHES] : ['signal-crash'])].filter((n) =>
  asked.includes(n),
);
// signal-crash runs in one start order only with some reference SDKs (scenarios.sh).
const didRun = (name) => ran.includes(name) || (name === 'signal-crash' && ran.includes('signal-crash-reference-first'));
for (const name of required) check(didRun(name), `scenario ${name} ran`);

/** The session that a scenario ran in, from the action the app sent first. */
function scenarioSession(name) {
  const armed = events.filter((e) => e.event_type === 'action' && e.action_name === `scenario:${name}`);
  check(armed.length === 1, `scenario ${name}: the app sent scenario:${name} once (${armed.length})`);
  return armed[0]?.session_id;
}

/** The stack of a native crash, its other threads and, on iOS, the images that symbolicate it. */
function checkCrashDetail(name, crash) {
  const list = (field) => {
    try {
      return JSON.parse(crash?.[field] ?? '[]');
    } catch {
      return [];
    }
  };
  const threads = list('error_threads');
  const others = threads.filter((t) => !t.crashed && t.stack);
  check(String(crash?.exception_stacktrace ?? '').trim() !== '', `scenario ${name}: the crash has a stack`);
  check(threads.filter((t) => t.crashed).length === 1, `scenario ${name}: one thread of the crash is the crashed one`);
  check(others.length > 0, `scenario ${name}: the crash has the stacks of other threads (${others.length})`);
  if (platform === 'ios') {
    const images = list('error_binary_images').filter((i) => i.uuid && i.load_address);
    check(images.some((i) => i.is_system === false), `scenario ${name}: the crash has the binary image of the app (${images.length} images)`);
  }
}

/** Reference SDK uploads made during a scenario run and the start after it. */
const referenceBodies = (name) =>
  reference
    .filter((u) => u.scenario === name || u.scenario === `after-${name}`)
    .map((u) => u.body)
    .join('\n');

for (const name of ran.filter((n) => n !== 'offline' && n !== GARBAGE && n !== LAUNCHES)) {
  const session = scenarioSession(name);
  if (!session) continue;
  const crashes = events.filter((e) => e.event_type === 'error' && e.error_is_crash === 1 && e.session_id === session);
  check(crashes.length === 1, `scenario ${name}: one crash on the session it ended (${crashes.length})`);
  const crash = crashes[0];
  if (isJsFatal(name)) {
    check(crash?.error_source === 'source', `scenario ${name}: the crash comes from JS (${crash?.error_source})`);
    check(
      String(crash?.exception_message ?? '').includes(JS_FATAL_MESSAGE),
      `scenario ${name}: the crash has the JS error message`,
    );
    // The fixture's metro.config.js has the Metro plugin of the SDK.
    check(
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(crash?.error_debug_id ?? ''),
      `scenario ${name}: the crash has the Debug ID of its bundle (${crash?.error_debug_id})`,
    );
  } else {
    check(crash?.error_source === 'native', `scenario ${name}: the crash comes from native code (${crash?.error_source})`);
    checkCrashDetail(name, crash);
  }
  // A retry has no reference check of its own: it is part of the js-fatal check.
  if (isJsFatal(name) && name !== 'js-fatal') continue;
  if (name.startsWith('signal-crash') && !referenceSignalCrash) continue;
  if (name === 'js-fatal') {
    const runs = ran.filter(isJsFatal);
    const withCrash = runs.find(referenceCrash);
    const where = withCrash === name ? '' : ` (in ${withCrash ?? `none of ${runs.join(', ')}`})`;
    check(withCrash !== undefined, `scenario ${name}: the reference SDK also reported the crash${where}`);
  } else {
    check(referenceCrash(name), `scenario ${name}: the reference SDK also reported the crash`);
  }
}

if (loseReferenceCrash && ran.includes('js-fatal')) {
  // Without these two, a pass says nothing about the retries.
  check(!referenceCrash('js-fatal'), 'scenario js-fatal: the collector stored no reference SDK crash of the first run');
  check(ran.includes(JS_FATAL_RETRY), `scenario js-fatal: ${JS_FATAL_RETRY} ran after the first run lost the reference crash`);
  // Info only: the reference SDK can lose the crash in its own race too,
  // and then it sends no crash that the collector can drop.
  const dropped = readNdjson(path.join(out, 'reference-dropped.ndjson')).filter(
    (u) => u.scenario === 'js-fatal' || u.scenario === 'after-js-fatal',
  );
  const droppedCrash = dropped.some((u) => /"is_crash"\s*:\s*true/.test(u.body));
  console.log(
    `info scenario js-fatal: the collector dropped ${dropped.length} reference SDK uploads of the first run, ${droppedCrash ? 'with' : 'without'} the crash`,
  );
}

if (ran.includes(LAUNCHES)) {
  /** The app starts on the sessions of a scenario: one for each view that has one, oldest first. */
  const starts = (name) => {
    // A new activity in the same process mounts the app again. The app
    // then ends its session and starts one, and sends scenario:<name> again.
    const armed = events.filter((e) => e.event_type === 'action' && e.action_name === `scenario:${name}`);
    const sessions = new Set(armed.map((e) => e.session_id));
    check(sessions.size > 0, `scenario ${name}: the app sent scenario:${name}`);
    const byView = new Map();
    for (const e of events) {
      if (e.event_type === 'view' && sessions.has(e.session_id) && e.app_start_type) byView.set(e.view_id, e);
    }
    return [...byView.values()].sort((a, b) => String(a.view_start).localeCompare(String(b.view_start)));
  };
  const text = (list) => list.map((v) => `${v.app_start_type} ${v.app_start_ms} ms${v.app_start_has_saved_state ? ', saved state' : ''}`).join('; ') || 'none';
  const cold = starts('launch-cold');
  check(
    cold.length === 2 && cold[0].app_start_type === 'cold' && cold[1].app_start_type === 'warm',
    `scenario launch-cold: a cold start, then a warm one of a new activity (${text(cold)})`,
  );
  const restored = starts('launch-restored');
  check(
    restored.length === 1 && restored[0].app_start_type === 'cold' && restored[0].app_start_has_saved_state === 1,
    `scenario launch-restored: one cold start with the saved state (${text(restored)})`,
  );
  // The process started 15 s before the activity.
  const prestarted = starts('launch-prestarted');
  check(
    prestarted.length === 1 && prestarted[0].app_start_type === 'warm' && prestarted[0].app_start_ms < 15_000,
    `scenario launch-prestarted: one warm start, from the activity and not from the process (${text(prestarted)})`,
  );
}

if (ran.includes('offline')) {
  const session = scenarioSession('offline');
  for (let n = 1; n <= OFFLINE_ACTIONS; n++) {
    const sent = events.filter((e) => e.event_type === 'action' && e.action_name === `Offline action ${n}`);
    check(sent.length === 1, `scenario offline: "Offline action ${n}" arrived once (${sent.length})`);
    check(sent[0]?.session_id === session, `scenario offline: "Offline action ${n}" is on the offline session`);
  }
}

if (ran.includes(GARBAGE)) {
  const session = scenarioSession(GARBAGE);
  const done = events.filter((e) => e.event_type === 'action' && e.action_name === `soak:done:${GARBAGE}`);
  check(done.length === 1, `scenario ${GARBAGE}: the app ran its walk to the end (${done.length})`);
  const state = fs.readFileSync(path.join(out, `${GARBAGE}.txt`), 'utf8').trim();
  check(state === 'app-runs', `scenario ${GARBAGE}: the app still ran after the walk (${state})`);
  const crashes = events.filter((e) => e.error_is_crash === 1 && e.session_id === session);
  check(crashes.length === 0, `scenario ${GARBAGE}: no crash on its session (${crashes.length})`);
  check(!referenceCrash(GARBAGE), `scenario ${GARBAGE}: the reference SDK reported no crash`);
}

// The mock collector stores a body with the same batch id once, as the
// collector does. An event that arrives twice came in two bodies with
// different ids: the collector cannot drop the second, so it counts twice.
const uids = events.map((e) => e.log_record_uid);
const duplicates = uids.length - new Set(uids).size;
check(duplicates === 0, `no event arrived twice (${duplicates} duplicates)`);
// The crash and ANR events of the scenarios have fields of their own.
checkCollectorFields(out);

finish('scenario check');
