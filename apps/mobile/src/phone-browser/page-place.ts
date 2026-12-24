import { Platform } from "react-native";

/**
 * Whether a page on this phone runs under the bars over it, as WebKit lets it since iOS 26. Before
 * that, and on Android, its view stands between them (`barInsets`), on the page's own colour.
 */
export const pageRunsUnderBars =
  Platform.OS === "ios" && Number.parseInt(String(Platform.Version), 10) >= 26;
