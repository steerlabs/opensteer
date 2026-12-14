import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

interface StyleItem {
  _: string;
  $: { name: string };
}
interface Style {
  $: { name: string; parent?: string };
  item?: StyleItem[];
}
interface Resources {
  style?: Style[];
}
interface ColorResources {
  resources: { color?: { _: string; $: { name: string } }[] };
}

const plugin = createRequire(import.meta.url)("./with-android-modern-alert-dialog.cjs") as {
  applyAlertDialogStyles(resources: Resources): Resources;
  assignAlertDialogColors(colors: ColorResources): ColorResources;
  DIALOG_BACKGROUND_DRAWABLE: string;
};

const item = (style: Style | undefined, name: string) =>
  style?.item?.find((entry) => entry.$.name === name)?._;
const style = (resources: Resources, name: string) =>
  resources.style?.find((entry) => entry.$.name === name);

describe("withAndroidModernAlertDialog", () => {
  it("sets the dialog theme on AppTheme for AppCompat and the framework", () => {
    const resources = plugin.applyAlertDialogStyles({
      style: [{ $: { name: "AppTheme", parent: "Theme.AppCompat.DayNight.NoActionBar" } }],
    });
    const appTheme = style(resources, "AppTheme");
    expect(item(appTheme, "alertDialogTheme")).toBe("@style/AppAlertDialog");
    expect(item(appTheme, "android:alertDialogTheme")).toBe("@style/AppAlertDialog");
  });

  it("draws sentence-case ember buttons in the system face", () => {
    const resources = plugin.applyAlertDialogStyles({ style: [{ $: { name: "AppTheme" } }] });
    const button = style(resources, "AppAlertDialog.Button");
    expect(item(button, "android:textAllCaps")).toBe("false");
    expect(item(button, "android:textColor")).toBe("@color/alert_dialog_button");
    // No font resource the app does not ship.
    for (const entry of resources.style ?? []) {
      expect(item(entry, "android:fontFamily")).toBeUndefined();
    }
  });

  it("replaces its own styles rather than adding them twice", () => {
    const once = plugin.applyAlertDialogStyles({ style: [{ $: { name: "AppTheme" } }] });
    const twice = plugin.applyAlertDialogStyles(once);
    expect(twice.style?.filter((entry) => entry.$.name === "AppAlertDialog")).toHaveLength(1);
    expect(
      style(twice, "AppTheme")?.item?.filter((entry) => entry.$.name === "alertDialogTheme"),
    ).toHaveLength(1);
  });

  it("refuses a styles.xml without AppTheme", () => {
    expect(() => plugin.applyAlertDialogStyles({ style: [] })).toThrow(/AppTheme/u);
  });

  it("assigns Opensteer's dark palette", () => {
    const colors = plugin.assignAlertDialogColors({ resources: {} });
    const value = (name: string) =>
      colors.resources.color?.find((entry) => entry.$.name === name)?._;
    expect(value("alert_dialog_background")).toBe("#171717");
    expect(value("alert_dialog_title")).toBe("#f5f4f2");
    expect(value("alert_dialog_body")).toBe("#cecbc7");
    expect(value("alert_dialog_button")).toBe("#e6beb0");
  });

  it("rounds the dialog to Material 3's 24 dp corner inside AppCompat's inset", () => {
    expect(plugin.DIALOG_BACKGROUND_DRAWABLE).toContain('android:radius="24dp"');
    expect(plugin.DIALOG_BACKGROUND_DRAWABLE).toContain('android:insetLeft="16dp"');
    expect(plugin.DIALOG_BACKGROUND_DRAWABLE).toContain("@color/alert_dialog_background");
  });
});
