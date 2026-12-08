import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// iOS with native code that compresses and posts uploads.
const posts: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
let answer: () => Promise<string> = async () => JSON.stringify({ status: 202, date: 'Thu, 01 Jan 2026 00:00:00 GMT' });
const endUploadWindow = vi.fn(() => true);
const disk = new Map<string, string>();
(globalThis as unknown as { __oodleNative: unknown }).__oodleNative = {
  endUploadWindow,
  storageGet: (key: string) => disk.get(key) ?? null,
  storageSet: (key: string, value: string) => !!disk.set(key, value),
  storageSetAsync: async (key: string, value: string) => !!disk.set(key, value),
  storageRemove: (key: string) => disk.delete(key) || true,
  postGzip: vi.fn((url: string, headersJson: string, body: string) => {
    posts.push({ url, headers: JSON.parse(headersJson), body });
    return answer();
  }),
};

type Transport = typeof import('../src/core/transport');
let transport: Transport;
let rn: typeof import('./rn-stub');

beforeAll(async () => {
  vi.useFakeTimers();
  rn = await import('./rn-stub');
  (rn.Platform as { OS: string }).OS = 'ios';
  const config = await import('../src/core/config');
  config.setConfig(
    config.resolveConfig({ instanceId: 'inst', apiKey: 'key', endpoint: 'https://c.oodle.ai', service: 'app' }, 'ios').config!,
  );
  transport = await import('../src/core/transport');
});

afterAll(() => {
  (rn.Platform as { OS: string }).OS = 'android';
  vi.useRealTimers();
});

describe('uploads on iOS', () => {
  // gzip in JS, and the base64 copy React Native makes of a binary body,
  // blocked the JS thread on each upload.
  it('gives the uncompressed body to native code, which compresses and posts it', async () => {
    transport.enqueue('events', { session_id: 's1', event_type: 'view' });
    transport.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('https://c.oodle.ai/v1/rum/ingest');
    expect(posts[0].headers).toMatchObject({ 'X-OODLE-INSTANCE': 'inst', 'X-API-KEY': 'key' });
    expect(posts[0].headers[transport.BATCH_ID_HEADER]).toMatch(/^[0-9a-f-]{36}$/);
    // Native code sets Content-Encoding when it compressed the body.
    expect(posts[0].headers['Content-Encoding']).toBeUndefined();
    expect(typeof posts[0].body).toBe('string');
    expect(posts[0].body.split('\n')[2]).toBe('[{"session_id":"s1","event_type":"view"}]');
    expect(transport.pendingCounts().retries).toBe(0);
  });

  it('sends a body again, with the same id, when the collector cannot be reached', async () => {
    posts.length = 0;
    answer = () => Promise.reject(new Error('network error'));
    transport.enqueue('events', { session_id: 's1', event_type: 'action' });
    transport.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.pendingCounts().retries).toBe(1);
    answer = async () => JSON.stringify({ status: 202 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(posts).toHaveLength(2);
    expect(posts[1].headers[transport.BATCH_ID_HEADER]).toBe(posts[0].headers[transport.BATCH_ID_HEADER]);
    expect(transport.pendingCounts().retries).toBe(0);
  });

  it('retries a 503 answer from native code', async () => {
    posts.length = 0;
    answer = async () => JSON.stringify({ status: 503 });
    transport.enqueue('events', { session_id: 's1', event_type: 'error' });
    transport.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toHaveLength(1);
    expect(transport.pendingCounts().retries).toBe(1);
  });
});

describe('the upload window on iOS', () => {
  const ok = async () => JSON.stringify({ status: 202 });

  beforeEach(() => {
    transport.resetTransport();
    endUploadWindow.mockClear();
    posts.length = 0;
    disk.clear();
    answer = ok;
  });

  const outbox = () => disk.get('outbox') ?? '';

  function send(event_type: string) {
    transport.enqueue('events', { session_id: 's1', event_type });
    transport.flush();
  }

  it('ends it soon after the last upload has its answer', async () => {
    let arrive = () => {};
    answer = () => new Promise((resolve) => (arrive = () => resolve(JSON.stringify({ status: 202 }))));
    send('view');
    transport.releaseUploadWindowWhenSent();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(endUploadWindow).not.toHaveBeenCalled();
    arrive();
    await vi.advanceTimersByTimeAsync(transport.RELEASE_QUIET_MS);
    expect(endUploadWindow).toHaveBeenCalledTimes(1);
  });

  it('sends an event queued after the last flush first', async () => {
    transport.releaseUploadWindowWhenSent();
    transport.enqueue('events', { session_id: 's1', event_type: 'resource' });
    await vi.advanceTimersByTimeAsync(transport.RELEASE_QUIET_MS);
    expect(posts).toHaveLength(1);
    expect(endUploadWindow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(transport.RELEASE_QUIET_MS);
    expect(endUploadWindow).toHaveBeenCalledTimes(1);
  });

  it('has a late event on disk while its upload has no answer', async () => {
    answer = () => new Promise(() => {});
    transport.releaseUploadWindowWhenSent();
    transport.enqueue('events', { session_id: 's1', event_type: 'late' });
    await vi.advanceTimersByTimeAsync(transport.RELEASE_QUIET_MS);
    expect(posts).toHaveLength(1);
    expect(outbox()).toContain(posts[0].headers[transport.BATCH_ID_HEADER]);
    expect(outbox()).toContain('late');
  });

  it('sends late events once, then ends it while more events come', async () => {
    transport.releaseUploadWindowWhenSent();
    let onDisk = '';
    endUploadWindow.mockImplementationOnce(() => {
      onDisk = outbox();
      return true;
    });
    for (let i = 0; i < 10; i++) {
      transport.enqueue('events', { session_id: 's1', event_type: `late-${i}` });
      await vi.advanceTimersByTimeAsync(900);
    }
    expect(posts).toHaveLength(1);
    expect(endUploadWindow).toHaveBeenCalledTimes(1);
    // An event that was not sent is on disk when the window ends.
    expect(onDisk).toContain('late-2');
  });

  it('keeps it during the handoff of a fatal error', async () => {
    transport.releaseUploadWindowWhenSent();
    transport.holdSends(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(endUploadWindow).not.toHaveBeenCalled();
  });

  it('keeps it while a body waits to be sent again', async () => {
    answer = async () => JSON.stringify({ status: 503 });
    send('error');
    transport.releaseUploadWindowWhenSent();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(endUploadWindow).not.toHaveBeenCalled();
    answer = ok;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(endUploadWindow).toHaveBeenCalledTimes(1);
  });

  it('does not end it after the app is back', async () => {
    send('view');
    transport.releaseUploadWindowWhenSent();
    transport.keepUploadWindow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(endUploadWindow).not.toHaveBeenCalled();
  });

  it('is released when the app goes to the background, and kept on return', async () => {
    const lifecycle = await import('../src/events/lifecycle');
    lifecycle.installLifecycle({});
    rn.emitAppState('background');
    await vi.advanceTimersByTimeAsync(5000);
    expect(endUploadWindow).toHaveBeenCalledTimes(1);
    rn.emitAppState('active');
    endUploadWindow.mockClear();
    rn.emitAppState('background');
    rn.emitAppState('active');
    await vi.advanceTimersByTimeAsync(5000);
    expect(endUploadWindow).not.toHaveBeenCalled();
    lifecycle.uninstallLifecycle();
  });
});
