import { getConfig } from '../core/config';
import { uuid } from '../core/ids';
import { getDeviceInfo } from '../core/native';
import { incrTelemetry } from '../core/telemetry';
import { isOverPrivateArea } from '../replay/recorder';
import { attributesJSON, emit } from './emit';
import { fiberFromEvent, masksTapText, resolveTapTarget } from './tap-target';
import { dropPress, openPress, openTap, resetScopes } from './action-scope';
import { holdTap } from './held-tap';
import { isPressTrackingActive } from './press-tracking';
import { getCurrentViewInfo, notePress } from './view-state';

/** Taps on one target within this window count toward a rage tap. */
const RAGE_WINDOW_MS = 1000;
const RAGE_TAPS = 3;
/** A touch that moves farther than this is a scroll or a swipe, not a tap. */
const TAP_SLOP_DP = 12;
const MAX_TAP_MS = 1500;

export function addAction(name: string, attributes?: Record<string, unknown>) {
  if (!name) return;
  const data: Record<string, unknown> = {
    event_type: 'action',
    action_id: uuid(),
    action_name: name,
    action_type: 'custom',
    is_frustration: 0,
    // A custom action is a moment: it has no activity of its own.
    action_loading_time_ms: 0,
    action_resource_count: 0,
    action_error_count: 0,
    action_long_task_count: 0,
  };
  const attrs = attributesJSON(attributes);
  if (attrs) data.event_attributes = attrs;
  emit(data);
}

let recentTaps: Array<{ name: string; t: number }> = [];

function trackRage(name: string, at: number): boolean {
  recentTaps = recentTaps.filter((x) => at - x.t <= RAGE_WINDOW_MS);
  recentTaps.push({ name, t: at });
  const same = recentTaps.filter((x) => x.name === name).length;
  if (same >= RAGE_TAPS) {
    recentTaps = recentTaps.filter((x) => x.name !== name);
    return true;
  }
  return false;
}

export interface TouchPoint {
  x: number;
  y: number;
  t: number;
}

// --- Taps: a touch that pressed something ---

/**
 * A press handler and the end of the touch that ran it come within this
 * time of each other. React Native runs onPress as the touch ends; a
 * gesture library can run it a little before or after.
 */
const PRESS_MATCH_MS = 500;

interface EndedTouch {
  event: unknown;
  start: TouchPoint;
  end: TouchPoint;
}

/** The last touch that ended as a tap, and waits for its press. */
let waitingTouch: EndedTouch | null = null;
/**
 * Touches that ended as taps before the current touch started, and wait
 * for their press. While the JS thread is blocked, the touches of two
 * taps queue up, and React Native gives JS both touches before either
 * press handler runs. A press takes one of these touches only when its
 * handler is on the touched element or above it: a touch that pressed
 * nothing is not a tap.
 */
let earlierTouches: EndedTouch[] = [];
const MAX_EARLIER_TOUCHES = 4;
/** How far up from the touched element a press handler is looked for. */
const MAX_HANDLER_DEPTH = 64;
/** When a press handler ran during the current touch, before it ended. */
let pressedAt = -Infinity;
/** True from the start of a touch to its end. */
let touching = false;

function isTapGesture(start: TouchPoint, end: TouchPoint): boolean {
  return end.t - start.t <= MAX_TAP_MS && Math.hypot(end.x - start.x, end.y - start.y) <= TAP_SLOP_DP;
}

/** Called by OodleProvider when a touch starts. A press from before it is not its press. */
export function touchStarted() {
  if (waitingTouch) {
    earlierTouches.push(waitingTouch);
    if (earlierTouches.length > MAX_EARLIER_TOUCHES) earlierTouches.shift();
  }
  waitingTouch = null;
  pressedAt = -Infinity;
  touching = true;
  dropPress();
}

/** True when `handler` is a press prop of the touched element or of an element above it. */
function touchHasHandler(touch: EndedTouch, handler: unknown): boolean {
  let fiber = fiberFromEvent(touch.event);
  for (let depth = 0; fiber && depth < MAX_HANDLER_DEPTH; depth++, fiber = fiber.return ?? null) {
    const props = fiber.memoizedProps as Record<string, unknown> | null | undefined;
    if (props && (props.onPress === handler || props.onLongPress === handler || props.onValueChange === handler)) {
      return true;
    }
  }
  return false;
}

/**
 * Called by OodleProvider when one finger lifts. The touch is a tap when
 * it moved little and a press handler ran for it, as in the reference SDK.
 * Without press tracking (React could not be patched), every such touch
 * is a tap.
 */
export function touchEnded(startEvent: unknown, start: TouchPoint, end: TouchPoint) {
  waitingTouch = null;
  touching = false;
  if (!isTapGesture(start, end)) {
    dropPress();
    return;
  }
  if (!isPressTrackingActive() || pressedAt >= start.t) {
    // React Native runs onPress before the touch ends: the tap happened at
    // the press, and an error that its handler sent at once is in its window.
    const at = pressedAt >= start.t ? Math.min(pressedAt, end.t) : end.t;
    const fromPress = pressedAt >= start.t;
    pressedAt = -Infinity;
    recordTap(startEvent, start, end, at, fromPress);
    // Not a tap after all (no target): the press caused nothing.
    dropPress();
    return;
  }
  waitingTouch = { event: startEvent, start, end };
}

/**
 * Called when a press handler runs (press-tracking.ts), with the handler
 * that the element has as its prop.
 */
export function pressed(handler?: unknown) {
  const now = Date.now();
  notePress(now);
  earlierTouches = earlierTouches.filter((t) => now - t.end.t <= PRESS_MATCH_MS);
  // The oldest of the earlier touches first: queued presses run in the
  // order of their touches.
  const i = handler === undefined ? -1 : earlierTouches.findIndex((t) => touchHasHandler(t, handler));
  if (i >= 0) {
    const [touch] = earlierTouches.splice(i, 1);
    recordTap(touch.event, touch.start, touch.end);
    return;
  }
  const touch = waitingTouch;
  if (touch && now - touch.end.t <= PRESS_MATCH_MS) {
    // Nested controls each run a wrapped handler for one press: the first
    // takes the touch, and the rest find none.
    waitingTouch = null;
    recordTap(touch.event, touch.start, touch.end);
    return;
  }
  pressedAt = now;
  if (touching && getConfig()?.trackInteractions) openPress(now);
}

/**
 * Records a tap on what the touch hit, at `at` (the end of the touch by
 * default). `fromPress`: its handler ran before the touch ended. Exported
 * for tests.
 */
export function recordTap(startEvent: unknown, start: TouchPoint, end: TouchPoint, at = end.t, fromPress = false) {
  const config = getConfig();
  if (!config?.trackInteractions) return;
  if (!isTapGesture(start, end)) return;
  // Without press tracking, the touch is the press.
  if (!isPressTrackingActive()) notePress(at);
  let target;
  try {
    const fiber = fiberFromEvent(startEvent);
    if (!fiber) {
      incrTelemetry('tap_fiber_missing');
      return;
    }
    target = resolveTapTarget(fiber, {
      actionNameAttribute: config.actionNameAttribute,
      useAccessibilityLabel: config.useAccessibilityLabel,
      maskText: masksTapText(config.replay),
    });
  } catch {
    target = null;
  }
  if (!target) return;
  const d = getDeviceInfo();
  const base: Record<string, unknown> = {
    event_type: 'action',
    app_widget_name: target.name,
    app_widget_id: target.path,
    action_text: target.label,
    viewport_width: Math.round(d.screenWidth),
    viewport_height: Math.round(d.screenHeight),
  };
  // The replay touch privacy applies to the tap position too.
  const hidePosition =
    target.private || config.replay.touchPrivacy === 'hide' || isOverPrivateArea(end.x, end.y);
  if (!hidePosition) {
    base.app_screen_coordinate_x = Math.round(end.x);
    base.app_screen_coordinate_y = Math.round(end.y);
  }
  // Held for the error tap window, then sent with its own time.
  const scope = openTap(at, fromPress);
  holdTap({ ...base, action_id: scope.id, action_name: target.name, action_type: 'tap', is_frustration: 0 }, at, scope);
  const view = getCurrentViewInfo();
  if (trackRage(`${view?.id ?? ''}:${target.name}`, end.t)) {
    emit({
      ...base,
      action_id: uuid(),
      action_name: target.name,
      action_type: 'rage_tap',
      action_frustration_types: 'rage_click',
      is_frustration: 1,
    });
  }
}

// --- Operations: a named piece of work that succeeds or fails ---

const operations = new Map<string, number>();

function opKey(name: string, key?: string) {
  return `${name}\u0000${key ?? ''}`;
}

export function startOperation(name: string, key?: string) {
  if (!name) return;
  operations.set(opKey(name, key), Date.now());
}

function endOperation(
  name: string,
  key: string | undefined,
  status: 'succeeded' | 'failed',
  failureReason?: string,
  attributes?: Record<string, unknown>,
) {
  const k = opKey(name, key);
  const started = operations.get(k);
  operations.delete(k);
  const props: Record<string, unknown> = {
    ...(attributes ?? {}),
    operation_key: key ?? '',
    status,
  };
  if (started !== undefined) props.duration_ms = Date.now() - started;
  if (failureReason) props.failure_reason = failureReason;
  emit({
    event_type: 'custom',
    custom_event_name: name,
    custom_event_properties: JSON.stringify(props),
  });
}

export function succeedOperation(name: string, key?: string, attributes?: Record<string, unknown>) {
  endOperation(name, key, 'succeeded', undefined, attributes);
}

export function failOperation(
  name: string,
  key?: string,
  reason = 'error',
  attributes?: Record<string, unknown>,
) {
  endOperation(name, key, 'failed', reason, attributes);
}

export function trackEvent(name: string, properties?: Record<string, unknown>) {
  if (!name) return;
  emit({
    event_type: 'custom',
    custom_event_name: name,
    custom_event_properties: attributesJSON(properties),
  });
}

export function resetActions() {
  recentTaps = [];
  waitingTouch = null;
  earlierTouches = [];
  pressedAt = -Infinity;
  touching = false;
  resetScopes();
  operations.clear();
}
