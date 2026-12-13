#pragma once

#include "OpensteerSelectableTextRunShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using OpensteerSelectableTextRunComponentDescriptor =
    ConcreteComponentDescriptor<OpensteerSelectableTextRunShadowNode>;

void OpensteerSelectableTextRunSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
