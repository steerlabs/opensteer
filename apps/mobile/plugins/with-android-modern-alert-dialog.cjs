const fs = require("node:fs");
const path = require("node:path");
const {
  AndroidConfig,
  withAndroidColors,
  withAndroidColorsNight,
  withAndroidStyles,
  withDangerousMod,
} = require("expo/config-plugins");

/**
 * Android's own dialogs — React Native's `Alert`, a permission's rationale — drawn as Material 3
 * draws them in a dark app: Opensteer's raised ground, a 24 dp corner, its text colours, and
 * buttons in the ember accent in sentence case rather than AppCompat's grey box and SHOUTED
 * buttons. The type stays the system's own face; no font resource is needed.
 *
 * The app is dark whatever the system setting, so day and night resources carry one palette.
 */

const COLORS = {
  background: "#171717",
  title: "#f5f4f2",
  body: "#cecbc7",
  button: "#e6beb0",
};

// AppCompat's own 16 dp inset around the dialog, kept, with Material 3's 24 dp corner.
const DIALOG_BACKGROUND_DRAWABLE = `<?xml version="1.0" encoding="utf-8"?>
<inset xmlns:android="http://schemas.android.com/apk/res/android"
    android:insetLeft="16dp"
    android:insetTop="16dp"
    android:insetRight="16dp"
    android:insetBottom="16dp">
  <shape android:shape="rectangle">
    <solid android:color="@color/alert_dialog_background" />
    <corners android:radius="24dp" />
  </shape>
</inset>
`;

const DIALOG_STYLES = ["AppAlertDialog", "AppAlertDialog.Title", "AppAlertDialog.Button"];

function assignStyleItem(style, name, value) {
  style.item = style.item ?? [];
  const existing = style.item.find((item) => item.$?.name === name);
  if (existing) existing._ = value;
  else style.item.push({ _: value, $: { name } });
}

/** `styles.xml`'s resources with the dialog theme defined and set on `AppTheme`. */
function applyAlertDialogStyles(resources) {
  resources.style = resources.style ?? [];
  const appTheme = resources.style.find((style) => style.$?.name === "AppTheme");
  if (!appTheme) {
    throw new Error("withAndroidModernAlertDialog: AppTheme is missing from styles.xml.");
  }
  // React Native's Alert reads the AppCompat attribute; platform dialogs read the framework one.
  assignStyleItem(appTheme, "alertDialogTheme", "@style/AppAlertDialog");
  assignStyleItem(appTheme, "android:alertDialogTheme", "@style/AppAlertDialog");

  resources.style = resources.style.filter((style) => !DIALOG_STYLES.includes(style.$?.name));
  resources.style.push(
    {
      $: { name: "AppAlertDialog", parent: "ThemeOverlay.AppCompat.Dialog.Alert" },
      item: [
        { _: "@drawable/alert_dialog_background", $: { name: "android:windowBackground" } },
        // The message body and any list rows.
        { _: "@color/alert_dialog_body", $: { name: "android:textColorPrimary" } },
        { _: "@color/alert_dialog_body", $: { name: "android:textColorSecondary" } },
        { _: "@color/alert_dialog_button", $: { name: "colorAccent" } },
        // AppCompat titles read android:windowTitleStyle; there is no unprefixed equivalent.
        { _: "@style/AppAlertDialog.Title", $: { name: "android:windowTitleStyle" } },
        { _: "@style/AppAlertDialog.Button", $: { name: "buttonBarPositiveButtonStyle" } },
        { _: "@style/AppAlertDialog.Button", $: { name: "buttonBarNegativeButtonStyle" } },
        { _: "@style/AppAlertDialog.Button", $: { name: "buttonBarNeutralButtonStyle" } },
      ],
    },
    {
      $: { name: "AppAlertDialog.Title", parent: "RtlOverlay.DialogWindowTitle.AppCompat" },
      item: [
        { _: "20sp", $: { name: "android:textSize" } },
        { _: "@color/alert_dialog_title", $: { name: "android:textColor" } },
      ],
    },
    {
      $: { name: "AppAlertDialog.Button", parent: "Widget.AppCompat.Button.ButtonBar.AlertDialog" },
      item: [
        { _: "@color/alert_dialog_button", $: { name: "android:textColor" } },
        { _: "false", $: { name: "android:textAllCaps" } },
        { _: "0", $: { name: "android:letterSpacing" } },
      ],
    },
  );
  return resources;
}

/** `colors.xml`'s resources with the dialog's colours assigned. */
function assignAlertDialogColors(colors) {
  let result = colors;
  for (const [name, value] of [
    ["alert_dialog_background", COLORS.background],
    ["alert_dialog_title", COLORS.title],
    ["alert_dialog_body", COLORS.body],
    ["alert_dialog_button", COLORS.button],
  ]) {
    result = AndroidConfig.Colors.assignColorValue(result, { name, value });
  }
  return result;
}

function withAlertDialogStyles(config) {
  return withAndroidStyles(config, (next) => {
    next.modResults.resources = applyAlertDialogStyles(next.modResults.resources);
    return next;
  });
}

function withAlertDialogColors(config) {
  const assign = (next) => {
    next.modResults = assignAlertDialogColors(next.modResults);
    return next;
  };
  return withAndroidColorsNight(withAndroidColors(config, assign), assign);
}

function withAlertDialogBackground(config) {
  return withDangerousMod(config, [
    "android",
    async (next) => {
      const drawables = path.join(
        next.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "drawable",
      );
      fs.mkdirSync(drawables, { recursive: true });
      fs.writeFileSync(
        path.join(drawables, "alert_dialog_background.xml"),
        DIALOG_BACKGROUND_DRAWABLE,
      );
      return next;
    },
  ]);
}

module.exports = function withAndroidModernAlertDialog(config) {
  return withAlertDialogBackground(withAlertDialogColors(withAlertDialogStyles(config)));
};
module.exports.applyAlertDialogStyles = applyAlertDialogStyles;
module.exports.assignAlertDialogColors = assignAlertDialogColors;
module.exports.DIALOG_BACKGROUND_DRAWABLE = DIALOG_BACKGROUND_DRAWABLE;
