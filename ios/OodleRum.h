#import <Foundation/Foundation.h>

// The codegen spec is C++. Swift builds the module of this pod as
// Objective-C, so the spec is imported only in Objective-C++ files.
// An app on the old architecture has no spec: the bridge finds the methods
// that OodleRum.mm exports.
#import <React/RCTBridgeModule.h>
#if defined(__cplusplus) && defined(RCT_NEW_ARCH_ENABLED)
#import <OodleRumSpec/OodleRumSpec.h>
#endif

NS_ASSUME_NONNULL_BEGIN

#if defined(__cplusplus) && defined(RCT_NEW_ARCH_ENABLED)
@interface OodleRum : NSObject <NativeOodleRumSpec>
#else
@interface OodleRum : NSObject <RCTBridgeModule>
#endif
@end

NS_ASSUME_NONNULL_END
