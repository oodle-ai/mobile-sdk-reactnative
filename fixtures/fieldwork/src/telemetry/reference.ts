import {
  BatchSize,
  CoreConfiguration,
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
  RUM_ONLY_TRACE_SAMPLE_RATE,
  rumOnlyReference,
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
let transitions: Promise<unknown> = Promise.resolve();
const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);

// The reference SDK adapter of the Fieldwork One demo, trimmed to the calls
// that touch the same app hooks as the Oodle SDK: XHR, the global error
// handler, crash handlers, session replay and native vitals.
export const reference: Telemetry = {
  async initialize(consent, replay = true) {
    // The settings of the Fieldwork One demo.
    const demoSettings = {
      ...(referenceAppHangSeconds ? { appHangThreshold: referenceAppHangSeconds } : {}),
      // A crash case leaves the SDK's own default, as apps do.
      ...(crashCase ? {} : { trackNonFatalAnrs: true }),
      trackFrustrations: true,
      longTaskThresholdMs: 200,
    };
    // An app that uses only the RUM of the reference SDK: its defaults
    // (no iOS app hangs, no JS long tasks), with native view tracking.
    // Its tracing default went from 20% to 100% in its v3.0.0; the app is
    // on the older default, and Oodle traces at the same rate.
    const rumOnlySettings = {
      nativeViewTracking: true,
      resourceTraceSampleRate: RUM_ONLY_TRACE_SAMPLE_RATE,
    };
    const config = new CoreConfiguration(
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
          ...(rumOnlyReference ? rumOnlySettings : demoSettings),
        },
      },
    );
    await DdSdkReactNative.initialize(config);
    enabled = true;
    if (rumOnlyReference) return 'Reference SDK enabled (RUM only)';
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
