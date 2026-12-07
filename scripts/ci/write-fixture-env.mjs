#!/usr/bin/env node
// Writes src/fixture-env.ts of the fixture app (create-fixture.sh).
//
// Usage: write-fixture-env.mjs <none|oodle|reference|both> <output file>
// Environment: with REFERENCE_PROBE_APPLICATION_ID,
// REFERENCE_PROBE_CLIENT_TOKEN and REFERENCE_PROBE_SITE, the reference SDK
// sends to its own servers (the replay probe). With LIVE=1, both SDKs do,
// and Oodle needs OODLE_PERF_INSTANCE_ID, OODLE_PERF_RUM_KEY and
// OODLE_PERF_ENDPOINT. Otherwise both send to the mock collector.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const PROVIDERS = ['none', 'oodle', 'reference', 'both'];

/** The FixtureEnv (fixtures/fieldwork/src/fixture-env-types.ts) for `env`. */
export function fixtureEnv(provider, env) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set`);
    return env[name];
  };
  const reference = (clientToken) => ({
    applicationId: env.REFERENCE_PROBE_APPLICATION_ID,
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
          reference: {
            ...reference(need('REFERENCE_PROBE_CLIENT_TOKEN')),
            applicationId: need('REFERENCE_PROBE_APPLICATION_ID'),
          },
        }
      : null;
  const referenceProbe =
    !live && env.REFERENCE_PROBE_APPLICATION_ID ? reference(env.REFERENCE_PROBE_CLIENT_TOKEN ?? '') : null;
  return { provider, autopilot: true, referenceProbe, live };
}

/** The source of src/fixture-env.ts. JSON keeps the values safe in it. */
export function fixtureEnvSource(value) {
  return [
    '// Written by scripts/ci/write-fixture-env.mjs.',
    "import type { FixtureEnv } from './fixture-env-types';",
    '',
    `export const fixtureEnv: FixtureEnv = ${JSON.stringify(value, null, 2)};`,
    '',
  ].join('\n');
}

// realpath: Node gives import.meta.url with symlinks resolved.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [provider, out] = process.argv.slice(2);
  if (!out) throw new Error('Usage: write-fixture-env.mjs <provider> <output file>');
  fs.writeFileSync(out, fixtureEnvSource(fixtureEnv(provider, process.env)));
}
