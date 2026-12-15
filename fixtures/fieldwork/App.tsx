import React, { useEffect, useState } from 'react';
import { Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { runAutopilot, type Tab } from './src/autopilot';
import { runCrashCase } from './src/crash-case';
import { demoUser } from './src/model';
import { Board } from './src/screens/Board';
import { Comms } from './src/screens/Comms';
import { Home } from './src/screens/Home';
import { More } from './src/screens/More';
import { Rows } from './src/screens/Rows';
import { touched } from './src/vitals';
import { Orders } from './src/screens/Orders';
import { installNativeFetch } from './src/native-fetch';
import { fetchScenario, NO_SCENARIO, reportReady, runScenario, type Scenario } from './src/scenario';
import { setSdkSettings, type TelemetryProvider as Provider } from './src/config';
import { currentProvider, setReferenceFirst, setProvider, telemetry } from './src/telemetry';
import { setOodleOff } from './src/telemetry/oodle';
import { setReferenceDebug } from './src/telemetry/reference';
import { TelemetryProvider } from './src/telemetry/provider';

const TABS: Tab[] = ['Home', 'Orders', 'Comms', 'More'];

// The Fieldwork One demo, made as large as a real app: tabs, one
// telemetry interface for both SDKs, a profile that starts a new session,
// a view per tab, and on each screen a board (screens/Board.tsx) with a
// large store, animations, pictures and deep trees.
export default function App() {
  const [tab, setTab] = useState<Tab>('Home');
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState('Starting');
  const [scenario, setScenario] = useState<Scenario>(NO_SCENARIO);
  // Not known until the scenario is read: it can choose the SDKs.
  const [provider, setProviderState] = useState<Provider | undefined>(undefined);

  useEffect(() => {
    // CI scenarios (scripts/ci/scenarios.sh, scripts/compare/) choose the
    // SDKs, their start order and replay, so the scenario is read before
    // the SDKs start.
    fetchScenario()
      .then(async (s) => {
        setScenario(s);
        // A crash case starts the SDKs itself, and runs nothing else.
        if (s.crash) {
          await runCrashCase(s.name, s.crash, setStatus);
          return;
        }
        setReferenceFirst(s.order === 'reference-first');
        setReferenceDebug(s.debug === true);
        setSdkSettings(s.settings);
        setOodleOff(s.oodleOff ?? []);
        // Before the SDKs start, as Expo puts its fetch in place before
        // the app's code runs: the SDKs wrap the fetch that they find.
        if (s.fetch === 'native') installNativeFetch();
        if (s.provider) setProvider(s.provider);
        setProviderState(currentProvider());
        setStatus(await telemetry.initialize(true, s.replay));
        await telemetry.user(demoUser);
        setReady(true);
      })
      .catch((e) => {
        setStatus(`Telemetry failed: ${String(e)}`);
        setReady(true);
      });
  }, []);

  useEffect(() => {
    if (ready) telemetry.view(`tab-${tab}`, tab);
  }, [ready, tab]);

  // After the first view started: the end of the start time of a launch.
  useEffect(() => {
    if (ready) reportReady(scenario);
  }, [ready, scenario]);

  // A scenario run replaces the autopilot, so that each run sends only
  // the events its checks look for.
  useEffect(() => {
    if (!ready) return undefined;
    if (scenario.name !== 'none') return runScenario(scenario, setTab);
    return runAutopilot(setTab);
  }, [ready, scenario]);

  return (
    <TelemetryProvider provider={provider ?? 'none'}>
      <SafeAreaView style={styles.root}>
        <StatusBar barStyle="dark-content" />
        <Text style={styles.status} accessibilityLabel="Telemetry status">
          {status}
        </Text>
        <View style={styles.body}>
          {tab === 'Home' && <Home onOpenOrders={() => setTab('Orders')} />}
          {tab === 'Orders' && <Orders />}
          {tab === 'Comms' && <Comms />}
          {tab === 'More' && <More />}
          {/* A new board on each tab, so a screen change renders all of it. */}
          {scenario.still ? null : <Board key={tab} />}
          {/* A new list on each tab, so a screen change renders all of it. */}
          {scenario.rows ? <Rows key={tab} count={scenario.rows} /> : null}
        </View>
        <View style={styles.tabs}>
          {TABS.map((t) => (
            <Pressable key={t} accessibilityRole="tab" accessibilityLabel={t} onTouchEnd={touched} onPress={() => setTab(t)} style={styles.tab}>
              <Text style={[styles.tabText, t === tab && styles.active]}>{t}</Text>
            </Pressable>
          ))}
        </View>
      </SafeAreaView>
    </TelemetryProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'white' },
  status: { fontSize: 12, color: '#777', paddingHorizontal: 16, paddingTop: 8 },
  body: { flex: 1 },
  tabs: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderColor: '#ccc' },
  tab: { flex: 1, padding: 14, alignItems: 'center' },
  tabText: { color: '#666' },
  active: { color: '#1f6feb', fontWeight: '700' },
});
