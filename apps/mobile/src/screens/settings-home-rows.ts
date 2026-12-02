import { contactSupport } from "../report-mail.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/** AI sharing belongs to the person rather than any one Home, so it opens with or without one. */
export function aiSharingRow(onPress: () => void): NativeSettingsRow {
  return {
    key: "ai-sharing",
    kind: "button",
    label: "AI sharing",
    symbol: "person.2",
    opens: true,
    onPress,
  };
}

/** Contact support, as the last group of a page of Settings. */
export const contactSupportSection: NativeSettingsSection = {
  key: "support",
  title: "",
  rows: [
    {
      key: "support",
      kind: "button",
      label: "Contact support",
      symbol: "questionmark.circle",
      onPress: () => contactSupport(),
    },
  ],
};
