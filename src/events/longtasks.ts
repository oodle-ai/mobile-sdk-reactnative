import { getConfig } from '../core/config';
import { isSessionSampled } from '../core/session';
import { emit } from './emit';
import { isoTime } from '../core/clock';
import { safeInterval } from '../core/guard';

/**
 * A timer that should fire every TICK_MS. It runs only in the foreground,
 * in a sampled session. When the JS thread is busy the timer fires late.
 * A timer is used rather than a frame callback so an idle app does not
 * wake the JS thread on every frame. It is one repeating timer: a new
 * timer for each tick costs more JS thread time, 20 times a second.
 *
 * The block ends when the late tick runs. It starts between the last tick
 * and one tick after it, and the timer cannot tell where. The time since
 * the last tick, less half a tick, is wrong by at most half a tick. (The
 * delay of the tick is less than the block by up to one full tick: the 400 ms
 * block of the comparison runs gave 350 to 409 ms.)
 */
export const TICK_MS = 50;

let timer: ReturnType<typeof setInterval> | null = null;
/** When the last tick ran: the JS thread was free then. */
let lastRun = 0;

function tick() {
  const now = Date.now();
  const blocked = now - lastRun - TICK_MS / 2;
  const threshold = getConfig()?.longTaskThresholdMs ?? 0;
  if (threshold > 0 && blocked >= threshold) {
    // A long task is not user activity.
    emit(
      {
        event_type: 'long_task',
        timestamp: isoTime(now - blocked),
        long_task_duration_ms: blocked,
        thread_name: 'javascript',
      },
      false,
      now - blocked,
    );
  }
  lastRun = now;
}

export function startLongTaskTracking() {
  if (timer || !(getConfig()?.longTaskThresholdMs ?? 0)) return;
  // The events of a session that is not sampled are not sent.
  if (!isSessionSampled()) return;
  lastRun = Date.now();
  timer = safeInterval(tick, TICK_MS);
}

export function stopLongTaskTracking() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Test hook. */
export function isLongTaskTracking(): boolean {
  return timer !== null;
}
