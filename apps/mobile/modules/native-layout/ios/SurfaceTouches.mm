#import "SurfaceTouches.h"

// Its header is C++, which Swift can't read.
#import <React/RCTSurfaceTouchHandler.h>

@implementation SurfaceTouches

+ (UIGestureRecognizer *)attachToView:(UIView *)view
{
  RCTSurfaceTouchHandler *touches = [RCTSurfaceTouchHandler new];
  [touches attachToView:view];
  return touches;
}

+ (void)detach:(UIGestureRecognizer *)touches fromView:(UIView *)view
{
  [(RCTSurfaceTouchHandler *)touches detachFromView:view];
}

@end
