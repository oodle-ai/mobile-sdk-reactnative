import { OodleProvider } from '@oodle-ai/mobile-sdk-reactnative';
import React, { type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import type { TelemetryProvider as Provider } from '../config';

// Oodle records taps from a root touch observer. It is there only when
// the Oodle SDK starts, so a launch without Oodle has none of its cost.
// The observer is on a view around the app. Without a view there, Android
// measured the whole window again on many updates of this app, which made
// the main thread of a launch with Oodle look faster than one without. So
// each launch has a view there.
export function TelemetryProvider({ provider, children }: { provider: Provider; children: ReactNode }) {
  return provider === 'oodle' || provider === 'both' ? (
    <OodleProvider>{children}</OodleProvider>
  ) : (
    <View style={styles.root} collapsable={false}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
