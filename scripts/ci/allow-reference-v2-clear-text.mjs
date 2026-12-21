// Lets the Android part of the reference SDK 2.x send to a plain HTTP
// collector, as its 3.x versions do. The mock collector of the compare
// runs is plain HTTP, and the Android SDK refuses plain HTTP unless the
// app allows it. Version 3 reads '_dd.needsClearTextHttp' from the
// additional configuration for this; version 2 passes that key on but
// does not act on it. Without this change, the reference SDK sends no
// event on Android, and the compare runs have nothing to compare.
//
// The change adds the same check that version 3 has, so it acts only
// when the app sets the key, that is, never for the runs that send to
// the real servers. It fails if the source is not as expected, so a new
// 2.x version cannot silently skip it.
//
// Usage: allow-reference-v2-clear-text.mjs <app dir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SOURCE = path.join(
  'node_modules/@datadog/mobile-react-native/android/src/main/kotlin/com/datadog/reactnative',
  'DdSdkNativeInitialization.kt',
);

// The last setting of the SDK configuration builder in version 2.
const ANCHOR =
  '        configBuilder.setBatchProcessingLevel(buildBatchProcessingLevel(configuration.batchProcessingLevel))\n';

const CHECK = `
        if (additionalConfig?.get("_dd.needsClearTextHttp") == true) {
            com.datadog.android._InternalProxy.allowClearTextHttp(configBuilder)
        }
`;

/** The source with the check added after the anchor. Throws when the anchor is not there exactly once. */
export function allowClearText(source) {
  const count = source.split(ANCHOR).length - 1;
  if (count !== 1) {
    throw new Error(`Expected the batch processing setting once in ${SOURCE}, found it ${count} times`);
  }
  return source.replace(ANCHOR, ANCHOR + CHECK);
}

// realpath: Node gives import.meta.url with symlinks resolved.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [dir] = process.argv.slice(2);
  if (!dir) throw new Error('Usage: allow-reference-v2-clear-text.mjs <app dir>');
  const file = path.join(dir, SOURCE);
  fs.writeFileSync(file, allowClearText(fs.readFileSync(file, 'utf8')));
}
