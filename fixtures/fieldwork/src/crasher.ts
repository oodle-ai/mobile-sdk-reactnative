// The native module that makes real faults (a bad memory access, an
// uncaught exception, a blocked main thread). This app has none. The Expo
// fixture replaces this file (fixtures/fieldwork-expo/src/crasher.ts).
export type Crasher = { crash(kind: string): void; block(ms: number): void };

export const crasher: Crasher | undefined = undefined;
