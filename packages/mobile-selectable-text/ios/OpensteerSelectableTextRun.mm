#import "OpensteerSelectableTextRun.h"
#import "OpensteerSelectableTextRunComponentDescriptor.h"
#import <React/RCTFabricComponentsPlugins.h>
#import <react/renderer/components/OpensteerSelectableTextSpec/Props.h>
#import <react/renderer/components/OpensteerSelectableTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface OpensteerSelectableTextRun () <RCTOpensteerSelectableTextRunViewProtocol>
@end

@implementation OpensteerSelectableTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      OpensteerSelectableTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const OpensteerSelectableTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<OpensteerSelectableTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<OpensteerSelectableTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> OpensteerSelectableTextRunCls(void) {
  return OpensteerSelectableTextRun.class;
}

@end
