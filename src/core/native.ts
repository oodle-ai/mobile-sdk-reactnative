import { Dimensions, Platform } from 'react-native';
import NativeOodleRum, { type Spec } from '../specs/NativeOodleRum';
import { logger } from './logger';

export interface DeviceInfo {
  brand: string;
  model: string;
  osName: string;
  osVersion: string;
  appVersion: string;
  appBuild: string;
  bundleId: string;
  deviceType: 'mobile' | 'tablet' | 'other';
  screenWidth: number;
  screenHeight: number;
  scale: number;
  locale: string;
  /** Wall clock time the process started, or 0 when unknown. */
  processStartMs: number;
  // Not from native code that is older than this JS (an OTA update).
  /** iOS started the process before the user opened the app. */
  prewarmed?: boolean;
  /** `host.arch` of OpenTelemetry: arm64, arm32, amd64, x86. */
  arch?: string;
  totalMemoryBytes?: number;
  cpuCount?: number;
  lowRam?: boolean;
  timeZone?: string;
  locales?: string[];
  osBuild?: string;
}

/** The state of the device that changes while the app runs. Native code leaves out what it does not know. */
export interface DeviceState {
  /** 0 to 1. */
  batteryLevel?: number;
  lowPowerMode?: boolean;
  /** 0 to 1. */
  screenBrightness?: number;
  /** `network.connection.subtype` of OpenTelemetry (lte, nr), on a cellular network. */
  cellularSubtype?: string;
  carrierName?: string;
}

/** The user opened the app, and it had no screen before. */
export interface AppLaunch {
  /** cold: the process started for it. warm: the process ran before. */
  type: 'cold' | 'warm';
  /** Wall clock time the launch started: the process (cold) or the activity (warm). */
  startMs: number;
  /** Android had ended the app in the background, and gave it its saved state. */
  savedState: boolean;
  /** Wall clock time the launch ended, where native code knows it (iOS: the app became active). */
  shownAtMs?: number;
}

export interface NativeVitals {
  refresh_rate_avg?: number;
  refresh_rate_min?: number;
  slow_frame_count?: number;
  frozen_frame_count?: number;
  memory_avg_bytes?: number;
  memory_max_bytes?: number;
  cpu_ms_per_sec?: number;
  /** The frame rate of the JS thread. */
  js_refresh_rate_avg?: number;
  js_refresh_rate_min?: number;
  js_refresh_rate_max?: number;
  /** The time of all slow and frozen frames. */
  slow_frame_ms?: number;
  /** The first slow and frozen frames: [start (wall clock, ms), duration (ms)]. */
  slow_frames?: unknown;
}

/** The detail that native code adds to a crash, an ANR or a hang. */
export interface NativeCrashDetail {
  /** Each thread: { name, crashed, state?, stack }. */
  threads?: unknown;
  /** iOS: the images that the stacks name: { name, uuid, arch, load_address, max_address, is_system }. */
  binary_images?: unknown;
  /** { signal?, code?, address?, process?, truncated? } */
  meta?: unknown;
}

export interface NativeEvent extends NativeCrashDetail {
  type: 'anr' | 'app_hang' | 'memory_warning' | 'long_task';
  timestamp: number;
  duration_ms?: number;
  message?: string;
  stack?: string;
  /** A long task that was a frozen frame. */
  frozen?: boolean;
}

export interface NativeCrash extends NativeCrashDetail {
  timestamp: number;
  type: string;
  message: string;
  stack: string;
  /**
   * Where the crash was seen: the JVM or iOS handlers, the system exit
   * record (`native`, `anr`), or the iOS hang watchdog (`app_hang`).
   */
  source: 'android' | 'ios' | 'native' | 'anr' | 'app_hang';
}

const mod: Spec | null = NativeOodleRum ?? null;

let warned = false;

/**
 * True when the native module is linked. Expo Go, web and unit tests run
 * without it; the SDK then works from JS alone, without replay, crash
 * capture or vitals.
 */
export function hasNative(): boolean {
  if (!mod && !warned) {
    warned = true;
    logger.warn(
      'Native module OodleRum is not linked. Rebuild the app after ' +
        'installing the package. Running without replay, crash capture ' +
        'and vitals.',
    );
  }
  return mod !== null;
}

function parse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The JSON object that native code gave, or null. Native code of another
 * version (an over-the-air JS update) can give another form.
 */
function parseObject(raw: unknown): Record<string, unknown> | null {
  const v = typeof raw === 'string' ? parse<unknown>(raw, null) : null;
  return isObject(v) ? v : null;
}

/** The objects of a JSON array that native code gave; [] for another form. */
function parseObjects(raw: unknown): Array<Record<string, unknown>> {
  const v = typeof raw === 'string' ? parse<unknown>(raw, null) : null;
  return Array.isArray(v) ? v.filter(isObject) : [];
}

function call<T>(fn: (m: Spec) => T, fallback: T): T {
  if (!mod) return fallback;
  try {
    return fn(mod);
  } catch (e) {
    logger.debug('native call failed', e);
    return fallback;
  }
}

function jsDeviceInfo(): DeviceInfo {
  const { width, height, scale } = Dimensions.get('window');
  const constants = (Platform as unknown as {
    constants?: Record<string, unknown>;
  }).constants;
  const isPad = Boolean(
    (Platform as unknown as { isPad?: boolean }).isPad,
  );
  return {
    brand: String(constants?.Brand ?? constants?.Manufacturer ?? ''),
    model: String(constants?.Model ?? ''),
    osName: Platform.OS === 'ios' ? 'iOS' : Platform.OS === 'android' ? 'Android' : Platform.OS,
    osVersion: String(Platform.Version ?? ''),
    appVersion: '',
    appBuild: '',
    bundleId: '',
    deviceType: isPad || Math.min(width, height) >= 600 ? 'tablet' : 'mobile',
    screenWidth: width,
    screenHeight: height,
    scale,
    locale: '',
    processStartMs: 0,
  };
}

let deviceInfo: DeviceInfo | null = null;

export function getDeviceInfo(): DeviceInfo {
  if (deviceInfo) return deviceInfo;
  const fallback = jsDeviceInfo();
  const raw = call((m) => m.getDeviceInfo(), '');
  deviceInfo = { ...fallback, ...(parseObject(raw) as Partial<DeviceInfo> | null) };
  return deviceInfo;
}

const memory = new Map<string, string>();

export const storage = {
  get(key: string): string | null {
    if (!mod) return memory.get(key) ?? null;
    const v = call((m) => m.storageGet(key), null);
    return typeof v === 'string' ? v : null;
  },
  set(key: string, value: string): boolean {
    if (!mod) {
      memory.set(key, value);
      return true;
    }
    return call((m) => m.storageSet(key, value), false);
  },
  /**
   * Writes on a native background thread, for large values on paths that
   * can wait. Falls back to a synchronous write.
   */
  setAsync(key: string, value: string): void {
    if (!mod) {
      memory.set(key, value);
      return;
    }
    if (typeof mod.storageSetAsync !== 'function') {
      call((m) => m.storageSet(key, value), false);
      return;
    }
    try {
      mod.storageSetAsync(key, value).catch(() => undefined);
    } catch (e) {
      logger.debug('native call failed', e);
    }
  },
  remove(key: string): void {
    if (!mod) {
      memory.delete(key);
      return;
    }
    call((m) => m.storageRemove(key), false);
  },
  getJSON<T>(key: string, fallback: T): T {
    return parse(storage.get(key), fallback);
  },
  setJSON(key: string, value: unknown): boolean {
    try {
      return storage.set(key, JSON.stringify(value));
    } catch {
      return false;
    }
  },
  /** setJSON on a native background thread (setAsync). */
  setJSONAsync(key: string, value: unknown): void {
    let raw: string;
    try {
      raw = JSON.stringify(value);
    } catch {
      return;
    }
    storage.setAsync(key, raw);
  },
};

export interface NativePostResult {
  status: number;
  rateLimits: string | null;
  date: string | null;
}

export const native = {
  /** False on an app whose native code is older than this JS (an OTA update). */
  canPostGzip(): boolean {
    return mod !== null && typeof mod.postGzip === 'function';
  },
  postGzip(url: string, headers: Record<string, string>, body: string): Promise<NativePostResult> {
    if (!mod || typeof mod.postGzip !== 'function') return Promise.reject(new Error('native module missing'));
    try {
      return mod.postGzip(url, JSON.stringify(headers), body).then((raw) => {
        const r = parse<{ status?: unknown; rateLimits?: unknown; date?: unknown }>(raw, {});
        return {
          status: typeof r.status === 'number' ? r.status : 0,
          rateLimits: typeof r.rateLimits === 'string' ? r.rateLimits : null,
          date: typeof r.date === 'string' ? r.date : null,
        };
      });
    } catch (e) {
      return Promise.reject(e);
    }
  },
  // Native code older than this JS (an OTA update) ends the window by its timer.
  endUploadWindow: () => call((m) => (typeof m.endUploadWindow === 'function' ? m.endUploadWindow() : false), false),
  enableCrashReporting: () => call((m) => m.enableCrashReporting(), false),
  consumePendingCrash: (): NativeCrash | null => {
    const c = parseObject(call((m) => m.consumePendingCrash(), null));
    return c && typeof c.type === 'string' ? (c as unknown as NativeCrash) : null;
  },
  startWatchdog: (ms: number) => call((m) => m.startWatchdog(ms), false),
  // Native code older than this JS (an OTA update) has no stop methods.
  stopWatchdog: () => call((m) => (typeof m.stopWatchdog === 'function' ? m.stopWatchdog() : false), false),
  drainNativeEvents: (): NativeEvent[] =>
    parseObjects(call((m) => m.drainNativeEvents(), '[]')).filter(
      (e) => typeof e.type === 'string' && typeof e.timestamp === 'number',
    ) as unknown as NativeEvent[],
  setLongTaskThreshold: (ms: number) =>
    call((m) => (typeof m.setLongTaskThreshold === 'function' ? m.setLongTaskThreshold(ms) : false), false),
  getDeviceState: (): DeviceState =>
    (parseObject(call((m) => (typeof m.getDeviceState === 'function' ? m.getDeviceState() : null), null)) ?? {}) as DeviceState,
  /** The launch since the last call, null for none, or undefined when native code does not know. */
  takeLaunch: (): AppLaunch | null | undefined => {
    const l = parseObject(call((m) => (typeof m.takeLaunch === 'function' ? m.takeLaunch() : null), null));
    if (!l) return undefined;
    if ((l.type !== 'cold' && l.type !== 'warm') || typeof l.startMs !== 'number' || !(l.startMs > 0)) return null;
    return {
      type: l.type,
      startMs: l.startMs,
      savedState: l.savedState === true,
      ...(typeof l.shownAtMs === 'number' && l.shownAtMs >= l.startMs ? { shownAtMs: l.shownAtMs } : {}),
    };
  },
  startVitals: () => call((m) => m.startVitals(), false),
  stopVitals: () => call((m) => (typeof m.stopVitals === 'function' ? m.stopVitals() : false), false),
  collectVitals: (): NativeVitals => (parseObject(call((m) => m.collectVitals(), '{}')) ?? {}) as NativeVitals,
  getConnectivity: () => {
    const v = call((m) => m.getConnectivity(), 'unknown');
    return typeof v === 'string' ? v : 'unknown';
  },
  captureWireframes(options: unknown): Promise<string> {
    if (!mod) return Promise.reject(new Error('native module missing'));
    try {
      return mod.captureWireframes(JSON.stringify(options));
    } catch (e) {
      return Promise.reject(e);
    }
  },
};

/** Test hook: forget the cached device info. */
export function resetNativeCache() {
  deviceInfo = null;
  memory.clear();
}
