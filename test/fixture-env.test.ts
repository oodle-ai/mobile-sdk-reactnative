// The settings that scripts/ci/create-fixture.sh writes into the fixture.
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain JS module of the CI scripts.
import { fixtureEnv, fixtureEnvSource } from '../scripts/ci/write-fixture-env.mjs';

const PROBE = { REFERENCE_PROBE_APPLICATION_ID: 'app', REFERENCE_PROBE_CLIENT_TOKEN: 'token' };
const LIVE = { ...PROBE, LIVE: '1', OODLE_PERF_INSTANCE_ID: 'id', OODLE_PERF_RUM_KEY: 'key', OODLE_PERF_ENDPOINT: 'url' };

describe('fixture settings', () => {
  it('uses the mock collector with no credentials, also when they are empty', () => {
    const expected = { provider: 'both', autopilot: true, referenceProbe: null, live: null };
    expect(fixtureEnv('both', {})).toEqual(expected);
    expect(fixtureEnv('both', { LIVE: '0', REFERENCE_PROBE_APPLICATION_ID: '' })).toEqual(expected);
  });

  it('sends only the reference SDK to its servers for the replay probe', () => {
    const env = fixtureEnv('reference', PROBE);
    expect(env.referenceProbe).toEqual({ applicationId: 'app', clientToken: 'token', site: 'US1' });
    expect(env.live).toBeNull();
  });

  it('sends both SDKs to their servers with LIVE=1', () => {
    const env = fixtureEnv('both', { ...LIVE, REFERENCE_PROBE_SITE: 'EU1' });
    expect(env.referenceProbe).toBeNull();
    expect(env.live).toEqual({
      oodle: { instanceId: 'id', apiKey: 'key', endpoint: 'url' },
      reference: { applicationId: 'app', clientToken: 'token', site: 'EU1' },
    });
  });

  it.each(Object.keys(LIVE).filter((name) => name !== 'LIVE'))('stops a live build with no %s', (name) => {
    expect(() => fixtureEnv('both', { ...LIVE, [name]: '' })).toThrow(`${name} is not set`);
  });

  it('stops on an unknown provider', () => {
    expect(() => fixtureEnv('other', {})).toThrow('Unknown provider');
  });

  it('keeps a value with quotes as a string in the source', () => {
    const value = fixtureEnv('reference', { REFERENCE_PROBE_APPLICATION_ID: `a'"\n` });
    const source: string = fixtureEnvSource(value);
    expect(JSON.parse(source.slice(source.indexOf('= {') + 2, source.lastIndexOf(';')))).toEqual(value);
  });
});
