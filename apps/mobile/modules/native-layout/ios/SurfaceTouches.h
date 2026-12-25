#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Hands the touches of a view outside React Native's own root view to React Native.
@interface SurfaceTouches : NSObject

+ (UIGestureRecognizer *)attachToView:(UIView *)view NS_SWIFT_NAME(attach(to:));
+ (void)detach:(UIGestureRecognizer *)touches fromView:(UIView *)view NS_SWIFT_NAME(detach(_:from:));

@end

NS_ASSUME_NONNULL_END
