import type { HostClient } from "@opensteer/client/host";
import { usePlugin } from "@opensteer/client/react";
import type { InstalledPluginView } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color } from "../theme.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { usePluginShareSections } from "./plugin-share-sections.js";

export type AppShareScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly pluginId: string;
}>;

/**
 * Share, from an app's menu: Only you or Anyone with the link, and the link to send, as a
 * document is shared. What runs in the cloud stays on the app's own page.
 */
export function AppShareScreen(props: AppShareScreenProps): ReactNode {
  const { deploymentId, pluginId } = props.route.params;
  const { selection } = useMobileState();
  const navigation = useNavigation();
  const { plugin } = usePlugin(
    selection.deploymentId === deploymentId ? selection.hostClient : null,
    pluginId,
  );
  if (selection.hostClient === null || plugin === null) return null;
  return (
    <AppShareSheet
      host={selection.hostClient}
      onClose={() => navigation.goBack()}
      plugin={plugin}
    />
  );
}

function AppShareSheet(props: {
  readonly host: HostClient;
  readonly onClose: () => void;
  readonly plugin: InstalledPluginView;
}) {
  const { sections } = usePluginShareSections({
    host: props.host,
    plugin: props.plugin,
    cloud: false,
  });
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={props.onClose} title={`Share ${props.plugin.plugin.name}`} />
      <NativeSettingsPage sections={sections} />
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, backgroundColor: color.surfaceElevated },
});
