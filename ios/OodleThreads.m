#import "OodleThreads.h"

#import <dlfcn.h>
#import <fcntl.h>
#import <limits.h>
#import <mach-o/dyld.h>
#import <mach-o/loader.h>
#import <mach/mach.h>
#import <pthread.h>
#import <stdatomic.h>
#import <string.h>
#import <unistd.h>

// The threads that a report has, and the frames of each of them.
#define kMaxThreads 64
#define kMaxFrames 48
#define kMaxImages 2048

// --- Images ---

typedef struct {
  uintptr_t base;
  uintptr_t end;
  uint8_t uuid[16];
  cpu_type_t cpu;
  cpu_subtype_t subtype;
  /// A copy: dyld frees its string when it unloads the image.
  char path[256];
  /// Set last, so a handler never reads a slot that is half written.
  _Atomic(bool) ready;
} Image;

/// dyld's own functions take a lock, and a crashed thread can hold it. So
/// this list is filled when an image loads, and only read in a crash.
static Image *gImages = NULL;
static _Atomic(int) gImageCount = 0;

static void ImageAdded(const struct mach_header *header, __unused intptr_t slide)
{
  if (header == NULL || header->magic != MH_MAGIC_64) return;
  int index = atomic_fetch_add(&gImageCount, 1);
  if (index >= kMaxImages) return;
  Image *image = &gImages[index];
  const struct mach_header_64 *h = (const struct mach_header_64 *)header;
  image->base = (uintptr_t)h;
  image->end = image->base;
  image->cpu = h->cputype;
  image->subtype = h->cpusubtype & ~CPU_SUBTYPE_MASK;
  const uint8_t *cursor = (const uint8_t *)(h + 1);
  for (uint32_t i = 0; i < h->ncmds; i++) {
    const struct load_command *command = (const struct load_command *)cursor;
    if (command->cmdsize == 0) break;
    if (command->cmd == LC_UUID) {
      memcpy(image->uuid, ((const struct uuid_command *)command)->uuid, sizeof(image->uuid));
    } else if (command->cmd == LC_SEGMENT_64) {
      const struct segment_command_64 *segment = (const struct segment_command_64 *)command;
      if (strcmp(segment->segname, SEG_TEXT) == 0) image->end = image->base + (uintptr_t)segment->vmsize;
    }
    cursor += command->cmdsize;
  }
  Dl_info info;
  if (dladdr(h, &info) != 0 && info.dli_fname != NULL) {
    strlcpy(image->path, info.dli_fname, sizeof(image->path));
  }
  atomic_store(&image->ready, true);
}

void OodleThreadsInstall(void)
{
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    gImages = calloc(kMaxImages, sizeof(Image));
    if (gImages == NULL) return;
    // Calls ImageAdded for each image that is loaded, then for each new one.
    _dyld_register_func_for_add_image(ImageAdded);
  });
}

/// The image that has the address, or NULL.
static const Image *ImageOf(uintptr_t address)
{
  if (gImages == NULL) return NULL;
  int count = atomic_load(&gImageCount);
  if (count > kMaxImages) count = kMaxImages;
  // From the last: a new image can have the place of one that was unloaded.
  for (int i = count - 1; i >= 0; i--) {
    const Image *image = &gImages[i];
    if (atomic_load(&image->ready) && address >= image->base && address < image->end) return image;
  }
  return NULL;
}

// --- Output ---

/// Collects the text, so a report is some writes and not thousands.
typedef struct {
  int fd;
  size_t length;
  char data[1024];
} Output;

static void Flush(Output *out)
{
  size_t done = 0;
  while (done < out->length) {
    ssize_t n = write(out->fd, out->data + done, out->length - done);
    if (n <= 0) break;
    done += (size_t)n;
  }
  out->length = 0;
}

static void PutChar(Output *out, char c)
{
  if (out->length == sizeof(out->data)) Flush(out);
  out->data[out->length++] = c;
}

static void Put(Output *out, const char *s)
{
  // A newline in a name would start a line of its own.
  for (; *s != '\0'; s++) PutChar(out, *s == '\n' ? ' ' : *s);
}

static void PutHex(Output *out, uint64_t value, int digits)
{
  for (int shift = (digits - 1) * 4; shift >= 0; shift -= 4) {
    PutChar(out, "0123456789abcdef"[(value >> shift) & 0xf]);
  }
}

// --- Threads ---

/// Reads memory that can be gone: an error, not a fault.
static bool ReadWords(uintptr_t address, uintptr_t *words, size_t count)
{
  vm_size_t size = 0;
  kern_return_t result = vm_read_overwrite(mach_task_self(), (vm_address_t)address, count * sizeof(uintptr_t),
                                           (vm_address_t)words, &size);
  return result == KERN_SUCCESS && size == count * sizeof(uintptr_t);
}

/// A return address without its signature (arm64e). User addresses have
/// at most 47 bits on iOS.
static uintptr_t Strip(uintptr_t address)
{
#if defined(__arm64__)
  return address & 0x7fffffffffffull;
#else
  return address;
#endif
}

/// The frames of a thread that is suspended, from its registers.
static int FramesOf(thread_t thread, uintptr_t *frames, int max)
{
#if defined(__arm64__)
  arm_thread_state64_t state;
  mach_msg_type_number_t count = ARM_THREAD_STATE64_COUNT;
  if (thread_get_state(thread, ARM_THREAD_STATE64, (thread_state_t)&state, &count) != KERN_SUCCESS) return 0;
  uintptr_t pc = Strip((uintptr_t)arm_thread_state64_get_pc(state));
  uintptr_t fp = Strip((uintptr_t)arm_thread_state64_get_fp(state));
  uintptr_t lr = Strip((uintptr_t)arm_thread_state64_get_lr(state));
#elif defined(__x86_64__)
  x86_thread_state64_t state;
  mach_msg_type_number_t count = x86_THREAD_STATE64_COUNT;
  if (thread_get_state(thread, x86_THREAD_STATE64, (thread_state_t)&state, &count) != KERN_SUCCESS) return 0;
  uintptr_t pc = (uintptr_t)state.__rip;
  uintptr_t fp = (uintptr_t)state.__rbp;
  uintptr_t lr = 0;
#else
  return 0;
#endif
  int n = 0;
  frames[n++] = pc;
  uintptr_t record[2];
  bool valid = fp != 0 && fp % sizeof(uintptr_t) == 0 && ReadWords(fp, record, 2);
  // A system call has no frame of its own: its caller is in the link register.
  if (lr != 0 && lr != pc && !(valid && Strip(record[1]) == lr) && ImageOf(lr) != NULL && n < max) frames[n++] = lr;
  while (valid && n < max) {
    uintptr_t next = Strip(record[0]);
    uintptr_t back = Strip(record[1]);
    if (back == 0) break;
    frames[n++] = back;
    if (next <= fp || next % sizeof(uintptr_t) != 0) break;
    fp = next;
    valid = ReadWords(fp, record, 2);
  }
  return n;
}

/// Suspends a thread for the time of its walk only. While it is suspended,
/// nothing here waits for it: no allocation, no lock.
static int SuspendedFrames(thread_t thread, uintptr_t *frames, int max)
{
  if (thread_suspend(thread) != KERN_SUCCESS) return 0;
  int n = FramesOf(thread, frames, max);
  thread_resume(thread);
  return n;
}

/// The main thread, set when the SDK's code loads.
static thread_t gMainThread = MACH_PORT_NULL;

static const char *StateName(int state)
{
  switch (state) {
    case TH_STATE_RUNNING: return "running";
    case TH_STATE_STOPPED: return "stopped";
    case TH_STATE_WAITING: return "waiting";
    case TH_STATE_UNINTERRUPTIBLE: return "uninterruptible";
    case TH_STATE_HALTED: return "halted";
    default: return "";
  }
}

static void PutImage(Output *out, const Image *image)
{
  Put(out, "image ");
  PutHex(out, image->base, 16);
  PutChar(out, ' ');
  PutHex(out, image->end, 16);
  PutChar(out, ' ');
  for (int i = 0; i < 16; i++) PutHex(out, image->uuid[i], 2);
  PutChar(out, ' ');
  Put(out, image->cpu == CPU_TYPE_X86_64           ? "x86_64"
          : image->cpu != CPU_TYPE_ARM64           ? "unknown"
          : image->subtype == CPU_SUBTYPE_ARM64E   ? "arm64e"
                                                   : "arm64");
  PutChar(out, ' ');
  Put(out, image->path);
  PutChar(out, '\n');
}

void OodleThreadsWrite(int fd)
{
  Output out;
  out.fd = fd;
  out.length = 0;
  // The images first: a report that is cut can still be symbolicated.
  int images = gImages == NULL ? 0 : atomic_load(&gImageCount);
  if (images > kMaxImages) images = kMaxImages;
  for (int i = 0; i < images; i++) {
    if (atomic_load(&gImages[i].ready)) PutImage(&out, &gImages[i]);
  }
  Flush(&out);

  thread_act_array_t threads = NULL;
  mach_msg_type_number_t count = 0;
  if (task_threads(mach_task_self(), &threads, &count) != KERN_SUCCESS) return;
  thread_t self = pthread_mach_thread_np(pthread_self());
  uintptr_t frames[kMaxFrames];
  for (mach_msg_type_number_t i = 0; i < count; i++) {
    thread_t thread = threads[i];
    if (thread == self || i < kMaxThreads) {
      thread_extended_info_data_t info;
      mach_msg_type_number_t size = THREAD_EXTENDED_INFO_COUNT;
      bool known = thread_info(thread, THREAD_EXTENDED_INFO, (thread_info_t)&info, &size) == KERN_SUCCESS;
      info.pth_name[sizeof(info.pth_name) - 1] = '\0';
      const char *name = thread == gMainThread ? "main" : known ? info.pth_name : "";
      if (thread == self) {
        Put(&out, "self ");
        Put(&out, name);
        PutChar(&out, '\n');
        mach_port_deallocate(mach_task_self(), thread);
        continue;
      }
      int n = SuspendedFrames(thread, frames, kMaxFrames);
      Put(&out, "thread ");
      PutHex(&out, i, 4);
      PutChar(&out, ' ');
      Put(&out, known ? StateName(info.pth_run_state) : "");
      PutChar(&out, ' ');
      Put(&out, name);
      PutChar(&out, '\n');
      for (int f = 0; f < n; f++) {
        Put(&out, "frame ");
        PutHex(&out, frames[f], 16);
        PutChar(&out, '\n');
      }
      Flush(&out);
    }
    mach_port_deallocate(mach_task_self(), thread);
  }
  vm_deallocate(mach_task_self(), (vm_address_t)threads, count * sizeof(thread_t));
}

// --- At the next start, or for a hang: Foundation is allowed here ---

@interface OodleImage : NSObject
@property(nonatomic) uint64_t base;
@property(nonatomic) uint64_t end;
@property(nonatomic, copy) NSString *uuid;
@property(nonatomic, copy) NSString *arch;
@property(nonatomic, copy) NSString *path;
@property(nonatomic) BOOL used;
@end

@implementation OodleImage

- (NSString *)name
{
  return self.path.lastPathComponent.length > 0 ? self.path.lastPathComponent : @"???";
}

/// The app's own images are in its bundle. All others come with iOS.
- (BOOL)isSystem
{
  return [self.path rangeOfString:@".app/"].location == NSNotFound;
}

- (NSDictionary *)json
{
  return @{
    @"name" : self.name,
    @"uuid" : self.uuid,
    @"arch" : self.arch,
    @"load_address" : [NSString stringWithFormat:@"0x%llx", self.base],
    @"max_address" : [NSString stringWithFormat:@"0x%llx", self.end],
    @"is_system" : @(self.isSystem),
  };
}

@end

static uint64_t HexValue(NSString *text)
{
  unsigned long long value = 0;
  [[NSScanner scannerWithString:text] scanHexLongLong:&value];
  return value;
}

/// "21B0E1C2..." as an UUID with its dashes.
static NSString *UUIDText(NSString *hex)
{
  if (hex.length != 32) return hex;
  NSString *u = hex.uppercaseString;
  return [NSString stringWithFormat:@"%@-%@-%@-%@-%@", [u substringWithRange:NSMakeRange(0, 8)],
                                    [u substringWithRange:NSMakeRange(8, 4)], [u substringWithRange:NSMakeRange(12, 4)],
                                    [u substringWithRange:NSMakeRange(16, 4)], [u substringFromIndex:20]];
}

static OodleImage *FindImage(NSArray<OodleImage *> *images, uint64_t address)
{
  for (OodleImage *image in images.reverseObjectEnumerator) {
    if (address >= image.base && address < image.end) return image;
  }
  return nil;
}

/// A frame line as in a system crash report: "0   Shop   0x1045 0x1000 + 69".
/// The offset from the image is what a dSYM needs.
static NSString *FrameLine(NSUInteger index, uint64_t address, OodleImage *image)
{
  return [NSString stringWithFormat:@"%-3lu %-35s 0x%016llx 0x%llx + %llu", (unsigned long)index,
                                    image ? image.name.UTF8String : "???", address, image.base, address - image.base];
}

/// The addresses of a symbolic stack ("0   Shop   0x0000000104519adc main + 92").
static void MarkUsed(NSArray<OodleImage *> *images, NSString *stack)
{
  for (NSString *line in [stack componentsSeparatedByString:@"\n"]) {
    NSRange at = [line rangeOfString:@" 0x"];
    if (at.location != NSNotFound) FindImage(images, HexValue([line substringFromIndex:at.location + 1])).used = YES;
  }
}

static NSDictionary *ThreadJson(NSString *name, BOOL crashed, NSString *state, NSString *stack)
{
  NSMutableDictionary *json = [@{@"name" : name, @"crashed" : @(crashed), @"stack" : stack} mutableCopy];
  if (state.length > 0) json[@"state"] = state;
  return json;
}

@implementation OodleThreads

+ (NSDictionary *)reportFromText:(NSString *)text crashedStack:(NSString *)stack
{
  NSString *name = @"Crashed thread";
  NSMutableArray<OodleImage *> *images = [NSMutableArray array];
  NSMutableArray<NSDictionary *> *threads = [NSMutableArray array];
  __block NSString *threadName = nil;
  __block NSString *threadState = nil;
  NSMutableArray<NSString *> *frames = [NSMutableArray array];
  void (^endThread)(void) = ^{
    if (threadName != nil) {
      [threads addObject:ThreadJson(threadName, NO, threadState, [frames componentsJoinedByString:@"\n"])];
    }
    threadName = nil;
    [frames removeAllObjects];
  };
  for (NSString *line in [text componentsSeparatedByString:@"\n"]) {
    NSArray<NSString *> *parts = [line componentsSeparatedByString:@" "];
    if ([line hasPrefix:@"image "] && parts.count >= 6) {
      OodleImage *image = [OodleImage new];
      image.base = HexValue(parts[1]);
      image.end = HexValue(parts[2]);
      image.uuid = UUIDText(parts[3]);
      image.arch = parts[4];
      // A path can have a space.
      image.path = [[parts subarrayWithRange:NSMakeRange(5, parts.count - 5)] componentsJoinedByString:@" "];
      [images addObject:image];
    } else if (line.length > 5 && [line hasPrefix:@"self "]) {
      name = [line substringFromIndex:5];
    } else if ([line hasPrefix:@"thread "] && parts.count >= 4) {
      endThread();
      threadState = parts[2];
      NSString *own = [[parts subarrayWithRange:NSMakeRange(3, parts.count - 3)] componentsJoinedByString:@" "];
      threadName = own.length > 0 ? own : [NSString stringWithFormat:@"Thread %llu", HexValue(parts[1])];
    } else if ([line hasPrefix:@"frame "] && parts.count == 2) {
      uint64_t address = HexValue(parts[1]);
      OodleImage *image = FindImage(images, address);
      image.used = YES;
      [frames addObject:FrameLine(frames.count, address, image)];
    }
  }
  endThread();
  if (stack.length > 0) {
    MarkUsed(images, stack);
    [threads insertObject:ThreadJson(name, YES, nil, stack) atIndex:0];
  }
  NSMutableArray<NSDictionary *> *used = [NSMutableArray array];
  // The app's images first: JS keeps the first ones when a report is too long.
  for (int system = 0; system < 2; system++) {
    for (OodleImage *image in images) {
      if (image.used && image.isSystem == (system == 1)) [used addObject:image.json];
    }
  }
  return @{@"threads" : threads, @"binary_images" : used};
}

/// The symbolic stack of the main thread, or "". dladdr() can take a lock
/// that the main thread has, so the thread runs again before it is called.
static NSString *MainThreadStack(thread_t main)
{
  uintptr_t frames[kMaxFrames];
  int n = SuspendedFrames(main, frames, kMaxFrames);
  NSMutableArray<NSString *> *lines = [NSMutableArray array];
  for (int i = 0; i < n; i++) {
    Dl_info info;
    // A return address can be the first byte of the next function.
    uintptr_t look = i == 0 ? frames[i] : frames[i] - 1;
    if (dladdr((void *)look, &info) != 0 && info.dli_fname != NULL) {
      const char *slash = strrchr(info.dli_fname, '/');
      const char *image = slash ? slash + 1 : info.dli_fname;
      NSString *symbol = info.dli_sname ? @(info.dli_sname) : nil;
      uintptr_t base = info.dli_sname ? (uintptr_t)info.dli_saddr : (uintptr_t)info.dli_fbase;
      if (symbol == nil) symbol = [NSString stringWithFormat:@"0x%lx", (unsigned long)base];
      [lines addObject:[NSString stringWithFormat:@"%-3d %-35s 0x%016lx %@ + %lu", i, image, (unsigned long)frames[i],
                                                  symbol, (unsigned long)(frames[i] - base)]];
    } else {
      [lines addObject:FrameLine((NSUInteger)i, frames[i], nil)];
    }
  }
  return [lines componentsJoinedByString:@"\n"];
}

/// Runs when the image loads, on the main thread.
+ (void)load
{
  if (pthread_main_np() != 0) gMainThread = pthread_mach_thread_np(pthread_self());
}

+ (NSDictionary *)reportOfBlockedMainThread
{
  OodleThreadsInstall();
  if (gMainThread == MACH_PORT_NULL) return @{};
  NSString *stack = MainThreadStack(gMainThread);
  NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:@"oodle-rum-threads.txt"];
  int fd = open(path.fileSystemRepresentation, O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (fd < 0) return @{@"stack" : stack};
  // The open file has no name, so nothing stays on disk.
  unlink(path.fileSystemRepresentation);
  OodleThreadsWrite(fd);
  lseek(fd, 0, SEEK_SET);
  NSFileHandle *file = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
  NSData *data = [file readDataToEndOfFileAndReturnError:nil];
  NSString *text = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
  NSMutableDictionary *report = [[self reportFromText:text ?: @"" crashedStack:@""] mutableCopy];
  // The main thread is the one that hangs: it goes first, with its symbols.
  NSMutableArray<NSDictionary *> *threads = [NSMutableArray array];
  if (stack.length > 0) [threads addObject:ThreadJson(@"main", YES, nil, stack)];
  for (NSDictionary *thread in report[@"threads"]) {
    if (![thread[@"name"] isEqual:@"main"]) [threads addObject:thread];
  }
  report[@"threads"] = threads;
  report[@"stack"] = stack;
  return report;
}

@end
