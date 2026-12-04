import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

/**
 * Makes a screen heavy for the cost runs (ROWS, scripts/compare/soak.sh).
 * The list is not virtualized, so each row is a native view that the SDKs
 * see: its press handler, and its place in a replay snapshot.
 */
export function Rows({ count }: { count: number }) {
  return (
    <ScrollView style={styles.list}>
      {Array.from({ length: count }, (_, i) => (
        <Pressable key={i} onPress={() => undefined} style={styles.row}>
          <View style={styles.dot} />
          <Text>Item {i + 1}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 8 },
  dot: { width: 16, height: 16, borderRadius: 8, backgroundColor: '#ccc', marginRight: 8 },
});
