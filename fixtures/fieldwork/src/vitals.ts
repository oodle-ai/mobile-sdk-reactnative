import { collectorUrl } from './config';

// React Native has it; the app's TypeScript settings do not declare it.
declare const performance: { now(): number };

let onTouch: (() => void) | undefined;

/** The app calls this when a touch on a tab ends. */
export const touched = () => onTouch?.();

/**
 * Measures how the app responds during a soak walk. The app measures it
 * with the same code for every SDK and for none, so the numbers compare.
 * It runs a frame callback on each frame, so its own CPU time is in every
 * launch that has it.
 */
export function startVitals() {
  const frames: number[] = [];
  const navigations: number[] = [];
  const requests: number[] = [];
  const taps: number[] = [];
  // From the end of the touch, which is before the press handler and the
  // work that an SDK does in it, to the frame after the next.
  onTouch = () => {
    const from = performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => taps.push(performance.now() - from)));
  };
  let last = performance.now();
  let running = true;
  const frame = () => {
    const now = performance.now();
    frames.push(now - last);
    last = now;
    if (running) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  return {
    /** Call after a screen change: the time until the frame after the next. */
    navigated() {
      const from = performance.now();
      requestAnimationFrame(() => requestAnimationFrame(() => navigations.push(performance.now() - from)));
    },
    requested(ms: number) {
      requests.push(ms);
    },
    report(name: string) {
      running = false;
      onTouch = undefined;
      const total = frames.reduce((a, b) => a + b, 0);
      const body = {
        name,
        js_fps: total ? (frames.length * 1000) / total : null,
        // A frame that took more than two frame times at 60 Hz, and one of 700 ms or more.
        js_slow_frames: frames.filter((d) => d > 33.4).length,
        js_frozen_frames: frames.filter((d) => d >= 700).length,
        navigation_ms: navigations,
        request_ms: requests,
        tap_ms: taps,
      };
      fetch(`${collectorUrl}/fixture/vitals`, { method: 'POST', body: JSON.stringify(body) }).catch(() => undefined);
    },
  };
}
