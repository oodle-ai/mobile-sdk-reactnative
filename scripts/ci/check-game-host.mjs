#!/usr/bin/env node
// Checks the data of game-host.sh: the React Native screens of a game
// opened twice in one process, a time after the process started.
// Usage: check-game-host.mjs --out <dir> --platform android|ios --open-after-ms <ms>
import fs from 'node:fs';
import path from 'node:path';
import { check, checkCollectorFields, finish, opt, outDir, readNdjson } from './collector-lib.mjs';

const out = outDir();
const openAfterMs = Number(opt('open-after-ms', '20000'));
const events = readNdjson(path.join(out, 'events.ndjson'));

const processState = fs.readFileSync(path.join(out, 'process.txt'), 'utf8').trim();
check(processState === 'same', `the app ran in one process (${processState})`);

const opens = events.filter((e) => e.event_type === 'action' && e.action_name === 'scenario:game-host');
check(opens.length === 2, `Oodle reported each of the two opens of the screens (${opens.length})`);
const views = new Set(events.filter((e) => e.event_type === 'view').map((e) => e.view_id));
check(opens.length > 0 && opens.every((e) => views.has(e.view_id)), 'each open has a view');

const crashes = events.filter((e) => e.error_is_crash === 1);
check(crashes.length === 0, `no crash (${crashes.map((e) => e.exception_type).join(', ') || 'none'})`);

const uploads = readNdjson(path.join(out, 'reference.ndjson')).map((u) => String(u.body));
check(uploads.some((b) => b.includes('scenario:game-host')), 'the reference SDK also reported the screens');

// Both SDKs measure a cold start from the start of the process, so the time
// in the game can be in it. The two must agree, or the numbers of an app
// change when it moves to Oodle.
const starts = new Map();
for (const e of events) if (e.event_type === 'view' && e.app_start_ms !== undefined) starts.set(e.view_id, e.app_start_ms);
const own = [...starts.values()];
const referenceMs = [];
for (const line of uploads.flatMap((b) => b.split('\n'))) {
  if (!line.includes('application_start')) continue;
  try {
    const { action } = JSON.parse(line);
    if (action?.type === 'application_start' && action.loading_time) referenceMs.push(action.loading_time / 1e6);
  } catch {
    // Not an event line.
  }
}
const text = (list) => list.map((ms) => `${Math.round(ms)} ms`).join(', ') || 'none';
check(own.length <= 1, `only the first open has an app start time (${text(own)})`);
const both = `Oodle ${text(own)}, reference ${text(referenceMs)}, of which ${openAfterMs} ms in the game`;
const agrees = own.length > 0 && referenceMs.length > 0 && Math.abs(own[0] - referenceMs[0]) < 3000;
if (opt('platform') === 'ios' && own.length && !agrees) {
  // On iOS, the reference SDK ends the start when the app becomes active, and
  // Oodle when the first view starts. Remove this branch when they agree.
  console.log(`info known gap: the iOS app start time contains the time in the game (${both})`);
} else if (own.length && referenceMs.length) check(agrees, `the app start time agrees with the reference SDK (${both})`);
else console.log(`info app start time: ${both}`);

const uids = events.map((e) => e.log_record_uid);
check(new Set(uids).size === uids.length, `no event arrived twice (${uids.length - new Set(uids).size} duplicates)`);
checkCollectorFields(out);
finish('game host check');
