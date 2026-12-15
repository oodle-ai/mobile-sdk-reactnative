import { type Tab, wait } from './autopilot';
import { collectorUrl, type SdkSettings, type TelemetryProvider } from './config';
import type { CrashCase } from './crash-case';
import { runSoak } from './soak';
import { telemetry } from './telemetry';
import { OODLE_FEATURES, type OodleFeature } from './telemetry/oodle';

export type Scenario = {
  name: string;
  order: 'oodle-first' | 'reference-first';
  /** The SDKs that this start of the app runs. When not set, the build's provider. */
  provider?: TelemetryProvider;
  /** False starts the SDKs without session replay. */
  replay: boolean;
  /** The seed and the number of steps of a soak walk (src/soak.ts). */
  seed: number;
  steps: number;
  /** The mean wait before each soak step, in ms: the load of the walk. */
  stepMs: number;
  /** True measures the app's responsiveness in the walk (src/vitals.ts). */
  vitals?: boolean;
  /** Extra list rows on each screen, to make it heavy (src/screens/Rows.tsx). */
  rows?: number;
  /** True shows nothing that moves, so CI can read where the tabs are (soak.sh). */
  still?: boolean;
  /** True starts the reference SDK with its debug log, to find why it sends nothing. */
  debug?: boolean;
  /** The upload and log settings of both SDKs (config.ts). Default `ci`. */
  settings: SdkSettings;
  /**
   * The global fetch: React Native's own, on XHR (`xhr`, the default), or
   * one that does not run on XHR, as Expo's (`native`, src/native-fetch.ts).
   */
  fetch: 'xhr' | 'native';
  /** Oodle features that this start turns off (a cost run that finds what uses time). */
  oodleOff?: OodleFeature[];
  /** Set for a case of scripts/compare/crash-reporters.sh, whose order is a list. */
  crash?: CrashCase;
};

/** The crash case of a scenario of crash-reporters.sh, or undefined. */
function crashCase(body: {
  order?: unknown;
  kind?: unknown;
  ms?: unknown;
  gap?: unknown;
  referenceStart?: unknown;
}): CrashCase | undefined {
  if (!Array.isArray(body.order) || typeof body.kind !== 'string') return undefined;
  return {
    order: body.order.filter((s) => s === 'second' || s === 'reference' || s === 'oodle'),
    kind: body.kind,
    ms: int(body.ms, 0),
    gap: body.gap === 0 ? 0 : 1500,
    referenceStart: body.referenceStart === 'provider' ? 'provider' : 'initialize',
  };
}

/** The Oodle features in a comma-separated list, such as "press,vitals". */
function oodleOff(value: unknown): OodleFeature[] {
  if (typeof value !== 'string') return [];
  return value.split(',').filter((f): f is OodleFeature => OODLE_FEATURES.includes(f as OodleFeature));
}

export const NO_SCENARIO: Scenario = { name: 'none', order: 'oodle-first', replay: true, seed: 1, steps: 12, stepMs: 800, settings: 'ci', fetch: 'xhr' };

const PROVIDERS: TelemetryProvider[] = ['none', 'oodle', 'reference', 'both'];
const int = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;

// scripts/ci/check-scenarios.mjs keeps copies of these two values.
/** The message of the JS fatal error. */
const JS_FATAL_MESSAGE = 'Fixture JS fatal';
/** The offline scenario sends this many actions, named "Offline action <n>". */
const OFFLINE_ACTIONS = 3;
/** The scenario in which the mock collector answers with garbage (scripts/ci/scenarios.sh). */
const GARBAGE_SCENARIO = 'collector-garbage';

/**
 * How long the app waits for its scenario. A CI simulator can stall for
 * some seconds at a start. With 2 s, a launch then ran with no scenario,
 * and the checks found no walk for it. With no collector, the request
 * fails at once, so the app does not wait this long.
 */
const SCENARIO_TIMEOUT_MS = 10_000;

/**
 * Reads what CI wants this start of the app to do, from the mock
 * collector (scripts/ci/scenarios.sh sets it). When the collector does not
 * answer, the app starts as usual.
 */
export async function fetchScenario(): Promise<Scenario> {
  try {
    const res = await Promise.race([
      fetch(`${collectorUrl}/fixture/scenario`),
      wait(SCENARIO_TIMEOUT_MS).then(() => {
        throw new Error('timeout');
      }),
    ]);
    const body = (await res.json()) as Partial<Scenario>;
    return {
      name: typeof body.name === 'string' && body.name ? body.name : 'none',
      order: body.order === 'reference-first' ? 'reference-first' : 'oodle-first',
      provider: PROVIDERS.find((p) => p === body.provider),
      replay: body.replay !== false,
      seed: int(body.seed, NO_SCENARIO.seed),
      steps: int(body.steps, NO_SCENARIO.steps),
      stepMs: int(body.stepMs, NO_SCENARIO.stepMs),
      vitals: body.vitals === true,
      rows: int(body.rows, 0),
      still: body.still === true,
      debug: body.debug === true,
      settings: body.settings === 'shipped' ? 'shipped' : 'ci',
      fetch: body.fetch === 'native' ? 'native' : 'xhr',
      oodleOff: oodleOff(body.oodleOff),
      crash: crashCase(body),
    };
  } catch {
    return NO_SCENARIO;
  }
}

/**
 * Tells the mock collector that the SDKs and the first view started. The
 * collector notes the time of the call: with the time that CI set the
 * scenario, it gives the start time of the launch, from outside the app
 * (scripts/compare/cost.mjs). Neither SDK records a request to the
 * collector.
 */
export function reportReady(scenario: Scenario) {
  if (scenario.name === 'none') return;
  fetch(`${collectorUrl}/fixture/ready?name=${encodeURIComponent(scenario.name)}`).catch(() => undefined);
}

/**
 * Runs the app's part of a CI scenario. Every scenario first sends the
 * action "scenario:<name>", so the checks can find the session that the
 * scenario ran in. Crashes that come from outside the app (a signal, a
 * JVM crash from adb) and the kill are done by the CI script. A soak
 * scenario (a name that starts with "soak") runs the walk in src/soak.ts.
 * So does collector-garbage, while the mock collector answers each Oodle
 * upload with garbage: the app must go on to the end of the walk.
 */
export function runScenario(scenario: Scenario, go: (tab: Tab) => void): () => void {
  if (scenario.name.startsWith('soak') || scenario.name === GARBAGE_SCENARIO) {
    return runSoak(scenario, go);
  }
  let stopped = false;
  void (async () => {
    // Let the first view reach the collector first.
    await wait(3000);
    if (stopped) return;
    telemetry.action(`scenario:${scenario.name}`, { order: scenario.order });

    // scripts/ci/scenarios.sh runs js-fatal-retry (and js-fatal-retry-2) when the runs before
    // lost the reference SDK's crash. scripts/ci/check-scenarios.mjs keeps a copy of this test.
    if (/^js-fatal(-retry(-\d+)?)?$/.test(scenario.name)) {
      // The action above must reach the collector before the app ends.
      await wait(4000);
      if (stopped) return;
      setTimeout(() => {
        throw new Error(JS_FATAL_MESSAGE);
      }, 0);
    } else if (scenario.name === 'offline') {
      for (let n = 1; n <= OFFLINE_ACTIONS && !stopped; n++) {
        await wait(1000);
        telemetry.action(`Offline action ${n}`);
      }
    }
  })();
  return () => {
    stopped = true;
  };
}
