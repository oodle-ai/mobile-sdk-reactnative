import { type Tab, wait } from './autopilot';
import { apiUrl, walk, type Walk } from './config';
import type { Scenario } from './scenario';
import { telemetry } from './telemetry';
import { startVitals } from './vitals';

const TABS: Tab[] = ['Home', 'Orders', 'Comms', 'More'];

/**
 * The time that each walk blocks the JS thread. It is two times the long
 * task threshold that the fixture gives both SDKs (200 ms), so a tracker
 * that samples the thread at an interval still measures more than the
 * threshold. scripts/compare/parity.mjs requires a long task of this block.
 */
const FORCED_BLOCK_MS = 400;

/** Keeps the JS thread busy for `ms`, as a slow render or a large parse does. */
function blockJsThread(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Busy on purpose: a timer or an await gives the thread back.
  }
}

/**
 * The share of each kind of step, as the upper bound of its range of
 * `next()`: a new tab, a custom action, a handled error, then an app
 * request with the rest. `actions` is near the share of each in the RUM
 * data of an app that reports its own events (a game): about two custom
 * actions and less than one request for each view, and an error in about
 * twenty views.
 */
const STEPS: Record<Walk, { tab: number; action: number; error: number }> = {
  mixed: { tab: 0.4, action: 0.7, error: 0.8 },
  actions: { tab: 0.25, action: 0.8, error: 0.815 },
};

/** A small seeded random number generator (mulberry32), so a seed always gives the same walk. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One launch of the soak scenario (scripts/compare/soak.sh): a random walk
 * through the app from `seed`, with the same steps for every SDK. Each
 * step is a new tab, a custom action, a handled error or an app request,
 * in the shares of the build's walk (STEPS).
 * The names of actions and errors hold the step number, so
 * scripts/compare/parity.mjs can match what each SDK reported.
 *
 * It sends "scenario:<name>" first and "soak:done:<name>" last, so the
 * checks can find the session of the launch and see that the walk ended.
 * After the steps, it sends "soak:long-task:<name>" and then blocks the JS
 * thread for FORCED_BLOCK_MS, so the checks know when a long task must
 * start. The walk runs the same with no SDK, so the cost runs measure each
 * SDK against the same work.
 */
export function runSoak(scenario: Scenario, go: (tab: Tab) => void): () => void {
  const { name, seed, steps, stepMs } = scenario;
  let stopped = false;
  const next = random(seed);
  const share = STEPS[walk];
  void (async () => {
    // Let the first view reach the collector first.
    await wait(3000);
    if (stopped) return;
    telemetry.action(`scenario:${name}`, { seed });
    let tab: Tab = 'Home';
    const vitals = scenario.vitals ? startVitals() : undefined;
    for (let n = 1; n <= steps && !stopped; n++) {
      await wait(stepMs / 2 + Math.floor(next() * stepMs));
      if (stopped) return;
      const r = next();
      if (r < share.tab) {
        const others = TABS.filter((t) => t !== tab);
        tab = others[Math.floor(next() * others.length)] ?? 'Home';
        go(tab);
        vitals?.navigated();
      } else if (r < share.action) {
        telemetry.action(`Soak action ${n}`, { step: n });
      } else if (r < share.error) {
        telemetry.error(new Error(`Soak error ${n}`), { step: n });
      } else {
        const sent = Date.now();
        await fetch(`${apiUrl}/soak/${n}?seed=${seed}`).catch(() => undefined);
        vitals?.requested(Date.now() - sent);
      }
    }
    // Before the forced block, which would hide the app's own slow frames.
    vitals?.report(name);
    if (stopped) return;
    telemetry.action(`soak:long-task:${name}`);
    blockJsThread(FORCED_BLOCK_MS);
    go('Home');
    await wait(1000);
    if (!stopped) telemetry.action(`soak:done:${name}`);
  })();
  return () => {
    stopped = true;
  };
}
