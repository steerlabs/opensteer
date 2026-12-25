#import "BoundedCommits.h"

#import <React/RCTAssert.h>
#import <memory>
#import <react/featureflags/ReactNativeFeatureFlags.h>
#import <react/featureflags/ReactNativeFeatureFlagsOverridesOSSStable.h>

namespace {
class BoundedCommitFlags : public facebook::react::ReactNativeFeatureFlagsOverridesOSSStable {
 public:
  bool preventShadowTreeCommitExhaustion() override
  {
    return true;
  }
};
} // namespace

void OpensteerBoundReactCommits(void)
{
  // `override` may be called once, and React Native's factory has. Nothing has read a flag yet.
  __unused const auto read =
      facebook::react::ReactNativeFeatureFlags::dangerouslyForceOverride(std::make_unique<BoundedCommitFlags>());
  RCTAssert(!read.has_value(), @"React Native read its flags before they were set: %s", read->c_str());
}
