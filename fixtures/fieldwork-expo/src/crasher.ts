// The native module of the crash reporter fixture
// (fixtures/crash-reporters/modules), which create-expo-fixture.sh copies.
import Native from '../modules/crasher';

export type Crasher = { crash(kind: string): void; block(ms: number): void };

export const crasher: Crasher | undefined = Native;
