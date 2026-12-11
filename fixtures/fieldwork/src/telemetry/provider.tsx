import { OodleProvider } from '@oodle-ai/mobile-sdk-reactnative';
import React, { type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import type { TelemetryProvider as Provider } from '../config';

// Oodle records taps from a root touch observer. It is there only when
// the Oodle SDK starts, so a launch without Oodle has none of its cost.
// The scenario chooses the SDKs after the first render. The root must keep
// its element type then: with another type, React builds the whole screen
// again, and only the launches with Oodle paid that in their start time.
// So the root is always a View. OodleProvider, called as a function (it
// uses only refs), gives the View with the observer.
// Without a view around the app, Android measured the whole window again
// on many updates of this app, so each launch has a view there.
export function TelemetryProvider({ provider, children }: { provider: Provider; children: ReactNode }) {
  const observed = OodleProvider({ children });
  return provider === 'oodle' || provider === 'both' ? (
    observed
  ) : (
    <View style={styles.root} collapsable={false}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
