import { Platform } from 'react-native';
import values from './fixture-env.json';

export type TelemetryProvider = 'none' | 'oodle' | 'reference' | 'both';

/** The credentials of the reference SDK for its own servers. */
interface ReferenceCredentials {
  applicationId: string;
  clientToken: string;
  site: string;
}

// The settings of this build: scripts/ci/write-fixture-env.mjs writes them.
const fixtureEnv = values as {
  provider: TelemetryProvider;
  /** Set for the replay probe: only the reference SDK uses its own servers. */
  referenceProbe: ReferenceCredentials | null;
  /** Set with LIVE=1: both SDKs use their own servers. */
  live: {
    oodle: { instanceId: string; apiKey: string; endpoint: string };
    reference: ReferenceCredentials;
  } | null;
  /** The host of the mock collector, for a build for a real device (FIXTURE_HOST). */
  host?: string;
  /** The iOS app hang time of the reference SDK in seconds, or null for off. */
  referenceAppHang?: number | null;
  /** False turns off the native crash reporting of the second crash reporter. */
  secondNativeCrashes?: boolean;
  /** The DSN of the second crash reporter on its own servers (LIVE=1). */
  secondDsn?: string;
  /** How the app sets up the reference SDK (REFERENCE_SETUP). Default `demo`. */
  referenceSetup?: ReferenceSetup;
  /** Replaces RUM_ONLY_TRACE_SAMPLE_RATE: CI checks the trace of one request. */
  traceSampleRate?: number;
  /** The kind of steps of a soak walk (WALK). Default `mixed`. */
  walk?: Walk;
};

export const telemetryProvider = fixtureEnv.provider;

/**
 * `demo`: the reference SDK as the Fieldwork One demo sets it up, with
 * session replay, iOS app hangs and its Babel plugin. `rum-only`: as an
 * app that uses only its RUM, with the SDK's own defaults and its native
 * view tracking, without replay or the Babel plugin, and with 20% of the
 * requests traced. The comparison then measures what Oodle adds to such
 * an app.
 */
export type ReferenceSetup = 'demo' | 'rum-only';
export const referenceSetup: ReferenceSetup = fixtureEnv.referenceSetup ?? 'demo';
export const rumOnlyReference = referenceSetup === 'rum-only';

/**
 * The share of the traced requests in the rum-only setup, for both SDKs:
 * the default of the reference SDK before its v3.0.0. Both SDKs must trace
 * at one rate, or they put different trace headers on the same requests.
 */
export const RUM_ONLY_TRACE_SAMPLE_RATE = fixtureEnv.traceSampleRate ?? 20;

/**
 * `mixed`: the steps of the Fieldwork One demo (tabs, actions, errors and
 * requests). `actions`: mostly custom actions and few errors, as an app
 * that reports its own events (a game reports its moves).
 */
export type Walk = 'mixed' | 'actions';
export const walk: Walk = fixtureEnv.walk ?? 'mixed';

/**
 * The upload and log settings of both SDKs. `ci` (the default): small,
 * frequent uploads and the Oodle debug log, so the CI checks find the data
 * fast. `shipped`: the defaults of each SDK, as an app ships them. The
 * cost runs (scripts/compare/cost.sh) use them, so they measure what an
 * app pays. A scenario sets them before the SDKs start.
 */
export type SdkSettings = 'ci' | 'shipped';
let sdkSettings: SdkSettings = 'ci';
export function setSdkSettings(value: SdkSettings) {
  sdkSettings = value;
}
export const shippedSettings = () => sdkSettings === 'shipped';

// The CI mock collector runs on the host. The Android emulator reaches the
// host at 10.0.2.2; the iOS simulator shares its network.
const host = fixtureEnv.host ?? (Platform.OS === 'android' ? '10.0.2.2' : 'localhost');
export const collectorUrl = `http://${host}:4318`;
// The stand-in app API of the mock collector (--api-port). Requests to
// it are app traffic: they get trace headers and become resource events.
// The host is kept apart from the URL: before React Native 0.80,
// `new URL(...).hostname` throws.
export const apiHost = host;
export const apiUrl = `http://${host}:4319/api`;

/**
 * Where the second crash reporter sends: its own servers
 * when the build has a DSN for them, otherwise the mock collector.
 */
export const secondReporterDsn = fixtureEnv.secondDsn ?? `http://abc123@${host}:4318/1`;

/** As in the apps that this one stands for, 2 s unless the build says otherwise. */
export const referenceAppHangSeconds = fixtureEnv.referenceAppHang === undefined ? 2 : fixtureEnv.referenceAppHang;

export const secondReporterNativeCrashes = fixtureEnv.secondNativeCrashes !== false;

/** The real servers of both SDKs (LIVE=1 in write-fixture-env.mjs), or null. */
const live = fixtureEnv.live;

export const oodleConfig = {
  instanceId: 'fixture',
  apiKey: 'fixture-rum-key',
  endpoint: collectorUrl,
  env: 'ci',
  ...live?.oodle,
};

/**
 * The real credentials of the replay probe
 * (.github/workflows/reference-replay-probe.yml), or null. With them, the
 * reference SDK sends to its own servers, with its debug log on.
 */
export const referenceProbe = fixtureEnv.referenceProbe;

// Placeholder credentials: the reference SDK checks only their form. Its
// uploads go to the mock collector (customEndpoint in
// telemetry/reference.ts), which does not check them.
/** True when the reference SDK sends to its own servers. */
export const referenceOwnServers = !!(referenceProbe || live);

export const referenceConfig = live
  ? { ...live.reference, env: 'perf' }
  : referenceProbe
  ? { ...referenceProbe, env: 'replay-probe' }
  : {
      clientToken: 'pub-fixture-placeholder-token',
      applicationId: '00000000-0000-0000-0000-000000000000',
      site: 'US1',
      env: 'ci',
    };
