#!/usr/bin/env node
// Writes src/fixture-env.json of the fixture app (create-fixture.sh).
//
// Usage: write-fixture-env.mjs <none|oodle|reference|both> <output file>
// Environment: with REFERENCE_PROBE_APPLICATION_ID,
// REFERENCE_PROBE_CLIENT_TOKEN and REFERENCE_PROBE_SITE, the reference SDK
// sends to its own servers, with its debug log on (the replay probe,
// reference-replay-probe.sh). With LIVE=1, both SDKs send to their own
// servers, with no debug log, and Oodle needs OODLE_PERF_INSTANCE_ID,
// OODLE_PERF_RUM_KEY and OODLE_PERF_ENDPOINT. Otherwise both send to the
// mock collector. With LIVE=1 and SECOND_REPORTER_DSN, the second crash
// reporter of the Expo fixture also sends to its own servers. FIXTURE_HOST
// sets the host of the mock collector, for a build for a real device.
// SECOND_REPORTER_NATIVE_CRASHES=off turns off the native crash reporting
// of the second reporter. REFERENCE_APP_HANG is the time in seconds from
// which the reference SDK reports an iOS app hang (default 2), or 0 for off.
// REFERENCE_SETUP (demo or rum-only) and WALK (mixed or actions): see
// ReferenceSetup and Walk in fixtures/fieldwork/src/config.ts.
// TRACE_SAMPLE_RATE is the percentage of requests to trace in the rum-only
// setup (default 20).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const PROVIDERS = ['none', 'oodle', 'reference', 'both'];

/** The FixtureEnv (fixtures/fieldwork/src/config.ts) for `env`. */
export function fixtureEnv(provider, env) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set`);
    return env[name];
  };
  const reference = (applicationId, clientToken) => ({
    applicationId,
    clientToken,
    site: env.REFERENCE_PROBE_SITE || 'US1',
  });
  const live =
    env.LIVE === '1'
      ? {
          oodle: {
            instanceId: need('OODLE_PERF_INSTANCE_ID'),
            apiKey: need('OODLE_PERF_RUM_KEY'),
            endpoint: need('OODLE_PERF_ENDPOINT'),
          },
          reference: reference(need('REFERENCE_PROBE_APPLICATION_ID'), need('REFERENCE_PROBE_CLIENT_TOKEN')),
        }
      : null;
  const referenceProbe =
    !live && env.REFERENCE_PROBE_APPLICATION_ID
      ? reference(env.REFERENCE_PROBE_APPLICATION_ID, env.REFERENCE_PROBE_CLIENT_TOKEN ?? '')
      : null;
  const second = live && env.SECOND_REPORTER_DSN ? { secondDsn: env.SECOND_REPORTER_DSN } : {};
  // A real device reaches the mock collector through `adb reverse`, as localhost.
  const host = env.FIXTURE_HOST ? { host: env.FIXTURE_HOST } : {};
  const native = env.SECOND_REPORTER_NATIVE_CRASHES === 'off' ? { secondNativeCrashes: false } : {};
  const text = env.REFERENCE_APP_HANG?.trim();
  if (text && !(Number(text) >= 0)) throw new Error(`REFERENCE_APP_HANG must be a number of seconds, not "${text}"`);
  const hang = text ? { referenceAppHang: Number(text) || null } : {};
  const setup = choice(env, 'REFERENCE_SETUP', ['demo', 'rum-only'], 'referenceSetup');
  const rate = env.TRACE_SAMPLE_RATE ? { traceSampleRate: Number(env.TRACE_SAMPLE_RATE) } : {};
  const walk = choice(env, 'WALK', ['mixed', 'actions'], 'walk');
  return { provider, referenceProbe, live, ...second, ...host, ...native, ...hang, ...setup, ...rate, ...walk };
}

/** `{ [key]: value }` for an environment variable with one of `values`, or `{}` when it is not set. */
function choice(env, name, values, key) {
  const value = env[name]?.trim();
  if (!value) return {};
  if (!values.includes(value)) throw new Error(`${name} must be one of ${values.join(', ')}, not "${value}"`);
  return { [key]: value };
}

// realpath: Node gives import.meta.url with symlinks resolved.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [provider, out] = process.argv.slice(2);
  if (!out) throw new Error('Usage: write-fixture-env.mjs <provider> <output file>');
  fs.writeFileSync(out, `${JSON.stringify(fixtureEnv(provider, process.env), null, 2)}\n`);
}
