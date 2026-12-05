// The runtime version (`runtimeVersion: { policy: "fingerprint" }`) has to come out the same in
// a fresh clone, where an agent resolves it to publish a mobile interface, and in the checkout the
// binary was built from. Two native sources are written by `pod install` and so exist only after
// a build: ignore those outputs and fingerprint what they are generated from instead. (A pattern
// starting with `**/` also matches a source outside this app, which is reported as `../…`.)
/** @type {import("expo/fingerprint").Config} */
module.exports = {
  ignorePaths: [
    // PhoneBrowser.podspec embeds the agent helper bundle built from the sources below.
    "**/modules/phone-browser/ios/Generated/**",
    // OpensteerAppleData.podspec writes this from itself; the podspec is fingerprinted already.
    "**/apple-data/Sources/OpensteerAppleData/PackageResources.generated.swift",
  ],
  extraSources: ["build.mjs", "entry.ts", "helper.ts"].map((file) => ({
    type: "file",
    filePath: `src/phone-browser/agent-helper/${file}`,
    reasons: ["phoneBrowserAgentHelper"],
  })),
};
