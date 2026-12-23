/**
 * What a tap caused: the requests, errors and long tasks from the press
 * until its activity settles. As in the reference SDK, each of them gets
 * the `action_id` of the tap, and the tap gets their counts and the time
 * until the last of them ended (`action_loading_time_ms`).
 *
 * React Native runs a press handler before the touch ends, so before the
 * tap is known. The scope opens at the press, and the tap that the touch
 * becomes takes its id.
 */
import { uuid } from '../core/ids';

/** A tap has settled when nothing happens for this long, and no request of it is open. */
export const SETTLE_MS = 100;
/** A tap is open for at most this long. */
export const MAX_SCOPE_MS = 5000;
/** A press whose touch has not ended after this time gives no tap (MAX_TAP_MS in actions.ts). */
const MAX_PENDING_MS = 1500;
/** The start of a long task is an estimate: it can come this much before its press. */
const LONG_TASK_SLACK_MS = 50;
/** Taps that ended, for events that native code reports later. */
const MAX_ENDED = 8;

export interface ActionScope {
  id: string;
  /** When the press happened. */
  at: number;
  /** A tap has this id. Until then the touch can still end as no tap. */
  isTap: boolean;
  /** When the scope closed, or 0 while it is open. */
  endedAt: number;
  /** When its last request, error or long task was; `at` when it had none. */
  lastActivity: number;
  openRequests: number;
  resources: number;
  errors: number;
  longTasks: number;
}

let current: ActionScope | null = null;
let ended: ActionScope[] = [];

function newScope(at: number, isTap: boolean): ActionScope {
  return {
    id: uuid(),
    at,
    isTap,
    endedAt: 0,
    lastActivity: at,
    openRequests: 0,
    resources: 0,
    errors: 0,
    longTasks: 0,
  };
}

/** The open scope, or null. A press that became no tap in time is dropped. */
function open(now: number): ActionScope | null {
  if (current && !current.isTap && now - current.at > MAX_PENDING_MS) current = null;
  return current;
}

/** A press handler runs during a touch. The end of the touch tells if it is a tap. */
export function openPress(at: number) {
  // Nested controls each run a handler for one press.
  if (open(at)?.isTap === false) return;
  closeScope(at);
  current = newScope(at, false);
}

/** Forgets a press whose touch was not a tap, or that a new touch follows. */
export function dropPress() {
  if (current && !current.isTap) current = null;
}

/** The scope of a tap: that of its press, or a new one. */
export function openTap(at: number, fromPress: boolean): ActionScope {
  const press = fromPress ? open(Date.now()) : null;
  if (press && !press.isTap) {
    press.isTap = true;
    return press;
  }
  closeScope(Date.now());
  current = newScope(at, true);
  return current;
}

/**
 * Ends a tap (the open one by default): what happens later is not caused by it. A
 * press whose touch has not ended stays open: its tap comes later.
 */
export function closeScope(now: number, s = current) {
  if (!s || !s.isTap || s.endedAt) return;
  if (s === current) current = null;
  s.endedAt = now;
  ended.push(s);
  if (ended.length > MAX_ENDED) ended.shift();
}

export function isSettled(s: ActionScope, now: number): boolean {
  if (now - s.at >= MAX_SCOPE_MS) return true;
  return s.openRequests === 0 && now - s.lastActivity >= SETTLE_MS;
}

/** The fields of a tap that its scope gives. */
export function scopeFields(s: ActionScope, now: number): Record<string, number> {
  // A tap that ends with a request open (a new screen) loaded until now.
  const until = s.openRequests > 0 ? now : s.lastActivity;
  return {
    action_loading_time_ms: Math.max(0, Math.min(until - s.at, MAX_SCOPE_MS)),
    action_resource_count: s.resources,
    action_error_count: s.errors,
    action_long_task_count: s.longTasks,
  };
}

/** A request starts. Gives the scope that caused it, for requestEnded() and its event. */
export function requestStarted(): ActionScope | null {
  const now = Date.now();
  const s = open(now);
  if (!s) return null;
  s.resources++;
  s.openRequests++;
  s.lastActivity = now;
  return s;
}

export function requestEnded(s: ActionScope | null) {
  if (!s) return;
  s.openRequests = Math.max(0, s.openRequests - 1);
  if (!s.endedAt) s.lastActivity = Date.now();
}

/** The id of a scope for its events. A press that became no tap has none. */
export function actionIdOf(s: ActionScope | null): string | undefined {
  return s?.isTap ? s.id : undefined;
}

/**
 * Counts an error or a long task, and gives the id of the tap that caused
 * it. `at` is when it started: native code reports a long task some
 * seconds later, when its tap has ended.
 */
export function linkEvent(type: 'error' | 'long_task', at: number): string | undefined {
  const now = Date.now();
  const s = open(now);
  if (type === 'long_task') at += LONG_TASK_SLACK_MS;
  if (s && at >= s.at) {
    if (type === 'error') s.errors++;
    else s.longTasks++;
    s.lastActivity = now;
    return s.id;
  }
  return ended.find((e) => at >= e.at && at <= e.endedAt)?.id;
}

/** Test hook. */
export function resetScopes() {
  current = null;
  ended = [];
}
