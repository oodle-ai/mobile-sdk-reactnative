# mobile-sdk-reactnative

React Native RUM SDK for Oodle. TypeScript does the work; the native
module (`android/`, `ios/`) only does what JS cannot.

You are the owner and long-term maintainer of this codebase, and its design is up to you.

## The wire contract is the browser SDK's

The SDK posts the browser SDK's NDJSON envelope to `/v1/rum/ingest`, and
the Oodle collector reads both SDKs with one event schema. Keep these
rules, or sessions and views are counted wrong:

- Every event has `log_record_uid` (the collector reads it as
  `event_id`); one event per session has `session_is_new: 1`
  (`claimSessionStart`).
- A view is sent as numbered updates (`view_update_seq`). The first has
  `view_is_new: 1`, the last `view_is_active: 0`. Unsent updates of one
  view collapse in the queue, and the merge keeps both flags.
- A field the collector schema does not name is dropped at ingest. A
  new field needs a matching change in the collector first, then an
  entry in `scripts/collector-fields.json`. `pnpm test` and the device
  checks fail on a field that is not in that list.
- Field names follow the OpenTelemetry semantic conventions wherever one
  exists, with `_` for `.` (`exception.type` is `exception_type`,
  `url.full` is `url_full`), and use the OpenTelemetry values
  (`network_connection_type` is `cell`, not `cellular`). Concepts that
  OpenTelemetry does not model (the view lifecycle, frustration, replay,
  `event_type`) keep the Oodle names. The SDK does not send browser-only
  fields (`view_url`, `referrer_url`, `browser_name`, `tab_hidden`); the
  collector maps the OpenTelemetry names to its RUM columns and derives
  those fields.

## Client spans are OTLP, on the browser SDK's trace path

For each sampled request that gets trace headers, the SDK sends a client
span (`src/events/spans.ts`) to `/v1/rum/traces` as OTLP/JSON, the path
and format of the browser SDK's OpenTelemetry exporter. The collector
reads it as any OTLP trace request, so it is not in
`scripts/collector-fields.json`.

- The span's ids are the ids in the request's trace headers: the
  backend's spans are its children.
- A span is sent only for a trace that Oodle started, or that the
  reference SDK started when both run (that SDK sends its span to its own
  backend). A `traceparent` that the app set comes from the app's own
  tracer, which sends that span; a second one would be a duplicate. The
  reference SDK's XHR tracking marks the XHR (`_datadog_xhr`); its fetch
  tracking, which wraps Oodle's fetch, is known by its
  `x-datadog-origin: rum` header in the call.
- Spans are queued under `SPANS_BATCH_KEY` and flushed as a body of their
  own (`buildTraceBody`), with the same retries, batch id and outbox as
  the envelope. A body in the outbox keeps its path. The collector stores
  a trace body again when it comes again; only `/v1/rum/ingest` is stored
  once by its batch id.
- `url.full` has no query string, fragment or user info: `beforeSend`
  does not see spans.

## A Debug ID names a bundle

An update over the air changes the JavaScript but not the version or the
build number, so these do not pick a source map. `metro/index.js` puts a
Debug ID in each release bundle, `src/core/debug-id.ts` reads it for each
JS error (`error_debug_id`), and `oodle-rum-upload` copies it from the
bundle into the map (`debugId`). Keep the three in step: they share the
marker `oodle-debug-id:`.

- The ID is known before the bundle is serialized, because the serializer
  of Expo also compiles the bundle to Hermes bytecode. It is a hash of the
  source and the code of the modules: the same on each computer, and
  another one when only line numbers change.
- The ID goes on the first line of Metro's prelude, which has no source
  map. No position moves, and the source map stays as it was.
- The uploader reads the ID from the bundle file, not from the map: the
  step that joins the maps of Metro and Hermes drops `debugId`, and Expo
  writes an ID of its own there.
- The plugin runs in the app's build. When it fails, it warns and the
  build goes on with no ID. It loads Metro's own serializer files, whose
  paths can change with a Metro version; `test/debug-id.test.ts` runs the
  Metro of the React Native version in this repo.
- A native crash has no Debug ID: its stack is not of the bundle.

## Sending: lose nothing, send nothing twice

An app release is the only way to fix a shipped SDK, so the transport
keeps these rules (`src/core/transport.ts`):

- Only answers from the collector (429, 5xx) count toward
  `MAX_RETRY_ATTEMPTS`. A send that cannot reach the collector (offline,
  a timeout) backs off and tries again until the body is
  `MAX_RETRY_AGE_MS` old. A phone can be offline for hours.
- Every body has an id that stays the same on every send and across
  restarts (`X-Oodle-Batch-Id`). A body is sent again when its answer was
  lost: the app was suspended or ended while it waited. No client can
  prevent that (other mobile RUM SDKs send a batch again too, with an
  idempotency key), so the collector must store a body with the
  same id once. `scripts/mock-collector.mjs` does that, and the CI checks
  fail on an event that arrives in two bodies with different ids.
- The outbox on disk is the only copy of what it holds. Remove it only
  when the bodies in it have answers (`syncOutboxAfterSend`). A restored
  outbox stays until then, and a crash read from native code (which
  removes its file) is written to it at start.
- Queued items in the outbox (a crash read at start, events held after a
  fatal error) go into a body with the next flush. The outbox is written
  again at once, so it holds them in that body with its id. Otherwise the
  next start sends them in a body with a new id.
- From a fatal JS error until the handoff, nothing is sent
  (`holdSends`): the crash is on disk, and a send just before the process
  ends would be sent again by the next start.
- A crash (`error_is_crash: 1`) is never rate limited.
- On the way to the background the outbox is written synchronously, as
  on a fatal error. A backgrounded app can get so little CPU that a write
  on a native background queue does not run before iOS ends it (seen on
  the CI runners); the events sent on the way out were then lost.
  The session and the saved context (`last_context`) are written
  synchronously there and on a fatal error, and on a native background
  thread at all other times (`storage.setJSONAsync`): a synchronous write
  blocks the JS thread. On iOS only the outbox is written with fsync
  (`durableKeys`); other files use a temporary file and a rename, as on
  Android.
- iOS keeps the app running in the background for the last uploads (the
  upload window, at most 30 s). JS ends it when nothing waits to be sent
  for `RELEASE_QUIET_MS` (`releaseUploadWindowWhenSent`), after one flush
  for events from after the last one, and never while sends are held for a
  fatal error. While the app
  runs there, the frame-based long task monitor of the reference SDK
  reports its slow callbacks as long tasks: about 25 for each trip to the
  background in the comparison runs with the full window.
- The retry queue is oldest first. While a body waits (a backoff after a
  failure), a new body waits behind it: sent at once, it fails too while
  offline, and replay segments must arrive in order. At the size limits
  the oldest bodies are dropped.
- When consent is withdrawn (`clearAll`), the answer to a body in flight
  is ignored, so a failed body does not go back in the queue.
- The outbox of the last run is read after the first frame
  (`deferRestoreOutbox`). A write before that reads it first, so the file
  is never replaced unread. A crash queued at start is written at once.
- A flush sends what is queued every `flushIntervalMs` (default 15 s: about
  the requests and the delay of the reference SDK in the comparison runs;
  fewer, larger bodies, which compress better). While
  items wait, the queue goes to the outbox after 5 s
  (`scheduleQueuePersist`), so an app that ends in the foreground without
  warning loses at most that much. The next flush then writes the outbox
  again with the body and its id, as for other queued items in it.
- On iOS native code compresses and posts each body (`postGzip`), off the
  JS thread. Android compresses a string body itself. The envelope header
  has `sdk_name: "react-native"` and `sdk_version`.

## A bug in the SDK never reaches the app

An exception that leaves SDK code ends a release app, and the app's
owners cannot fix it. All SDK code that the app's thread runs goes
through `src/core/guard.ts`. The guard logs each exception that it
catches and counts it in the SDK telemetry (`sdk_internal_errors`): with
no crash, that counter is the only sign of an SDK bug.

- The public API objects are made with `guardApi`.
- Timers use `safeTimeout`, `safeInterval` and `safeFrame`. A listener
  is given as `guarded(fn)` at the call that adds it. A promise that
  nothing waits for ends in `guardPromise`. `test/guard.test.ts` fails
  on a raw timer, listener or `void` promise in `src/`. A callback that
  must run the app's code outside the guard has a comment
  `// unguarded: <reason>` on the line before it.
- In a wrapper around an app function (fetch, XHR, console,
  `React.createElement`, a press handler, the global error handler), the
  SDK's part runs in `guard()` and the app's function runs outside it.
  Its result, its exceptions and its arguments reach the app unchanged.
  When the SDK's part fails, the app's call goes on as with no SDK.
- Code at module load runs outside any call of the app. Keep it to
  declarations; put a call there in `guard()`.

`test/chaos.test.ts` breaks one part at a time (the native module throws
or gives values of the wrong form, the collector fails, each SDK module's
functions throw) and runs the same app script as with no SDK. The app
must see the same results, errors, console lines and global handler
calls, with no exception from a timer and no promise left rejected. A
new hook into the app needs a step in that script. `test/fuzz.test.ts`
gives the API and the wrappers seeded random values (hostile ones too);
`FUZZ_SEED` repeats a failure.

- Each step on the way to the background, and back, has a guard of its
  own, so a step that fails does not stop the outbox write.
- The native bridge (`src/core/native.ts`) checks the form of the JSON
  that native code gives. Native code of another version (an
  over-the-air JS update) can give another form.
- A `Date` header outside 2020 to 2100 does not set the clock offset: it
  comes from a captive portal or a proxy, not from the collector. An
  answer whose round trip took more than 2 s does not set it either: a
  send that was open while the OS stopped the app in the background
  has a round trip of the time away, and half of it became an error in
  each timestamp (seen in the Flutter SDK's compare run: views whose
  start moved by 2 to 6 s on a return to the app).
- Android: each callback that the platform calls runs its body in
  `safely { }` (`Safe.kt`). An exception on any thread ends the app.
- iOS: Swift cannot catch a trap. No `as!`, `try!` or force unwrap, and
  a floating value becomes an integer only through `finiteInt` or
  `finiteInt64`. A line that needs one has `// force: <reason>` or
  `// trap-free: <reason>` on the line before it.
- `test/guard.test.ts` checks these rules in `src/`, `android/` and
  `ios/`. The device run has the `collector-garbage` scenario: the mock
  collector answers each upload with garbage, and the app must finish its
  walk and still run.

## A hang that ends the app is a crash

iOS gives no record of why it ended an app, so the hang watchdog writes
`crash-hang.json` once the main thread is blocked past the threshold, and
the block that it sent to the main thread removes it when it runs. A file
that is still there at the next start is a fatal hang. There is none in
the background or under a debugger. A crash file of the same run wins
over it (`consumeWithDirectory`), as does a JS fatal that came during the
hang (`isNativeCopyOfJsFatal`).

## The detail of a crash

`error_threads`, `error_binary_images` and `error_meta` are JSON in a
string: they are for one report, not for a query on their parts. JS cuts
each list to a size (`jsonWithin` in `src/events/errors.ts`), so native
code puts the crashed thread, the main thread and the app's own images
first.

- The main report goes to disk before the threads, on both platforms. A
  report without threads is better than none.
- iOS (`ios/OodleThreads.m`): the walk of the other threads runs in the
  signal handler. It takes no lock, allocates nothing and calls no
  Objective-C: a thread that it suspended can hold the lock. It reads
  stacks with `vm_read_overwrite`, which gives an error for memory that is
  gone. The images come from a list that dyld's callback fills at the
  install. The next start puts the text into the report.
- After an earlier handler dealt with a signal and the app went on, the
  walk is left out (`gRecovered`): a VM can use such signals often.
- Android: the stack of a crash in native code comes from the tombstone
  that `ApplicationExitInfo` gives from Android 12
  (`Tombstone.kt`, a reader of the few fields that the SDK sends). When
  the process ended more than a second after the crash, the system gives
  the tombstone in a second record with the same process id, and only to a
  caller that asks for more records than it keeps (`ExitReasons.kt`). The
  scenario `signal-crash-slow-dump` makes such a crash.
- The collector makes the issue key of these stacks without addresses. It
  knows them by `error_source_type`.

## Long tasks of two threads

`thread_name` tells the thread. A timer finds a block of the JS thread. A
gap between two frame callbacks is a block of the main thread
(`Vitals.kt`, `VitalsCollector`), so they need `vitals`. The Looper's
message logger would give them too, but it has one slot, and other SDKs
use it. Long tasks leave room in the native queue for ANRs and hangs. JS
takes the native events before a view ends (`setBeforeViewEnd`), so they
are on their own view.

## Data that the SDK leaves out on purpose

- The accessibility settings: they can tell a disability of the user.
- `device.name`: on an old iOS it can be the name of a person.
- The build id of an Android build, which needs a Gradle plugin. The
  collector finds a mapping file by the version and the build number.

## App starts

`app_start_ms` is the time that the user waited, on the first view of a
launch. On Android a launch is an activity that is created while the app
has none. `LaunchTracker` sees it from `LaunchProvider`, which Android
runs before the code of the app, and JS reads it with `takeLaunch()` at
each new view and at each return to the app. The rules are those of the
reference SDK:

- An activity at most 10 s after the start of the process is a cold
  start, from the start of the process.
- Otherwise the start is warm, from the start of the activity: a push
  message or a job had started the process, or Android had ended only the
  activity. Measured from the process, such a start took up to a minute.
- `app_start_has_saved_state: 1`: Android ended the app in the background
  and the user came back to it.

A return that is a launch starts a new view, so the view that the app
left keeps the app start time that it has. The app is active before React
has made the new screen (a second before, on an emulator), so the new view
waits for the app's `startView` (`waitForRemount`). Native code older than
the JS gives no launch: the first view then measures from the start of the
process to its first frame.

On iOS a process has one launch, from its start until the app becomes
active, as in the reference SDK 2.x. `OodleLaunch` records that moment
from `+load`: React Native can start a long time after it, when a game
opens its screens. The first view can also start before the app is active.
It then gets the time at that moment (`measureLaunchOfOpenView`).

## Only user activity starts a session

A session ends after 15 minutes without user activity (`SESSION_TIMEOUT_MS`).
Activity is a tap or other action, a new screen (`startView`), a return to
the app, or a JS error. Background work (view refreshes, replay, requests
the app makes by itself, long tasks, console lines, native ANR and hang
records) passes `activity: false`: it does not keep a session open, and
once the session has ended its events are dropped (`isSessionExpired`).
`getSession(false)` never starts a session. When it did, an app left open
on one screen started a new session every 15 minutes, which the reference
SDK does not.

As in the reference SDK, each launch starts a session of its own at its first
activity, linked to the last one (`session_previous_id`); the crash that
ended the last run is still reported on its session (`reportPendingCrash`).
A return to the app goes on with the view it left, with its id and start,
but its time spent does not include the time away: the view's time stops
when the app goes to the background (`pausedAtMs`). The time on a screen
is the time that the user saw it. The reference SDK of the Flutter SDK
closes the view at the background, with the time until then, and the
Flutter SDK's data showed the time away (minutes, or hours for an app
left in the background) in the time on a screen. Only a session that ended while
the app was away gives a new view. The update sent on the way to the
background keeps the view open: readers take a view's vitals from its
closing update, so closing it twice counts it twice. Each view is closed
once, also when its session ended first (an idle screen, a long time
away): the closing update goes out on the view's own session
(`emitViewUpdate`), and is not activity.

## A tap is a press

As in the reference SDK, a touch is a tap only when a press handler runs
for it. `src/events/press-tracking.ts` wraps the press props (`onPress`,
`onLongPress`, `onValueChange`) of each element that React creates, from
`React.createElement` and the JSX runtime.

- A handler gives the same wrapper each time, so memoized components see
  no change. A wrapper calls the SDK before the handler, and an error in
  the SDK never stops the press.
- React Native runs `onPress` before the end of the touch, and a gesture
  library can run it after. `touchEnded` and `pressed` in
  `src/events/actions.ts` match the two within `PRESS_MATCH_MS`.
- `src/events/action-scope.ts` links what a tap caused to it
  (`action_id`). React Native runs `onPress` before the touch ends, so
  the scope opens at the press and the tap takes its id later; a press
  whose touch becomes no tap gives no id to a request. After the hold, a
  tap whose requests are open stays in the queue (`keepItemOpen`): a
  flush leaves it there until it settles (100 ms with nothing, 5 s at
  most), so it is sent once, with its loading time. The next tap, a new
  screen, the background and a crash end it at once.
- A tap is held for `ERROR_TAP_WINDOW_MS` (`src/events/held-tap.ts`). An
  error in that time makes it an error tap. The window starts at the
  press, so an error that the handler sends at once counts. A held tap is
  sent before the screen changes, the app goes to the background, or a
  crash is sent.

## Replay is rrweb

Native code returns wireframes; `src/replay/rrweb.ts` turns them into
rrweb events, so the existing Oodle player needs no change. Masking is
applied in TypeScript, from the native privacy flags (`pv`, `sen`).
`test/rrweb.test.ts` replays the events with rrweb's own `Replayer` and
compares the result with a fresh full snapshot; keep it passing when the
diff changes. rrweb-snapshot is pinned to the version the frontend uses.

- Tap actions follow the replay privacy rules (`privacyOf` in
  `src/events/tap-target.ts`): under `hidden`, `mask` or `mask-all`, a tap
  has no text label and, in a private area, no position. `mask-all` is the
  default also with replay off, so it applies only while replay is on
  (`masksTapText`); otherwise every tap was a bare `Pressable`.
- A `react-native-svg` drawing is a placeholder unless an OodlePrivacy
  view allows it: it can show the user's data (a chart, a code, a
  signature). An icon of a font is recorded.
- The privacy views of the reference SDK and of the second crash reporter
  add their masking to a replay, and never show more (`otherPrivacy` in
  the walkers, `privacyOf` for taps). They are found without a link to
  those SDKs: by class name, view tag or method name. A new version of
  one of them can change these names.
- rrweb builds an added node without its `childNodes`: a mutation adds
  each child (text, picture) on its own.
- The picture of a drawing is a child element, so a move does not send it
  again. One event carries at most `PICTURE_BUDGET_CHARS` of new pictures.
- A `truncated` snapshot is partial: views after its last shared view are
  kept, not removed.
- Native walks run in slices of a few ms on the main thread, with a total
  budget; the result is serialized off the main thread.

## Native code

- The SDK runs on React Native 0.73 and later, on both architectures. An
  app on the old one calls the native module through the bridge, so each
  method in `ios/OodleRum.mm` needs its export macro: without it, the
  method is missing there and the build does not fail.
- Android code for a React Native class that changed between versions goes
  in `android/src/rn73`, `rn75`, `rn76` and `rn79`, not in `main`. `build.gradle`
  chooses one directory from the app's version, and all must have the same
  classes. React Native 0.73 compiles with Kotlin 1.8.
- The iOS views of the old architecture are other classes. Text is an
  `RCTTextView`, which gives its text only through a private field, and a
  border can be part of the picture of the view's own layer. The replay
  walker reads both by name.
- On iOS, v2 of the reference SDK does not pass a signal on. Oodle gets a
  native crash next to it only when Oodle starts second.
- Android builds in this repo only through an app (codegen runs in the
  app build). Check Kotlin with the fieldwork demo:
  `./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a`.
- Methods that return a value are synchronous on purpose: the fatal JS
  handler must write to disk before the process ends.
- A JS fatal also reaches native code (JavascriptException,
  RCTFatalException, or a SIGABRT from abort()). The JS handler writes
  `js_crash_marker`, and native code skips a JS fatal within 10 s of it.
  The abort() can come before the marker, so the next start also drops a
  native crash of those types within 10 s of the marker
  (`reportPendingCrash`). Each JS fatal is reported once. Any signal in
  that window is dropped too: while React Native removes the JS runtime,
  the JS thread can crash in Hermes (a SIGSEGV, seen on iOS 0.79.7).
- The JS handler passes a fatal error on after `FATAL_HANDOFF_DELAY_MS`.
  React Native's handler ends the process, and a crash reporter earlier
  in the chain (the reference SDK) writes its report on native queues.
  Keep the wait short: Oodle's crash is on disk before it, and Oodle
  cannot see when another SDK's queues are empty, so a longer wait only
  keeps a broken app open longer. On iOS the reference SDK sometimes
  loses its own JS crash in this race. `scripts/ci/scenarios.sh` then
  runs `js-fatal-retry`; a crash chain that Oodle broke fails both runs.
  The retry is rare in CI, so the compare workflow forces it each day
  (`LOSE_REFERENCE_CRASH=1`: the mock collector drops the first run's
  reference uploads).
- The iOS signal handler runs on an alternate stack (a stack overflow
  leaves no room on the thread stack), so it reads the crashed stack from
  the signal context, not with backtrace(). It calls the handler installed
  before it, and keeps an alternate stack that another reporter set.
  `ios/OodleCrashReporter.m` can be tested on macOS: it uses Foundation
  only.
- SDK files are kept out of device backups: iOS excludes its directory,
  Android uses `noBackupFilesDir` (`Storage.directory`).

## Tests

`pnpm test` runs under Node with `test/rn-stub.ts` in place of
react-native. `test/sdk.test.ts` drives the full pipeline with a fake
native module and fake XHR.

CI also runs the Fieldwork fixture on a device (`scripts/ci/`): a smoke
run, then crash, launches (Android), offline and collector-garbage scenarios. The app reads each scenario from
the mock collector (`/fixture/scenario`), so a new scenario needs no
native change to the app. A scenario that must end the app from outside
(a signal, `am crash`, a kill) does that in `scenarios.sh`; the app only
sends `scenario:<name>`, so the checks can find the session. The
emulator has `hide_error_dialogs` set: the second crash within a minute
shows a dialog that keeps the process alive. The fixture also runs the
reference SDK, the SDK that customers move from, and sends its data to
the mock collector too (over plain HTTP, which its Android SDK accepts
only with a cleartext setting); each crash check also requires a crash
report from it. A failed Android run keeps the device log in
`scenarios-logcat.txt` in the collector artifact. A crash handler that
does not pass a crash on breaks the other SDK, and that is what
customers who move from the reference SDK run. React Native 0.73 runs on
Hermes and also, in jobs of its own, on V8 (Android) and JavaScriptCore
(iOS). The smoke run has an unhandled promise rejection, which each engine
reports in its own way.

The `Compare with the reference SDK` workflow (`scripts/compare/run.sh`,
each day and on request) runs the same fixture build with a soak walk
(`fixtures/fieldwork/src/soak.ts`) from a seed. The scenario chooses the
SDKs of each launch (`provider`: `none`, `oodle`, `reference`, `both`)
and replay, so one build serves every run.

- Parity: both SDKs on the same launches; `parity.mjs` fails on a
  difference that `parity-allowlist.json` does not explain. Where the
  two differ, one is wrong. The reference SDK's behavior is what
  customers who move from it expect, so where it is not clear which one
  is right, the SDK does what the reference SDK does. Find out first what
  it does from the data of a run, not from its documentation. The
  reference SDK is not always right: it loses the last view updates of an
  app that is ended in the background, and it reports long tasks on iOS
  while the app is in the background, where the JS thread is paused, not
  blocked. Thus `time-spent` compares only closed views, and long tasks
  are checked on a known block: after its steps, the walk sends
  `soak:long-task:<name>` and blocks the JS thread for 400 ms, and Oodle
  must report a long task for it (`forced-long-task`).
  `forced-long-task-ms` gives the durations that each SDK reported for it
  (median and range), to show how near they are to 400 ms.
  Each four launches go through each start order with each fetch
  (`ORDER=alternate`, `FETCH=alternate`): the SDK that starts second
  wraps the fetch, XHR and error handlers of the first, and a `native`
  fetch (`fixtures/fieldwork/src/native-fetch.ts`) does not run on XHR,
  as Expo's, so only the fetch wrappers see its requests. The report
  gives the kind of each launch that differs.
  CI taps two tabs in each launch with a real touch (`tap_label` in
  `scripts/ci/device.sh`: `adb shell input tap` on Android, AXe on iOS,
  where simctl has no tap; Android reads the tab positions once, in a
  start with the scenario's `still`, because its UI dump fails while the
  screen moves) and records the taps, so `taps` checks
  Oodle's taps and their labels against them. A launch ends at least
  8 s after its last tap (`TAP_SETTLE_S`: a tap can wait 5 s for its
  requests): AXe can be slow, and a kill
  just after a late tap tested what the kill lost, not the taps. AXe
  at times gives the app one touch more than CI records (an attempt
  fails after it tapped, and the retry taps again; `tap_label` logs each
  attempt). A touch that both SDKs report within 50 ms counts as a touch
  that the app got (`taps-unrecorded`, info); one that only Oodle
  reports fails `taps`. The reference SDK finds
  taps through its Babel plugin, which `create-fixture.sh` adds to the
  fixture (without it, it reported none); `taps (reference)` gives its
  taps against the same ones (info). A tap that CI could not make fails
  the run (`taps-made`).
  Each request that reaches the stand-in API with a sampled `traceparent`
  must have its trace on Oodle's resource (`traced-requests`) and an Oodle
  client span with its ids on the session of the launch (`client-spans`).
- Fields: parity compares the events; `fields.mjs` compares what each
  event holds, after `run.sh` and `crash-reporters.sh`. `field-map.json`
  gives each field of the reference SDK the Oodle fields with the same
  data, a gap (with a priority), or the reason that Oodle needs none. The
  report gives the gaps seen in the run, the mapped fields that Oodle has
  on less than half as many views or events (a size of 0, an empty
  stack), the detail of each kind of crash and hang (a stack, other
  threads, binary images), and long tasks by thread; crashes and long
  tasks count only launches with both SDKs. It fails nothing. A reference
  field that the map does not name is in its "Not classified" table: add
  an entry for it. When Oodle sends the data of a gap, change its entries
  to `oodle`.
- Cost: no SDK, the reference SDK, and Oodle added next to it (`none
  reference both`, the default of the workflow; `oodle` measures Oodle
  alone) in turn, on the same walks
  and device, with the settings that each SDK ships with
  (`SDK_SETTINGS=shipped`), not the fast uploads and debug log of the CI
  checks. `cost.mjs` reports CPU (all threads, the main thread, the JS
  thread), memory, start time, frames, bytes and requests, with the
  difference from the launches with no SDK in each round and its range.
  The order of the SDKs turns each round, over six rounds, so each SDK
  runs in each place twice on a device that changes speed; the baseline row gives its own range over
  the rounds, the noise to read the differences against. A start time
  is the median of the launches of a round, not the mean: on Android the
  first start after the app data is cleared is at times some 450 ms
  faster, with any SDK. The report gives when CI's `dumpsys gfxinfo
  reset` ran against the start of the app, to find if it is in the
  measure. The lag of a
  view update is from the time of the update: the reference SDK dates a
  view at its start, so the collector adds its time spent. On iOS, ps
  shows no thread names; `scripts/ci/thread-cpu.py` reads the JS
  thread's time from the kernel's thread info. After the rounds, the iOS cost run
  samples a few more launches of each SDK with macOS `sample`
  (`PROFILE`, `js-thread-profile.mjs`): the report then names the native
  frames on the JS thread. The sampler slows the app, so these launches
  are not in the cost.
  Every measure comes from outside the app (`scripts/ci/device.sh`; the
  time to ready is the time of the app's calls to the mock collector).
  CI emulators render in software, so measure frames and start time on a
  real device before you quote them.

The CI shell scripts run with `set -euo pipefail`. In a pipe, do not stop
reading early (`head`, `grep -q`, an awk `exit`): a later write then gets
SIGPIPE, the pipe fails with 141 and the script stops at random, after
the work of an hour. Read all the input and keep the first match (`!n++`
in awk, `grep > /dev/null`), or read the output into a variable first.

A run must not fail because a package server was slow or down for some
minutes. Run each step that downloads dependencies (npm, pnpm, Bundler,
CocoaPods, the fixture scripts, the macOS tools) in the
`nick-fields/retry` action, with 3 attempts. The iOS jobs install ccache
and AXe from their release builds, at the versions and checksums in
`scripts/ci/macos-tools.sh`: Homebrew took up to 3 minutes for AXe. The
action runs a command with `bash -c`, which goes on after a line that
fails: a command of more than one statement starts with
`set -eo pipefail`. The Android NDK downloads while Gradle configures
the app, so a step before the build does only that (`./gradlew help`).
Do not retry a build or a check: its failure is real.

The `fixture` input of the workflow chooses the app. `fieldwork-expo`, the
default of the daily run and of a run on request, is the Fieldwork fixture
as an Expo app
(`scripts/ci/create-expo-fixture.sh`, files in `fixtures/fieldwork-expo`)
at the pinned versions of an app that has the reference SDK and a second
crash reporter. `fieldwork` is a new app on the latest React Native, which
CI also builds and runs on each pull request. In both apps of a compare run the second reporter starts in the
launches of the reference SDK, after the others, so `reference` is the app
as it is and `both` is the app with Oodle added. It sends to its own
servers in a live run with the `SECOND_REPORTER_DSN` secret, otherwise to
the mock collector.

The `react_native`, `reference_sdk` and `second_reporter` inputs are a
version (React Native 0.86.3, the reference SDK 3.11.0 and the second
reporter 8.14.3, which the daily run uses) or `latest`. Both Fieldwork
apps of a compare run have the second reporter; the pull request checks of
CI build `fieldwork` without it. The inputs do not change the versions of
the crash reporter fixture. `second_native_crashes` turns the native crash
reporting of the second reporter off (default on), and
`reference_app_hang` is the time in seconds of the iOS app hang reporting
of the reference SDK in the Fieldwork apps (default 2; 0 for off).

A run can also stand for an app that uses only the RUM of the reference
SDK, with no second reporter: `reference_setup: rum-only`,
`second_reporter: none`, and for an older app `reference_sdk: 2.14.0`.
These need `fixture: fieldwork`; the Expo app sets up both SDKs through
their Expo plugins, and the reference SDK's plugin needs its v3.

- rum-only is the SDK's defaults with native view tracking, without
  session replay or the Babel plugin, and with 20% of the requests traced
  by both SDKs (`fixtures/fieldwork/src/config.ts`). Two SDKs that trace
  at different rates put different headers on the same request, and the
  trace checks of `parity.mjs` then fail.
- With no replay of the reference SDK, `replay on` adds only Oodle's
  replay: the run measures what Oodle adds, with and without its replay,
  to an app that has none. `parity.mjs` expects no reference replay in
  either leg, and `cost.mjs` says so above its tables.
- The v2 API has no `CoreConfiguration`, so a 2.x build copies the
  adapter of `fixtures/fieldwork-reference-v2` over the v3 one. It has
  no replay, so 2.x needs rum-only. 2.14.0 does not compile for iOS on
  React Native 0.86 (its Swift header uses `RCTPromiseResolveBlock`,
  which 0.86 no longer gives it); run it with `react_native: 0.79.7`.
  On Android, v2 ignores `_dd.needsClearTextHttp` and so sends nothing
  to the plain HTTP mock collector; `create-fixture.sh` adds the v3
  check to its Kotlin (`allow-reference-v2-clear-text.mjs`).
- Without the Babel plugin, v3 records no tap. Its `taps (reference)`
  row is then empty, which is the app's real state, not a fault.
- `walk: actions` makes the soak walk mostly custom actions, with few
  errors (`STEPS` in `fixtures/fieldwork/src/soak.ts`), as in an app that
  reports its own events.

The older-app legs (`jobs: older-apps`, and in the daily run) are the
Fieldwork fixture on React Native 0.73 with `JS_ENGINE=v8-jsc`: V8 on
Android and JavaScriptCore on iOS (`use-v8-jsc.mjs`). These engines have
other stack formats than Hermes and lack its promise rejection hook, so
a pass on Hermes says nothing about them. Each leg runs next to one 2.x
version of the reference SDK, with all crash scenarios and parity, and no
cost part. 2.0.x has no setting for an endpoint: `create-fixture.sh` adds
one to its native code (`add-reference-v2.0-endpoint.mjs`), and
`fixtures/fieldwork-reference-v2.0` has the API that differs from 2.14.

`fixtures/game-host` stands for a game that shows React Native screens on
top of its own: a native first screen that draws its own frames, and
React Native that starts late, ends, and starts again in one process.
`scripts/ci/game-host.sh` runs it and checks the data. It has no game
engine, because a build of one needs a license, so it does not test the
signal handlers or the memory use of an engine. It also runs on an Android
phone: build with `FIXTURE_HOST=localhost` and run with `PHONE=1`. CI has
no phone, and an iPhone needs a signed build, which no script makes.

The crash cases of the `crash-reporters` jobs run on the Expo app with
`fieldwork-expo`: it has the same native module for the faults
(`fixtures/crash-reporters/modules`), and the crash comes while its screen
runs, with session replay on. With `fieldwork` they run on the crash
reporter fixture. `all`, as the daily run, also repeats the JavaScript
fatal crash on iOS (`scripts/compare/js-fatal-trials.sh`) `crash_trials`
times (60), to count how often a report is lost; a lost report there does
not fail the run. The `jobs` input can leave parts out: `measure`,
`crash` (the cases without the repeats) or `crash-trials` (only them).

Both Fieldwork apps are large, as a real app is: each screen has
a store of thousands of records that changes each second, animations,
pictures and deep trees (`src/screens/Board.tsx`), and the bundle has
some hundreds of generated modules
(`scripts/ci/generate-fixture-modules.mjs`).

The `crash-reporters` jobs of the same workflow
(`scripts/compare/crash-reporters.sh`) run an Expo app
(`fixtures/crash-reporters`) with Oodle, the reference SDK and a second
crash reporter, at the pinned versions of
`scripts/ci/create-crash-fixture.sh`. Each crash and block of the main
thread runs with the SDKs started in each order, without Oodle, and with
each SDK alone. The faults are real faults in the app's code: a signal
from outside does not go the way of a bad memory access on iOS, where a
Mach exception comes first. The second reporter takes that exception and
then puts back the signal handlers that it found when it started, so on
iOS Oodle gets a native crash only when it starts before that reporter.
`crash-reporters-allowlist.json` lists the known failures. A failed case
runs again once, and the report names it: a reporter can lose a report by
chance. A case in which only another SDK's report is lost with Oodle runs
up to two more times: the reference SDK loses its JS crash report often,
also without Oodle. A case that failed once needs a look if it comes back.
One crash report is never counted as an extra one, as the run without
Oodle can be the one that lost its report. Each case
keeps the device log of its two launches.

The `Replay probe` workflow (`scripts/ci/reference-replay-probe.sh`, each
week and on request) checks if the Session Replay of the reference SDK
records in the fixture when it sends to its own servers. In the
comparison runs its Android replay records nothing, and
`parity-allowlist.json` allows that once it is listed there. The probe
sends to a separate RUM application (the `REFERENCE_PROBE_*` secrets)
and gives its verdict from the debug log of the SDK; iOS is the control.
When the probe shows that the Android replay records, remove the
allowlist entry.

This repo is public. Do not name other vendors or their products in
files, branch names or commit messages: call the SDK that the comparison
runs "the reference SDK", and other SDKs "other mobile RUM SDKs". Only
identifiers that code needs keep a vendor name: a trace propagator
option and its header names, npm package names, and the field and
property names that the code reads (a payload format, the context that
the reference SDK puts on an XHR).

Write new prose and comments in Simplified Technical English.
