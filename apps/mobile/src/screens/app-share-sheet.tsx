import type { HostClient } from "@opensteer/client/host";
import { usePlugin } from "@opensteer/client/react";
import type { InstalledPluginView } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { issueLine } from "../ui/client-feedback.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { usePluginShareSections } from "./plugin-share-sections.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";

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
  const host = useAttachedHost(deploymentId);
  return host === null ? (
    <DeploymentSheetGate deploymentId={deploymentId} title={shareTitle} />
  ) : (
    <AppShare host={host} pluginId={pluginId} />
  );
}

/** The sheet's name until the app it shares has been read. */
const shareTitle = "Share";

function AppShare(props: { readonly host: HostClient; readonly pluginId: string }): ReactNode {
  const { host, pluginId } = props;
  const navigation = useNavigation();
  const close = () => navigation.goBack();
  const { plugin, error, retry } = usePlugin(host, pluginId);
  const ready = useConnectionReady(host.connection);
  // A read asked for out of reach has failed; it is asked again once there is a connection.
  const failed = useRef(false);
  failed.current = error !== null;
  useEffect(() => {
    if (ready && failed.current) retry();
  }, [ready, retry]);
  if (plugin !== null) return <AppShareSheet host={host} onClose={close} plugin={plugin} />;
  if (!ready) return <ConnectionSheetGate connection={host.connection} title={shareTitle} />;
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={close} title={shareTitle} />
      <View style={styles.unread}>
        {error === null ? (
          <PlaceholderRows count={2} />
        ) : (
          <ActionLine line={issueLine(error, error.code, { label: "Try again", onPress: retry })} />
        )}
      </View>
    </View>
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
  unread: { paddingHorizontal: space[16], paddingTop: space[8] },
});
