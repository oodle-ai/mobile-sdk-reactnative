#import "OodleCrashReporter.h"
#import "OodleThreads.h"

#import <execinfo.h>
#import <fcntl.h>
#import <mach/mach.h>
#import <mach/mach_time.h>
#import <pthread.h>
#import <signal.h>
#import <stdatomic.h>
#import <stdbool.h>
#import <stdlib.h>
#import <string.h>
#import <sys/ucontext.h>
#import <time.h>
#import <unistd.h>
#if __has_feature(ptrauth_calls)
#import <ptrauth.h>
#endif

static NSString *const kExceptionFile = @"crash-exception.json";
static NSString *const kSignalFile = @"crash-signal.txt";
/// The other threads and the images, for either file. Written after it: a
/// report without threads is better than none.
static NSString *const kThreadsFile = @"crash-threads.txt";
/// Written by the hang watchdog while the main thread is blocked.
static NSString *const kHangFile = @"crash-hang.json";
/// Written by the JS fatal error handler just before it rethrows.
static NSString *const kJsCrashMarker = @"js_crash_marker";
/// A JS fatal reaches native code shortly after the JS handler ran.
static const NSTimeInterval kJsCrashWindowSeconds = 10;

static const int kSignals[] = {SIGABRT, SIGBUS, SIGFPE, SIGILL, SIGSEGV, SIGTRAP, SIGSYS};
static const int kSignalCount = sizeof(kSignals) / sizeof(kSignals[0]);

// The signal handler may only use async-signal-safe calls, so the file
// path is prepared before any signal arrives.
static char gSignalPath[1024];
static char gThreadsPath[1024];
/// An earlier handler dealt with a signal and the app went on (a VM, a
/// memory probe). Such signals can come often, and a walk of all threads
/// at each of them would slow the app.
static volatile sig_atomic_t gRecovered = 0;
static struct sigaction gPrevious[NSIG];
/// Set when the uncaught NSException handler wrote its report. The abort()
/// that follows then writes no signal crash.
static volatile sig_atomic_t gHandled = 0;
static NSUncaughtExceptionHandler *gPreviousExceptionHandler = NULL;
static NSString *gDirectory = nil;
static BOOL gInstalled = NO;

static void WriteAll(int fd, const char *s)
{
  size_t len = strlen(s);
  while (len > 0) {
    ssize_t n = write(fd, s, len);
    if (n <= 0) return;
    s += n;
    len -= (size_t)n;
  }
}

static void WriteNumber(int fd, long value)
{
  char buf[24];
  int i = (int)sizeof(buf) - 1;
  buf[i] = '\0';
  BOOL negative = value < 0;
  unsigned long v = negative ? (unsigned long)(-value) : (unsigned long)value;
  do {
    buf[--i] = (char)('0' + (v % 10));
    v /= 10;
  } while (v > 0 && i > 1);
  if (negative) buf[--i] = '-';
  WriteAll(fd, &buf[i]);
}

/// A stack overflow fills the stack of its thread, and a handler that runs
/// there cannot start: the crash was lost. The handler runs on this stack
/// instead (SA_ONSTACK). Each thread needs its own; the main thread and the
/// thread that installs the handler get one. A thread that already has one
/// (another crash reporter can set one) keeps it. The size leaves room for the
/// handler of a crash reporter that runs after this one.
static const size_t kSignalStackSize = 256 * 1024;

static void InstallSignalStack(void)
{
  stack_t current;
  if (sigaltstack(NULL, &current) != 0) return;
  if (!(current.ss_flags & SS_DISABLE) && current.ss_sp != NULL) return;
  void *memory = calloc(1, kSignalStackSize);
  if (memory == NULL) return;
  stack_t stack;
  stack.ss_sp = memory;
  stack.ss_size = kSignalStackSize;
  stack.ss_flags = 0;
  if (sigaltstack(&stack, NULL) != 0) free(memory);
}

static uintptr_t StripPointer(uintptr_t address)
{
#if __has_feature(ptrauth_calls)
  return (uintptr_t)ptrauth_strip((void *)address, ptrauth_key_return_address);
#else
  return address;
#endif
}

/// The stack of the interrupted code, from the signal context: its program
/// counter, then the return address of each frame on the frame pointer
/// chain. backtrace() walks from the handler instead, and on the signal
/// stack its frames are outside the thread stack, so it found none. The
/// walk reads only the live stack, from the interrupted stack pointer up
/// to the top of the thread stack, with each frame above the last.
static int StackFromContext(void *context, void **frames, int max)
{
  if (context == NULL || max <= 0) return 0;
  _STRUCT_MCONTEXT *mc = ((ucontext_t *)context)->uc_mcontext;
  if (mc == NULL) return 0;
#if defined(__arm64__)
  uintptr_t pc = StripPointer((uintptr_t)arm_thread_state64_get_pc(mc->__ss));
  uintptr_t fp = (uintptr_t)arm_thread_state64_get_fp(mc->__ss);
  uintptr_t sp = (uintptr_t)arm_thread_state64_get_sp(mc->__ss);
  // A leaf function keeps its return address in the link register and
  // saves no frame, so its caller is not on the frame pointer chain.
  uintptr_t lr = StripPointer((uintptr_t)arm_thread_state64_get_lr(mc->__ss));
#elif defined(__x86_64__)
  uintptr_t pc = (uintptr_t)mc->__ss.__rip;
  uintptr_t fp = (uintptr_t)mc->__ss.__rbp;
  uintptr_t sp = (uintptr_t)mc->__ss.__rsp;
  uintptr_t lr = 0;
#else
  return 0;
#endif
  uintptr_t top = (uintptr_t)pthread_get_stackaddr_np(pthread_self());
  int count = 0;
  frames[count++] = (void *)pc;
  bool fpValid = fp >= sp && fp + 2 * sizeof(uintptr_t) <= top && (fp % sizeof(uintptr_t)) == 0;
  uintptr_t firstReturn = fpValid ? StripPointer(((uintptr_t *)fp)[1]) : 0;
  if (lr != 0 && lr != pc && lr != firstReturn && count < max) frames[count++] = (void *)lr;
  while (count < max && fp >= sp && fp + 2 * sizeof(uintptr_t) <= top && (fp % sizeof(uintptr_t)) == 0) {
    uintptr_t *record = (uintptr_t *)fp;
    uintptr_t next = record[0];
    uintptr_t ret = StripPointer(record[1]);
    if (ret == 0) break;
    frames[count++] = (void *)ret;
    if (next <= fp) break;
    fp = next;
  }
  return count;
}

static void OodleSignalHandler(int sig, siginfo_t *info, void *context);

/// The program counter of the interrupted code, or 0.
static uintptr_t ContextPC(void *context)
{
  if (context == NULL) return 0;
  _STRUCT_MCONTEXT *mc = ((ucontext_t *)context)->uc_mcontext;
  if (mc == NULL) return 0;
#if defined(__arm64__)
  return StripPointer((uintptr_t)arm_thread_state64_get_pc(mc->__ss));
#elif defined(__x86_64__)
  return (uintptr_t)mc->__ss.__rip;
#else
  return 0;
#endif
}

/// A fault that the earlier handler returned from, with the instruction
/// unchanged. When the same thread faults again at the same instruction
/// and address soon after, the earlier handler did not fix the fault: the
/// instruction runs again and faults again, and without the default
/// action the app would loop in the handlers. A fault that comes again
/// later is a new fault (a probe that runs again), so it goes to the
/// earlier handler again. Each thread has its own slot, so the faults of
/// two threads cannot hide the loop of one of them.
typedef struct {
  _Atomic(uintptr_t) thread;
  volatile uintptr_t pc;
  volatile uintptr_t address;
  volatile uint64_t at;
} FaultSlot;

#define kFaultSlots 16
static FaultSlot gFaults[kFaultSlots];

/// The time within which a fault that comes again is the same fault that
/// runs again.
static const uint64_t kLoopNanos = 100ull * 1000 * 1000;
static mach_timebase_info_data_t gTimebase;

static uint64_t NowNanos(void)
{
  uint64_t t = mach_absolute_time();
  if (gTimebase.denom == 0) return t;
  return t / gTimebase.denom * gTimebase.numer;
}

/// The slot of the current thread. A thread without one takes a free
/// slot, or else the slot that its id selects.
static FaultSlot *SlotOfThread(uintptr_t thread)
{
  for (int i = 0; i < kFaultSlots; i++) {
    if (atomic_load(&gFaults[i].thread) == thread) return &gFaults[i];
  }
  for (int i = 0; i < kFaultSlots; i++) {
    uintptr_t expected = 0;
    if (atomic_compare_exchange_strong(&gFaults[i].thread, &expected, thread)) return &gFaults[i];
  }
  FaultSlot *slot = &gFaults[(thread >> 4) % kFaultSlots];
  slot->at = 0;
  atomic_store(&slot->thread, thread);
  return slot;
}

/// True when the earlier handler returned from this fault and the fault
/// came again at once.
static bool IsFaultLoop(FaultSlot *slot, uintptr_t pc, uintptr_t address)
{
  return slot->at != 0 && slot->pc == pc && slot->address == address && NowNanos() - slot->at < kLoopNanos;
}

static void WriteThreadsFile(void)
{
  int fd = open(gThreadsPath, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return;
  OodleThreadsWrite(fd);
  close(fd);
}

static void WriteSignalFile(int sig, siginfo_t *info, void *context, bool withThreads)
{
  // An uncaught NSException ends in abort(); its report is already written.
  if (gHandled) return;
  int fd = open(gSignalPath, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return;
  WriteAll(fd, "signal ");
  WriteNumber(fd, sig);
  WriteAll(fd, "\ntime ");
  WriteNumber(fd, (long)time(NULL));
  WriteAll(fd, "\n");
  if (info != NULL && info->si_code != SI_USER) {
    WriteAll(fd, "code ");
    WriteNumber(fd, info->si_code);
    WriteAll(fd, "\naddress ");
    WriteNumber(fd, (long)info->si_addr);
    WriteAll(fd, "\n");
  }
  void *frames[66];
  int skip = 0;
  int count = StackFromContext(context, frames, 64);
  if (count <= 1) {
    count = backtrace(frames, 66);
    // The first two frames are this handler and _sigtramp, which every
    // signal crash shares. The issue of a crash is named from its top
    // frame, so the stack starts at the code the signal interrupted.
    skip = count > 2 ? 2 : 0;
  }
  backtrace_symbols_fd(frames + skip, count - skip, fd);
  close(fd);
  if (withThreads) WriteThreadsFile();
}

/// Ends the process with the default action of the signal.
static void EndWithDefault(int sig)
{
  struct sigaction dfl;
  memset(&dfl, 0, sizeof(dfl));
  dfl.sa_handler = SIG_DFL;
  sigemptyset(&dfl.sa_mask);
  sigaction(sig, &dfl, NULL);
  raise(sig);
}

static BOOL ReportedByJs(NSException *exception)
{
  // React Native turns a fatal JS error into an RCTFatalException. The JS
  // handler has already recorded it with its JS stack.
  if (![exception.name hasPrefix:@"RCTFatalException"]) return NO;
  NSString *path = [gDirectory stringByAppendingPathComponent:kJsCrashMarker];
  NSString *raw = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
  if (raw.length == 0) return NO;
  NSTimeInterval at = raw.doubleValue / 1000.0;
  return [[NSDate date] timeIntervalSince1970] - at < kJsCrashWindowSeconds;
}

/// True when this handler is still the action of the signal.
static bool StillInstalled(int sig)
{
  struct sigaction current;
  if (sigaction(sig, NULL, &current) != 0) return false;
  return (current.sa_flags & SA_SIGINFO) && current.sa_sigaction == OodleSignalHandler;
}

static void OodleSignalHandler(int sig, siginfo_t *info, void *context)
{
  struct sigaction *previous = &gPrevious[sig];
  bool hasPrevious = (previous->sa_flags & SA_SIGINFO)
                         ? previous->sa_sigaction != NULL
                         : (previous->sa_handler != SIG_DFL && previous->sa_handler != SIG_IGN);
  uintptr_t pc = ContextPC(context);
  uintptr_t address = info != NULL ? (uintptr_t)info->si_addr : 0;
  bool sentBySoftware = info != NULL && info->si_code == SI_USER;
  FaultSlot *slot = SlotOfThread((uintptr_t)pthread_self());

  // This handler ends the process: no handler had the signal before, or
  // the earlier handler returned from the same fault and it came again.
  if (!hasPrevious || IsFaultLoop(slot, pc, address)) {
    slot->at = 0;
    WriteSignalFile(sig, info, context, true);
    EndWithDefault(sig);
    return;
  }

  // The earlier handler (another crash reporter, a VM, a memory probe)
  // gets the signal. The crash is written first: a crash reporter there
  // can end the process itself, and then this report is still on disk.
  WriteSignalFile(sig, info, context, !gRecovered);
  if (previous->sa_flags & SA_SIGINFO) {
    previous->sa_sigaction(sig, info, context);
  } else {
    previous->sa_handler(sig);
  }

  // The earlier handler returned. Keep the crash when the process still
  // ends: abort() ends it after the handlers of SIGABRT return, and a
  // handler that removed this one from a fault expects the fault to run
  // again into the default action.
  if (sig == SIGABRT || (!sentBySoftware && !StillInstalled(sig))) return;
  // Otherwise the process can go on: the earlier handler dealt with the
  // signal, and a crash file would report a crash at the next start. A
  // fault that it did not fix comes again at once, and is written then.
  gRecovered = 1;
  unlink(gSignalPath);
  unlink(gThreadsPath);
  if (!sentBySoftware && ContextPC(context) == pc) {
    slot->pc = pc;
    slot->address = address;
    slot->at = NowNanos();
  } else {
    // A signal from kill() or raise() does not come again by itself, and
    // a handler that moved the interrupted code on (a VM turns a fault
    // into an exception of its own) does not run the instruction again.
    slot->at = 0;
  }
}

static void OodleExceptionHandler(NSException *exception)
{
  gHandled = 1;
  @try {
    if (!ReportedByJs(exception)) {
      NSDictionary *crash = @{
        @"timestamp" : @((long long)([[NSDate date] timeIntervalSince1970] * 1000)),
        @"type" : exception.name ?: @"NSException",
        @"message" : exception.reason ?: exception.name ?: @"",
        @"stack" : [exception.callStackSymbols componentsJoinedByString:@"\n"] ?: @"",
        @"source" : @"ios",
      };
      NSData *data = [NSJSONSerialization dataWithJSONObject:crash options:0 error:nil];
      [data writeToFile:[gDirectory stringByAppendingPathComponent:kExceptionFile] atomically:YES];
      WriteThreadsFile();
    }
  } @catch (__unused NSException *ignored) {
  }
  if (gPreviousExceptionHandler) gPreviousExceptionHandler(exception);
}

/// The name of a signal code, or its number.
static NSString *CodeName(int sig, int code)
{
  if (sig == SIGSEGV && code == SEGV_MAPERR) return @"SEGV_MAPERR";
  if (sig == SIGSEGV && code == SEGV_ACCERR) return @"SEGV_ACCERR";
  if (sig == SIGBUS && code == BUS_ADRALN) return @"BUS_ADRALN";
  if (sig == SIGBUS && code == BUS_ADRERR) return @"BUS_ADRERR";
  if (sig == SIGILL && code == ILL_ILLOPC) return @"ILL_ILLOPC";
  if (sig == SIGTRAP && code == TRAP_BRKPT) return @"TRAP_BRKPT";
  if (sig == SIGFPE && code == FPE_INTDIV) return @"FPE_INTDIV";
  return [NSString stringWithFormat:@"%d", code];
}

/// A crash with its threads and images, as JSON.
static NSString *_Nullable FinishReport(NSDictionary *crash, NSString *_Nullable threadsText)
{
  NSMutableDictionary *report = [crash mutableCopy];
  NSMutableDictionary *meta = [NSMutableDictionary dictionary];
  if ([crash[@"meta"] isKindOfClass:[NSDictionary class]]) [meta addEntriesFromDictionary:crash[@"meta"]];
  meta[@"process"] = [NSProcessInfo processInfo].processName;
  report[@"meta"] = meta;
  id stack = crash[@"stack"];
  if (threadsText.length > 0 && [stack isKindOfClass:[NSString class]]) {
    [report addEntriesFromDictionary:[OodleThreads reportFromText:threadsText crashedStack:stack]];
  }
  NSData *data = [NSJSONSerialization dataWithJSONObject:report options:0 error:nil];
  return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}

static NSString *SignalName(int sig)
{
  switch (sig) {
    case SIGABRT: return @"SIGABRT";
    case SIGBUS: return @"SIGBUS";
    case SIGFPE: return @"SIGFPE";
    case SIGILL: return @"SIGILL";
    case SIGSEGV: return @"SIGSEGV";
    case SIGTRAP: return @"SIGTRAP";
    case SIGSYS: return @"SIGSYS";
    default: return [NSString stringWithFormat:@"SIG%d", sig];
  }
}

@implementation OodleCrashReporter

+ (BOOL)installWithDirectory:(NSString *)directory
{
  @synchronized(self) {
    if (gInstalled) return YES;
    gDirectory = [directory copy];
    NSString *signalPath = [directory stringByAppendingPathComponent:kSignalFile];
    strlcpy(gSignalPath, signalPath.fileSystemRepresentation, sizeof(gSignalPath));

    NSString *threadsPath = [directory stringByAppendingPathComponent:kThreadsFile];
    strlcpy(gThreadsPath, threadsPath.fileSystemRepresentation, sizeof(gThreadsPath));
    OodleThreadsInstall();

    gPreviousExceptionHandler = NSGetUncaughtExceptionHandler();
    NSSetUncaughtExceptionHandler(&OodleExceptionHandler);

    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_sigaction = OodleSignalHandler;
    action.sa_flags = SA_SIGINFO | SA_ONSTACK;
    sigemptyset(&action.sa_mask);
    mach_timebase_info(&gTimebase);
    for (int i = 0; i < kSignalCount; i++) {
      int sig = kSignals[i];
      struct sigaction current;
      if (sigaction(sig, NULL, &current) != 0) continue;
      // The app ignores this signal (a probe of a system call can need
      // that). A handler here would end the app where it goes on today.
      if (!(current.sa_flags & SA_SIGINFO) && current.sa_handler == SIG_IGN) continue;
      gPrevious[sig] = current;
      sigaction(sig, &action, NULL);
    }
    InstallSignalStack();
    if (![NSThread isMainThread]) {
      dispatch_async(dispatch_get_main_queue(), ^{
        InstallSignalStack();
      });
    }
    gInstalled = YES;
    return YES;
  }
}

+ (nullable NSString *)consumeWithDirectory:(NSString *)directory
{
  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *exceptionPath = [directory stringByAppendingPathComponent:kExceptionFile];
  NSString *signalPath = [directory stringByAppendingPathComponent:kSignalFile];
  NSString *threadsPath = [directory stringByAppendingPathComponent:kThreadsFile];
  // A thread name can have bytes that are not UTF-8.
  NSData *threadsData = [NSData dataWithContentsOfFile:threadsPath];
  NSString *threads = nil;
  if (threadsData != nil) {
    threads = [[NSString alloc] initWithData:threadsData encoding:NSUTF8StringEncoding]
                  ?: [[NSString alloc] initWithData:threadsData encoding:NSISOLatin1StringEncoding];
  }
  NSString *result = nil;

  NSString *exception = [NSString stringWithContentsOfFile:exceptionPath encoding:NSUTF8StringEncoding error:nil];
  if (exception.length > 0) {
    NSData *data = [exception dataUsingEncoding:NSUTF8StringEncoding];
    id crash = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    result = [crash isKindOfClass:[NSDictionary class]] ? FinishReport(crash, threads) ?: exception : exception;
  } else {
    NSString *raw = [NSString stringWithContentsOfFile:signalPath encoding:NSUTF8StringEncoding error:nil];
    if (raw.length > 0) {
      int sig = 0;
      double when = [[NSDate date] timeIntervalSince1970];
      NSMutableArray<NSString *> *frames = [NSMutableArray array];
      NSMutableDictionary *meta = [NSMutableDictionary dictionary];
      for (NSString *line in [raw componentsSeparatedByString:@"\n"]) {
        if ([line hasPrefix:@"signal "]) {
          sig = [[line substringFromIndex:7] intValue];
        } else if ([line hasPrefix:@"time "]) {
          when = [[line substringFromIndex:5] doubleValue];
        } else if ([line hasPrefix:@"code "]) {
          meta[@"code"] = CodeName(sig, [[line substringFromIndex:5] intValue]);
        } else if ([line hasPrefix:@"address "]) {
          long long address = [[line substringFromIndex:8] longLongValue];
          meta[@"address"] = [NSString stringWithFormat:@"0x%llx", (unsigned long long)address];
        } else if (line.length > 0) {
          [frames addObject:line];
        }
      }
      NSString *name = SignalName(sig);
      NSDictionary *crash = @{
        @"timestamp" : @((long long)(when * 1000)),
        @"type" : name,
        @"message" : [NSString stringWithFormat:@"Application crashed with %@", name],
        @"stack" : [frames componentsJoinedByString:@"\n"],
        @"source" : @"ios",
        @"meta" : meta,
      };
      result = FinishReport(crash, threads);
    }
  }
  // A crash while the main thread was blocked is the reason that the app
  // ended, so the hang counts only when there is no crash.
  NSString *hangPath = [directory stringByAppendingPathComponent:kHangFile];
  if (result == nil) {
    NSString *hang = [NSString stringWithContentsOfFile:hangPath encoding:NSUTF8StringEncoding error:nil];
    if (hang.length > 0) result = hang;
  }
  [fm removeItemAtPath:hangPath error:nil];
  [fm removeItemAtPath:exceptionPath error:nil];
  [fm removeItemAtPath:signalPath error:nil];
  [fm removeItemAtPath:threadsPath error:nil];
  return result;
}

@end
