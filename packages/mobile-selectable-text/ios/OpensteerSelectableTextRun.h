#ifdef RCT_NEW_ARCH_ENABLED
#import <React/RCTComponent.h>
#import <React/RCTViewComponentView.h>
#import <UIKit/UIKit.h>

#ifndef OpensteerSelectableTextRunNativeComponent_h
#define OpensteerSelectableTextRunNativeComponent_h

NS_ASSUME_NONNULL_BEGIN

@interface OpensteerSelectableTextRun : RCTViewComponentView

@property(nonatomic, copy, nullable) NSString *text;
@end

NS_ASSUME_NONNULL_END

#endif /* OpensteerSelectableTextRunNativeComponent_h */
#endif /* RCT_NEW_ARCH_ENABLED */
