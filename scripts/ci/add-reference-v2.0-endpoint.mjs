// Lets the reference SDK 2.0.x send its RUM data to the mock collector.
// Later 2.x versions have the customEndpoints setting for this. 2.0.x has
// none, although the native SDKs below it do, so without this change it
// sends only to its own servers and the compare runs have nothing to
// compare.
//
// The native code reads the endpoint from the key 'fixture.rum_endpoint' of
// the additional configuration, so an app that does not set the key runs
// the code as it was released. It fails if the source is not as expected,
// so another version cannot silently skip it.
//
// Usage: add-reference-v2.0-endpoint.mjs <app dir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = 'node_modules/@datadog/mobile-react-native';
export const ANDROID = `${PACKAGE}/android/src/main/kotlin/com/datadog/reactnative/DdSdkImplementation.kt`;
export const IOS = `${PACKAGE}/ios/Sources/DdSdkImplementation.swift`;

const RUM_ANCHOR = '        configBuilder.trackFrustrations(configuration.trackFrustrations ?: true)\n';
// After the site: useSite of the native SDK turns plain HTTP off again.
const CORE_ANCHOR = '        configBuilder.useSite(buildSite(configuration.site))\n';
const IOS_ANCHOR = '            telemetrySampleRate: (configuration.telemetrySampleRate as? NSNumber)?.floatValue ?? 20.0\n';

function insert(source, file, anchor, text, before = false) {
  const count = source.split(anchor).length - 1;
  if (count !== 1) throw new Error(`Expected "${anchor.trim()}" once in ${file}, found it ${count} times`);
  return source.replace(anchor, () => (before ? text + anchor : anchor + text));
}

/** The Kotlin source with the endpoint, and plain HTTP only with it. */
export function addAndroidEndpoint(source) {
  const withEndpoint = insert(
    source,
    ANDROID,
    RUM_ANCHOR,
    '        (configuration.additionalConfig?.get("fixture.rum_endpoint") as? String)?.let {\n' +
      '            configBuilder.useCustomEndpoint(it)\n        }\n',
  );
  return insert(
    withEndpoint,
    ANDROID,
    CORE_ANCHOR,
    '        if (configuration.additionalConfig?.get("fixture.rum_endpoint") != null) {\n' +
      '            com.datadog.android._InternalProxy.allowClearTextHttp(configBuilder)\n        }\n',
  );
}

/** The Swift source with the endpoint. */
export function addIosEndpoint(source) {
  return insert(
    source,
    IOS,
    IOS_ANCHOR,
    '            customEndpoint: (configuration.additionalConfig?["fixture.rum_endpoint"] as? String).flatMap { URL(string: $0) },\n',
    true,
  );
}

// realpath: Node gives import.meta.url with symlinks resolved.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [dir] = process.argv.slice(2);
  if (!dir) throw new Error('Usage: add-reference-v2.0-endpoint.mjs <app dir>');
  for (const [name, change] of [
    [ANDROID, addAndroidEndpoint],
    [IOS, addIosEndpoint],
  ]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
  }
}
