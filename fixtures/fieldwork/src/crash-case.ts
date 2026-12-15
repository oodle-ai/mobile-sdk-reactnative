import { wait } from './autopilot';
import { collectorUrl } from './config';
import { crasher } from './crasher';
import { oodle } from './telemetry/oodle';
import { reference, type ReferenceStart, setReferenceCrashCase, setReferenceStart } from './telemetry/reference';
import { startSecondReporter } from './telemetry/second';

type Sdk = 'second' | 'reference' | 'oodle';

/** A case of scripts/compare/crash-reporters.sh: the SDKs to start, in order, and the fault. */
export type CrashCase = {
  order: Sdk[];
  kind: string;
  ms: number;
  gap: number;
  /** How the reference SDK starts: its initialize call, or as its provider component starts it. */
  referenceStart: ReferenceStart;
};

const start: Record<Sdk, (c: CrashCase) => unknown> = {
  second: () => startSecondReporter({ debug: true }),
  reference: (c) => {
    setReferenceCrashCase();
    setReferenceStart(c.referenceStart);
    return reference.initialize(true, true);
  },
  oodle: () => oodle.initialize(true, true),
};

/**
 * Starts the SDKs of the case and makes its fault, while the app runs its
 * screen as usual. The steps and their times are those of the crash
 * reporter fixture (fixtures/crash-reporters/App.tsx), which the checks
 * were made for.
 */
export async function runCrashCase(name: string, c: CrashCase, say: (status: string) => void) {
  for (const sdk of c.order) {
    await start[sdk](c);
    // By default each SDK installs its native handlers before the next one
    // starts. With no gap, the SDKs start as in an app's startup code.
    if (c.gap !== 0) await wait(1500);
  }
  reference.view('home', 'Home');
  oodle.view('home', 'Home');
  say(`${name} ${c.order.join(',')} ${c.kind}`);
  await wait(3000);
  oodle.action(`scenario:${name}`);
  reference.action(`scenario:${name}`);
  await wait(4000);
  fetch(`${collectorUrl}/fixture/ready?name=${encodeURIComponent(name)}`).catch(() => undefined);
  await wait(500);
  if (c.kind === 'js') {
    setTimeout(() => {
      throw new Error('Fixture JS fatal');
    }, 0);
  } else if (c.kind === 'block') crasher?.block(c.ms);
  else if (c.kind !== 'none') crasher?.crash(c.kind);
}
