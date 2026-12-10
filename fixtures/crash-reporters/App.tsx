import { DdRum, DdSdkReactNative, CoreConfiguration, TrackingConsent, RumActionType, SdkVerbosity, UploadFrequency, BatchSize } from '@datadog/mobile-react-native';
import { OodleRum } from '@oodle-ai/mobile-sdk-reactnative';
import * as SecondReporter from '@sentry/react-native';
import { useEffect, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import Crasher from './modules/crasher';

// The Oodle SDK, the reference SDK and a second crash reporter in one app.
// scripts/compare/crash-reporters.sh sets a scenario on the mock collector:
// the SDKs to start, in order, and the crash or block to make. The names
// of the SDK versions are in scripts/ci/create-crash-fixture.sh.
const host = Platform.OS === 'android' ? '10.0.2.2' : 'localhost';
const server = `http://${host}:4318`;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Scenario = { name: string; order: ('second' | 'reference' | 'oodle')[]; kind: string; ms?: number; gap?: number };

const init = {
  async second() {
    SecondReporter.init({
      dsn: `http://abc123@${host}:4318/1`,
      enableNative: true,
      enableNativeCrashHandling: true,
      tracesSampleRate: 0,
      debug: true,
    });
  },
  async reference() {
    const config = new CoreConfiguration('pub-fixture-placeholder-token', 'test', TrackingConsent.GRANTED, {
      service: 'crash-reporters',
      verbosity: SdkVerbosity.DEBUG,
      uploadFrequency: UploadFrequency.FREQUENT,
      batchSize: BatchSize.SMALL,
      additionalConfiguration: { '_dd.needsClearTextHttp': true },
      rumConfiguration: {
        applicationId: '00000000-0000-0000-0000-000000000000',
        customEndpoint: `${server}/reference/rum`,
        trackInteractions: true,
        trackResources: true,
        trackErrors: true,
        nativeCrashReportEnabled: true,
        appHangThreshold: 2.0,
      },
    });
    await DdSdkReactNative.initialize(config);
  },
  async oodle() {
    OodleRum.init({ instanceId: 'fixture', apiKey: 'fixture-rum-key', endpoint: server, service: 'crash-reporters', flushIntervalMs: 2000, verbosity: 'debug' });
  },
};

async function run(say: (s: string) => void) {
  let s: Scenario;
  try {
    s = await (await fetch(`${server}/fixture/scenario`)).json();
  } catch (e) {
    say('no server ' + e);
    return;
  }
  for (const sdk of s.order) {
    await init[sdk]();
    // By default each SDK installs its native handlers before the next one
    // starts. With no gap, the SDKs start as in an app's startup code.
    if (s.gap !== 0) await wait(1500);
  }
  DdRum.startView('home', 'Home');
  OodleRum.startView('home', 'Home');
  say(`${s.name} ${s.order.join(',')} ${s.kind}`);
  await wait(3000);
  OodleRum.addAction(`scenario:${s.name}`);
  DdRum.addAction(RumActionType.CUSTOM, `scenario:${s.name}`, {});
  await wait(4000);
  fetch(`${server}/fixture/ready?name=${encodeURIComponent(s.name)}`).catch(() => {});
  await wait(500);
  if (s.kind === 'js') setTimeout(() => { throw new Error('Fixture JS fatal'); }, 0);
  else if (s.kind === 'block') Crasher.block(s.ms!);
  else if (s.kind !== 'none') Crasher.crash(s.kind);
}

let started = false;
export default function App() {
  const [text, setText] = useState('starting');
  useEffect(() => {
    if (started) return;
    started = true;
    run(setText);
  }, []);
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <Text>{text}</Text>
      <Pressable onPress={() => {}} style={{ padding: 40 }}><Text>Tap</Text></Pressable>
    </View>
  );
}
