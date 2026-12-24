// The changes that scripts/ci/create-fixture.sh makes for an older app: the
// reference SDK 2.0.x on the mock collector, and V8 and JavaScriptCore.
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain JS module of the CI scripts.
import { addAndroidEndpoint, addIosEndpoint } from '../scripts/ci/add-reference-v2.0-endpoint.mjs';
// @ts-expect-error: a plain JS module of the CI scripts.
import { appGradle, gradleProperties, mainApplication, podfile } from '../scripts/ci/use-v8-jsc.mjs';

describe('the endpoint of the reference SDK 2.0.x', () => {
  const RUM = '        configBuilder.trackFrustrations(configuration.trackFrustrations ?: true)\n';
  const CORE = '        configBuilder.useSite(buildSite(configuration.site))\n';
  const SWIFT = '            telemetrySampleRate: (configuration.telemetrySampleRate as? NSNumber)?.floatValue ?? 20.0\n';

  it('sets the endpoint and plain HTTP on Android only from the key', () => {
    const out: string = addAndroidEndpoint(`${RUM}--\n${CORE}`);
    expect(out).toContain('get("fixture.rum_endpoint") as? String)?.let {\n            configBuilder.useCustomEndpoint(it)');
    expect(out).toContain('get("fixture.rum_endpoint") != null) {\n            com.datadog.android._InternalProxy.allowClearTextHttp');
    expect(out.indexOf('useCustomEndpoint')).toBeLessThan(out.indexOf('--'));
    expect(out.indexOf('allowClearTextHttp')).toBeGreaterThan(out.indexOf('--'));
  });

  it('puts the iOS endpoint before the telemetry rate, as the Swift initializer needs', () => {
    const out: string = addIosEndpoint(SWIFT);
    expect(out.indexOf('customEndpoint:')).toBeGreaterThan(-1);
    expect(out.indexOf('customEndpoint:')).toBeLessThan(out.indexOf('telemetrySampleRate:'));
  });

  it('fails when the source is not as expected', () => {
    expect(() => addAndroidEndpoint(CORE)).toThrow(/found it 0 times/);
    expect(() => addIosEndpoint(SWIFT + SWIFT)).toThrow(/found it 2 times/);
  });
});

describe('V8 and JavaScriptCore in the fixture', () => {
  it('turns Hermes off on both platforms and starts V8 on Android', () => {
    expect(gradleProperties('hermesEnabled=true\n')).toBe('hermesEnabled=false\n');
    expect(podfile('    :path => config[:reactNativePath],\n')).toContain(':hermes_enabled => false');
    expect(appGradle('    signingConfigs {\n')).toContain('exclude "**/libjsc.so"');
    expect(mainApplication('        override val isHermesEnabled: Boolean = BuildConfig.IS_HERMES_ENABLED\n')).toContain('V8ExecutorFactory(');
  });

  it('fails on a template that it does not know, which would run on Hermes', () => {
    expect(() => gradleProperties('')).toThrow(/found it 0 times/);
    expect(() => mainApplication('')).toThrow(/found it 0 times/);
    expect(() => podfile('')).toThrow(/found it 0 times/);
  });
});
