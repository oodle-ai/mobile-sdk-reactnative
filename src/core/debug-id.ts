/**
 * The Debug ID of the JavaScript bundle that runs. The Metro plugin of the
 * SDK (metro/index.js) puts it in the bundle, as a global with the marker
 * by which oodle-rum-upload finds it in the bundle file.
 */
const MARKED_ID = /^oodle-debug-id:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The Debug ID, or '' when the app was built without the plugin. */
export function bundleDebugId(): string {
  const value = (globalThis as { __OODLE_DEBUG_ID__?: unknown }).__OODLE_DEBUG_ID__;
  return typeof value === 'string' ? (MARKED_ID.exec(value)?.[1] ?? '') : '';
}
