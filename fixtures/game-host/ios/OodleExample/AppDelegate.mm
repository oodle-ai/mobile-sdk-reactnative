// Stands for a game that shows React Native screens on top of its own. See
// GameActivity.kt, which does the same on Android. The launch arguments
// -openAfterMs and -closeAfterMs are its extras.
#import "AppDelegate.h"

#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#import <React/RCTBridge.h>
#import <React/RCTBundleURLProvider.h>
#import <React/RCTRootView.h>

@interface GameView : UIView
@end

@implementation GameView {
  id<MTLCommandQueue> _queue;
  CADisplayLink *_link;
}

+ (Class)layerClass
{
  return [CAMetalLayer class];
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if (self = [super initWithFrame:frame]) {
    CAMetalLayer *layer = (CAMetalLayer *)self.layer;
    layer.device = MTLCreateSystemDefaultDevice();
    _queue = [layer.device newCommandQueue];
    _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(draw:)];
    [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
  }
  return self;
}

- (void)draw:(CADisplayLink *)link
{
  // iOS ends an app that uses the GPU in the background.
  if (UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return;
  id<CAMetalDrawable> drawable = [(CAMetalLayer *)self.layer nextDrawable];
  if (drawable == nil) return;
  MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
  pass.colorAttachments[0].texture = drawable.texture;
  pass.colorAttachments[0].loadAction = MTLLoadActionClear;
  pass.colorAttachments[0].clearColor = MTLClearColorMake(0.1, 0.2, (sin(link.timestamp) + 1) / 2, 1);
  id<MTLCommandBuffer> buffer = [_queue commandBuffer];
  [[buffer renderCommandEncoderWithDescriptor:pass] endEncoding];
  [buffer presentDrawable:drawable];
  [buffer commit];
}

@end

@interface AppDelegate () <RCTBridgeDelegate>
@end

@implementation AppDelegate {
  RCTBridge *_bridge;
  NSInteger _opens;
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  UIViewController *game = [UIViewController new];
  self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
  game.view = [[GameView alloc] initWithFrame:self.window.bounds];
  self.window.rootViewController = game;
  [self.window makeKeyAndVisible];
  [self openLater];
  return YES;
}

- (void)openLater
{
  NSInteger wait = [NSUserDefaults.standardUserDefaults integerForKey:@"openAfterMs"] ?: 5000;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, wait * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    [self open];
  });
}

- (void)open
{
  _opens++;
  _bridge = [[RCTBridge alloc] initWithDelegate:self launchOptions:nil];
  UIViewController *screens = [UIViewController new];
  screens.view = [[RCTRootView alloc] initWithBridge:_bridge moduleName:@"OodleExample" initialProperties:nil];
  screens.modalPresentationStyle = UIModalPresentationFullScreen;
  [self.window.rootViewController presentViewController:screens animated:NO completion:nil];
  NSInteger close = [NSUserDefaults.standardUserDefaults integerForKey:@"closeAfterMs"];
  if (close <= 0 || _opens > 1) return;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, close * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    [self close];
  });
}

// Ends React Native too, so the next open starts new JS in the same process.
- (void)close
{
  [self.window.rootViewController dismissViewControllerAnimated:NO completion:^{
    [self->_bridge invalidate];
    self->_bridge = nil;
    [self openLater];
  }];
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
#if DEBUG
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@"index"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end
