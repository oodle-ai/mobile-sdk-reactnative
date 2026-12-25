# Changelog

## Unreleased

- Android 12 and later: a crash in native code has its stack also when the
  system took more than a second to write the crash record, as it can for a
  large app. Before, the SDK sent such a crash without a stack and threads.

## 0.2.1

- Unhandled promise rejections are reported on V8 and JavaScriptCore too.
  Before, the SDK reported them on Hermes only. The SDK now depends on the
  `promise` package, which React Native uses on these engines.
- iOS: the app start time (`app_start_ms`) ends when the app becomes
  active, as that of the reference SDK does. Before, it ended at the first
  view. An app that opens its React Native screens later, such as a game,
  had the time until then in its app start time, or got no app start time
  after one minute.

### Source maps of updates over the air

- New Metro plugin, `withOodleMetroConfig` from
  `@oodle-ai/mobile-sdk-reactnative/metro`. It gives each release bundle a
  Debug ID, which each JS error then has (`error_debug_id`). Without it,
  two updates over the air with one version and build number share one
  source map, the last one uploaded, and older errors can get wrong lines.
- `oodle-rum-upload` reads the Debug ID from the bundle and writes it into
  the source map. `--bundle` can be the path of the bundle file, and
  `--debug-id` gives the ID directly. **It removes a Debug ID of another
  tool from the map that it uploads** (Expo writes one), as the SDK does
  not send that one.

## 0.2.0

The SDK now sends the data that the field comparison with the reference
SDK listed as missing. The collector must have the new fields before an
app uses this version: it drops a field that it does not know.

### React Native 0.73

- The SDK supports React Native 0.73 and later, and apps on the old
  architecture. Before, it needed 0.79 and the New Architecture. The
  oldest iOS version is that of the app's React Native (13.4 for 0.73).

### Taps

- A request, an error or a long task that a tap caused has the
  `action_id` of the tap. The tap has the time until this activity ended
  (`action_loading_time_ms`) and its counts (`action_resource_count`,
  `action_error_count`, `action_long_task_count`). A tap settles when
  nothing happens for 100 ms and no request of it is open, after 5 s at
  most. A tap that has a request open is sent when it settles; it is on
  disk from the start.

### Crashes, ANRs and hangs

- Native crashes, ANRs and app hangs have the stacks of all threads
  (`error_threads`) and the signal code and address (`error_meta`).
- iOS: a crash or a hang has the binary images that its stacks name, with
  UUID and load address (`error_binary_images`), to symbolicate a release
  build with its dSYM. An app hang has the stack of the main thread;
  before, it had none.
- Android 12 and later: a crash in native code has its stack. Before, it
  had only the name of the signal.
- Each error has its layer (`error_source_type`) and the time since the
  app started (`error_time_since_app_start_ms`).

### Performance

- A block of the main thread is a long task too (`thread_name: main`),
  and one of more than 700 ms has `long_task_is_frozen_frame: 1`. **An
  app will see more long tasks than before.** `vitals: false` turns them
  off.
- A view has the frame rate of the JS thread (`js_refresh_rate_*`), its
  slow frames (`view_slow_frames`, `view_slow_frames_rate`), the time from
  the press that opened it (`view_interaction_to_next_view_ms`), the time
  until its first requests ended (`view_network_settled_ms`) and its crash
  count.
- An app start that iOS prewarmed has `app_start_type: warm` and
  `app_start_is_prewarmed: 1`, and no duration.
- Android: a start is warm when the process ran before, for example for a
  push message, and its time is from the start of the activity. **Before,
  such a start was a cold start of up to a minute**, or had no time. A
  launch in a process that still runs has its time too. A return to an app
  that Android had ended has `app_start_has_saved_state: 1`. The SDK adds a
  content provider to the app's manifest for this; it holds no data and is
  not exported.

### Session and device

- Each event has the session sample rate, the reason that the session
  started, and the architecture, memory, CPU count, time zone, locales
  and OS build of the device. A view has the replay and trace sample
  rates.
- Views and errors have the battery level, the low power mode, the
  brightness of the screen, the carrier (Android) and the cellular
  network type. The SDK asks for no permission: on Android it reads the
  network type only when the app already has the phone permission.
- `stopSession()` closes the view as part of the session that ended, with
  `session_is_active: 0`.

## 0.1.13

### Sending

- A tap and the screen that it opens are written to the outbox within
  500 ms. Before, queued events went to disk only after 5 s, or with the
  flush, so an app that ended in the foreground without warning (a
  native crash, the OS) lost the taps just before the end. The reference
  SDK writes each event to disk at once, and kept a tap that Oodle lost
  when the app was ended 2 s after it.

## 0.1.12

### iOS

- The SDK has a privacy manifest (`ios/PrivacyInfo.xcprivacy`). It
  gives the data types that the SDK sends (crashes, performance and
  diagnostic data, taps and screens, the session replay, and the user
  that the app gives with `setUser()`), and the reason for the one
  required-reason API that it uses (`mach_absolute_time`, system boot
  time, 35F9.1). Xcode adds it to the privacy report of the app. No
  data is used for tracking.

### Taps

- Two taps that the user made while the JS thread was busy are now two
  tap actions. React Native gave JS the touches of both taps before
  either press handler ran, and the start of the second touch dropped
  the first one. The reference SDK recorded both (iOS, two tab taps
  during a block of 400 ms). A press now takes an earlier touch only
  when its handler is on the touched element or above it, so a touch
  that pressed nothing is still not a tap.

## 0.1.11

### Replay

- Android: after a walk of the screen that stopped early (a busy main
  thread or the time budget), the next capture walks the screen again,
  also when the screen did not draw since. Before, the views after the
  stop were not in the replay until the screen changed: on a still
  screen, a welcome text was missing for the whole visit.
- After less than 1 s in the background, the replay goes on with the
  changes only, and does not start again with a full snapshot. Android
  pauses an app for some ms when another activity starts over it for a
  moment.

## 0.1.10

### Replay privacy

- The privacy views of other mobile RUM SDKs in the app now apply to the
  replay and to tap actions. They only add masking, and never show more.
  A view that is hidden for another SDK is not recorded (also if an
  `OodlePrivacy` view with `level="allow"` is inside it). A view that
  masks all text and inputs is masked. A view that masks input values
  masks them here. A view that hides touches has no tap position. A
  view that shows its content (no mask, unmask, mask sensitive inputs
  only) changes nothing. An `OodlePrivacy` view with `level="allow"`
  inside a masked view shows its content again, except inside a hidden
  view. The names of other SDKs' action props name a tap that has no
  `oodle-action-name`.
- The SDK finds these views by class name, view tag or method name, not
  by a link to those SDKs. A new version of one of them can change these
  names. On iOS, a view whose settings cannot be read is masked.
- Changed default: a `react-native-svg` drawing is a gray box at every
  text level, unless it is inside `<OodlePrivacy level="allow">`. A chart,
  a code or a signature pad can show the user's data. The icons of an
  app that it draws with `react-native-svg` are gray boxes too: wrap them
  in `OodlePrivacy` with `level="allow"` to record them. Glyphs of icon
  fonts are still recorded.

## 0.1.9

- iOS: a hang that the app does not come back from is reported as a crash
  (`error_source` `app_hang`, `exception_type` `AppHang`) at the next
  start, on the session that hung. Before, only a hang that ended was
  reported. It has no stack, and needs `trackAnrs` (on by default).

## 0.1.8

- Long task detection uses one repeating timer, not a new timer each
  50 ms. What it reports does not change. The saving in JS thread time
  is too small to measure in a whole launch.
- iOS: after a move to the background, the app runs only until the SDK
  has nothing left to send, not for 30 s each time. With the reference
  SDK in the same app, its long task monitor reported slow frames in
  that time as long tasks. A request of the app that ends more than
  about 1 s after the move is recorded only if the app runs again.

## 0.1.7

### Native crashes, ANRs and hangs

- A JVM crash has its own issue. The stack started with the thread
  (`Thread: main`), and Oodle names an issue from the first line of a
  stack, so all the crashes of the main thread were one issue. The stack
  now starts with the exception, and the thread is its last line. The
  crashes of an app that sent the old stack get new issues once.
- iOS: a crash signal goes to the handler that was installed before the
  SDK each time, not the first time only. A handler that deals with the
  signal (a VM, a memory probe) keeps the app running, and no crash is
  sent for it. Before, the second such signal ended the app, and the
  first one was sent as a crash. The SDK also leaves a signal that the
  app ignores as it is: before, that signal ended the app.
- Android: a crash whose causes make a loop is sent. The crash handler
  walked the causes with no end, and the app froze instead of ending.
- A stall that spans a move to the background is not an ANR or a hang.
  A task sent to the main thread just before the system froze the app
  ran only after the app came back, and the time away looked like a
  stall.
- iOS: an app that the system starts in the background (a push, a
  background fetch) has no hang watchdog until it comes to the
  foreground. A new `anrThresholdMs` applies to a watchdog that runs.
- Android: the watchdog and the vitals sampler stop when React Native
  removes the native module (a reload). Nothing paused them after that.

### Changes that alter the counts

- A long task has a more correct duration and start. The SDK finds a
  block of the JS thread from a timer that runs every 50 ms. It gave the
  delay of the timer, which is less than the block by up to 50 ms: in the
  comparison runs a 400 ms block gave 350 to 409 ms. It now gives the
  time since the last tick less 25 ms, which is wrong by at most 25 ms.
  Long tasks are longer by 25 ms on average, and a few more blocks just
  over `longTaskThresholdMs` are long tasks.
- A tap has its label (`action_text`, and the text in `action_name`) when
  session replay is off (`sessionReplay: false`). The default text privacy
  `mask-all` removed the label also when no replay was recorded, so every
  tap was `Pressable`, with no text. With replay on, `mask-all` still
  removes the label, as before.
- A fatal JS error is one crash, also when the process ends with a
  second signal. While React Native removes the JS runtime, the JS thread
  can still run and crash in Hermes (a SIGSEGV just after the error). The
  next start sent that as a second, native crash. Now a native crash of
  any signal within 10 s of a fatal JS error is not sent, as for SIGABRT
  before.
- The time spent on a view (`view_time_spent_ms`) does not include the
  time in the background. A view that the app returns to goes on as one
  view, as before, but its time stops while the app is away. Before, a
  screen left open in the background for an hour had an hour of time on
  it. The closing update of a view that the app left (a new screen or a
  new session after the return) has the time until the app left it.
- Timestamps stay right after a return to the app. The SDK corrects the
  device clock from the `Date` header of the collector's answers. An
  answer that the app read after the OS stopped it in the background
  had a round trip of the time away, and the SDK moved all later
  timestamps back by half of it, until the next answer. Answers with a
  round trip of more than 2 s are not used now.

### A bug in the SDK does not reach the app

- All SDK code that the app's thread runs goes through one guard
  (`src/core/guard.ts`): each method of `OodleRum` and
  `OodleSessionReplay`, each timer, each listener, and the SDK's part of
  each wrapper (fetch, XHR, console, `React.createElement`, press
  handlers, the global error handler). An exception in SDK code is logged
  (the first one as a warning) and the SDK goes on. The app's own
  functions run outside the guard, so their results and errors are as
  before.
- The SDK telemetry has `sdk_internal_errors`: the number of exceptions
  that the guard caught. The app does not crash on them, so this counter
  is how a bug in the SDK shows.
- Fixed: a native module that gives JSON of an unexpected form (`null`,
  a number) made the 5 s ANR timer throw, which ends a release app.
- Fixed: `setUser`, `setTags`, `addFeatureFlag` and `trackNavigation`
  threw into the app for some values (a BigInt, an object whose getters
  throw, a `null` ref). A fetch with a headers object that throws on
  `forEach` threw before the app's fetch ran.
- Fixed: a failed upload could leave a rejected promise, which the SDK's
  own tracker then reported as an unhandled rejection of the app.
- Fixed: a step that failed on the way to the background stopped the
  steps after it, also the outbox write; the events of that moment were
  lost. Each step now runs on its own.
- Fixed: a `Date` header in the year 275760 (from a proxy) made every
  timestamp invalid, and a date of 1970 or 9999 moved the events by years.
  A date outside 2020 to 2100 is not used.
- Android: each callback that the platform calls (lifecycle, the
  watchdog thread, posted blocks, frame callbacks, executor tasks) is
  guarded. The ANR watchdog thread ended the app on an exception other
  than its stop.
- iOS: fixed traps in Swift: a view with a NaN size (the picture key), a
  NaN color component, and a negative byte in the device model name.

### Performance

- Less file work on the JS thread. The session and the saved context
  (the screen and user for a native crash) are written on a native
  background thread. Only the fatal error handler and the way to the
  background write them synchronously, as the outbox. On iOS, these files
  are written without fsync, as on Android: a write still goes through a
  temporary file and a rename, so a process that ends during a write
  leaves the last value. The outbox, the only copy of unsent events, is
  still written with fsync. In the iOS comparison runs, the synchronous
  write was the only native code of the SDK on the JS thread.

## 0.1.6

### Uploads

- The default `flushIntervalMs` is 15000, not 5000. In the comparison runs the SDK sent 5.0 requests per launch
  against the reference SDK's 2.0 to 2.8; the replayed event times of
  these runs give about 2.2 with 15 s. Larger bodies also compress better.
  Events arrive later: the p95 delay goes from about 5 s to about 15 s,
  the same as the reference SDK. The app going to the background, a crash
  and a full batch still send at once. Set `flushIntervalMs` to keep the
  old interval.
- While items wait for a flush, the SDK writes them to its outbox on disk
  every 5 s. An app that ends in the foreground without warning (a native
  crash, the OS) loses at most the last 5 s of events, as before.

### Changes that alter the counts

- A touch is a tap only when it runs a press handler (`onPress`,
  `onLongPress` or `onValueChange`), as in the reference SDK. The SDK
  wraps these props of the elements that React creates. Before, each
  short touch that did not move was a tap, also a touch that only stopped
  a scrolling list. Call `OodleRum.init()` (or render `OodleProvider`)
  before the app renders its screens: an element made before init() is
  tracked only after it renders again.
- An error within 100 ms of a tap makes the tap an error tap, as in the
  reference SDK: the tap has `is_frustration: 1` and
  `action_frustration_types: "error_tap"`. It still counts as an action of
  its view. An error that the press handler sends at once counts too. A
  tap is sent 100 ms after it happens, with the time it happened, or at
  once when the screen changes, the app goes to the background or a crash
  occurs.

### Session Replay

- A text that is one line high is drawn on one line. The replay draws
  text in a browser font that is wider than the app's, and a header title
  wrapped to a second line below its box ("My shift" showed as "My"). On
  iOS, a `UILabel` (a native header title) now sends its lines as the
  device drew them, as React Native text already did.

### Tracing

- With the reference SDK's fetch tracking on and both SDKs running, a
  `fetch` request now gets a client span in Oodle. The reference SDK,
  set up after Oodle, wraps Oodle's fetch and puts its trace headers in
  the call, and Oodle took them for headers that the app set. Its trace in
  Oodle then started at the backend, with no app span and no
  `session.id`. Expo's native fetch does not run on XHR, so this was each
  `fetch` call in an Expo app. Oodle now knows the reference SDK's headers
  by their `x-datadog-origin: rum` header. A `traceparent` that the app
  set still gets no span.

## 0.1.5

### Changes that alter the counts

- A request that runs on XMLHttpRequest is a resource of type `xhr`, as
  in the reference SDK. This includes `fetch` calls in React Native, which
  run on XMLHttpRequest. Only a `fetch` that does not (Expo's native
  fetch) is of type `fetch`. Before, a `fetch` call was always of type
  `fetch`, and an XHR that read a blob was too.
- `http_response_body_size` is the size of the body that the request
  read when the response has no `Content-Length` (a chunked or
  compressed response), as in the reference SDK. Before, it was 0. A
  `json` or `document` body is not measured.

### Tracing

- The SDK sends a client span (OpenTelemetry, kind client) for each
  sampled request that gets trace headers, to `/v1/rum/traces` as
  OTLP/JSON, as the browser SDK does. The app is a service in Oodle APM,
  and its span is the parent of the backend's spans. The span has no query
  string in `url.full`. A request whose traceparent the app set gets none.
  `sendClientSpans: false` turns it off.
- With another RUM SDK in the same app whose XHR tracking adds its trace
  headers without a check for headers that are already set, a request
  carries one `traceparent`. When that SDK traces a request, Oodle now
  adds none and records its trace, so both SDKs link the same backend
  trace. Before, each `fetch` call, and each XHR when the other SDK was
  set up first, carried two traceparents, and the two SDKs linked
  different traces.
- A `fetch` that runs on XMLHttpRequest (React Native's own fetch) gets
  its trace headers on its XHR, not in the fetch call, so the headers that
  other SDKs set on the XHR are seen.

### Privacy

- `url_full` of a resource and of a network error is the URL as the app
  requested it, with its query string, as in other mobile RUM SDKs.
  Before, the SDK removed the query string and fragment. If your URLs can
  hold tokens or personal data, remove them in `beforeSend` (see the
  README). The message of a network error still has no query string.

## 0.1.4

### Changes that alter the counts

- Each launch of the app starts a session of its own, at its first user
  activity, as other mobile RUM SDKs do. The new session links to the last one
  (`session_previous_id`). Before, a session read from storage at launch
  could hold several runs of the app.
- Background work (view refreshes, replay, requests the app makes by
  itself, long tasks, console lines, ANR and hang records) no longer
  starts or extends a session. An app left open on one screen no longer
  starts a new session every 15 minutes.
- A return to the app goes on with the view it left, with its id and
  start, as other mobile RUM SDKs do. Only a session that ended while the app was
  away gives a new view.
- A view open when its session ends (an idle screen, a long time away)
  is closed in that session, with `view_is_active: 0` and its full time
  spent, when the next activity starts a new session. Before, its closing
  update was dropped and the view stayed open.
- A tap is named by the component that has the press handler
  (`Pressable`, `TouchableOpacity`), not by the `View` it renders.

### Privacy

- The default `textAndInputPrivacy` is now `'mask-all'`, as in other
  mobile RUM SDKs (was `'mask-all-inputs'`). Replays show no text of the app
  unless the app allows it. Tap actions then have no text label either:
  a tap is named by its `oodle-action-name` prop, or else by its component
  (`Pressable`). To keep the 0.1.3 behavior, set
  `sessionReplay: { textAndInputPrivacy: 'mask-all-inputs' }`.
- Tap actions follow the replay privacy rules. Inside an `OodlePrivacy`
  view of level `hidden` or `mask`, and anywhere under `mask-all` (except
  in an `allow` view), a tap is named only by its `oodle-action-name` prop
  or its component. The text and the accessibility label of the button
  are not sent. The tap position is not sent there, nor anywhere with
  `touchPrivacy: 'hide'`.
- When consent is withdrawn, a body that was being sent is not queued
  again if it fails, and the replay segment being recorded is dropped.
  Before, both could be sent after consent was granted again.
- A URL prefix in `allowedTracingUrls` matches only where a host or path
  part ends. `https://api.example.com` no longer matches
  `https://api.example.com.evil.net`, so that host does not get trace
  headers.
- The SDK files (outbox, session, saved user, crash) are not in device
  backups. On iOS their directory is excluded from backups. On Android
  they moved to `noBackupFilesDir`; the old directory in `filesDir` is
  deleted.

### Sending

- No event is lost offline or after a crash, and none is sent twice: each
  body has an id (`X-Oodle-Batch-Id`) that stays the same on every send
  and across restarts, and the outbox on disk is removed only when its
  bodies have answers.
- While a failed body backs off, new bodies wait behind it. Before, each
  flush sent a new request while offline. The retry queue stays oldest
  first, so replay segments arrive in the order they were recorded, and
  the oldest bodies are dropped first at the size limit.
- The outbox is written at once when the app goes to the background, not
  on a background queue. A backgrounded app can get too little CPU for
  the queued write to run before the OS ends it, and the events sent on
  the way out were lost.
- The outbox write escapes each body once, not on every write. Offline
  with replay on, this cost the JS thread most.
- A session is counted when `beforeSend` drops its first event: the next
  event carries `session_is_new`.

### Performance

- iOS compresses and posts uploads off the JS thread.
- The replay walk runs in slices of 4 ms on the main thread and is
  serialized off it. A picture is sent once, not with each move.
- The outbox of the last run is read after the first frame.
- The watchdog, vitals and long task timer run only in a sampled session
  in the foreground.

### Fixes

- iOS: when a crash signal comes again after the handler installed before
  the SDK returned, the process now ends instead of looping.
- iOS: a stack overflow crash is recorded. The signal handler runs on an
  alternate stack on the main thread and on the thread that installs it
  (a thread that has one already, from KSCrash, keeps it). The stack of a
  signal crash now comes from the crash context: it starts at the crashing
  instruction and includes the caller of a leaf function.
- Android: the JVM crash file is written atomically, so a crash is not
  lost when the process ends during the write.
- `init()` no longer throws into the app. On an unexpected error it
  logs it and turns the SDK off. A damaged outbox file is skipped.
- `anrThresholdMs` is limited to finite values up to 60 s. Infinity
  stopped the app on iOS.
- Cancelled requests are not reported as errors.
