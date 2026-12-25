import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain JS module of the CI scripts.
import { describeUnknown, unknownUploadFields } from '../scripts/collector-fields.mjs';
import { gunzipSync, strFromU8 } from 'fflate';

// The fields that the reference SDK has and Oodle got later: what a tap
// caused, the detail of a crash, the device, the session and the frames.

type Row = Record<string, any>;

const store = new Map<string, string>();
const PROCESS_START = Date.parse('2026-12-23T10:00:00Z');
let pendingCrash: string | null = null;
let nativeEvents: Row[] = [];
let vitals: Row = {};
let deviceState: Row = {};
let longTaskThreshold = 0;

(globalThis as Row).__oodleNative = {
  getDeviceInfo: () =>
    JSON.stringify({
      brand: 'Apple',
      model: 'iPhone17,1',
      osName: 'iOS',
      osVersion: '26.1',
      processStartMs: PROCESS_START,
      arch: 'arm64',
      totalMemoryBytes: 8e9,
      cpuCount: 6,
      lowRam: false,
      timeZone: 'Asia/Kolkata',
      locales: ['en-IN', 'hi-IN', 7],
      osBuild: '23B85',
    }),
  storageGet: (k: string) => store.get(k) ?? null,
  storageSet: (k: string, v: string) => (store.set(k, v), true),
  storageRemove: (k: string) => store.delete(k),
  storageSetAsync: async (k: string, v: string) => (store.set(k, v), true),
  enableCrashReporting: () => true,
  consumePendingCrash: () => pendingCrash,
  startWatchdog: () => true,
  drainNativeEvents: () => {
    const out = JSON.stringify(nativeEvents);
    nativeEvents = [];
    return out;
  },
  setLongTaskThreshold: (ms: number) => ((longTaskThreshold = ms), true),
  startVitals: () => true,
  stopVitals: () => true,
  collectVitals: () => {
    const out = JSON.stringify(vitals);
    vitals = {};
    return out;
  },
  getDeviceState: () => JSON.stringify(deviceState),
  getConnectivity: () => 'cellular',
  captureWireframes: async () => '{"unchanged":true}',
};

/** A request of the app that the test ends when it wants. */
class FakeXHR {
  readyState = 0;
  status = 0;
  private listeners: Record<string, Array<() => void>> = {};
  open() {
    this.readyState = 1;
  }
  setRequestHeader() {}
  getResponseHeader() {
    return null;
  }
  addEventListener(name: string, fn: () => void) {
    (this.listeners[name] ??= []).push(fn);
  }
  removeEventListener() {}
  send() {}
  finish(status = 200) {
    this.status = status;
    this.readyState = 4;
    for (const name of ['readystatechange', 'load', 'loadend']) for (const fn of this.listeners[name] ?? []) fn();
  }
}
(globalThis as Row).XMLHttpRequest = FakeXHR;
let globalHandler: (e: unknown, fatal?: boolean) => void = () => {};
(globalThis as Row).ErrorUtils = {
  getGlobalHandler: () => globalHandler,
  setGlobalHandler: (h: typeof globalHandler) => (globalHandler = h),
};

const sent: Row[] = [];
const envelopes: Array<{ header: Row; sections: Array<{ type: string; head: Row; items: Row[] }> }> = [];
let sdk: typeof import('../src/index');
let actions: typeof import('../src/events/actions');
let errors: typeof import('../src/events/errors');
let transport: typeof import('../src/core/transport');

const of = (type: string) => sent.filter((e) => e.event_type === type);
const flush = async (ms = 6000) => {
  await vi.advanceTimersByTimeAsync(ms);
  sdk.OodleRum.flush();
  await vi.advanceTimersByTimeAsync(10);
};
const pressable = (label: string) => ({
  _targetInst: { type: { displayName: 'Pressable' }, memoizedProps: { onPress: () => {}, accessibilityLabel: label }, return: null },
});
const tap = (label: string) => {
  const t = Date.now();
  actions.recordTap(pressable(label), { x: 1, y: 1, t }, { x: 1, y: 1, t });
};
const request = (url: string) => {
  const xhr = new (globalThis as Row).XMLHttpRequest();
  xhr.open('GET', `https://api.shop.test/${url}`);
  xhr.send();
  return xhr as FakeXHR;
};
const lastView = (name: string) => of('view').filter((v) => v.app_screen_name === name).pop() as Row;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: PROCESS_START + 1000 });
  store.set(
    'last_context',
    JSON.stringify({ session_id: 'old', sampled: true, view_id: 'v', tags: {}, process_start_ms: PROCESS_START - 60_000 }),
  );
  pendingCrash = JSON.stringify({
    timestamp: PROCESS_START - 20_000,
    type: 'SIGSEGV',
    message: 'boom',
    stack: '0 Shop 0x01 pay + 1',
    source: 'ios',
    threads: [{ name: 'main', crashed: true, stack: '0 Shop' }, { name: 'net', crashed: false, stack: 'x'.repeat(99_000) }],
    binary_images: [{ name: 'Shop', uuid: 'U' }],
    meta: { code: 'SEGV_MAPERR', address: '0x10' },
  });
  sdk = await import('../src/index');
  actions = await import('../src/events/actions');
  errors = await import('../src/events/errors');
  transport = await import('../src/core/transport');
  transport.setPoster(async (_url, _headers, body) => {
    const lines = (typeof body === 'string' ? body : strFromU8(gunzipSync(body))).split('\n').map((l) => JSON.parse(l));
    if (lines.length < 2) return { status: 200, rateLimits: null };
    const env = { header: lines[0], sections: [] as (typeof envelopes)[0]['sections'] };
    for (let i = 1; i < lines.length; i += 2) {
      env.sections.push({ type: lines[i].type, head: lines[i], items: lines[i + 1] });
      if (lines[i].type === 'events') sent.push(...lines[i + 1]);
    }
    envelopes.push(env);
    return { status: 202, rateLimits: null };
  });
  sdk.OodleRum.init({
    instanceId: 'i',
    apiKey: 'k',
    endpoint: 'https://i.collector.oodle.ai',
    service: 'shop',
    traceSampleRate: 40,
    sendClientSpans: false,
    sessionReplay: { sampleRate: 25, textAndInputPrivacy: 'mask-all-inputs' },
  });
});

afterAll(() => vi.useRealTimers());
beforeEach(() => {
  sent.length = 0;
});

describe('the crash of the last run', () => {
  it('has its threads, images, signal and time since the start of that run', async () => {
    await flush();
    const [crash] = of('error');
    expect(crash).toMatchObject({ session_id: 'old', error_source_type: 'ios', error_time_since_app_start_ms: 40_000 });
    // The second thread does not fit, and the report says so.
    expect(JSON.parse(crash.error_threads)).toEqual([{ name: 'main', crashed: true, stack: '0 Shop' }]);
    expect(JSON.parse(crash.error_binary_images)).toEqual([{ name: 'Shop', uuid: 'U' }]);
    expect(JSON.parse(crash.error_meta)).toEqual({ code: 'SEGV_MAPERR', address: '0x10', truncated: true });
  });
});

describe('what a tap caused', () => {
  it('links requests, errors and long tasks to the tap, and gives its loading time', async () => {
    sdk.OodleRum.startView('cart', 'Cart');
    await vi.advanceTimersByTimeAsync(500);
    tap('Pay');
    const slow = request('pay');
    await vi.advanceTimersByTimeAsync(300);
    sdk.OodleRum.addError(new Error('card refused'));
    await vi.advanceTimersByTimeAsync(400);
    // The tap waits in the queue for its request, also in a flush of the timer.
    transport.flush();
    await vi.advanceTimersByTimeAsync(10);
    expect(of('action')).toHaveLength(0);
    slow.finish();
    await vi.advanceTimersByTimeAsync(500);
    request('later').finish();
    // Native code reports it after the tap ended, with its start time.
    nativeEvents = [{ type: 'long_task', timestamp: Date.now() - 900, duration_ms: 250, frozen: false }];
    await flush();

    const [action] = of('action');
    expect(action).toMatchObject({ action_text: 'Pay', action_resource_count: 1, action_error_count: 1, is_frustration: 0 });
    expect(action.action_loading_time_ms).toBeGreaterThanOrEqual(700);
    expect(action.action_loading_time_ms).toBeLessThan(800);
    const resource = (name: string) => of('resource').find((r) => r.url_full.endsWith(name)) as Row;
    expect(resource('pay').action_id).toBe(action.action_id);
    expect(resource('later').action_id).toBeUndefined();
    expect(of('error')[0].action_id).toBe(action.action_id);
    expect(of('long_task').find((l) => l.thread_name === 'main')).toMatchObject({
      action_id: action.action_id,
      long_task_duration_ms: 250,
      long_task_is_frozen_frame: 0,
    });
  });

  it('ends a tap whose request does not end, and a tap that nothing follows has no loading time', async () => {
    tap('Stream');
    request('stream');
    await vi.advanceTimersByTimeAsync(6000);
    tap('Quiet');
    await flush();
    expect(of('action').map((a) => [a.action_text, a.action_loading_time_ms])).toEqual([
      ['Stream', 5000],
      ['Quiet', 0],
    ]);
  });

  it('links a request that the press handler starts before the touch ends', async () => {
    const React = (await import('react')).default;
    let xhr: FakeXHR | undefined;
    const el = React.createElement('View', { onPress: () => (xhr = request('early')) }) as unknown as { props: Row };
    const t = Date.now();
    actions.touchStarted();
    el.props.onPress();
    actions.touchEnded(pressable('Early'), { x: 1, y: 1, t }, { x: 1, y: 1, t: t + 5 });
    xhr?.finish();
    // A touch that became a scroll is no action, so its request has no id.
    await vi.advanceTimersByTimeAsync(1000);
    const t2 = Date.now();
    actions.touchStarted();
    el.props.onPress();
    actions.touchEnded(pressable('Early'), { x: 1, y: 1, t: t2 }, { x: 1, y: 300, t: t2 + 5 });
    xhr?.finish();
    await flush();
    const [action, ...more] = of('action');
    expect(more).toEqual([]);
    expect(of('resource').map((r) => r.action_id)).toEqual([action.action_id, undefined]);
  });
});

describe('the detail of a view', () => {
  it('has its timings, frames, sample rates, and the state of the device', async () => {
    deviceState = { batteryLevel: 0.456, lowPowerMode: true, screenBrightness: 0.5, cellularSubtype: 'nr', carrierName: 'Jio' };
    await vi.advanceTimersByTimeAsync(31_000);
    const React = (await import('react')).default;
    const el = React.createElement('View', { onPress: () => {} }) as unknown as { props: Row };
    const t = Date.now();
    actions.touchStarted();
    actions.touchEnded(pressable('Open list'), { x: 1, y: 1, t }, { x: 1, y: 1, t });
    el.props.onPress();
    await vi.advanceTimersByTimeAsync(80);
    const at = Date.now();
    sdk.OodleRum.startView('list', 'List');
    const data = request('items');
    vitals = {
      duration_ms: 10_000,
      refresh_rate_avg: 58,
      js_refresh_rate_avg: 55.55,
      js_refresh_rate_min: 20,
      js_refresh_rate_max: 60,
      slow_frame_ms: 500,
      slow_frames: [[at + 100, 200], [at + 900, 300], 'bad', [null, 1]],
    };
    await vi.advanceTimersByTimeAsync(350);
    data.finish();
    await flush();
    const view = lastView('List');
    expect(view).toMatchObject({
      view_interaction_to_next_view_ms: 80,
      view_network_settled_ms: 350,
      js_refresh_rate_avg: 55.6,
      js_refresh_rate_min: 20,
      js_refresh_rate_max: 60,
      view_slow_frames: '[[100,200],[900,300]]',
      session_sample_rate: 100,
      replay_sample_rate: 25,
      trace_sample_rate: 40,
      session_is_active: 1,
      session_start_reason: 'app_launch',
      view_crash_count: 0,
      device_battery_level: 0.46,
      device_low_power_mode: 1,
      device_screen_brightness: 0.5,
      network_connection_subtype: 'nr',
      network_carrier_name: 'Jio',
      host_arch: 'arm64',
      device_memory_total_bytes: 8e9,
      device_cpu_count: 6,
      device_time_zone: 'Asia/Kolkata',
      device_locales: 'en-IN,hi-IN',
      os_build_id: '23B85',
    });
    expect(longTaskThreshold).toBe(200);
    // An action has the hardware, not the state that changes.
    expect(of('action')[0]).toMatchObject({ host_arch: 'arm64' });
    expect(of('action')[0].device_battery_level).toBeUndefined();
  });

  it('waits for a request that its screen started just before the view, and for no older one', async () => {
    const poll = request('poll');
    await vi.advanceTimersByTimeAsync(200);
    const data = request('orders');
    await vi.advanceTimersByTimeAsync(1);
    sdk.OodleRum.startView('orders', 'Orders');
    await vi.advanceTimersByTimeAsync(40);
    data.finish();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(lastView('Orders').view_network_settled_ms).toBe(40);
    sdk.OodleRum.startView('next', 'Next');
    await vi.advanceTimersByTimeAsync(300);
    poll.finish();
    await flush();
    expect(lastView('Next').view_network_settled_ms).toBeUndefined();
  });

  it('has no time from a press that opened another view', async () => {
    sdk.OodleRum.startView('auto', 'Auto');
    await flush();
    expect(lastView('Auto').view_interaction_to_next_view_ms).toBeUndefined();
    expect(lastView('Auto').view_network_settled_ms).toBeUndefined();
  });
});

describe('errors and sessions', () => {
  it('gives a JS error the Debug ID of its bundle, and a native one none', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    (globalThis as Row).__OODLE_DEBUG_ID__ = `oodle-debug-id:${id}`;
    try {
      sdk.OodleRum.addError(new Error('from the bundle'));
      nativeEvents = [{ type: 'app_hang', timestamp: Date.now(), duration_ms: 2500, stack: '0 Shop' }];
      await flush();
    } finally {
      delete (globalThis as Row).__OODLE_DEBUG_ID__;
    }
    sdk.OodleRum.addError(new Error('built without the plugin'));
    await flush();
    const idOf = (message: string) => of('error').find((e) => e.exception_message === message)?.error_debug_id;
    expect(idOf('from the bundle')).toBe(id);
    expect(idOf('built without the plugin')).toBeUndefined();
    const hang = of('error').filter((e) => e.error_source === 'app_hang').pop();
    expect(hang).toBeDefined();
    expect(hang).not.toHaveProperty('error_debug_id');
  });

  it('gives the layer of an error and its time since the start of the app', async () => {
    sdk.OodleRum.addError(new Error('js'));
    nativeEvents = [
      { type: 'app_hang', timestamp: Date.now(), duration_ms: 2500, stack: '0 Shop', threads: [{ name: 'main', crashed: true, stack: '0 Shop' }] },
    ];
    const since = Date.now() - PROCESS_START;
    await flush();
    const js = of('error').find((e) => e.exception_message === 'js') as Row;
    expect(js).toMatchObject({ error_source_type: 'react-native', error_time_since_app_start_ms: since });
    const hang = of('error').find((e) => e.error_source === 'app_hang') as Row;
    expect(hang).toMatchObject({ error_source_type: 'ios', exception_stacktrace: '0 Shop' });
    expect(JSON.parse(hang.error_threads)).toHaveLength(1);
  });

  it('closes the view of a stopped session as not active, and gives the reason of the next one', async () => {
    sdk.OodleRum.startView('end', 'End');
    await vi.advanceTimersByTimeAsync(100);
    sdk.OodleRum.stopSession();
    await flush();
    const closed = lastView('End');
    expect(closed).toMatchObject({ view_is_active: 0, session_is_active: 0 });
    sdk.OodleRum.startView('again', 'Again');
    await flush();
    const next = lastView('Again');
    expect(next.session_id).not.toBe(closed.session_id);
    expect(next).toMatchObject({ session_start_reason: 'explicit_stop', session_is_active: 1 });
  });

  it('counts a fatal JS error on its view before the app ends', async () => {
    errors.addError(new Error('fatal'), undefined, 'source', true);
    await flush();
    expect(lastView('Again')).toMatchObject({ view_crash_count: 1 });
  });

  it('has only fields that the collector stores', () => {
    const unknown = envelopes.map((e) =>
      describeUnknown(unknownUploadFields(e.header, e.sections.map((s) => ({ type: s.type, head: s.head, items: s.items })))),
    );
    expect(envelopes.length).toBeGreaterThan(0);
    expect(unknown.filter(Boolean)).toEqual([]);
  });
});
