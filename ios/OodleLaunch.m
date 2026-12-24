#import "OodleLaunch.h"

#import <UIKit/UIKit.h>
#import <stdatomic.h>

static _Atomic(double) gFirstActiveMs = 0;

@implementation OodleLaunch

/// Runs when the image loads. An app can make React Native a long time
/// after it became active, so nothing that starts with it sees this.
+ (void)load
{
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  __block id token = [center addObserverForName:UIApplicationDidBecomeActiveNotification
                                         object:nil
                                          queue:nil
                                     usingBlock:^(NSNotification *note) {
                                       if (token == nil) return;
                                       atomic_store(&gFirstActiveMs, NSDate.date.timeIntervalSince1970 * 1000);
                                       [center removeObserver:token];
                                       token = nil;
                                     }];
}

+ (double)firstActiveMs
{
  return atomic_load(&gFirstActiveMs);
}

@end
