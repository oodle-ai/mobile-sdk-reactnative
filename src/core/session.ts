import { uuid } from './ids';
import { storage } from './native';
import { safeTimeout } from './guard';

const SESSION_KEY = 'session';
/** A session ends after this much time with no activity. */
export const SESSION_TIMEOUT_MS = 15 * 60 * 1000;
/** A session never lasts longer than this. */
export const SESSION_MAX_DURATION_MS = 4 * 60 * 60 * 1000;

/** Why a session started. */
export type SessionStartReason =
  | 'app_launch'
  | 'background_launch'
  | 'inactivity_timeout'
  | 'max_duration'
  | 'explicit_stop';

export interface SessionData {
  id: string;
  createdAt: number;
  lastActivity: number;
  viewCount: number;
  errorCount: number;
  actionCount: number;
  sampled: boolean;
  replaySampled: boolean;
  replaySegmentSeq: number;
  /** An event of this session was marked as its first. */
  started: boolean;
  /** The session this one followed (`session.previous_id`), if any. */
  previousId?: string;
  startReason?: SessionStartReason;
}

let current: SessionData | null = null;
let loaded = false;
/** The current session is one of this process, not the saved one of the last launch. */
let startedHere = false;
/** stopSession() ended the current session. */
let stopped = false;
let inForeground: () => boolean = () => true;
let sessionRate = 100;
let replayRate = 100;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const renewListeners: Array<(s: SessionData, previous: SessionData | null) => void> = [];

export function setSampleRates(session: number, replay: number) {
  sessionRate = session;
  replayRate = replay;
}

/** Tells if the app is on screen when its first session starts. */
export function setForegroundProbe(fn: () => boolean) {
  inForeground = fn;
}

function startReason(now: number): SessionStartReason {
  if (!startedHere || !current) return inForeground() ? 'app_launch' : 'background_launch';
  if (stopped) return 'explicit_stop';
  return now - current.lastActivity > SESSION_TIMEOUT_MS ? 'inactivity_timeout' : 'max_duration';
}

function roll(rate: number): boolean {
  return Math.random() * 100 < rate;
}

/**
 * Writes the session on a native background thread, so the file write
 * does not block the JS thread. Only the way to the background writes it
 * synchronously (`flushSession`): there the app can be ended at once. A
 * write that has not run when the process ends loses only the last
 * changes: the next launch starts a session of its own, and the saved
 * session gives only `session_previous_id`.
 */
function write(sync = false) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!current) return;
  if (sync) storage.setJSON(SESSION_KEY, current);
  else storage.setJSONAsync(SESSION_KEY, current);
}

function scheduleWrite() {
  if (saveTimer) return;
  saveTimer = safeTimeout(() => {
    saveTimer = null;
    write();
  }, 1000);
}

/**
 * The session of the last launch, ended. Each launch starts a session of
 * its own at its first activity, as other mobile RUM SDKs do, and that session
 * links to this one (`session_previous_id`). Kept across launches, one
 * session held the crashes of several runs, and its crash-free rate did
 * not match other RUM SDKs on the same data. The crash that ended the last run
 * is still reported on its own session, from the saved context
 * (`reportPendingCrash`).
 */
function load(): SessionData | null {
  const raw = storage.getJSON<Partial<SessionData> | null>(SESSION_KEY, null);
  if (!raw || typeof raw.id !== 'string') return null;
  const now = Date.now();
  return {
    id: raw.id,
    createdAt: raw.createdAt ?? now,
    lastActivity: 0,
    viewCount: raw.viewCount ?? 0,
    errorCount: raw.errorCount ?? 0,
    actionCount: raw.actionCount ?? 0,
    sampled: raw.sampled ?? true,
    replaySampled: raw.replaySampled ?? false,
    replaySegmentSeq: raw.replaySegmentSeq ?? 0,
    started: raw.started ?? true,
  };
}

function expired(s: SessionData, now: number): boolean {
  return (
    now - s.lastActivity > SESSION_TIMEOUT_MS ||
    now - s.createdAt > SESSION_MAX_DURATION_MS
  );
}

export function onSessionRenew(
  fn: (s: SessionData, previous: SessionData | null) => void,
) {
  renewListeners.push(fn);
}

function renew(now: number): SessionData {
  const previous = current;
  const reason = startReason(now);
  startedHere = true;
  stopped = false;
  const sampled = roll(sessionRate);
  current = {
    id: uuid(),
    createdAt: now,
    lastActivity: now,
    viewCount: 0,
    errorCount: 0,
    actionCount: 0,
    sampled,
    replaySampled: sampled && roll(replayRate),
    replaySegmentSeq: 0,
    started: false,
    previousId: previous?.id,
    startReason: reason,
  };
  write();
  for (const fn of renewListeners) {
    try {
      fn(current, previous);
    } catch {
      // A listener must not stop the session from starting.
    }
  }
  return current;
}

/**
 * Returns the live session, starting a new one when there is none or
 * the last one ran out. `activity` marks user-visible work; background
 * work such as periodic view updates passes false so it cannot keep an
 * idle session alive.
 */
/**
 * The live session. Only user activity (`activity`: a tap, a new screen,
 * a return to the app) starts a new one when the last one ended.
 * Background work (view refreshes, replay, requests the app makes by
 * itself) gets the ended session and must drop its event
 * (`isSessionExpired`): an app left open on one screen would otherwise
 * start a new session every SESSION_TIMEOUT_MS, which other RUM SDKs do not.
 */
export function getSession(activity = true): SessionData {
  const now = Date.now();
  if (!loaded) {
    loaded = true;
    current = load();
  }
  if (!current || (activity && expired(current, now))) return renew(now);
  if (activity) {
    current.lastActivity = now;
    scheduleWrite();
  }
  return current;
}

export function getSessionId(): string {
  return isSessionExpired() ? '' : getSession(false).id;
}

/** The session as it is now, without starting or renewing one. */
export function peekSession(): SessionData | null {
  if (!loaded) {
    loaded = true;
    current = load();
  }
  return current;
}

/**
 * False only when the live session is known and not sampled. With no
 * session, or one that has ended, the next event rolls a new one, and the
 * renew listeners hear of it.
 */
export function isSessionSampled(): boolean {
  const s = peekSession();
  if (!s || isSessionExpired()) return true;
  return s.sampled;
}

/** True when the stored session would be replaced by the next event. */
export function isSessionExpired(now = Date.now()): boolean {
  const s = peekSession();
  return !s || expired(s, now);
}

/** Ends the session. The next event starts a new one. */
export function stopSession() {
  if (current) {
    current.lastActivity = 0;
    stopped = true;
    write();
  }
}

/**
 * Segment indices name the stored replay object, so they must never
 * repeat within a session. The counter is persisted with the session
 * and written at once, because a lost increment would let the next app
 * start overwrite a stored segment. The write is on the background
 * thread, as every session write: the counter is in memory for this
 * process, and a new process starts a new session at its first activity.
 */
export function nextReplaySegmentIndex(): number {
  const s = getSession(false);
  const index = s.replaySegmentSeq;
  s.replaySegmentSeq = index + 1;
  write();
  return index;
}

/**
 * True once per session, for the event that is sent first. Readers count
 * sessions from this flag, whatever kind of event comes first.
 */
export function claimSessionStart(sessionId: string): boolean {
  const s = peekSession();
  if (!s || s.id !== sessionId || s.started) return false;
  s.started = true;
  write();
  return true;
}

export function incrementSessionCount(eventType: string) {
  const s = getSession(false);
  if (eventType === 'view') s.viewCount++;
  else if (eventType === 'error') s.errorCount++;
  else if (eventType === 'action') s.actionCount++;
  else return;
  scheduleWrite();
}

/** Writes the session synchronously, on the way to the background. */
export function flushSession() {
  write(true);
}

/** Test hook. */
export function resetSessionState() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  current = null;
  loaded = false;
  startedHere = false;
  stopped = false;
  inForeground = () => true;
  renewListeners.length = 0;
}
