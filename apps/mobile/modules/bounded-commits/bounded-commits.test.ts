import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const installed = (name: string) => dirname(require.resolve(`${name}/package.json`));

it("is still needed: React Native releases with endless commits", () => {
  const flags = join(installed("react-native"), "ReactCommon/react/featureflags");
  const off = /bool preventShadowTreeCommitExhaustion\(\) override \{\s*return false;/u;
  expect(
    readFileSync(join(flags, "ReactNativeFeatureFlagsDefaults.h"), "utf8"),
    "React Native bounds commits by itself now: delete modules/bounded-commits.",
  ).toMatch(off);
  // What the module turns the flag on over. Its own answer there would be React Native's news too.
  expect(
    readFileSync(join(flags, "ReactNativeFeatureFlagsOverridesOSSStable.h"), "utf8"),
  ).not.toContain("preventShadowTreeCommitExhaustion");
});

it("runs after React Native's flags are set and before it starts", () => {
  const template = join(installed("expo"), "template.tgz");
  const launch = execFileSync(
    "tar",
    ["-xzOf", template, "package/ios/HelloWorld/AppDelegate.swift"],
    { encoding: "utf8" },
  );
  const factory = launch.indexOf("ExpoReactNativeFactory(delegate:");
  // The app delegate's own `super` call is what runs the subscribers.
  const subscribers = launch.indexOf(
    "super.application(application, didFinishLaunchingWithOptions",
  );
  expect(factory).toBeGreaterThan(-1);
  expect(subscribers).toBeGreaterThan(factory);
  // The scene starts React Native, once the app has launched.
  expect(launch).not.toContain("startReactNative(");
});
