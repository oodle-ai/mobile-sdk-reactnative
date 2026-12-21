// The reference SDK adapter for its v2 API. scripts/ci/create-fixture.sh
// copies this file over src/telemetry/reference.ts when
// REFERENCE_SDK_VERSION is 2.x: the v2 API has no CoreConfiguration, so
// the fixture cannot compile the adapter of fixtures/fieldwork with it.
//
// It sets up the SDK as an app that uses only its RUM (the rum-only
// setup of src/config.ts): the SDK's own defaults, with native view
// tracking, and without session replay. create-fixture.sh accepts v2 only
// with that setup.
import {
  BatchSize,
  DdRum,
  DdSdkReactNative,
  DdSdkReactNativeConfiguration,
  ErrorSource,
  PropagatorType,
  RumActionType,
  SdkVerbosity,
  TrackingConsent,
  UploadFrequency,
} from '@datadog/mobile-react-native';
import {
  apiHost,
  collectorUrl,
  oodleConfig,
  referenceConfig,
  referenceOwnServers,
  referenceProbe,
  RUM_ONLY_TRACE_SAMPLE_RATE,
  shippedSettings,
} from '../config';
import type { Telemetry } from './types';

// The same filter as the adapter of fixtures/fieldwork: the reference SDK's
// XHR tracking also sees the Oodle SDK's uploads, which are not app requests.
const isOodleUpload = (xhr: XMLHttpRequest | undefined) =>
  !!xhr &&
  (!!(xhr as unknown as Record<string, unknown>).__oodleInternalRequest ||
    !!xhr.responseURL?.startsWith(collectorUrl) ||
    !!xhr.responseURL?.startsWith(oodleConfig.endpoint));

let enabled = false;
let currentView: string | undefined;
let verbosity = SdkVerbosity.WARN;

/** As setReferenceDebug of the adapter of fixtures/fieldwork. */
export function setReferenceDebug(on: boolean) {
  verbosity = on ? SdkVerbosity.DEBUG : SdkVerbosity.WARN;
}

/** As setReferenceCrashCase of the adapter of fixtures/fieldwork. */
export function setReferenceCrashCase() {
  verbosity = SdkVerbosity.DEBUG;
}

let transitions: Promise<unknown> = Promise.resolve();
const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);

export const reference: Telemetry = {
  // `replay` is not read: the app has no session replay of this SDK.
  async initialize(consent) {
    const config = new DdSdkReactNativeConfiguration(
      referenceConfig.clientToken,
      referenceConfig.env,
      referenceConfig.applicationId,
      true, // trackInteractions
      true, // trackResources
      true, // trackErrors
      consent ? TrackingConsent.GRANTED : TrackingConsent.NOT_GRANTED,
    );
    config.site = referenceConfig.site;
    config.serviceName = 'fieldwork-one-mobile';
    config.version = '1.0.0';
    config.verbosity = referenceProbe ? SdkVerbosity.DEBUG : verbosity;
    config.nativeCrashReportEnabled = true;
    config.nativeViewTracking = true;
    // The v2 default, set here so that it stays the rate that Oodle uses.
    config.resourceTracingSamplingRate = RUM_ONLY_TRACE_SAMPLE_RATE;
    config.firstPartyHosts = [{ match: apiHost, propagatorTypes: [PropagatorType.DATADOG, PropagatorType.TRACECONTEXT] }];
    config.resourceEventMapper = (event) => (isOodleUpload(event.resourceContext) ? null : event);
    // As the adapter of fixtures/fieldwork: fast uploads for the CI checks,
    // the SDK's defaults for the cost runs.
    if (!shippedSettings()) {
      config.uploadFrequency = UploadFrequency.FREQUENT;
      config.batchSize = BatchSize.SMALL;
    }
    if (!referenceOwnServers) {
      // The mock collector is plain HTTP; see the adapter of fixtures/fieldwork.
      config.additionalConfiguration = { '_dd.needsClearTextHttp': true };
      config.customEndpoints = { rum: `${collectorUrl}/reference/rum` };
    }
    await DdSdkReactNative.initialize(config);
    enabled = true;
    return 'Reference SDK enabled (RUM only, v2)';
  },
  view(key, name) {
    if (!enabled || currentView === key) return;
    currentView = key;
    // Only startView, for the reason in the adapter of fixtures/fieldwork.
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
    // v2 has no clearUserInfo: a user with no fields clears it. Its type
    // asks for an id, which would set an empty one in place of none.
    if (user) await DdSdkReactNative.setUserInfo({ id: user.id, name: user.name, extraInfo: { 'business.role': user.role } });
    else await DdSdkReactNative.setUser({} as { id: string });
  },
  async consent(granted) {
    if (!enabled) return;
    await DdSdkReactNative.setTrackingConsent(granted ? TrackingConsent.GRANTED : TrackingConsent.NOT_GRANTED);
  },
  async replay() {
    // No session replay in this setup.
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
