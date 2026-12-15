import { OodleRum, OodleSessionReplay } from '@oodle-ai/mobile-sdk-reactnative';
import { apiHost, oodleConfig, shippedSettings } from '../config';
import type { Telemetry } from './types';

/**
 * The Oodle features that a cost run can turn off, to find the part of the
 * SDK that uses time (scripts/compare/soak.sh, a provider such as
 * `both-no-press`).
 */
export type OodleFeature = 'press' | 'resources' | 'longtasks' | 'vitals' | 'console' | 'errors';
export const OODLE_FEATURES: OodleFeature[] = ['press', 'resources', 'longtasks', 'vitals', 'console', 'errors'];
const FEATURE_OFF: Record<OodleFeature, Record<string, false>> = {
  press: { trackInteractions: false },
  resources: { trackResources: false },
  longtasks: { longTaskThresholdMs: false },
  vitals: { vitals: false },
  console: { trackConsole: false },
  errors: { trackErrors: false },
};
let off: OodleFeature[] = [];

/** Starts Oodle on the next initialize() without these features. */
export function setOodleOff(features: OodleFeature[]) {
  off = features;
}

let enabled = false;
let currentView: string | undefined;
let viewReady = false;
let displayed = false;

export const oodle: Telemetry = {
  async initialize(consent, replay = true) {
    const ok = OodleRum.init({
      instanceId: oodleConfig.instanceId,
      apiKey: oodleConfig.apiKey,
      endpoint: oodleConfig.endpoint,
      service: 'fieldwork-one-mobile',
      env: oodleConfig.env,
      version: '1.0.0',
      trackingConsent: consent ? 'granted' : 'not-granted',
      allowedTracingUrls: [{ match: apiHost, propagators: ['tracecontext', 'datadog'] }],
      longTaskThresholdMs: 200,
      ...(shippedSettings() ? {} : { flushIntervalMs: 2000, verbosity: 'debug' as const }),
      tags: { 'demo.name': 'fieldwork-one', 'data.synthetic': true },
      sessionReplay: replay && {
        sampleRate: 100,
        textAndInputPrivacy: 'mask-all-inputs',
        touchPrivacy: 'show',
        startRecordingImmediately: consent,
      },
      ...Object.assign({}, ...off.map((f) => FEATURE_OFF[f])),
    });
    enabled = ok;
    return ok ? 'Oodle enabled' : 'Oodle configuration rejected';
  },
  view(key, name) {
    if (!enabled || currentView === key) return;
    currentView = key;
    viewReady = false;
    OodleRum.startView(key, name);
    OodleRum.addFeatureFlag('unified_workspace', true);
  },
  action(name, attributes = {}) {
    if (enabled) OodleRum.addAction(name, attributes);
  },
  error(error, attributes = {}) {
    if (enabled) OodleRum.addError(error, attributes);
  },
  async user(user) {
    if (!enabled) return;
    OodleRum.stopSession();
    currentView = undefined;
    if (user) OodleRum.setUser({ id: user.id, name: user.name, 'business.role': user.role });
    else OodleRum.clearUser();
  },
  async consent(granted) {
    if (!enabled) return;
    OodleRum.setTrackingConsent(granted ? 'granted' : 'not-granted');
    if (granted) OodleSessionReplay.start();
    else OodleSessionReplay.stop();
  },
  async replay(record) {
    if (!enabled) return;
    if (record) OodleSessionReplay.start();
    else OodleSessionReplay.stop();
  },
  ready() {
    if (!enabled || !currentView || viewReady) return;
    viewReady = true;
    OodleRum.addTiming('content_ready');
    OodleRum.reportViewLoaded();
    if (!displayed) {
      displayed = true;
      OodleRum.reportAppFullyDisplayed();
    }
  },
  async sessionId() {
    return enabled ? OodleRum.getSessionId() || undefined : undefined;
  },
  async operation(name, key, action) {
    if (enabled) OodleRum.startOperation(name, key);
    try {
      const result = await action();
      if (enabled) OodleRum.succeedOperation(name, key);
      return result;
    } catch (error) {
      if (enabled) OodleRum.failOperation(name, key, 'error');
      throw error;
    }
  },
};
