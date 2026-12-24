// Unhandled promise rejections on the engines that are not Hermes: React
// Native replaces their Promise with the `promise` package.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Global = { HermesInternal?: unknown; ErrorUtils?: unknown };
const g = globalThis as unknown as Global;
const emitted: Array<Record<string, unknown>> = [];

vi.mock('../src/events/emit', async (original) => ({
  ...(await original<typeof import('../src/events/emit')>()),
  emit: (data: Record<string, unknown>) => void emitted.push(data),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PackagePromise = require('promise/setimmediate/es6-extensions') as PromiseConstructor;
const hermes = g.HermesInternal;

beforeEach(() => {
  emitted.length = 0;
  vi.resetModules();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  g.HermesInternal = hermes;
});

describe('unhandled promise rejections', () => {
  it('reports one from the Promise of React Native without Hermes', async () => {
    delete g.HermesInternal;
    const { installErrorTracking } = await import('../src/events/errors');
    installErrorTracking();
    void PackagePromise.reject(new Error('not handled'));
    PackagePromise.reject(new Error('handled')).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3000);
    expect(emitted.map((e) => [e.exception_message, e.error_source, e.error_handling, e.error_is_crash])).toEqual([
      ['not handled', 'promise', 'unhandled', 0],
    ]);
  });

  it('uses the tracker of Hermes when there is one', async () => {
    const enable = vi.fn();
    g.HermesInternal = { enablePromiseRejectionTracker: enable };
    const { installErrorTracking } = await import('../src/events/errors');
    installErrorTracking();
    expect(enable).toHaveBeenCalledTimes(1);
    enable.mock.calls[0]![0].onUnhandled(1, new Error('from Hermes'));
    expect(emitted.map((e) => e.exception_message)).toEqual(['from Hermes']);
  });
});
