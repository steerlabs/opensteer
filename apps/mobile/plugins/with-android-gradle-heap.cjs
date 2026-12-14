const { withAndroidManifest, withGradleProperties } = require("expo/config-plugins");

// Dex merging and R8 can exhaust Expo's default heap and 512 MiB metaspace.
module.exports = function withAndroidGradleHeap(config) {
  // Expo's default dev-client plugin adds this URI to the main manifest.
  // Store profiles must keep only the real callbacks, even in a local EAS build.
  if (
    ["beta", "stable"].includes(process.env.EAS_BUILD_PROFILE) ||
    process.env.OPENSTEER_MOBILE_RELEASE_EXPECT
  ) {
    config = withAndroidManifest(config, (mod) => {
      for (const app of mod.modResults.manifest.application ?? []) {
        for (const activity of app.activity ?? []) {
          for (const filter of activity["intent-filter"] ?? []) {
            if (filter.data) {
              filter.data = filter.data.filter(
                (item) => item.$["android:scheme"] !== "exp+opensteer",
              );
            }
          }
        }
      }
      return mod;
    });
  }
  return withGradleProperties(config, (mod) => {
    mod.modResults = mod.modResults.filter(
      (item) => item.type !== "property" || item.key !== "org.gradle.jvmargs",
    );
    mod.modResults.push({
      type: "property",
      key: "org.gradle.jvmargs",
      value: "-Xmx4096m -XX:MaxMetaspaceSize=1024m",
    });
    return mod;
  });
};
