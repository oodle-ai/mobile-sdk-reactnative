import React, { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { catalogue } from '../generated';
import { summarize, useJobs } from '../store';

// The part of each screen that makes the app large: animations that always
// run, figures from the whole store, pictures, and cards with a deep tree.
const PHOTOS = [
  require('../assets/photo-1.png'),
  require('../assets/photo-2.png'),
  require('../assets/photo-3.png'),
  require('../assets/photo-4.png'),
  require('../assets/photo-5.png'),
  require('../assets/photo-6.png'),
  require('../assets/photo-7.png'),
  require('../assets/photo-8.png'),
];
const PICTURES = 24;
const CARDS = 30;
const DEPTH = 15;

function useLoop(duration: number, useNativeDriver: boolean) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(value, { toValue: 1, duration, easing: Easing.linear, useNativeDriver }));
    loop.start();
    return () => loop.stop();
  }, [value, duration, useNativeDriver]);
  return value;
}

/** One animation on the UI thread and one that the JS thread drives. */
function Animations() {
  const spin = useLoop(1200, true);
  const fill = useLoop(2400, false);
  return (
    <View style={styles.animations}>
      <Animated.View style={[styles.spinner, { transform: [{ rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }]} />
      <View style={styles.track}>
        <Animated.View style={[styles.fill, { width: fill.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }]} />
      </View>
    </View>
  );
}

function Figures() {
  const jobs = useJobs();
  const { totals, largest } = useMemo(() => summarize(jobs), [jobs]);
  return (
    <View style={styles.figures}>
      <Text>
        Open {totals.open} · Active {totals.active} · Done {totals.done} · {catalogue.length} products
      </Text>
      {largest.map((j) => (
        <Text key={j.id}>
          {j.id} {j.customer} {j.value}
        </Text>
      ))}
    </View>
  );
}

/** Nested views that stay native views (collapsable={false}). */
function Nested({ depth, children }: { depth: number; children: React.ReactNode }) {
  if (depth === 0) return <>{children}</>;
  return (
    <View collapsable={false} style={depth % 2 ? styles.odd : styles.even}>
      <Nested depth={depth - 1}>{children}</Nested>
    </View>
  );
}

const Cards = React.memo(function Cards() {
  return (
    <>
      <View style={styles.grid}>
        {Array.from({ length: PICTURES }, (_, i) => (
          <Image key={i} source={PHOTOS[i % PHOTOS.length]} style={styles.photo} />
        ))}
      </View>
      {Array.from({ length: CARDS }, (_, i) => {
        const entry = catalogue[i % catalogue.length];
        return (
          <Pressable key={i} onPress={() => undefined} style={styles.card}>
            <Nested depth={DEPTH}>
              <Text>
                {entry?.name} · {entry?.total()}
              </Text>
            </Nested>
          </Pressable>
        );
      })}
    </>
  );
});

export function Board() {
  return (
    <View style={styles.board}>
      <Animations />
      <ScrollView>
        <Figures />
        <Cards />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  board: { flex: 2 },
  animations: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 6, gap: 12 },
  spinner: { width: 18, height: 18, borderRadius: 4, backgroundColor: '#1f6feb' },
  track: { flex: 1, height: 6, backgroundColor: '#e5e7eb' },
  fill: { height: 6, backgroundColor: '#1f6feb' },
  figures: { paddingHorizontal: 16 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 8 },
  photo: { width: '25%', height: 72 },
  card: { marginHorizontal: 16, marginVertical: 4 },
  odd: { padding: 0.5, backgroundColor: '#f2f4f7' },
  even: { padding: 0.5, backgroundColor: '#ffffff' },
});
