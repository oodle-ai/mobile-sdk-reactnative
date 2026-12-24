import { getConfig } from '../core/config';
import { saveLastContext, viewUrlFor } from '../core/context';
import { uuid } from '../core/ids';
import { getDeviceInfo, native, type AppLaunch, type NativeVitals } from '../core/native';
import { getSession, isSessionExpired, peekSession } from '../core/session';
import { attributesJSON, canRecord, emitViewUpdate, setViewCounter, type EventData } from './emit';
import { releaseTap } from './held-tap';
import { cutViewRequests, networkSettledMs, newViewRequests, setCurrentViewInfo, takePressToView, type ViewInfo } from './view-state';
import { isoTime } from '../core/clock';
import { guard, safeFrame, safeInterval, safeTimeout } from '../core/guard';

/** How often an open view is re-sent with its time spent so far. */
const VIEW_REFRESH_MS = 30_000;
/** A change in a view's counts is sent at most this often. */
const UPDATE_THROTTLE_MS = 3000;
/** A launch that takes longer than this is not one that the user waited for. */
const LAUNCH_WINDOW_MS = 60_000;
/** How long a return that is a launch waits for the app to start the view of its new screen. */
const REMOUNT_WAIT_MS = 5000;
/** A view lists at most this many slow frames. Its rate counts all of them. */
const MAX_SLOW_FRAMES = 100;

interface VitalsAcc {
  durationMs: number;
  refreshSum: number;
  refreshMin?: number;
  slow: number;
  frozen: number;
  memSum: number;
  memDuration: number;
  memMax: number;
  cpuSum: number;
  cpuDuration: number;
  jsSum: number;
  jsDuration: number;
  jsMin?: number;
  jsMax: number;
  slowMs: number;
  /** [start from the start of the view, duration], in ms. */
  slowFrames: Array<[number, number]>;
}

interface ActiveView extends ViewInfo {
  sessionId: string;
  /** The session of the view is sampled; its updates are sent. */
  sampled: boolean;
  startMs: number;
  loadingType: 'initial_load' | 'route_change';
  /** Update number; readers keep the highest per view. */
  seq: number;
  attributes?: Record<string, unknown>;
  loadingTimeMs?: number;
  appStartMs?: number;
  appStartType?: string;
  prewarmed?: boolean;
  savedState?: boolean;
  ttfdMs?: number;
  actionCount: number;
  errorCount: number;
  resourceCount: number;
  longTaskCount: number;
  frustrationCount: number;
  crashCount: number;
  /** The time from the press that opened this view. */
  pressToViewMs?: number;
  vitals: VitalsAcc;
  /** When the app went to the background, while it is away. The time of the view stops there. */
  pausedAtMs?: number;
  /** The time that the app was away from this view in earlier trips to the background. It is not time on the screen. */
  awayMs: number;
}

let active: ActiveView | null = null;
/**
 * The view the app left when it went to the background. It goes on when
 * the app returns (`resumeViews`), as one view. Its time stops while the
 * app is away.
 */
let paused: ActiveView | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let throttleTimer: ReturnType<typeof setTimeout> | null = null;
let firstViewSeen = false;
let fullyDisplayedReported = false;
/** The launch that waits for its first view. */
let launch: AppLaunch | null = null;
let remountTimer: ReturnType<typeof setTimeout> | null = null;
/** The start of the last launch that has its app start time, or 0. */
let launchStartMs = 0;
const startListeners: Array<(v: ViewInfo) => void> = [];

function emptyVitals(): VitalsAcc {
  return {
    durationMs: 0,
    refreshSum: 0,
    slow: 0,
    frozen: 0,
    memSum: 0,
    memDuration: 0,
    memMax: 0,
    cpuSum: 0,
    cpuDuration: 0,
    jsSum: 0,
    jsDuration: 0,
    jsMax: 0,
    slowMs: 0,
    slowFrames: [],
  };
}

export function onViewStart(fn: (v: ViewInfo) => void) {
  startListeners.push(fn);
}

function mergeVitals(acc: VitalsAcc, v: NativeVitals & { duration_ms?: number }, viewStartMs: number) {
  const d = typeof v.duration_ms === 'number' && v.duration_ms > 0 ? v.duration_ms : 0;
  if (d === 0) return;
  acc.durationMs += d;
  if (typeof v.refresh_rate_avg === 'number') acc.refreshSum += v.refresh_rate_avg * d;
  if (typeof v.refresh_rate_min === 'number' && v.refresh_rate_min > 0) {
    acc.refreshMin =
      acc.refreshMin === undefined ? v.refresh_rate_min : Math.min(acc.refreshMin, v.refresh_rate_min);
  }
  acc.slow += v.slow_frame_count ?? 0;
  acc.frozen += v.frozen_frame_count ?? 0;
  if (typeof v.memory_avg_bytes === 'number' && v.memory_avg_bytes > 0) {
    acc.memSum += v.memory_avg_bytes * d;
    acc.memDuration += d;
  }
  acc.memMax = Math.max(acc.memMax, v.memory_max_bytes ?? 0);
  if (typeof v.cpu_ms_per_sec === 'number') {
    acc.cpuSum += v.cpu_ms_per_sec * d;
    acc.cpuDuration += d;
  }
  if (typeof v.js_refresh_rate_avg === 'number' && v.js_refresh_rate_avg > 0) {
    acc.jsSum += v.js_refresh_rate_avg * d;
    acc.jsDuration += d;
  }
  if (typeof v.js_refresh_rate_min === 'number' && v.js_refresh_rate_min > 0) {
    acc.jsMin = Math.min(acc.jsMin ?? Infinity, v.js_refresh_rate_min);
  }
  if (typeof v.js_refresh_rate_max === 'number') acc.jsMax = Math.max(acc.jsMax, v.js_refresh_rate_max);
  if (typeof v.slow_frame_ms === 'number') acc.slowMs += v.slow_frame_ms;
  if (Array.isArray(v.slow_frames)) {
    for (const f of v.slow_frames as unknown[]) {
      if (acc.slowFrames.length >= MAX_SLOW_FRAMES) break;
      if (!Array.isArray(f) || typeof f[0] !== 'number' || typeof f[1] !== 'number') continue;
      acc.slowFrames.push([Math.max(0, Math.round(f[0] - viewStartMs)), Math.round(f[1])]);
    }
  }
}

function collectVitals() {
  if (!active || !getConfig()?.vitals) return;
  mergeVitals(active.vitals, native.collectVitals(), active.startMs);
}

function vitalsFields(acc: VitalsAcc): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  if (acc.durationMs <= 0) return out;
  if (acc.refreshSum > 0) out.refresh_rate_avg = round(acc.refreshSum / acc.durationMs, 1);
  if (acc.refreshMin !== undefined) out.refresh_rate_min = round(acc.refreshMin, 1);
  out.slow_frame_count = acc.slow;
  out.frozen_frame_count = acc.frozen;
  if (acc.memDuration > 0) out.memory_avg_bytes = Math.round(acc.memSum / acc.memDuration);
  if (acc.memMax > 0) out.memory_max_bytes = acc.memMax;
  if (acc.cpuDuration > 0) out.cpu_ms_per_sec = round(acc.cpuSum / acc.cpuDuration, 1);
  if (acc.jsDuration > 0) out.js_refresh_rate_avg = round(acc.jsSum / acc.jsDuration, 1);
  if (acc.jsMin !== undefined) out.js_refresh_rate_min = round(acc.jsMin, 1);
  if (acc.jsMax > 0) out.js_refresh_rate_max = round(acc.jsMax, 1);
  if (acc.slowMs > 0) out.view_slow_frames_rate = round((acc.slowMs * 1000) / acc.durationMs, 1);
  if (acc.slowFrames.length > 0) out.view_slow_frames = JSON.stringify(acc.slowFrames);
  return out;
}

function round(n: number, digits: number): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

/**
 * Time on the screen since the view started. The time that the app was
 * in the background is not in it: the view goes on when the app returns
 * (`resumeViews`), but its time stops while the app is away, as the
 * reference SDK of the Flutter SDK counts it (it closes the view at the
 * background).
 */
function timeSpentMs(v: ActiveView, now: number): number {
  return Math.max(0, (v.pausedAtMs ?? now) - v.startMs - v.awayMs);
}

function send(v: ActiveView, final: boolean) {
  collectVitals();
  v.seq++;
  const now = Date.now();
  const d = getDeviceInfo();
  const config = getConfig();
  const data: Record<string, unknown> = {
    event_type: 'view',
    timestamp: isoTime(now),
    view_id: v.id,
    app_screen_name: v.name,
    view_loading_type: v.loadingType,
    view_update_seq: v.seq,
    view_is_active: final ? 0 : 1,
    view_start: isoTime(v.startMs),
    view_time_spent_ms: timeSpentMs(v, now),
    view_action_count: v.actionCount,
    view_error_count: v.errorCount,
    view_resource_count: v.resourceCount,
    view_long_task_count: v.longTaskCount,
    view_frustration_count: v.frustrationCount,
    view_crash_count: v.crashCount,
    replay_sample_rate: config?.replay.sampleRate,
    trace_sample_rate: config?.traceSampleRate,
    screen_width: Math.round(d.screenWidth),
    screen_height: Math.round(d.screenHeight),
    ...vitalsFields(v.vitals),
  };
  if (v.loadingTimeMs !== undefined) data.view_loading_time_ms = v.loadingTimeMs;
  if (v.pressToViewMs !== undefined) data.view_interaction_to_next_view_ms = v.pressToViewMs;
  const settled = v.requests && networkSettledMs(v.requests, now);
  if (settled !== undefined) data.view_network_settled_ms = settled;
  if (v.appStartMs !== undefined) data.app_start_ms = v.appStartMs;
  if (v.appStartType !== undefined) data.app_start_type = v.appStartType;
  if (v.prewarmed) data.app_start_is_prewarmed = 1;
  if (v.savedState) data.app_start_has_saved_state = 1;
  if (v.ttfdMs !== undefined) data.app_ttfd_ms = v.ttfdMs;
  const attrs = attributesJSON(v.attributes);
  if (attrs) data.event_attributes = attrs;
  // Only the active view is sent, and a view's last update is sent before
  // the next view becomes current, so the event context is this view.
  emitViewUpdate(data, { sessionId: v.sessionId, sampled: v.sampled, closing: final });
}

/** Counts an event in the view it happened in, and sends the view soon. */
function countInView(data: EventData) {
  if (!active) return;
  switch (data.event_type) {
    case 'action':
      if (data.is_frustration === 1) active.frustrationCount++;
      // An error tap is a tap and a frustration. A rage tap is sent in
      // addition to the taps it counts, so it is a frustration only.
      if (data.is_frustration !== 1 || data.action_type !== 'rage_tap') active.actionCount++;
      break;
    case 'error':
      active.errorCount++;
      if (data.error_is_crash === 1) active.crashCount++;
      break;
    case 'resource':
      active.resourceCount++;
      break;
    case 'long_task':
      active.longTaskCount++;
      break;
    default:
      return;
  }
  if (throttleTimer) return;
  const view = active;
  throttleTimer = safeTimeout(() => {
    throttleTimer = null;
    if (active === view) send(view, false);
  }, UPDATE_THROTTLE_MS);
}

// At module load, outside any call of the app: a failure must not stop the import.
guard(() => setViewCounter(countInView));

function ensureRefreshTimer() {
  if (refreshTimer) return;
  refreshTimer = safeInterval(() => {
    if (active) send(active, false);
  }, VIEW_REFRESH_MS);
}

function stopRefreshTimer() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (throttleTimer) clearTimeout(throttleTimer);
  throttleTimer = null;
}

/**
 * iOS started the process before the user opened the app. The time from
 * the start of the process is not a launch that the user waited for, so
 * native code gives no processStartMs and the view has no app_start_ms.
 */
function markPrewarmed(view: ActiveView) {
  if (getDeviceInfo().prewarmed !== true) return;
  view.appStartType = 'warm';
  view.prewarmed = true;
}

/**
 * Reads the launch that the next view measures. Android native code gives
 * each launch, also one in a process that ran before. iOS native code gives
 * the one launch of the process, when the app is active. Where native code
 * does not know (it is older than this JS), the first view measures from
 * the start of the process.
 */
function readLaunch() {
  const next = native.takeLaunch();
  if (next) launch = next;
  if (next !== undefined || firstViewSeen) return;
  const startMs = getDeviceInfo().processStartMs;
  if (startMs) launch = { type: 'cold', startMs, savedState: false };
}

/** Gives the view the app start time of the launch that it is the first view of. */
function measureLaunch(view: ActiveView) {
  const l = launch;
  launch = null;
  // On iOS a launch can end a long time before the first view: a game can
  // open its React Native screens later. That time is not part of it.
  if (!l || (l.shownAtMs ?? Date.now()) - l.startMs > LAUNCH_WINDOW_MS) return;
  // The app can report the full display of this launch too.
  launchStartMs = 0;
  fullyDisplayedReported = false;
  const shown = (atMs: number) => {
    launchStartMs = l.startMs;
    view.appStartMs = atMs - l.startMs;
    view.appStartType = l.type;
    view.savedState = l.savedState;
    if (active === view) send(view, false);
  };
  // The frame after the first view's render is the first one the user sees.
  if (l.shownAtMs) shown(l.shownAtMs);
  else safeFrame(() => shown(Date.now()));
}

/**
 * iOS: the app became active, which ends its launch. A view that started
 * before that gets its app start time now.
 */
export function measureLaunchOfOpenView() {
  if (!active) return;
  readLaunch();
  measureLaunch(active);
}

/**
 * The app came back with a new activity: React makes the screen again. The
 * app is active before that, with an empty screen, so the view and its app
 * start time wait for the startView of the new screen. An app that does
 * not start a view then goes on with the screen that it left, from the
 * first frame.
 */
function waitForRemount(l: NonNullable<typeof launch>) {
  let frameAtMs = 0;
  safeFrame(() => {
    frameAtMs = Date.now();
  });
  stopRemountWait();
  remountTimer = safeTimeout(() => {
    remountTimer = null;
    if (active || !paused) return;
    if (launch === l) l.shownAtMs = frameAtMs || Date.now();
    const { key, name, attributes } = paused;
    startView(key, name, attributes);
  }, REMOUNT_WAIT_MS);
}

function stopRemountWait() {
  if (remountTimer) clearTimeout(remountTimer);
  remountTimer = null;
}

export function startView(
  key: string,
  name?: string,
  attributes?: Record<string, unknown>,
  startMs = Date.now(),
) {
  if (!canRecord()) return;
  if (active?.key === key) return;
  const pressToViewMs = takePressToView(startMs);
  if (active) {
    stopView(active.key);
  }
  // A tap that is still open belongs to the screen it was made on.
  releaseTap();
  // A new screen ends the view the app left in the background.
  if (paused) {
    const left = paused;
    paused = null;
    send(left, true);
  }
  const viewName = name || key;
  const { url, path } = viewUrlFor(viewName);
  // Start or renew the session first, so a renewal cannot restart the
  // view that is being created here.
  const session = getSession(true);
  if (getConfig()?.vitals) native.collectVitals(); // reset the interval
  const view: ActiveView = {
    id: uuid(),
    sessionId: session.id,
    sampled: session.sampled,
    key,
    name: viewName,
    url,
    path,
    startMs,
    loadingType: firstViewSeen ? 'route_change' : 'initial_load',
    seq: 0,
    attributes,
    actionCount: 0,
    errorCount: 0,
    resourceCount: 0,
    longTaskCount: 0,
    awayMs: 0,
    frustrationCount: 0,
    crashCount: 0,
    requests: newViewRequests(startMs),
    vitals: emptyVitals(),
  };
  // The first view of a launch follows no press in the app.
  if (firstViewSeen) view.pressToViewMs = pressToViewMs;
  active = view;
  setCurrentViewInfo(view);
  if (!firstViewSeen) markPrewarmed(view);
  send(view, false);
  saveLastContext();
  ensureRefreshTimer();
  stopRemountWait();
  readLaunch();
  firstViewSeen = true;
  measureLaunch(view);
  for (const fn of startListeners) {
    try {
      fn(view);
    } catch {
      // listeners are best effort
    }
  }
}

let beforeViewEnd: (() => void) | null = null;

/** Runs before a view ends: the events that wait in native code belong to it. */
export function setBeforeViewEnd(fn: (() => void) | null) {
  beforeViewEnd = fn;
}

export function stopView(key?: string) {
  releaseTap();
  if (active && (key === undefined || active.key === key) && beforeViewEnd) guard(beforeViewEnd);
  if (!active && paused && (key === undefined || paused.key === key)) {
    const left = paused;
    paused = null;
    send(left, true);
    return;
  }
  if (!active || (key !== undefined && active.key !== key)) return;
  const v = active;
  active = null;
  send(v, true);
  stopRefreshTimer();
}

export function getActiveView(): ViewInfo | null {
  return active;
}

/** Marks the current view as loaded. Sets `view_loading_time_ms`. */
export function reportViewLoaded(overwrite = false) {
  if (!active) return;
  if (active.loadingTimeMs !== undefined && !overwrite) return;
  active.loadingTimeMs = Date.now() - active.startMs;
  send(active, false);
}

/** Time to full display: the app start until its first screen has its data. */
export function reportAppFullyDisplayed() {
  if (fullyDisplayedReported) return;
  if (!launchStartMs) return;
  fullyDisplayedReported = true;
  const ms = Date.now() - launchStartMs;
  if (active) {
    active.ttfdMs = ms;
    send(active, false);
  }
}

/** Time since the current view started, or -1 when there is none. */
export function viewElapsedMs(): number {
  return active ? Date.now() - active.startMs : -1;
}

export function addViewAttributes(attrs: Record<string, unknown>) {
  if (!active) return;
  active.attributes = { ...(active.attributes ?? {}), ...attrs };
}

/**
 * Holds the view while the app is in the background. Its time so far is
 * sent now: the OS can end a background app.
 * The update keeps the view open (view_is_active 1). A view's last update
 * closes it, and readers take a view's vitals from its closing update, so
 * a view closed here and again later would count twice.
 */
export function pauseViews() {
  stopRemountWait();
  if (!active) return;
  const v = active;
  send(v, false);
  v.pausedAtMs = Date.now();
  if (v.requests) cutViewRequests(v.requests);
  paused = v;
  active = null;
  stopRefreshTimer();
}

/**
 * The app is back: the view it left goes on, with its id and start, as
 * the reference SDK does. Its time spent does not include the time away
 * (`timeSpentMs`). When the session ended while the app was away, a new view
 * starts, which starts the new session. A return that is a launch (Android
 * had ended the activity) makes the screen again, so it is a new view too:
 * the view that the app left can have the app start of an earlier launch.
 */
export function resumeViews() {
  readLaunch();
  if (active) {
    // The view started before the app came to the screen.
    measureLaunch(active);
    return;
  }
  if (!paused) return;
  // Only Android makes the screen again.
  if (launch && launch.shownAtMs === undefined) {
    waitForRemount(launch);
    return;
  }
  const v = paused;
  paused = null;
  if (isSessionExpired() || peekSession()?.id !== v.sessionId) {
    // The view the app left closes in its own session, which has ended.
    send(v, true);
    startView(v.key, v.name, v.attributes);
    return;
  }
  // A return to the app is activity, and the vitals and the time away are
  // not the view's.
  getSession(true);
  if (getConfig()?.vitals) native.collectVitals();
  if (v.pausedAtMs !== undefined) {
    v.awayMs += Math.max(0, Date.now() - v.pausedAtMs);
    v.pausedAtMs = undefined;
  }
  active = v;
  setCurrentViewInfo(v);
  send(v, false);
  ensureRefreshTimer();
  // iOS: the view started in the background, before the app was active.
  if (launch) measureLaunch(v);
}

/** Session ended: the open view belongs to the old session. */
export function restartViewForNewSession(sessionId: string) {
  if (!active || active.sessionId === sessionId) return;
  const old = active;
  active = null;
  stopRefreshTimer();
  // The old view closes in the old session, then the screen starts again
  // as a view of the new one.
  send(old, true);
  startView(old.key, old.name, old.attributes);
}

export function flushActiveView() {
  if (active) send(active, false);
}

/** Test hook. */
export function resetViews() {
  stopRefreshTimer();
  active = null;
  paused = null;
  firstViewSeen = false;
  fullyDisplayedReported = false;
  stopRemountWait();
  launch = null;
  launchStartMs = 0;
  beforeViewEnd = null;
  startListeners.length = 0;
  setCurrentViewInfo(null);
}
