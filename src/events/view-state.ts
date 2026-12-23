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

/**
 * The requests that start within NETWORK_START_MS of the start of a view:
 * the data that the screen loads first. As in the reference SDK, the
 * network of the view has settled when the last of them ends.
 */
export interface ViewRequests {
  startMs: number;
  count: number;
  open: number;
  lastEndMs: number;
  /** The app went to the background with one open: its time is not a load time. */
  cut: boolean;
}

export const NETWORK_START_MS = 100;

export function newViewRequests(startMs: number): ViewRequests {
  return { startMs, count: 0, open: 0, lastEndMs: 0, cut: false };
}

/** A request starts. Gives the requests that it is one of, for viewRequestEnded(). */
export function viewRequestStarted(now = Date.now()): ViewRequests | null {
  const r = current?.requests;
  if (!r || now - r.startMs > NETWORK_START_MS) return null;
  r.count++;
  r.open++;
  return r;
}

export function viewRequestEnded(r: ViewRequests | null, now = Date.now()) {
  if (!r) return;
  r.open--;
  r.lastEndMs = now;
}

/** The time until the first requests of a view ended, or undefined while it is not known. */
export function networkSettledMs(r: ViewRequests, now: number): number | undefined {
  if (r.cut || r.count === 0 || r.open > 0 || now - r.startMs <= NETWORK_START_MS) return undefined;
  return Math.max(0, r.lastEndMs - r.startMs);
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
}
