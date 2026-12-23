import { getConfig } from '../core/config';
import { guard, guarded } from '../core/guard';
import { INTERNAL_REQUEST } from '../core/internal';
import { newTraceIds, tracingHeaders } from '../core/tracing';
import { actionIdOf, requestEnded, requestStarted, type ActionScope } from './action-scope';
import { emit } from './emit';
import { recordClientSpan } from './spans';
import { viewRequestEnded, viewRequestStarted, type ViewRequests } from './view-state';

/** What a request belongs to: the tap that caused it, and the view that it loads. */
interface Cause {
  action: ActionScope | null;
  view: ViewRequests | null;
}

function startCause(): Cause {
  return { action: requestStarted(), view: viewRequestStarted() };
}

interface Trace {
  traceId: string;
  spanId: string;
  /**
   * True when this SDK, or the reference SDK, started the trace: the request
   * then gets a client span (recordClientSpan). A traceparent that the
   * app set comes from its own tracer, which sends that span.
   */
  client: boolean;
}

const NO_TRACE: Trace = { traceId: '', spanId: '', client: false };

/** The header and value that a RUM SDK's Datadog propagator adds to a request it traces. */
const ORIGIN_HEADER = 'x-datadog-origin';
const ORIGIN_RUM = 'rum';

interface TrackedXHR {
  [INTERNAL_REQUEST]?: boolean;
  /** The XHR of a fetch call, which the fetch wrapper records. */
  __oodleFetch?: boolean;
  /** The trace of the XHR of a fetch call, for the fetch wrapper. */
  __oodleTrace?: Trace;
  __oodle?: {
    method: string;
    url: string;
    headers: Map<string, string>;
  };
  /** The request context of the reference SDK's XHR tracking (@datadog/mobile-react-native). */
  _datadog_xhr?: { tracingAttributes?: { tracingStrategy?: string } };
}

type XHRProto = {
  open: (...args: unknown[]) => void;
  send: (body?: unknown) => void;
  setRequestHeader: (name: string, value: string) => void;
};

let originals: XHRProto | null = null;

type Fetch = (input: unknown, init?: Record<string, unknown>) => Promise<FetchResponse>;
interface FetchResponse {
  status: number;
  headers?: { get?: (name: string) => string | null };
}

let originalFetch: Fetch | null = null;
/**
 * More than zero while the app's fetch call runs. React Native's fetch
 * polyfill opens and sends its XMLHttpRequest within that call, so an XHR
 * opened then belongs to a fetch that this module already records.
 */
let fetchDepth = 0;
/** The XHR that the fetch call in progress opened, if it opened one. */
let fetchXhr: XMLHttpRequest | null = null;
/**
 * True when a fetch call of the app opened an XHR. React Native's own
 * fetch (whatwg-fetch) also marks itself with `polyfill`; a fetch that
 * another library wraps does not, so the first call shows it.
 */
let fetchOpenedXhr = false;

/** True when the app's fetch runs on XHR, so its requests are traced on their XHR. */
function fetchRunsOnXhr(): boolean {
  return fetchOpenedXhr || (originalFetch as unknown as { polyfill?: unknown } | null)?.polyfill === true;
}

/**
 * True when the reference SDK's XHR tracking will add its own trace headers to this
 * request. It adds them on send and does not check for headers that are
 * already set, so a request that Oodle also traced would carry two
 * traceparents. Oodle then adds none, and records the reference SDK's trace.
 */
function referenceTraces(xhr: TrackedXHR): boolean {
  const strategy = xhr._datadog_xhr?.tracingAttributes?.tracingStrategy;
  return typeof strategy === 'string' && strategy !== 'DISCARD';
}

/**
 * The trace of the traceparent that the reference SDK set, when it is sampled.
 * The reference SDK sends its client span to its own backend, so Oodle sends
 * one with the same ids.
 */
function traceOf(headers: Map<string, string>): Trace {
  const parent = parseTraceparent(headers.get('traceparent') ?? '');
  return parent?.sampled ? { traceId: parent.traceId, spanId: parent.spanId, client: true } : NO_TRACE;
}

function now(): number {
  const p = (globalThis as unknown as { performance?: { now?: () => number } }).performance;
  return typeof p?.now === 'function' ? p.now() : Date.now();
}

/** The trace of a W3C `traceparent` header (version 00), or null. */
export function parseTraceparent(
  value: string,
): { traceId: string; spanId: string; sampled: boolean } | null {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(value.trim());
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1].toLowerCase(), spanId: m[2].toLowerCase(), sampled: (parseInt(m[3], 16) & 1) === 1 };
}

/** The URL without query string or fragment. */
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut >= 0 ? url.slice(0, cut) : url;
}

/** Above this length, a text body counts as one byte for each character. */
const MAX_COUNTED_CHARS = 1_000_000;

/** The UTF-8 size of a string in bytes, without a copy of it. */
export function utf8Bytes(s: string): number {
  if (s.length > MAX_COUNTED_CHARS) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      // A surrogate pair is one character of 4 bytes.
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * The size of the response body in bytes, as the reference SDK gives it: the
 * Content-Length header, or else the size of the body that the XHR read.
 * A chunked or compressed response has no Content-Length. A `json` or
 * `document` body is not measured: a copy to measure it costs more than
 * the value is worth.
 */
function xhrResponseSize(xhr: XMLHttpRequest): number {
  try {
    const len = parseInt(xhr.getResponseHeader?.('content-length') ?? '', 10);
    if (len > 0) return len;
    const body = xhr.response as { size?: unknown; byteLength?: unknown } | null;
    switch (xhr.responseType) {
      case '':
      case 'text':
        return typeof xhr.responseText === 'string' ? utf8Bytes(xhr.responseText) : 0;
      case 'blob':
        return typeof body?.size === 'number' ? body.size : 0;
      case 'arraybuffer':
        return typeof body?.byteLength === 'number' ? body.byteLength : 0;
      default:
        return 0;
    }
  } catch {
    // The body or a header can throw after an abort.
    return 0;
  }
}

function isCollectorUrl(url: string): boolean {
  const endpoint = getConfig()?.endpoint;
  return Boolean(endpoint && url.startsWith(endpoint));
}

/**
 * Records XMLHttpRequest and fetch. React Native's own fetch runs on
 * XHR, but Expo (SDK 52 and later) replaces the global fetch with a native
 * one, which does not, so fetch is wrapped too. An XHR that a fetch call
 * opens is left to the fetch wrapper (fetchDepth), so a request is
 * recorded once whichever fetch the app has.
 */
export function installResourceTracking() {
  installFetchTracking();
  const XHR = (globalThis as unknown as { XMLHttpRequest?: { prototype: XHRProto } })
    .XMLHttpRequest;
  if (!XHR || originals) return;
  const proto = XHR.prototype;
  originals = { open: proto.open, send: proto.send, setRequestHeader: proto.setRequestHeader };
  const orig = originals;

  // In each wrapper the SDK's work runs in guard(), and the app's call
  // runs outside it: a failure in the SDK leaves the request as it was.
  proto.open = function (this: TrackedXHR, ...args: unknown[]) {
    guard(() => {
      const method = typeof args[0] === 'string' ? args[0].toUpperCase() : 'GET';
      const url = typeof args[1] === 'string' ? args[1] : String(args[1] ?? '');
      this.__oodle = { method, url, headers: new Map<string, string>() };
      if (fetchDepth > 0) {
        this.__oodleFetch = true;
        fetchXhr = this as unknown as XMLHttpRequest;
      }
    });
    return orig.open.apply(this, args);
  };

  proto.setRequestHeader = function (this: TrackedXHR, name: string, value: string) {
    guard(() => this.__oodle?.headers.set(String(name).toLowerCase(), String(value)));
    return orig.setRequestHeader.call(this, name, value);
  };

  proto.send = function (this: TrackedXHR & XMLHttpRequest, body?: unknown) {
    const afterSend = guard(() => beforeXhrSend(this, orig), null);
    try {
      return orig.send.call(this, body);
    } finally {
      if (afterSend) guard(afterSend);
    }
  };
}

/**
 * The SDK's work before an XHR of the app is sent: trace headers, and the
 * listeners that record it. Gives the work to do after the send, or null.
 */
function beforeXhrSend(xhr: TrackedXHR & XMLHttpRequest, orig: XHRProto): (() => void) | null {
  const info = xhr.__oodle;
  const config = getConfig();
  if (!info || xhr[INTERNAL_REQUEST] || !config || isCollectorUrl(info.url)) return null;

  // Trace headers go on the XHR, also for a fetch that runs on XHR: here
  // the headers that another SDK sets on the XHR are seen. When the reference SDK
  // will add its own, Oodle adds none and reads the reference SDK's after it set
  // them: before the send when the reference SDK's tracking wraps Oodle's, in the
  // send when Oodle's wraps the reference SDK's (it sets them through the
  // setRequestHeader above).
  const reference = referenceTraces(xhr);
  let trace = reference
    ? NO_TRACE
    : traceRequest(info.url, info.headers, (k, v) => orig.setRequestHeader.call(xhr, k, v));
  const readReferenceTrace = () => {
    if (reference) trace = traceOf(info.headers);
  };

  if (xhr.__oodleFetch) {
    // The fetch wrapper records this request, with this trace.
    return () => {
      readReferenceTrace();
      xhr.__oodleTrace = trace;
    };
  }

  const start = now();
  const cause = startCause();
  let reported = false;
  // The app cancelled the request (abort fires before loadend).
  let aborted = false;
  const done = () => {
    if (reported) return;
    reported = true;
    const status = xhr.status || 0;
    const duration = Math.round(now() - start);
    emitResource(info.method, info.url, status, duration, xhrResponseSize(xhr), 'xhr', trace, cause, aborted);
  };
  const onAbort = () => {
    aborted = true;
  };
  try {
    xhr.addEventListener('abort', guarded(onAbort));
    xhr.addEventListener('loadend', guarded(done));
  } catch {
    // older XHR without addEventListener: fall back to readyState
    const prev = xhr.onreadystatechange;
    xhr.onreadystatechange = function (this: XMLHttpRequest, ev: Event) {
      guard(() => {
        if (this.readyState === 4) done();
      });
      if (prev) return (prev as (e: Event) => unknown).call(this, ev);
    } as XMLHttpRequest['onreadystatechange'];
  }
  return readReferenceTrace;
}

/**
 * Adds the trace headers of a request to a host in allowedTracingUrls,
 * or reads the trace of a traceparent the app or another tracing SDK
 * already set; that header is kept, so RUM links to the same backend
 * trace. Gives the trace that the resource records.
 */
function traceRequest(
  url: string,
  headers: Map<string, string>,
  setHeader: (name: string, value: string) => void,
): Trace {
  const config = getConfig();
  const existing = headers.get('traceparent');
  if (existing !== undefined) {
    const parent = parseTraceparent(existing);
    if (!parent?.sampled) return NO_TRACE;
    // The reference SDK's fetch tracking wraps Oodle's fetch when it is set
    // up after Oodle, so its trace headers are already in the call. Its RUM
    // origin header tells them from the app's own tracer: the reference SDK
    // sends its client span to its own backend, so Oodle sends one with the
    // same ids. A traceparent that the app set gets no span.
    return { traceId: parent.traceId, spanId: parent.spanId, client: headers.get(ORIGIN_HEADER) === ORIGIN_RUM };
  }
  const rule = config?.tracingUrls.find((r) => r.test(url));
  if (!config || !rule) return NO_TRACE;
  const ids = newTraceIds(config.traceSampleRate);
  for (const [k, v] of Object.entries(tracingHeaders(ids, rule.propagators))) {
    if (!headers.has(k)) setHeader(k, v);
  }
  return ids.sampled ? { traceId: ids.traceId, spanId: ids.spanId, client: true } : NO_TRACE;
}

function emitResource(
  method: string,
  url: string,
  status: number,
  duration: number,
  size: number,
  type: string,
  trace: Trace,
  cause: Cause,
  aborted = false,
) {
  requestEnded(cause.action);
  viewRequestEnded(cause.view);
  const actionId = actionIdOf(cause.action);
  const data: Record<string, unknown> = {
    event_type: 'resource',
    // The URL as the app requested it, with its query string, as in
    // Other mobile RUM SDKs. An app removes tokens from it in beforeSend.
    url_full: url,
    http_request_method: method,
    http_response_status_code: status,
    resource_duration_ms: duration,
    http_response_body_size: size,
    resource_type: type,
  };
  const rate = getConfig()?.traceSampleRate;
  if (rate !== undefined) data.trace_sample_rate = rate;
  if (actionId) data.action_id = actionId;
  if (trace.traceId) {
    data.trace_id = trace.traceId;
    data.span_id = trace.spanId;
  }
  // A request is not user activity: an app that polls would keep its
  // session open, or start a new one, with nobody using it.
  emit(data, false);
  if (trace.client) {
    recordClientSpan({
      traceId: trace.traceId,
      spanId: trace.spanId,
      method,
      url,
      status,
      durationMs: duration,
      aborted,
    });
  }
  // A request the app cancelled did not fail: it is not a network error.
  if (status === 0 && !aborted) {
    emit(
      {
      event_type: 'error',
      // The message has no query string, so that the errors of one
      // endpoint group together. The full URL is in url_full.
      exception_message: `${method} ${stripQuery(url)} failed: network error`,
      exception_type: 'NetworkError',
      exception_stacktrace: '',
      error_source: 'network',
      error_is_crash: 0,
        url_full: url,
        http_request_method: method,
        ...(actionId ? { action_id: actionId } : null),
      },
      false,
    );
  }
}

type HeadersLike = {
  forEach?: (fn: (value: string, key: string) => void) => void;
  set?: (name: string, value: string) => void;
};

/** The URL, method and headers of a fetch call's arguments. */
function fetchRequest(
  input: unknown,
  init: Record<string, unknown> | undefined,
): { url: string; method: string; headers: HeadersLike | Record<string, string> | undefined } {
  const req = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  const url =
    typeof input === 'string'
      ? input
      : req && typeof req.url === 'string'
        ? req.url
        : String((req as { href?: unknown } | null)?.href ?? input ?? '');
  const method = String(init?.method ?? req?.method ?? 'GET').toUpperCase();
  const headers = (init?.headers ?? req?.headers) as HeadersLike | Record<string, string> | undefined;
  return { url, method, headers };
}

function headerMap(headers: HeadersLike | Record<string, string> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!headers) return out;
  if (typeof (headers as HeadersLike).forEach === 'function') {
    (headers as HeadersLike).forEach!((v, k) => out.set(k.toLowerCase(), v));
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers as unknown as Array<[string, string]>) out.set(String(k).toLowerCase(), String(v));
  } else {
    for (const [k, v] of Object.entries(headers)) out.set(k.toLowerCase(), String(v));
  }
  return out;
}

function installFetchTracking() {
  const g = globalThis as unknown as { fetch?: Fetch };
  const original = g.fetch;
  if (typeof original !== 'function' || originalFetch) return;
  originalFetch = original;

  g.fetch = function (this: unknown, input: unknown, init?: Record<string, unknown>) {
    const call = (args: Record<string, unknown> | undefined) => {
      fetchDepth++;
      try {
        return original.call(this, input, args);
      } finally {
        fetchDepth--;
      }
    };
    // The SDK's work runs in guard(), and the app's fetch outside it: a
    // failure in the SDK leaves the call, its result and its error as
    // they were.
    const plan = guard(() => planFetch(input, init), null);
    if (!plan) return call(init);

    const start = now();
    const cause = guard(startCause, { action: null, view: null });
    // React Native's own fetch opens an XHR during the call. Expo's native
    // fetch does not. As in the reference SDK, a request that runs on XHR is an
    // `xhr` resource, and its size comes from the body that the XHR read.
    fetchXhr = null;
    let pending: Promise<FetchResponse>;
    let xhr: XMLHttpRequest | null = null;
    try {
      pending = call(plan.args);
      xhr = fetchXhr;
    } catch (e) {
      const failed = fetchXhr as XMLHttpRequest | null;
      guard(() => {
        const t = (failed as TrackedXHR | null)?.__oodleTrace ?? plan.trace;
        emitResource(plan.method, plan.url, 0, Math.round(now() - start), 0, failed ? 'xhr' : 'fetch', t, cause);
      });
      throw e;
    } finally {
      fetchXhr = null;
    }
    // A fetch that another library replaced can give something that is not a promise.
    if (typeof pending?.then !== 'function') return pending;
    if (xhr) fetchOpenedXhr = true;
    const type = xhr ? 'xhr' : 'fetch';
    // The trace that the request carries: from its XHR, or added here.
    const trace = () => (xhr as TrackedXHR | null)?.__oodleTrace ?? plan.trace;
    return pending.then(
      (res) => {
        guard(() => {
          let size = 0;
          try {
            size = parseInt(res?.headers?.get?.('content-length') ?? '', 10) || 0;
          } catch {
            // a response without readable headers
          }
          if (!size && xhr) size = xhrResponseSize(xhr);
          emitResource(plan.method, plan.url, res?.status ?? 0, Math.round(now() - start), size, type, trace(), cause);
        });
        return res;
      },
      (err: unknown) => {
        guard(() =>
          emitResource(plan.method, plan.url, 0, Math.round(now() - start), 0, type, trace(), cause, isAbort(err, plan.args)),
        );
        throw err;
      },
    );
  } as Fetch;
}

/**
 * The SDK's work before a fetch of the app: the request, and its
 * arguments with trace headers added. Null when the SDK does not record
 * the request.
 */
function planFetch(
  input: unknown,
  init: Record<string, unknown> | undefined,
): { url: string; method: string; args: Record<string, unknown> | undefined; trace: Trace } | null {
  const config = getConfig();
  const { url, method, headers } = fetchRequest(input, init);
  if (!config || !url || isCollectorUrl(url)) return null;

  // A fetch that runs on XHR gets its trace headers on its XHR (the XHR
  // hook above). Only a fetch that does not, as Expo's native fetch, gets
  // them here.
  const onXhr = fetchRunsOnXhr();
  const map = headerMap(headers);
  const added: Record<string, string> = {};
  const trace = onXhr
    ? NO_TRACE
    : traceRequest(url, map, (k, v) => {
        added[k] = v;
      });
  let args = init;
  if (Object.keys(added).length > 0) {
    // A copy of the headers with the trace headers added; the app's own
    // objects are not changed.
    const merged: Record<string, string> = {};
    map.forEach((v, k) => (merged[k] = v));
    Object.assign(merged, added);
    args = { ...(init ?? {}), headers: merged };
  }
  return { url, method, args, trace };
}

/** True when a fetch failed because the app aborted it (AbortController). */
function isAbort(err: unknown, init: Record<string, unknown> | undefined): boolean {
  if (err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError') return true;
  const signal = init?.signal as { aborted?: unknown } | undefined;
  return signal?.aborted === true;
}

export function uninstallResourceTracking() {
  fetchOpenedXhr = false;
  if (originalFetch) {
    (globalThis as unknown as { fetch?: Fetch }).fetch = originalFetch;
    originalFetch = null;
  }
  const XHR = (globalThis as unknown as { XMLHttpRequest?: { prototype: XHRProto } })
    .XMLHttpRequest;
  if (!XHR || !originals) return;
  XHR.prototype.open = originals.open;
  XHR.prototype.send = originals.send;
  XHR.prototype.setRequestHeader = originals.setRequestHeader;
  originals = null;
}
