#include "OpensteerSelectableTextShadowNode.h"
#include "OpensteerSelectableTextRunShadowNode.h"
#include <react/renderer/components/view/ViewShadowNode.h>
#import <react/renderer/textlayoutmanager/RCTAttributedTextUtils.h>

#include <algorithm>
#include <cmath>

namespace facebook::react {

OpensteerSelectableTextShadowNode::OpensteerSelectableTextShadowNode(
    const ShadowNode &sourceShadowNode, const ShadowNodeFragment &fragment)
    : ConcreteViewShadowNode(sourceShadowNode, fragment) {}

AttributedString OpensteerSelectableTextShadowNode::buildAttributedString(
    const LayoutContext &layoutContext) const {
  const auto &baseProps = getConcreteProps();

  Float fontSizeMultiplier = 1.0;
  if (baseProps.allowFontScaling) {
    fontSizeMultiplier = layoutContext.fontSizeMultiplier;
    if (baseProps.maxFontSizeMultiplier >= 1.0 &&
        fontSizeMultiplier > baseProps.maxFontSizeMultiplier) {
      fontSizeMultiplier = baseProps.maxFontSizeMultiplier;
    }
  }

  auto baseAttributedString = AttributedString{};
  const auto &children = getChildren();
  for (size_t i = 0; i < children.size(); i++) {
    const auto child = children[i].get();
    if (auto runChild =
            dynamic_cast<const OpensteerSelectableTextRunShadowNode *>(child)) {
      const auto &props = runChild->getConcreteProps();
      auto fragment = AttributedString::Fragment{};
      auto textAttributes = TextAttributes::defaultTextAttributes();

      textAttributes.allowFontScaling = baseProps.allowFontScaling;
      if (isColorMeaningful(props.backgroundColor)) {
        textAttributes.backgroundColor = props.backgroundColor;
      }
      const Float baseFontSize = props.fontSize > 0 ? props.fontSize : 14.0f;
      textAttributes.fontSize = baseFontSize * fontSizeMultiplier;
      if (props.lineHeight > 0) {
        textAttributes.lineHeight = props.lineHeight * fontSizeMultiplier;
      }
      if (isColorMeaningful(props.color)) {
        textAttributes.foregroundColor = props.color;
      }
      if (props.shadowRadius > 0) {
        textAttributes.textShadowColor = props.shadowColor;
        textAttributes.textShadowOffset = props.shadowOffset;
        textAttributes.textShadowRadius = props.shadowRadius;
      }
      if (props.letterSpacing != 0) {
        textAttributes.letterSpacing = props.letterSpacing;
      }
      if (isColorMeaningful(props.textDecorationColor)) {
        textAttributes.textDecorationColor = props.textDecorationColor;
      }
      if (!props.fontFamily.empty()) {
        textAttributes.fontFamily = props.fontFamily;
      }

      if (props.fontStyle == OpensteerSelectableTextRunFontStyle::Italic) {
        textAttributes.fontStyle = FontStyle::Italic;
      } else {
        textAttributes.fontStyle = FontStyle::Normal;
      }

      if (props.fontWeight == OpensteerSelectableTextRunFontWeight::Bold) {
        textAttributes.fontWeight = FontWeight::Bold;
      } else if (props.fontWeight ==
                 OpensteerSelectableTextRunFontWeight::UltraLight) {
        textAttributes.fontWeight = FontWeight::UltraLight;
      } else if (props.fontWeight ==
                 OpensteerSelectableTextRunFontWeight::Light) {
        textAttributes.fontWeight = FontWeight::Light;
      } else if (props.fontWeight ==
                 OpensteerSelectableTextRunFontWeight::Medium) {
        textAttributes.fontWeight = FontWeight::Medium;
      } else if (props.fontWeight ==
                 OpensteerSelectableTextRunFontWeight::Semibold) {
        textAttributes.fontWeight = FontWeight::Semibold;
      } else if (props.fontWeight ==
                 OpensteerSelectableTextRunFontWeight::Heavy) {
        textAttributes.fontWeight = FontWeight::Heavy;
      } else {
        textAttributes.fontWeight = FontWeight::Regular;
      }

      if (props.textDecorationLine ==
          OpensteerSelectableTextRunTextDecorationLine::LineThrough) {
        textAttributes.textDecorationLineType =
            TextDecorationLineType::Strikethrough;
      } else if (props.textDecorationLine ==
                 OpensteerSelectableTextRunTextDecorationLine::Underline) {
        textAttributes.textDecorationLineType =
            TextDecorationLineType::Underline;
      } else {
        textAttributes.textDecorationLineType = TextDecorationLineType::None;
      }

      if (props.textDecorationStyle ==
          OpensteerSelectableTextRunTextDecorationStyle::Solid) {
        textAttributes.textDecorationStyle = TextDecorationStyle::Solid;
      } else if (props.textDecorationStyle ==
                 OpensteerSelectableTextRunTextDecorationStyle::Dotted) {
        textAttributes.textDecorationStyle = TextDecorationStyle::Dotted;
      } else if (props.textDecorationStyle ==
                 OpensteerSelectableTextRunTextDecorationStyle::Dashed) {
        textAttributes.textDecorationStyle = TextDecorationStyle::Dashed;
      } else if (props.textDecorationStyle ==
                 OpensteerSelectableTextRunTextDecorationStyle::Double) {
        textAttributes.textDecorationStyle = TextDecorationStyle::Double;
      }

      if (props.textAlign == OpensteerSelectableTextRunTextAlign::Left) {
        textAttributes.alignment = TextAlignment::Left;
      } else if (props.textAlign == OpensteerSelectableTextRunTextAlign::Right) {
        textAttributes.alignment = TextAlignment::Right;
      } else if (props.textAlign == OpensteerSelectableTextRunTextAlign::Center) {
        textAttributes.alignment = TextAlignment::Center;
      } else if (props.textAlign ==
                 OpensteerSelectableTextRunTextAlign::Justify) {
        textAttributes.alignment = TextAlignment::Justified;
      } else if (props.textAlign == OpensteerSelectableTextRunTextAlign::Auto) {
        textAttributes.alignment = TextAlignment::Natural;
      }

      fragment.string = props.text;
      fragment.textAttributes = textAttributes;

      baseAttributedString.appendFragment(std::move(fragment));
    }
  }

  return baseAttributedString;
}

Size OpensteerSelectableTextShadowNode::measureContent(
    const LayoutContext &layoutContext,
    const LayoutConstraints &layoutConstraints) const {
  const auto &baseProps = getConcreteProps();
  _attributedString = buildAttributedString(layoutContext);
  _hasMeasured = true;

  NSMutableAttributedString *convertedAttributedString =
      [RCTNSAttributedStringFromAttributedString(_attributedString)
          mutableCopy];
  // Match React Native's baseline offset in both measurement and rendering.
  RCTApplyBaselineOffset(convertedAttributedString);

  const CGFloat maximumWidth =
      std::isfinite(layoutConstraints.maximumSize.width)
          ? layoutConstraints.maximumSize.width
          : CGFLOAT_MAX;
  NSTextStorage *textStorage = [[NSTextStorage alloc]
      initWithAttributedString:convertedAttributedString];
  NSLayoutManager *layoutManager = [[NSLayoutManager alloc] init];
  layoutManager.usesFontLeading = NO;
  NSTextContainer *textContainer = [[NSTextContainer alloc]
      initWithSize:CGSizeMake(maximumWidth, CGFLOAT_MAX)];
  textContainer.lineFragmentPadding = 0;
  textContainer.maximumNumberOfLines = std::max(0, baseProps.numberOfLines);
  if (baseProps.numberOfLines <= 0) {
    textContainer.lineBreakMode = NSLineBreakByWordWrapping;
  } else if (baseProps.ellipsizeMode ==
             OpensteerSelectableTextEllipsizeMode::Head) {
    textContainer.lineBreakMode = NSLineBreakByTruncatingHead;
  } else if (baseProps.ellipsizeMode ==
             OpensteerSelectableTextEllipsizeMode::Middle) {
    textContainer.lineBreakMode = NSLineBreakByTruncatingMiddle;
  } else if (baseProps.ellipsizeMode ==
             OpensteerSelectableTextEllipsizeMode::Tail) {
    textContainer.lineBreakMode = NSLineBreakByTruncatingTail;
  } else {
    textContainer.lineBreakMode = NSLineBreakByClipping;
  }
  [layoutManager addTextContainer:textContainer];
  [textStorage addLayoutManager:layoutManager];
  [layoutManager ensureLayoutForTextContainer:textContainer];
  const CGRect usedRect =
      [layoutManager usedRectForTextContainer:textContainer];

  return {
      std::clamp(static_cast<Float>(std::ceil(usedRect.size.width)),
                 layoutConstraints.minimumSize.width,
                 layoutConstraints.maximumSize.width),
      std::clamp(static_cast<Float>(std::ceil(usedRect.size.height)),
                 layoutConstraints.minimumSize.height,
                 layoutConstraints.maximumSize.height),
  };
}

void OpensteerSelectableTextShadowNode::layout(LayoutContext layoutContext) {
  ensureUnsealed();
  if (!_hasMeasured) {
    _attributedString = buildAttributedString(layoutContext);
  }
  setStateData(OpensteerSelectableTextStateReal{
      _attributedString,
  });
}

} // namespace facebook::react
