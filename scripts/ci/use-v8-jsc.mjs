// Makes the fixture run on V8 on Android and on JavaScriptCore on iOS, in
// place of Hermes. Apps of older React Native versions still use these
// engines. They have other stack formats than Hermes and do not have its
// hooks, so an SDK that works on Hermes can lose data on them.
//
// create-fixture.sh installs react-native-v8 and its V8 build first. The
// changes are the ones of the react-native-v8 readme. It fails if the
// template is not as expected: the app would then run on Hermes, and the
// run would test nothing new.
//
// Usage: use-v8-jsc.mjs <app dir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function replaceOnce(source, what, from, to) {
  const count = source.split(from).length - 1;
  if (count !== 1) throw new Error(`Expected "${from.trim()}" once in ${what}, found it ${count} times`);
  return source.replace(from, () => to);
}

export const gradleProperties = (source) =>
  replaceOnce(source, 'gradle.properties', 'hermesEnabled=true', 'hermesEnabled=false');

/** Without Hermes, the template adds JavaScriptCore, which V8 replaces. */
export const appGradle = (source) =>
  replaceOnce(
    source,
    'app/build.gradle',
    '    signingConfigs {\n',
    '    packagingOptions {\n        exclude "**/libjsc.so"\n    }\n    signingConfigs {\n',
  );

export function mainApplication(source) {
  const flag = '        override val isHermesEnabled: Boolean = BuildConfig.IS_HERMES_ENABLED\n';
  return replaceOnce(
    source,
    'MainApplication.kt',
    flag,
    `${flag}
        override fun getJavaScriptExecutorFactory(): com.facebook.react.bridge.JavaScriptExecutorFactory =
            io.csie.kudo.reactnative.v8.executor.V8ExecutorFactory(
                applicationContext,
                packageName,
                com.facebook.react.modules.systeminfo.AndroidInfoHelpers.getFriendlyDeviceName(),
                useDeveloperSupport)
`,
  );
}

export const podfile = (source) =>
  replaceOnce(
    source,
    'Podfile',
    '    :path => config[:reactNativePath],\n',
    '    :path => config[:reactNativePath],\n    :hermes_enabled => false,\n',
  );

// realpath: Node gives import.meta.url with symlinks resolved.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [dir] = process.argv.slice(2);
  if (!dir) throw new Error('Usage: use-v8-jsc.mjs <app dir>');
  for (const [name, change] of [
    ['android/gradle.properties', gradleProperties],
    ['android/app/build.gradle', appGradle],
    ['android/app/src/main/java/com/oodleexample/MainApplication.kt', mainApplication],
    ['ios/Podfile', podfile],
  ]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
  }
}
