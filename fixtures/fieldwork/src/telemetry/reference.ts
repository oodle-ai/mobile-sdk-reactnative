import {
  BatchSize,
  CoreConfiguration,
  DatadogProvider,
  DatadogProviderConfiguration,
  DdRum,
  DdSdkReactNative,
  ErrorSource,
  PropagatorType,
  RumActionType,
  SdkVerbosity,
  TrackingConsent,
  UploadFrequency,
} from '@datadog/mobile-react-native';
import {
  ImagePrivacyLevel,
  SessionReplay,
  TextAndInputPrivacyLevel,
  TouchPrivacyLevel,
} from '@datadog/mobile-react-native-session-replay';
import {
  apiHost,
  collectorUrl,
  oodleConfig,
  referenceAppHangSeconds,
  referenceConfig,
  referenceOwnServers,
  referenceProbe,
  shippedSettings,
} from '../config';
import type { Telemetry } from './types';

// With both SDKs on, the reference SDK's XHR tracking also sees the Oodle SDK's
// uploads. They are SDK traffic, not app requests, and the Fieldwork One
// demo drops them the same way. Failed uploads have no responseURL, so the
// SDK's own request flag is checked too.
const isOodleUpload = (xhr: XMLHttpRequest | undefined) =>
  !!xhr &&
  (!!(xhr as unknown as Record<string, unknown>).__oodleInternalRequest ||
    !!xhr.responseURL?.startsWith(collectorUrl) ||
    !!xhr.responseURL?.startsWith(oodleConfig.endpoint));

let enabled = false;
let replayEnabled = false;
let currentView: string | undefined;
let verbosity = SdkVerbosity.WARN;

/**
 * Starts the reference SDK with its debug log on the next initialize(). The native
 * SDKs then write what they record and upload to the device log (logcat
 * on Android), which shows why the reference SDK sends nothing.
 */
export function setReferenceDebug(on: boolean) {
  verbosity = on ? SdkVerbosity.DEBUG : SdkVerbosity.WARN;
}
let crashCase = false;

/**
 * Starts the reference SDK on the next initialize() as a crash case needs
 * it: with its debug log, and with its own default for the report of a
 * block that ends as an ANR.
 */
export function setReferenceCrashCase() {
  crashCase = true;
  verbosity = SdkVerbosity.DEBUG;
}

/**
 * How the next initialize() starts the reference SDK: with its initialize
 * call (the default), or as its provider component starts it in
 * its first render. A crash case can choose (scripts/compare/crash-reporters.sh,
 * REFERENCE_START).
 */
export type ReferenceStart = 'initialize' | 'provider';
let startMode: ReferenceStart = 'initialize';
export function setReferenceStart(value: ReferenceStart) {
  startMode = value;
}

/**
 * Runs the body of the provider component of the reference SDK, as its
 * first render does, and waits for its onInitialization callback: an app
 * that starts with that component starts the other SDKs there. The
 * component uses no hooks, so a call gives the same steps as a render.
 */
function startAsProvider(config: DatadogProviderConfiguration) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The provider component did not call onInitialization')), 20_000);
    DatadogProvider({
      configuration: config,
      onInitialization: () => {
        clearTimeout(timer);
        resolve();
      },
      children: null,
    });
  });
}

let transitions: Promise<unknown> = Promise.resolve();
const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);

// The reference SDK adapter of the Fieldwork One demo, trimmed to the calls
// that touch the same app hooks as the Oodle SDK: XHR, the global error
// handler, crash handlers, session replay and native vitals.
export const reference: Telemetry = {
  async initialize(consent, replay = true) {
    const args: ConstructorParameters<typeof CoreConfiguration> = [
      referenceConfig.clientToken,
      referenceConfig.env,
      consent ? TrackingConsent.GRANTED : TrackingConsent.NOT_GRANTED,
      {
        site: referenceConfig.site,
        service: 'fieldwork-one-mobile',
        version: '1.0.0',
        // The replay probe reads the debug log to see what the SDK records
        // and uploads; a scenario can turn it on too (setReferenceDebug).
        verbosity: referenceProbe ? SdkVerbosity.DEBUG : verbosity,
        // Small, frequent uploads to the mock collector let the CI
        // scenarios check that the reference SDK also reported a crash, while the
        // Oodle SDK was installed next to it. The cost runs use the defaults.
        ...(shippedSettings() ? {} : { uploadFrequency: UploadFrequency.FREQUENT, batchSize: BatchSize.SMALL }),
        // The mock collector is plain HTTP. On Android, the reference SDK sends
        // only over TLS unless this is set; iOS does not read it.
        // The replay probe sends to the SDK's own servers.
        ...(referenceOwnServers ? {} : { additionalConfiguration: { '_dd.needsClearTextHttp': true } }),
        rumConfiguration: {
          ...(referenceOwnServers ? {} : { customEndpoint: `${collectorUrl}/reference/rum` }),
          applicationId: referenceConfig.applicationId,
          trackInteractions: true,
          useAccessibilityLabel: true,
          trackResources: true,
          resourceEventMapper: (event) => (isOodleUpload(event.resourceContext) ? null : event),
          trackErrors: true,
          firstPartyHosts: [
            { match: apiHost, propagatorTypes: [PropagatorType.DATADOG, PropagatorType.TRACECONTEXT] },
          ],
          nativeCrashReportEnabled: true,
          ...(referenceAppHangSeconds ? { appHangThreshold: referenceAppHangSeconds } : {}),
          // A crash case leaves the SDK's own default, as apps do.
          ...(crashCase ? {} : { trackNonFatalAnrs: true }),
          trackFrustrations: true,
          longTaskThresholdMs: 200,
        },
      },
    ];
    if (startMode === 'provider') await startAsProvider(new DatadogProviderConfiguration(...args));
    else await DdSdkReactNative.initialize(new CoreConfiguration(...args));
    enabled = true;
    if (!replay) return 'Reference SDK enabled without replay';
    await SessionReplay.enable({
      replaySampleRate: 100,
      // The mock collector measures the replay uploads of both SDKs.
      ...(referenceOwnServers ? {} : { customEndpoint: `${collectorUrl}/reference/replay` }),
      textAndInputPrivacyLevel: TextAndInputPrivacyLevel.MASK_ALL_INPUTS,
      imagePrivacyLevel: ImagePrivacyLevel.MASK_ALL,
      touchPrivacyLevel: TouchPrivacyLevel.SHOW,
      startRecordingImmediately: consent,
    });
    replayEnabled = true;
    return 'Reference SDK enabled';
  },
  view(key, name) {
    if (!enabled || currentView === key) return;
    currentView = key;
    // Only startView, as the reference SDK's navigation trackers do: the
    // new view closes the last one in the same step. A stopView before it
    // leaves a time with no active view, and the reference SDK drops an
    // action that comes in that time (seen in a compare run).
    transitions = transitions.then(() => DdRum.startView(key, name)).catch(() => undefined);
  },
  action(name, attributes = {}) {
    if (enabled) quietly(DdRum.addAction(RumActionType.CUSTOM, name, attributes));
  },
  error(error, attributes = {}) {
    if (!enabled) return;
    const value = error instanceof Error ? error : new Error(String(error));
    quietly(DdRum.addError(value.message, ErrorSource.CUSTOM, value.stack || '', attributes));
  },
  async user(user) {
    if (!enabled) return;
    await DdRum.stopSession();
    currentView = undefined;
    if (user) await DdSdkReactNative.setUserInfo({ id: user.id, name: user.name, extraInfo: { 'business.role': user.role } });
    else await DdSdkReactNative.clearUserInfo();
  },
  async consent(granted) {
    if (!enabled) return;
    await DdSdkReactNative.setTrackingConsent(granted ? TrackingConsent.GRANTED : TrackingConsent.NOT_GRANTED);
  },
  async replay(record) {
    if (!enabled || !replayEnabled) return;
    await (record ? SessionReplay.startRecording() : SessionReplay.stopRecording());
  },
  ready() {
    if (enabled) quietly(transitions.then(() => DdRum.addViewLoadingTime(false)));
  },
  async sessionId() {
    return enabled ? DdRum.getCurrentSessionId() : undefined;
  },
  async operation(_name, _key, action) {
    return action();
  },
};
