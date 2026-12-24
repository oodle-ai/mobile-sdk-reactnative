import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync, strFromU8 } from 'fflate';

// The app start time: which launch a view measures, and from when.

type Row = Record<string, any>;

const PROCESS_START = Date.parse('2026-12-23T10:00:00Z');
const sent: Row[] = [];
let launches: Array<string | null>;
let sdk: typeof import('../src/index');
let emitAppState: (state: string) => void;

/** Starts the SDK `afterMs` after the process. `takeLaunch` false is native code that has no such method. */
async function start(afterMs: number, takeLaunch = true, os: 'android' | 'ios' = 'android') {
  vi.resetModules();
  vi.setSystemTime(PROCESS_START + afterMs);
  const store = new Map<string, string>();
  (globalThis as Row).__oodleNative = {
    getDeviceInfo: () => JSON.stringify({ osName: 'Android', processStartMs: PROCESS_START }),
    storageGet: (k: string) => store.get(k) ?? null,
    storageSet: (k: string, v: string) => (store.set(k, v), true),
    storageRemove: (k: string) => store.delete(k),
    storageSetAsync: async (k: string, v: string) => (store.set(k, v), true),
    ...(takeLaunch ? { takeLaunch: () => (launches.length ? launches.shift() : '{}') } : {}),
  };
  const rn = (await import('react-native')) as unknown as { emitAppState: (s: string) => void; Platform: { OS: string } };
  rn.Platform.OS = os;
  ({ emitAppState } = rn);
  sdk = await import('../src/index');
  const transport = await import('../src/core/transport');
  transport.setPoster(async (_url, _headers, body) => {
    const lines = (typeof body === 'string' ? body : strFromU8(gunzipSync(body))).split('\n').map((l) => JSON.parse(l));
    for (let i = 1; i < lines.length; i += 2) if (lines[i].type === 'events') sent.push(...lines[i + 1]);
    return { status: 202, rateLimits: null };
  });
  sdk.OodleRum.init({ instanceId: 'i', apiKey: 'k', endpoint: 'https://i.collector.oodle.ai', service: 'shop' });
}

const launch = (type: string, startMs: number, savedState = false) => JSON.stringify({ type, startMs, savedState });
/** The last update of each view, in the order that the views started. */
async function views(): Promise<Row[]> {
  await vi.advanceTimersByTimeAsync(1000);
  sdk.OodleRum.flush();
  await vi.advanceTimersByTimeAsync(10);
  const byId = new Map<string, Row>();
  for (const e of sent) if (e.event_type === 'view') byId.set(e.view_id, { ...byId.get(e.view_id), ...e });
  return [...byId.values()];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  sent.length = 0;
  launches = [];
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as Row).__oodleNative;
});

describe('the app start time', () => {
  it('is from the start of the process for a cold start, on the first view only', async () => {
    launches = [launch('cold', PROCESS_START)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(100);
    sdk.OodleRum.startView('cart', 'Cart');
    const [home, cart] = await views();
    expect(home).toMatchObject({ app_start_type: 'cold' });
    expect(home.app_start_ms).toBeGreaterThanOrEqual(800);
    expect(home.app_start_ms).toBeLessThan(900);
    expect(home.app_start_has_saved_state).toBeUndefined();
    expect(cart.app_start_ms).toBeUndefined();
  });

  it('is from the start of the activity when the process ran before', async () => {
    launches = [launch('warm', PROCESS_START + 40_000)];
    await start(40_500);
    sdk.OodleRum.startView('home', 'Home');
    const [home] = await views();
    expect(home.app_start_type).toBe('warm');
    expect(home.app_start_ms).toBeGreaterThanOrEqual(500);
    expect(home.app_start_ms).toBeLessThan(600);
  });

  it('is known also when the process ran for hours', async () => {
    launches = [launch('warm', PROCESS_START + 7_200_000)];
    await start(7_200_400);
    sdk.OodleRum.startView('home', 'Home');
    expect((await views())[0].app_start_type).toBe('warm');
  });

  it('says that Android had ended the app', async () => {
    launches = [launch('cold', PROCESS_START, true)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    expect((await views())[0]).toMatchObject({ app_start_type: 'cold', app_start_has_saved_state: 1 });
  });

  it('is measured again on a new view when the activity had ended, and the first view keeps its own', async () => {
    launches = [launch('cold', PROCESS_START)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(1000);
    sdk.OodleRum.reportAppFullyDisplayed();
    emitAppState('background');
    await vi.advanceTimersByTimeAsync(30_000);
    launches = [launch('warm', Date.now())];
    await vi.advanceTimersByTimeAsync(300);
    emitAppState('active');
    // React mounts the new screen after the app is active.
    await vi.advanceTimersByTimeAsync(1000);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(200);
    sdk.OodleRum.reportAppFullyDisplayed();
    const all = await views();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ app_screen_name: 'Home', app_start_type: 'cold', view_is_active: 0 });
    expect(all[1]).toMatchObject({ app_screen_name: 'Home', app_start_type: 'warm', view_is_active: 1 });
    expect(all[0].app_ttfd_ms).toBeGreaterThanOrEqual(1800);
    expect(all[1].app_start_ms).toBeGreaterThanOrEqual(1300);
    expect(all[1].app_start_ms).toBeLessThan(1400);
    expect(all[1].app_ttfd_ms).toBeGreaterThanOrEqual(1500);
    expect(all[1].app_ttfd_ms).toBeLessThan(1600);
  });

  it('is until the first frame when the app does not start a view for its new screen', async () => {
    launches = [launch('cold', PROCESS_START)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(1000);
    emitAppState('background');
    await vi.advanceTimersByTimeAsync(30_000);
    launches = [launch('warm', Date.now() - 300)];
    emitAppState('active');
    await vi.advanceTimersByTimeAsync(6000);
    const all = await views();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ app_screen_name: 'Home', app_start_type: 'warm' });
    expect(all[1].app_start_ms).toBeLessThan(400);
  });

  it('starts no view when the app leaves again before its new screen', async () => {
    launches = [launch('cold', PROCESS_START)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(1000);
    emitAppState('background');
    launches = [launch('warm', Date.now())];
    emitAppState('active');
    await vi.advanceTimersByTimeAsync(1000);
    emitAppState('background');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await views()).toHaveLength(1);
  });

  it('is not measured on a return to an activity that still runs', async () => {
    launches = [launch('cold', PROCESS_START)];
    await start(800);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(1000);
    emitAppState('background');
    await vi.advanceTimersByTimeAsync(30_000);
    emitAppState('active');
    const all = await views();
    expect(all).toHaveLength(1);
    expect(all[0].app_start_type).toBe('cold');
  });

  it('waits for the launch when a view started before the app had an activity', async () => {
    await start(800);
    emitAppState('background');
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(20_000);
    launches = [launch('warm', Date.now())];
    emitAppState('active');
    const all = await views();
    expect(all).toHaveLength(1);
    expect(all[0].app_start_type).toBe('warm');
    expect(all[0].app_start_ms).toBeLessThan(100);
  });

  it.each([
    ['has no such method', false],
    ['does not know', true],
  ])('is from the start of the process when native code %s', async (_name, takeLaunch) => {
    launches = [null, null, null];
    await start(800, takeLaunch);
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(100);
    sdk.OodleRum.startView('cart', 'Cart');
    const [home, cart] = await views();
    expect(home.app_start_type).toBe('cold');
    expect(home.app_start_ms).toBeGreaterThanOrEqual(800);
    expect(cart.app_start_type).toBeUndefined();
  });
});

describe('the app start time on iOS', () => {
  const active = (afterMs: number) =>
    JSON.stringify({ type: 'cold', startMs: PROCESS_START, shownAtMs: PROCESS_START + afterMs });

  it('ends when the app became active, not when a game opens its first screen', async () => {
    launches = [active(2900)];
    await start(20_000, true, 'ios');
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(100);
    sdk.OodleRum.startView('cart', 'Cart');
    const [home, cart] = await views();
    expect(home).toMatchObject({ app_start_type: 'cold', app_start_ms: 2900 });
    expect(cart.app_start_ms).toBeUndefined();
  });

  it('is on the first view also when that opens after minutes in the game', async () => {
    launches = [active(2900)];
    await start(600_000, true, 'ios');
    sdk.OodleRum.startView('home', 'Home');
    expect((await views())[0].app_start_ms).toBe(2900);
  });

  it('comes to a view that started before the app was active', async () => {
    await start(500, true, 'ios');
    sdk.OodleRum.startView('home', 'Home');
    await vi.advanceTimersByTimeAsync(300);
    launches = [active(800)];
    emitAppState('active');
    const all = await views();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ app_start_type: 'cold', app_start_ms: 800 });
  });

  it('keeps the view that started in the background, and gives it the time', async () => {
    await start(500, true, 'ios');
    sdk.OodleRum.startView('home', 'Home');
    emitAppState('background');
    await vi.advanceTimersByTimeAsync(3000);
    launches = [active(3500)];
    emitAppState('active');
    const all = await views();
    expect(all).toHaveLength(1);
    expect(all[0].app_start_ms).toBe(3500);
  });

  it('has none when the app became active minutes after the process started', async () => {
    launches = [active(300_000)];
    await start(301_000, true, 'ios');
    sdk.OodleRum.startView('home', 'Home');
    expect((await views())[0].app_start_ms).toBeUndefined();
  });
});
