#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface OpensteerSelectableTextManager : RCTViewManager
@end

@implementation OpensteerSelectableTextManager

RCT_EXPORT_MODULE(OpensteerSelectableText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface OpensteerSelectableTextRunManager : RCTViewManager
@end

@implementation OpensteerSelectableTextRunManager

RCT_EXPORT_MODULE(OpensteerSelectableTextRun)

- (UIView *)view {
  return nil;
}

@end
