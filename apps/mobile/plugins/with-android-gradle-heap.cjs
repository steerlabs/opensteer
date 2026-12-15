const { withBaseMod, withGradleProperties } = require("expo/config-plugins");

const TOOLS_NS = "http://schemas.android.com/tools";
const CHROMEOS_HARDWARE_LINT = "PermissionImpliesUnsupportedChromeOsHardware";

// Run `transform` after all earlier mods in the chain (including Expo's built-in
// `blockedPermissions` and `expo-splash-screen` mods) and before the provider writes XML.
function withPostAndroidMod(config, mod, transform) {
  return withBaseMod(config, {
    platform: "android",
    mod,
    isProvider: false,
    async action({ modRequest: { nextMod, ...modRequest }, modResults, ...rest }) {
      const next = nextMod
        ? await nextMod({ ...rest, modRequest, modResults })
        : { ...rest, modRequest, modResults };
      return transform(next);
    },
  });
}

// Dex merging and R8 can exhaust Expo's default heap and 512 MiB metaspace.
module.exports = function withAndroidGradleHeap(config) {
  const storeBuild =
    ["beta", "stable"].includes(process.env.EAS_BUILD_PROFILE) ||
    Boolean(process.env.OPENSTEER_MOBILE_RELEASE_EXPECT);

  config = withPostAndroidMod(config, "manifest", (mod) => {
    const manifest = mod.modResults.manifest;
    // Android Lint inspects unmerged manifests and flags `tools:node="remove"` on
    // `CAMERA` as if the app requested the permission without a `uses-feature` tag.
    let annotatedRemovedPermission = false;
    for (const permission of manifest["uses-permission"] ?? []) {
      if (permission.$?.["tools:node"] !== "remove") continue;
      const existing = (permission.$["tools:ignore"] ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (!existing.includes(CHROMEOS_HARDWARE_LINT)) {
        existing.push(CHROMEOS_HARDWARE_LINT);
        permission.$["tools:ignore"] = existing.join(",");
      }
      annotatedRemovedPermission = true;
    }
    if (annotatedRemovedPermission) {
      manifest.$ = { "xmlns:tools": TOOLS_NS, ...manifest.$ };
    }

    // Expo's default dev-client plugin adds this URI to the main manifest.
    // Store profiles must keep only the real callbacks, even in a local EAS build.
    if (storeBuild) {
      for (const app of manifest.application ?? []) {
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
    }
    return mod;
  });

  // `expo-splash-screen` writes API 33's `android:windowSplashScreenBehavior` into
  // base `values/styles.xml`, which fails Android Lint's `NewApi` check at minSdk 24.
  config = withPostAndroidMod(config, "styles", (mod) => {
    const resources = mod.modResults.resources;
    let annotatedSplash = false;
    for (const style of resources.style ?? []) {
      for (const item of style.item ?? []) {
        if (item.$?.name === "android:windowSplashScreenBehavior") {
          item.$["tools:targetApi"] = "33";
          annotatedSplash = true;
        }
      }
    }
    if (annotatedSplash) {
      resources.$ = { "xmlns:tools": TOOLS_NS, ...resources.$ };
    }
    return mod;
  });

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
