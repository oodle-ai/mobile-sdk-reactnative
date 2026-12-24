#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// When the app came to the screen for the first time.
@interface OodleLaunch : NSObject

/// Wall clock time in ms of the first time that the app became active, or
/// 0 when it did not yet.
+ (double)firstActiveMs;

@end

NS_ASSUME_NONNULL_END
