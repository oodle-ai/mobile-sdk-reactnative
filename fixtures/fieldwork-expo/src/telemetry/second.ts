import * as SecondReporter from '@sentry/react-native';
import { secondReporterDsn } from '../config';

let started = false;

/**
 * Starts the second crash reporter, with the settings that it ships with
 * and its native crash reporting on.
 * It starts with the reference SDK, in the launches with and without
 * Oodle, as an app that has both and then adds Oodle.
 */
export function startSecondReporter({ debug = false } = {}) {
  if (started) return;
  started = true;
  SecondReporter.init({
    dsn: secondReporterDsn,
    environment: 'perf',
    debug,
    enableNative: true,
    enableNativeCrashHandling: true,
  });
}
