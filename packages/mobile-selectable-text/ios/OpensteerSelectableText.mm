#import "OpensteerSelectableText.h"
#import "OpensteerSelectableTextComponentDescriptor.h"
#import "OpensteerSelectableTextShadowNode.h"
#import <React/RCTConversions.h>
#import <React/RCTFabricComponentsPlugins.h>
#import <objc/runtime.h>
#import <react/renderer/components/OpensteerSelectableTextSpec/EventEmitters.h>
#import <react/renderer/components/OpensteerSelectableTextSpec/Props.h>
#import <react/renderer/components/OpensteerSelectableTextSpec/RCTComponentViewHelpers.h>
#import <react/renderer/textlayoutmanager/RCTAttributedTextUtils.h>

using namespace facebook::react;

@interface OpensteerSelectableTextView : UITextView
@end

@implementation OpensteerSelectableTextView
- (BOOL)canPerformAction:(SEL)action withSender:(id)sender {
  // Read-only UITextViews must still allow selecting all text.
  if (action == @selector(selectAll:)) {
    return self.selectable && self.text.length > 0 &&
           self.selectedRange.length < self.text.length;
  }
  return [super canPerformAction:action withSender:sender];
}
@end

@protocol OpensteerSelectableTextOutsideTapTarget <NSObject>
- (void)clearSelectionForOutsideTapWithHitView:(UIView *)hitView;
@end

@interface OpensteerSelectableTextOutsideTapCoordinator
    : NSObject <UIGestureRecognizerDelegate>

- (instancetype)initWithWindow:(UIWindow *)window;
- (void)addTarget:(id<OpensteerSelectableTextOutsideTapTarget>)target;
- (void)removeTarget:(id<OpensteerSelectableTextOutsideTapTarget>)target;

@end

static const void *OpensteerSelectableTextOutsideTapCoordinatorKey =
    &OpensteerSelectableTextOutsideTapCoordinatorKey;

@implementation OpensteerSelectableTextOutsideTapCoordinator {
  __weak UIWindow *_window;
  UITapGestureRecognizer *_recognizer;
  NSHashTable<id<OpensteerSelectableTextOutsideTapTarget>> *_targets;
}

- (instancetype)initWithWindow:(UIWindow *)window {
  if (self = [super init]) {
    _window = window;
    _targets = [NSHashTable weakObjectsHashTable];
    _recognizer =
        [[UITapGestureRecognizer alloc] initWithTarget:self
                                                action:@selector(handleTap:)];
    _recognizer.cancelsTouchesInView = NO;
    _recognizer.delegate = self;
    [window addGestureRecognizer:_recognizer];
  }
  return self;
}

- (void)addTarget:(id<OpensteerSelectableTextOutsideTapTarget>)target {
  [_targets addObject:target];
}

- (void)removeTarget:(id<OpensteerSelectableTextOutsideTapTarget>)target {
  [_targets removeObject:target];
  if (_targets.count > 0) {
    return;
  }

  UIWindow *window = _window;
  [window removeGestureRecognizer:_recognizer];
  if (objc_getAssociatedObject(
          window, OpensteerSelectableTextOutsideTapCoordinatorKey) == self) {
    objc_setAssociatedObject(window,
                             OpensteerSelectableTextOutsideTapCoordinatorKey,
                             nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
}

- (void)handleTap:(UITapGestureRecognizer *)sender {
  UIWindow *window = _window;
  if (window == nil) {
    return;
  }

  UIView *hitView = [window hitTest:[sender locationInView:window]
                          withEvent:nil];
  if (hitView == nil) {
    return;
  }
  for (id<OpensteerSelectableTextOutsideTapTarget> target in _targets
           .allObjects) {
    [target clearSelectionForOutsideTapWithHitView:hitView];
  }
}

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gestureRecognizer
    shouldRecognizeSimultaneouslyWithGestureRecognizer:
        (UIGestureRecognizer *)otherGestureRecognizer {
  return YES;
}

@end

static OpensteerSelectableTextOutsideTapCoordinator *
OpensteerSelectableTextOutsideTapCoordinatorForWindow(UIWindow *window) {
  OpensteerSelectableTextOutsideTapCoordinator *coordinator =
      objc_getAssociatedObject(
          window, OpensteerSelectableTextOutsideTapCoordinatorKey);
  if (coordinator == nil) {
    coordinator = [[OpensteerSelectableTextOutsideTapCoordinator alloc]
        initWithWindow:window];
    objc_setAssociatedObject(window,
                             OpensteerSelectableTextOutsideTapCoordinatorKey,
                             coordinator, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return coordinator;
}

static NSLineBreakMode
OpensteerLineBreakMode(int numberOfLines,
                       OpensteerSelectableTextEllipsizeMode ellipsizeMode) {
  if (numberOfLines <= 0) {
    return NSLineBreakByWordWrapping;
  }
  switch (ellipsizeMode) {
  case OpensteerSelectableTextEllipsizeMode::Head:
    return NSLineBreakByTruncatingHead;
  case OpensteerSelectableTextEllipsizeMode::Middle:
    return NSLineBreakByTruncatingMiddle;
  case OpensteerSelectableTextEllipsizeMode::Tail:
    return NSLineBreakByTruncatingTail;
  case OpensteerSelectableTextEllipsizeMode::Clip:
    return NSLineBreakByClipping;
  }
}

@interface OpensteerSelectableText () <RCTOpensteerSelectableTextViewProtocol,
                                       UITextViewDelegate,
                                       OpensteerSelectableTextOutsideTapTarget>
@end

@implementation OpensteerSelectableText {
  UIView *_view;
  OpensteerSelectableTextView *_textView;
  BOOL _textLayoutNeedsUpdate;
  OpensteerSelectableTextShadowNode::ConcreteState::Shared _state;
  __weak UIWindow *_outsideTapWindow;
  BOOL _suppressSelectionChange;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      OpensteerSelectableTextComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const OpensteerSelectableTextProps>();
    _props = defaultProps;
    _view = [[UIView alloc] init];
    self.contentView = _view;
    self.clipsToBounds = YES;
    _textView = [[OpensteerSelectableTextView alloc] init];
    _textView.backgroundColor = [UIColor clearColor];
    _textView.scrollEnabled = NO;
    _textView.editable = NO;
    _textView.selectable = YES;
    _textView.textContainerInset = UIEdgeInsetsZero;
    _textView.textContainer.lineFragmentPadding = 0;
    _textView.textContainer.lineBreakMode = NSLineBreakByWordWrapping;
    _textView.textContainer.widthTracksTextView = NO;
    _textView.textContainer.heightTracksTextView = NO;
    _textView.delegate = self;
    _textView.textDragInteraction.enabled = NO;
    _textView.layoutManager.usesFontLeading = NO;
    [self addSubview:_textView];
  }
  return self;
}

- (void)didMoveToWindow {
  [super didMoveToWindow];
  if (_outsideTapWindow == self.window) {
    return;
  }
  OpensteerSelectableTextOutsideTapCoordinator *coordinator =
      objc_getAssociatedObject(_outsideTapWindow,
                               OpensteerSelectableTextOutsideTapCoordinatorKey);
  [coordinator removeTarget:self];
  _outsideTapWindow = self.window;
  if (_outsideTapWindow != nil) {
    [OpensteerSelectableTextOutsideTapCoordinatorForWindow(_outsideTapWindow)
        addTarget:self];
  }
}

- (void)dealloc {
  OpensteerSelectableTextOutsideTapCoordinator *coordinator =
      objc_getAssociatedObject(_outsideTapWindow,
                               OpensteerSelectableTextOutsideTapCoordinatorKey);
  [coordinator removeTarget:self];
}

- (void)prepareForRecycle {
  [super prepareForRecycle];
  OpensteerSelectableTextOutsideTapCoordinator *coordinator =
      objc_getAssociatedObject(_outsideTapWindow,
                               OpensteerSelectableTextOutsideTapCoordinatorKey);
  [coordinator removeTarget:self];
  _outsideTapWindow = nil;
  _state.reset();
  _textView.selectedTextRange = nil;
  _textView.frame = CGRectZero;
  _textView.textContainerInset = UIEdgeInsetsZero;
  _textView.attributedText = nil;
  _textView.backgroundColor = [UIColor clearColor];
  _textView.tintColor = nil;
  _textView.selectable = YES;
  _textView.textContainer.maximumNumberOfLines = 0;
  _textView.textContainer.lineBreakMode = NSLineBreakByWordWrapping;
  _textLayoutNeedsUpdate = YES;
}

- (void)updateLayoutMetrics:(const LayoutMetrics &)layoutMetrics
           oldLayoutMetrics:(const LayoutMetrics &)oldLayoutMetrics {
  [super updateLayoutMetrics:layoutMetrics oldLayoutMetrics:oldLayoutMetrics];
  if (layoutMetrics.frame != oldLayoutMetrics.frame ||
      layoutMetrics.contentInsets != oldLayoutMetrics.contentInsets) {
    _textLayoutNeedsUpdate = YES;
    [self setNeedsLayout];
    [self setNeedsDisplay];
  }
}

- (void)layoutSubviews {
  [super layoutSubviews];
  const UIEdgeInsets contentInsets = UIEdgeInsetsMake(
      _layoutMetrics.contentInsets.top, _layoutMetrics.contentInsets.left,
      _layoutMetrics.contentInsets.bottom, _layoutMetrics.contentInsets.right);
  if (!CGRectEqualToRect(_textView.frame, _view.frame) ||
      !UIEdgeInsetsEqualToEdgeInsets(_textView.textContainerInset,
                                     contentInsets)) {
    _textView.frame = _view.frame;
    _textView.textContainerInset = contentInsets;
    _textLayoutNeedsUpdate = YES;
    [self setNeedsDisplay];
  }
}

- (void)drawRect:(CGRect)rect {
  if (!_state) {
    return;
  }
  NSMutableAttributedString *text = [RCTNSAttributedStringFromAttributedString(
      _state->getData().attributedString) mutableCopy];
  RCTApplyBaselineOffset(text);
  const BOOL textChanged =
      ![_textView.attributedText isEqualToAttributedString:text];
  const BOOL frameChanged = _textLayoutNeedsUpdate;
  if (!textChanged && !frameChanged) {
    return;
  }
  if (textChanged) {
    const NSRange savedRange = _textView.selectedRange;
    _suppressSelectionChange = YES;
    _textView.attributedText = text;
    if (savedRange.location != NSNotFound && savedRange.length > 0 &&
        NSMaxRange(savedRange) <= text.length) {
      _textView.selectedRange = savedRange;
    }
    _suppressSelectionChange = NO;
  }
  if (frameChanged) {
    const CGRect contentFrame =
        RCTCGRectFromRect(_layoutMetrics.getContentFrame());
    const CGFloat containerWidth =
        CGRectGetWidth(contentFrame) > 0 ? CGRectGetWidth(contentFrame)
                                         : CGRectGetWidth(_view.frame);
    _textView.textContainer.size = CGSizeMake(containerWidth, CGFLOAT_MAX);
  }
  _textLayoutNeedsUpdate = NO;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<OpensteerSelectableTextProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<OpensteerSelectableTextProps const>(props);

  if (oldViewProps.numberOfLines != newViewProps.numberOfLines ||
      oldViewProps.ellipsizeMode != newViewProps.ellipsizeMode) {
    _textView.textContainer.maximumNumberOfLines =
        std::max(0, newViewProps.numberOfLines);
    _textView.textContainer.lineBreakMode = OpensteerLineBreakMode(
        newViewProps.numberOfLines, newViewProps.ellipsizeMode);
  }
  if (oldViewProps.selectable != newViewProps.selectable) {
    _textView.selectable = newViewProps.selectable;
  }
  if (oldViewProps.allowFontScaling != newViewProps.allowFontScaling) {
    _textView.adjustsFontForContentSizeCategory = newViewProps.allowFontScaling;
  }
  if (oldViewProps.backgroundColor != newViewProps.backgroundColor) {
    UIColor *bg = RCTUIColorFromSharedColor(newViewProps.backgroundColor);
    _textView.backgroundColor = bg ?: [UIColor clearColor];
  }
  if (oldViewProps.selectionColor != newViewProps.selectionColor) {
    _textView.tintColor = RCTUIColorFromSharedColor(newViewProps.selectionColor);
  }
  [super updateProps:props oldProps:oldProps];
}

- (void)updateState:(const facebook::react::State::Shared &)state
           oldState:(const facebook::react::State::Shared &)oldState {
  _state = std::static_pointer_cast<
      const OpensteerSelectableTextShadowNode::ConcreteState>(state);
  [self setNeedsDisplay];
}

- (void)clearSelectionForOutsideTapWithHitView:(UIView *)hitView {
  if ([hitView isDescendantOfView:self]) {
    return;
  }
  UITextView *textView = _textView;
  // Allow a pending native Copy action to consume its selection first.
  dispatch_async(dispatch_get_main_queue(), ^{
    UITextRange *range = textView.selectedTextRange;
    if (range != nil && !range.isEmpty) {
      textView.selectedTextRange = nil;
    }
  });
}

- (void)textViewDidChangeSelection:(UITextView *)textView {
  if (_suppressSelectionChange || _eventEmitter == nullptr) {
    return;
  }
  const NSRange range = textView.selectedRange;
  if (range.location == NSNotFound) {
    return;
  }
  std::dynamic_pointer_cast<
      const facebook::react::OpensteerSelectableTextEventEmitter>(_eventEmitter)
      ->onSelectionChange(
          facebook::react::OpensteerSelectableTextEventEmitter::
              OnSelectionChange{static_cast<int>(self.tag),
                                static_cast<int>(range.location),
                                static_cast<int>(NSMaxRange(range))});
}

Class<RCTComponentViewProtocol> OpensteerSelectableTextCls(void) {
  return OpensteerSelectableText.class;
}

@end
