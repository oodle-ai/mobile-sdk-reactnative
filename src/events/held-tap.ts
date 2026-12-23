/**
 * Keeps a tap open for a short time, as the reference SDK keeps its tap
 * action. An error in that time makes the tap an error tap: the press did
 * something that failed ("Confirm clock in" answered with an error 40 ms
 * later).
 *
 * OpenTelemetry has no frustration signals, so the names are Oodle's:
 * the frustration type is `error_tap`, in the `action_frustration_types`
 * field that the collector already reads.
 */

import { isoTime } from '../core/clock';
import { emit, setEventObserver, type EventData } from './emit';
import { closeScope, isSettled, linkEvent, scopeFields, SETTLE_MS, type ActionScope } from './action-scope';
import { guard, safeTimeout } from '../core/guard';
import { closeItem, keepItemOpen, persistQueueSoon } from '../core/transport';

/** How long a tap stays open. The reference SDK waits 100 ms for errors. */
export const ERROR_TAP_WINDOW_MS = 100;

/**
 * The times of the last errors. React Native runs a press handler before
 * the touch ends, so an error that the handler sends at once comes before
 * the tap is held.
 */
const RECENT_ERRORS_MAX = 16;
const RECENT_ERRORS_MS = 1000;
let recentErrors: number[] = [];

interface HeldTap {
  data: EventData;
  /** When the tap happened. The window starts here. */
  at: number;
  errors: number;
  timer: ReturnType<typeof setTimeout>;
  scope: ActionScope;
}

let held: HeldTap | null = null;

/**
 * A tap that is queued, and whose requests are still open. A flush leaves
 * it in the queue until it has settled, so it is sent once, with its
 * loading time. The outbox has it from the start.
 */
let settling: { event: EventData; scope: ActionScope; timer: ReturnType<typeof setTimeout> } | null = null;

function inWindow(at: number, t: number): boolean {
  return t >= at && t - at <= ERROR_TAP_WINDOW_MS;
}

/**
 * Holds a tap until the window ends. The tap keeps the time it happened.
 * It is sent before the screen changes, so it stays on the screen it was
 * made on (releaseTap from views.ts).
 *
 * The window starts at the tap, not when the tap is held: the press
 * handler can run some time after the touch ended. An error 105 ms after
 * the tap is not an error tap in the reference SDK. Errors that came
 * after the tap and before this call count.
 */
export function holdTap(data: EventData, at: number, scope: ActionScope) {
  releaseHeld(false);
  endSettling();
  held = {
    scope,
    data: { ...data, timestamp: isoTime(at) },
    at,
    errors: recentErrors.filter((t) => inWindow(at, t)).length,
    timer: safeTimeout(() => releaseHeld(true), Math.max(0, at + ERROR_TAP_WINDOW_MS - Date.now())),
  };
}

/** Sends the open tap now, and ends what counts as caused by it. */
export function releaseTap() {
  releaseHeld(false);
  endSettling();
  closeScope(Date.now());
}

/** Ends a tap that is queued and waits for its requests, for a flush by the app. */
export function endSettlingTap() {
  if (!settling) return;
  const { scope } = settling;
  endSettling();
  closeScope(Date.now(), scope);
}

/**
 * Queues the held tap, as an error tap when an error came in its window.
 * With `settle`, it stays open until its activity ends.
 */
function releaseHeld(settle: boolean) {
  const h = held;
  if (!h) return;
  held = null;
  clearTimeout(h.timer);
  if (h.errors > 0) {
    h.data.is_frustration = 1;
    h.data.action_frustration_types = 'error_tap';
  }
  const now = Date.now();
  Object.assign(h.data, scopeFields(h.scope, now));
  const event = emit(h.data);
  if (settle) {
    if (!event || isSettled(h.scope, now)) closeScope(now, h.scope);
    else {
      keepItemOpen(event);
      settling = { event, scope: h.scope, timer: safeTimeout(checkSettled, SETTLE_MS) };
    }
  }
  // The tap and the screen that it opens reach disk soon.
  persistQueueSoon();
}

function checkSettled() {
  if (!settling) return;
  if (isSettled(settling.scope, Date.now())) endSettlingTap();
  else settling.timer = safeTimeout(checkSettled, SETTLE_MS);
}

/** Gives the queued tap its last counts, and lets the next flush send it. */
function endSettling() {
  const s = settling;
  if (!s) return;
  settling = null;
  clearTimeout(s.timer);
  Object.assign(s.event, scopeFields(s.scope, Date.now()));
  closeItem(s.event);
}

/**
 * Called by emit() for each error and long task it sends, with the time it
 * started. It gets the id of the tap that caused it.
 */
function onEvent(data: EventData, at: number) {
  const type = data.event_type === 'error' ? 'error' : 'long_task';
  if (data.action_id === undefined) {
    const id = linkEvent(type, at);
    if (id) data.action_id = id;
  }
  if (type === 'error') onError(data);
}

/**
 * A crash sends the open tap first: the process ends soon, and the outbox
 * is written now.
 */
function onError(data: EventData) {
  const now = Date.now();
  recentErrors = recentErrors.filter((t) => now - t <= RECENT_ERRORS_MS);
  recentErrors.push(now);
  if (recentErrors.length > RECENT_ERRORS_MAX) recentErrors.shift();
  if (!held) {
    if (data.error_is_crash === 1) releaseTap();
    return;
  }
  // The timer can run late (a busy JS thread): an error after the window
  // does not count.
  if (now - held.at <= ERROR_TAP_WINDOW_MS) held.errors++;
  if (data.error_is_crash === 1) releaseTap();
}

// At module load, outside any call of the app: a failure must not stop the import.
guard(() => setEventObserver(onEvent));

/** Test hook. */
export function resetHeldTap() {
  if (held) clearTimeout(held.timer);
  held = null;
  if (settling) clearTimeout(settling.timer);
  settling = null;
  recentErrors = [];
}
