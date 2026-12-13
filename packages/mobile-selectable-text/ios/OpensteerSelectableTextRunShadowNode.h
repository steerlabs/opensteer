#pragma once

#include <react/renderer/components/OpensteerSelectableTextSpec/EventEmitters.h>
#include <react/renderer/components/OpensteerSelectableTextSpec/Props.h>
#include <react/renderer/components/OpensteerSelectableTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char OpensteerSelectableTextRunComponentName[];

using OpensteerSelectableTextRunShadowNode = ConcreteViewShadowNode<
    OpensteerSelectableTextRunComponentName, OpensteerSelectableTextRunProps,
    OpensteerSelectableTextRunEventEmitter, OpensteerSelectableTextRunState>;
} // namespace facebook::react
