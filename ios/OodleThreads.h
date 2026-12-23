#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Reads the threads of this process and the images of their code, for a
/// crash or a hang. The C functions can run in a signal handler: they
/// allocate nothing, take no lock and call no Objective-C.

/// Learns the loaded images. Call before the first report.
void OodleThreadsInstall(void);

/// Writes the name of the current thread, the stack of each other one, and the images of this process
/// that the frames can name, as lines of text.
void OodleThreadsWrite(int fd);

@interface OodleThreads : NSObject

/// The lines of OodleThreadsWrite() as `threads` and `binary_images`. The
/// images are only those that `stack` or a thread names. `stack` is of the
/// thread that wrote the text, and becomes the first thread.
+ (NSDictionary *)reportFromText:(NSString *)text
                    crashedStack:(NSString *)stack;

/// The threads now, from a thread that is not blocked. `stack` is the
/// stack of the main thread, `threads` and `binary_images` as above.
+ (NSDictionary *)reportOfBlockedMainThread;

@end

NS_ASSUME_NONNULL_END
