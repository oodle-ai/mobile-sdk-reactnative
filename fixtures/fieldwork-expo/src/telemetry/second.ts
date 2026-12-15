import * as SecondReporter from '@sentry/react-native';
import { secondReporterDsn, secondReporterNativeCrashes, secondReporterSetup } from '../config';

let started = false;

/**
 * Starts the second crash reporter, with the settings that it ships with.
 * Its native crash reporting is on unless the build turns it off.
 * It starts with the reference SDK, in the launches with and without
 * Oodle, as an app that has both and then adds Oodle.
 *
 * The build can set it up as other apps do (SECOND_REPORTER_SETUP):
 * - `tracing-replay`: its tracing and its session replay, for all sessions.
 * - `native`: native code started it before the JS ran
 *   (create-expo-fixture.sh), so this call starts only its JS part.
 */
export function startSecondReporter({ debug = false } = {}) {
  if (started) return;
  started = true;
  const tracingReplay = secondReporterSetup === 'tracing-replay';
  SecondReporter.init({
    dsn: secondReporterDsn,
    environment: 'perf',
    debug,
    enableNative: true,
    enableNativeCrashHandling: secondReporterNativeCrashes,
    ...(secondReporterSetup === 'native' ? { autoInitializeNativeSdk: false } : {}),
    ...(tracingReplay
      ? {
          tracesSampleRate: 1,
          replaysSessionSampleRate: 1,
          replaysOnErrorSampleRate: 1,
          integrations: [SecondReporter.mobileReplayIntegration()],
        }
      : {}),
  });
}
