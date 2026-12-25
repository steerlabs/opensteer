import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("enumerates a snapshot when a synchronous iOS header update can unmount its children", () => {
  const header = readFileSync(
    new URL(
      "../apps/mobile/node_modules/react-native-screens/ios/RNSScreenStackHeaderConfig.mm",
      import.meta.url,
    ),
    "utf8",
  );
  // A shadow-state update can synchronously mount a new header. The next iteration
  // over the old mutable array would then abort the app.
  const layout = header
    .split("- (void)updateHeaderStateInShadowTreeInContextOfNavigationBar:")[1]
    ?.split("\n}")[0];
  expect(layout).toContain("subview in [self.reactSubviews copy]");
});
