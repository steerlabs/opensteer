const { withAndroidStyles } = require("expo/config-plugins");

/**
 * No Material underline under a React Native `TextInput` on Android. A field draws its own edge
 * (`color.lineControl`); the theme's default `EditText` background would draw a second, grey,
 * line under it, and paint the IME's focus state over the app's.
 */
function withNullEditTextBackground(resources) {
  const appTheme = resources.style?.find((style) => style.$?.name === "AppTheme");
  if (!appTheme) {
    throw new Error("withAndroidInputBackground: AppTheme is missing from styles.xml.");
  }
  appTheme.item = appTheme.item ?? [];
  // AppCompat's EditText reads the unprefixed attribute; the framework's reads android:.
  for (const name of ["editTextBackground", "android:editTextBackground"]) {
    const existing = appTheme.item.find((item) => item.$?.name === name);
    if (existing) existing._ = "@null";
    else appTheme.item.push({ $: { name }, _: "@null" });
  }
  return resources;
}

module.exports = function withAndroidInputBackground(config) {
  return withAndroidStyles(config, (next) => {
    next.modResults.resources = withNullEditTextBackground(next.modResults.resources);
    return next;
  });
};
module.exports.withNullEditTextBackground = withNullEditTextBackground;
