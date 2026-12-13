#pragma once

#include <react/renderer/components/OpensteerSelectableTextSpec/EventEmitters.h>
#include <react/renderer/components/OpensteerSelectableTextSpec/Props.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>
#include <react/renderer/core/LayoutContext.h>
#include <react/renderer/core/ShadowNode.h>
#include <react/renderer/textlayoutmanager/TextLayoutManager.h>

namespace facebook::react {

extern const char OpensteerSelectableTextComponentName[];

class OpensteerSelectableTextStateReal final {
public:
  AttributedString attributedString;
};

class OpensteerSelectableTextShadowNode final
    : public ConcreteViewShadowNode<
          OpensteerSelectableTextComponentName, OpensteerSelectableTextProps,
          OpensteerSelectableTextEventEmitter,
          OpensteerSelectableTextStateReal> {
public:
  using ConcreteViewShadowNode::ConcreteViewShadowNode;

  OpensteerSelectableTextShadowNode(const ShadowNode &sourceShadowNode,
                                    const ShadowNodeFragment &fragment);

  static ShadowNodeTraits BaseTraits() {
    auto traits = ConcreteViewShadowNode::BaseTraits();
    traits.set(ShadowNodeTraits::Trait::LeafYogaNode);
    traits.set(ShadowNodeTraits::Trait::MeasurableYogaNode);
    return traits;
  }

  void layout(LayoutContext layoutContext) override;

  Size
  measureContent(const LayoutContext &layoutContext,
                 const LayoutConstraints &layoutConstraints) const override;

private:
  AttributedString buildAttributedString(const LayoutContext &layoutContext) const;

  mutable AttributedString _attributedString;
  mutable bool _hasMeasured{false};
};
} // namespace facebook::react
