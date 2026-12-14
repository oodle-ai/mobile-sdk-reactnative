import { getConfig } from '../core/config';
import { getConsent } from '../core/consent';
import { hasNative, native } from '../core/native';
import {
  type SessionData,
  getSession,
  isSessionExpired,
  nextReplaySegmentIndex,
  peekSession,
} from '../core/session';
import { incrTelemetry } from '../core/telemetry';
import { REPLAY_BATCH_KEY, enqueue } from '../core/transport';
import { estimateJsonBytes } from '../core/size';
import { logger } from '../core/logger';
import { getCurrentViewInfo } from '../events/view-state';
import {
  BODY_ID,
  EventType,
  IncrementalSource,
  MouseInteraction,
  WireframeRecorder,
  privateAreas,
  type RRWebEvent,
  type WireframeSnapshot,
} from './rrweb';
import { clockOffset } from '../core/clock';
import { guardPromise, safeInterval, safeTimeout } from '../core/guard';

/** Snapshot interval while nothing prompts one. Unchanged screens send nothing. */
const CAPTURE_INTERVAL_MS = 1000;
/** Captures after a touch or a screen change, to catch the result and its animation. */
const FOLLOW_UP_DELAYS_MS = [120, 600];
const DRAG_FOLLOW_UP_MS = 600;
/** A full snapshot at least this often, so a seek never replays a long chain. */
const FULL_SNAPSHOT_EVERY_MS = 5 * 60 * 1000;
const SEGMENT_MAX_EVENTS = 200;
const SEGMENT_MAX_BYTES = 60_000;
const SEGMENT_MAX_AGE_MS = 5000;
const TOUCH_MOVE_THROTTLE_MS = 50;
/**
 * A touch that moves further than this (dp) is a drag or a scroll. It
 * gets one follow-up capture, at DRAG_FOLLOW_UP_MS, not the two of a tap:
 * a list can still move after the finger lifts, and each capture during
 * that motion costs main thread time when frames matter most. The one
 * capture shows where a fling stopped, which the next tick of the loop can
 * be up to a second late for.
 */
const DRAG_SLOP_DP = 10;
const MAX_NODES = 2000;
const MAX_HIDDEN_AREAS = 200;
/**
 * A return to the app after less time away than this keeps the replay
 * state: the next capture sends only what changed. Android pauses the
 * app for some ms when another app starts an activity over it for a
 * moment (seen: 6 and 15 ms on a test device). A full snapshot each
 * time costs a walk of the whole screen at a busy moment.
 */
const SHORT_AWAY_MS = 1000;

let recorder: WireframeRecorder | null = null;
let wanted = false;
let recording = false;
let foreground = true;
let captureTimer: ReturnType<typeof setInterval> | null = null;
let followUps: Array<ReturnType<typeof setTimeout>> = [];
let capturing = false;
let pendingFull = true;
let lastFullAt = 0;
let segment: RRWebEvent[] = [];
let segmentBytes = 0;
let segmentTimer: ReturnType<typeof setTimeout> | null = null;
let segmentSessionId = '';
let flushedSessionId = '';
let lastTouchMove = 0;
let touchStart: { x: number; y: number } | null = null;
/** Hidden and masked areas of the last snapshot, as [x, y, w, h]. */
let hiddenAreas: Array<[number, number, number, number]> = [];
let dragging = false;
/**
 * The last walk stopped before it reached every view (a time budget or a
 * busy main thread). The views after the stop are not in the replay yet,
 * so the next capture must walk again, also when the screen did not draw
 * since: on Android an unchanged screen skips the walk.
 */
let lastTruncated = false;
/** When the app went to the background, or 0. */
let backgroundAt = 0;

function eligible(): boolean {
  const c = getConfig();
  if (!c || !c.replay.enabled || !wanted || !foreground) return false;
  if (getConsent() !== 'granted') return false;
  const s = peekSession();
  if (!s || !s.sampled || !s.replaySampled) return false;
  return hasNative();
}

/** The session id once part of its replay is queued, for `replay_id` on events. */
export function replayIdForEvents(): string {
  const s = peekSession();
  return s && flushedSessionId === s.id && recording ? s.id : '';
}

/**
 * `ended` is the session that just ended, when the segment belongs to it.
 * Its counter is used then, because the live counter now belongs to the
 * new session.
 */
function flushSegment(ended?: SessionData | null) {
  if (segmentTimer) {
    clearTimeout(segmentTimer);
    segmentTimer = null;
  }
  if (segment.length === 0) return;
  if (getConsent() === 'not-granted') {
    // Consent was withdrawn: what was recorded is dropped, not queued.
    segment = [];
    segmentBytes = 0;
    return;
  }
  const events = segment;
  const bytes = segmentBytes;
  const sessionId = segmentSessionId;
  segment = [];
  segmentBytes = 0;
  const index =
    ended && ended.id === sessionId ? ended.replaySegmentSeq++ : nextReplaySegmentIndex();
  enqueue(REPLAY_BATCH_KEY, { session_id: sessionId, segment_index: index, events }, bytes);
  flushedSessionId = sessionId;
}

function push(events: RRWebEvent[]) {
  if (events.length === 0) return;
  // An idle screen is still captured; the next activity starts a session
  // and a full snapshot (onReplaySessionRenew).
  if (isSessionExpired()) return;
  const sessionId = getSession(false).id;
  if (segment.length > 0 && segmentSessionId !== sessionId) flushSegment();
  segmentSessionId = sessionId;
  const offset = clockOffset();
  for (const e of events) {
    // Replay time must match event time, or the player puts taps and
    // errors at the wrong place.
    if (offset) e.timestamp += offset;
    segment.push(e);
    // Measured in full: the transport counts these bytes toward its batch
    // size, and a full snapshot with pictures can be far larger than a
    // segment.
    segmentBytes += estimateJsonBytes(e);
  }
  if (segment.length >= SEGMENT_MAX_EVENTS || segmentBytes >= SEGMENT_MAX_BYTES) {
    flushSegment();
  } else if (!segmentTimer) {
    segmentTimer = safeTimeout(() => flushSegment(), SEGMENT_MAX_AGE_MS);
  }
}

function href(): string {
  return getCurrentViewInfo()?.url || `app://${getConfig()?.service ?? 'app'}`;
}

async function capture() {
  if (!recording || !recorder || capturing) return;
  capturing = true;
  try {
    const full = pendingFull || Date.now() - lastFullAt > FULL_SNAPSHOT_EVERY_MS;
    // On an idle screen native code skips the walk, unless a full
    // snapshot is due, which needs the whole screen, or pictures wait to
    // be sent.
    const skipUnchanged = !full && !recorder.hasDeferredPictures && !lastTruncated;
    const raw = await native.captureWireframes({ maxNodes: MAX_NODES, skipUnchanged });
    if (!recording || !recorder) return;
    const snapshot = JSON.parse(raw) as WireframeSnapshot & { unchanged?: boolean };
    if (snapshot?.unchanged) return;
    if (!snapshot || !Array.isArray(snapshot.nodes) || !(snapshot.width > 0)) return;
    lastTruncated = snapshot.truncated === true;
    const areas = privateAreas(snapshot);
    // A cut walk did not reach every view: keep the areas known before,
    // up to a limit, as repeated cut walks would add the same areas again.
    hiddenAreas = snapshot.truncated ? areas.concat(hiddenAreas).slice(0, MAX_HIDDEN_AREAS) : areas;
    const now = Date.now();
    const result = recorder.apply(snapshot, now, href(), full);
    if (result.full) {
      pendingFull = false;
      lastFullAt = now;
    }
    push(result.events);
  } catch (e) {
    incrTelemetry('replay_capture_failures');
    logger.debug('wireframe capture failed', e);
  } finally {
    capturing = false;
  }
}

function scheduleFollowUps(delays: readonly number[] = FOLLOW_UP_DELAYS_MS) {
  if (!recording) return;
  for (const t of followUps) clearTimeout(t);
  followUps = delays.map((d) => safeTimeout(() => guardPromise(capture()), d));
}

function startLoop() {
  if (captureTimer) return;
  captureTimer = safeInterval(() => guardPromise(capture()), CAPTURE_INTERVAL_MS);
}

function stopLoop() {
  if (captureTimer) clearInterval(captureTimer);
  captureTimer = null;
  for (const t of followUps) clearTimeout(t);
  followUps = [];
}

/** Starts or stops recording to match the settings, consent and app state. */
export function syncRecording() {
  const should = eligible();
  if (should === recording) return;
  if (should) {
    const c = getConfig()!;
    if (!recorder) recorder = new WireframeRecorder({ textAndInputPrivacy: c.replay.textAndInputPrivacy });
    recording = true;
    pendingFull = pendingFull || !recorder.initialized;
    startLoop();
    guardPromise(capture());
  } else {
    recording = false;
    stopLoop();
    flushSegment();
    recorder?.reset();
    hiddenAreas = [];
  }
}

export function initReplay() {
  const c = getConfig();
  if (!c?.replay.enabled) return;
  wanted = c.replay.startRecordingImmediately;
  syncRecording();
}

export function startRecording() {
  wanted = true;
  syncRecording();
}

export function stopRecording() {
  wanted = false;
  syncRecording();
}

export function isRecording(): boolean {
  return recording;
}

/** A lost segment breaks the deltas after it; the next capture is a full snapshot. */
export function onSegmentDropped() {
  incrTelemetry('replay_rebases');
  pendingFull = true;
  recorder?.reset();
}

export function onViewChanged() {
  if (!recording) return;
  pendingFull = true;
  scheduleFollowUps();
}

export function onReplaySessionRenew(previous: SessionData | null) {
  flushSegment(previous);
  recorder?.reset();
  pendingFull = true;
  recording = false;
  stopLoop();
  syncRecording();
}

export function onReplayBackground() {
  foreground = false;
  backgroundAt = Date.now();
  recording = false;
  stopLoop();
  flushSegment();
}

/**
 * After a short time away the replay goes on from the screen it has: the
 * next capture sends a mutation. After a longer time a full snapshot
 * starts it again. A new session (onReplaySessionRenew) always gets one.
 */
export function onReplayForeground() {
  foreground = true;
  const away = backgroundAt > 0 ? Date.now() - backgroundAt : Infinity;
  backgroundAt = 0;
  if (!(away >= 0 && away < SHORT_AWAY_MS)) {
    recorder?.reset();
    pendingFull = true;
  }
  syncRecording();
}

// --- Touches, from OodleProvider ---

/**
 * True when x, y is over a hidden or masked view of the last capture.
 * The position of a touch there can show what was typed (a custom PIN
 * pad). Known only while replay records.
 */
export function isOverPrivateArea(x: number, y: number): boolean {
  for (const [ax, ay, aw, ah] of hiddenAreas) {
    if (x >= ax && x <= ax + aw && y >= ay && y <= ay + ah) return true;
  }
  return false;
}

function touchAllowed(x: number, y: number): boolean {
  if (!recording || getConfig()?.replay.touchPrivacy === 'hide') return false;
  return !isOverPrivateArea(x, y);
}

function trackDrag(x: number, y: number) {
  if (!touchStart || dragging) return;
  if (Math.abs(x - touchStart.x) > DRAG_SLOP_DP || Math.abs(y - touchStart.y) > DRAG_SLOP_DP) dragging = true;
}

export function recordTouchStart(x: number, y: number) {
  touchStart = { x, y };
  dragging = false;
  if (!touchAllowed(x, y)) return;
  push([
    {
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.MouseInteraction, type: MouseInteraction.TouchStart, id: BODY_ID, x, y },
      timestamp: Date.now(),
    },
  ]);
}

export function recordTouchMove(x: number, y: number) {
  trackDrag(x, y);
  if (!touchAllowed(x, y)) return;
  const now = Date.now();
  if (now - lastTouchMove < TOUCH_MOVE_THROTTLE_MS) return;
  lastTouchMove = now;
  push([
    {
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.TouchMove, positions: [{ x, y, id: BODY_ID, timeOffset: 0 }] },
      timestamp: now,
    },
  ]);
}

export function recordTouchEnd(x: number, y: number, tap: boolean) {
  trackDrag(x, y);
  const dragged = dragging;
  touchStart = null;
  dragging = false;
  if (recording) scheduleFollowUps(dragged ? [DRAG_FOLLOW_UP_MS] : FOLLOW_UP_DELAYS_MS);
  if (!touchAllowed(x, y)) return;
  const now = Date.now();
  const events: RRWebEvent[] = [
    {
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.MouseInteraction, type: MouseInteraction.TouchEnd, id: BODY_ID, x, y },
      timestamp: now,
    },
  ];
  if (tap) {
    events.push({
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.MouseInteraction, type: MouseInteraction.Click, id: BODY_ID, x, y },
      timestamp: now,
    });
  }
  push(events);
}

/** Sends the open segment now (app going to the background, fatal error). */
export function flushReplay() {
  flushSegment();
}

/** Test hook. */
export function resetReplay() {
  stopLoop();
  if (segmentTimer) clearTimeout(segmentTimer);
  segmentTimer = null;
  recorder = null;
  wanted = false;
  recording = false;
  foreground = true;
  capturing = false;
  pendingFull = true;
  lastFullAt = 0;
  segment = [];
  segmentBytes = 0;
  segmentSessionId = '';
  flushedSessionId = '';
  lastTouchMove = 0;
  touchStart = null;
  dragging = false;
  hiddenAreas = [];
  lastTruncated = false;
  backgroundAt = 0;
}
