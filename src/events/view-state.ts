/** The screen on display. Kept apart from views.ts so the event context can read it without an import cycle. */
export interface ViewInfo {
  id: string;
  key: string;
  name: string;
  url: string;
  path: string;
  /** The requests that the view started with, for its network settled time. */
  requests?: ViewRequests;
}

/** A request that a view can wait for. */
export interface ViewRequest {
  startMs: number;
  /** When it ended, or 0 while it is open. */
  endMs: number;
}

/**
 * The requests that start within NETWORK_START_MS of the start of a view:
 * the data that the screen loads first. As in the reference SDK, the
 * network of the view has settled when the last of them ends.
 */
export interface ViewRequests {
  startMs: number;
  list: ViewRequest[];
  /** The app went to the background with one open: its time is not a load time. */
  cut: boolean;
}

export const NETWORK_START_MS = 100;
/**
 * React runs the effects of a screen before those of the navigation around
 * it. So a screen that loads its data in an effect starts the request
 * just before the app calls startView for it (0 to 1 ms in the comparison
 * runs; more for a screen with many effects).
 */
export const EARLY_REQUEST_MS = 50;

/** The last requests, for a view that starts just after them. */
let recent: ViewRequest[] = [];

export function newViewRequests(startMs: number): ViewRequests {
  const list = recent.filter((r) => Math.abs(startMs - r.startMs) <= EARLY_REQUEST_MS);
  // A request loads one view.
  recent = [];
  return { startMs, list, cut: false };
}

/** A request starts. Gives its record, for viewRequestEnded(). */
export function viewRequestStarted(now = Date.now()): ViewRequest {
  const request = { startMs: now, endMs: 0 };
  recent = recent.filter((r) => now - r.startMs <= EARLY_REQUEST_MS);
  recent.push(request);
  const view = current?.requests;
  if (view && now - view.startMs <= NETWORK_START_MS) view.list.push(request);
  return request;
}

export function viewRequestEnded(r: ViewRequest | null, now = Date.now()) {
  if (r) r.endMs = now;
}

/** The app goes to the background: the time of an open request is not a load time. */
export function cutViewRequests(r: ViewRequests) {
  if (r.list.some((q) => q.endMs === 0)) r.cut = true;
}

/** The time until the first requests of a view ended, or undefined while it is not known. */
export function networkSettledMs(r: ViewRequests, now: number): number | undefined {
  if (r.cut || r.list.length === 0 || now - r.startMs <= NETWORK_START_MS) return undefined;
  let last = 0;
  for (const q of r.list) {
    if (q.endMs === 0) return undefined;
    last = Math.max(last, q.endMs);
  }
  return Math.max(0, last - r.startMs);
}

/** A press this long before a new screen did not open it. */
const PRESS_TO_VIEW_MS = 3000;
let lastPressAt = 0;

/** The user pressed something. The next screen can be its result. */
export function notePress(at: number) {
  lastPressAt = at;
}

/** The time from the press that opened a view to its start. One press opens one view. */
export function takePressToView(viewStartMs: number): number | undefined {
  const at = lastPressAt;
  lastPressAt = 0;
  const ms = viewStartMs - at;
  return at > 0 && ms >= 0 && ms <= PRESS_TO_VIEW_MS ? ms : undefined;
}

let current: ViewInfo | null = null;
let previousName = '';

export function setCurrentViewInfo(next: ViewInfo | null) {
  if (current && next && current.id !== next.id) previousName = current.name;
  current = next;
}

export function getCurrentViewInfo(): ViewInfo | null {
  return current;
}

/** The screen shown before the current one (`app.screen.previous.name`). */
export function getPreviousScreenName(): string {
  return previousName;
}

export function resetViewInfo() {
  current = null;
  previousName = '';
  lastPressAt = 0;
  recent = [];
}
