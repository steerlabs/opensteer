const { withAndroidManifest } = require("expo/config-plugins");

const barcodeModels = "com.google.mlkit.vision.DEPENDENCIES";

/**
 * What asking for CAMERA brings that taking a photo does not need. Play reads the permission as
 * "a camera is required" and hides the app from devices without one, and expo-camera's manifest has
 * Play Services fetch a barcode model even with its scanner left out of the build.
 */
function withPhotoCameraOnly(manifest) {
  manifest.$ = { "xmlns:tools": "http://schemas.android.com/tools", ...manifest.$ };
  manifest["uses-feature"] = [
    ...(manifest["uses-feature"] ?? []).filter(
      (feature) => feature.$?.["android:name"] !== "android.hardware.camera",
    ),
    { $: { "android:name": "android.hardware.camera", "android:required": "false" } },
  ];
  for (const app of manifest.application ?? []) {
    app["meta-data"] = [
      ...(app["meta-data"] ?? []).filter((item) => item.$?.["android:name"] !== barcodeModels),
      { $: { "android:name": barcodeModels, "tools:node": "remove" } },
    ];
  }
  return manifest;
}

module.exports = function withAndroidCamera(config) {
  return withAndroidManifest(config, (next) => {
    next.modResults.manifest = withPhotoCameraOnly(next.modResults.manifest);
    return next;
  });
};
module.exports.withPhotoCameraOnly = withPhotoCameraOnly;
