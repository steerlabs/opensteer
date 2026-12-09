import type { HostClient } from "@opensteer/client/host";
import type { AppUiAction } from "@opensteer/shared/appSdk";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { AppFrame, type AppTabFrame } from "../thread/app-frame.js";
import { useAppUiActionHandler } from "../thread/app-ui-actions.js";
import { ConversationLinksContext } from "../thread/link-context.js";
import { layoutPageTarget } from "../layout/layout-navigation.js";
import { usePhoneInterface } from "../layout/phone-interface.js";
import { color } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type LayoutPageParams = {
  readonly deploymentId: string;
  /** A plugin's id, or the page id of the phone interface's screens. */
  readonly pluginId: string;
  /** Where in the page, with its query, the control opens. */
  readonly path: string;
  /** The control's title, for the native header. */
  readonly title: string;
};

/** How deep screens and pages opened from one another stack before each replaces the last. */
const deepest = 6;

/**
 * A page at a path, opened from a control of the Home's phone interface: one of its own
 * screens, or a plugin's page. A native screen with its own header and back swipe, and the page
 * inside the same sealed frame as any app. A screen may open another screen, a plugin's page at a
 * path, a task, or a link (in the system's browser), and may close itself; anything else is the
 * standard app handling.
 */
export function LayoutPageScreen({ route }: StaticScreenProps<LayoutPageParams>): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <LayoutPage {...route.params} host={host} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function LayoutPage(props: LayoutPageParams & { readonly host: HostClient }): ReactNode {
  const { deploymentId, host, path, pluginId, title } = props;
  const focused = useIsFocused();
  const navigation = useNavigation();
  const standard = useAppUiActionHandler(deploymentId, host);
  const phone = usePhoneInterface(host);
  // Only the interface's own screens open its other screens; unread, nothing opens at a page id.
  const screens =
    phone.data === null ? undefined : phone.data.kind === "layout" ? phone.data.screens : null;
  const onUiAction = useCallback(
    (action: AppUiAction) => {
      if (!navigation.isFocused()) return;
      if (action.action === "close") {
        if (navigation.canGoBack()) navigation.goBack();
        return;
      }
      const target = action.action === "navigate" ? action.target : null;
      const open = (next: Pick<LayoutPageParams, "pluginId" | "path">) => {
        const params: LayoutPageParams = { deploymentId, title, ...next };
        const stacked = navigation
          .getState()
          ?.routes.filter((route) => route.name === "LayoutPage").length;
        navigation.dispatch(
          (stacked ?? 0) < deepest
            ? StackActions.push("LayoutPage", params)
            : StackActions.replace("LayoutPage", params),
        );
      };
      const next = target ? layoutPageTarget(target, { pluginId, screens }) : "standard";
      if (next === "standard") standard(action);
      else if (next !== null) open(next);
    },
    [deploymentId, navigation, pluginId, screens, standard, title],
  );
  const insets = useContentInsets();
  const reloadRef = useRef<(() => void) | null>(null);
  // The native header stands above the page, so only the screen's own edges are kept clear.
  const tab = useMemo<AppTabFrame>(
    () => ({
      chrome: { bottom: insets.bottom, left: insets.left, right: insets.right, top: 0 },
      reloadRef,
    }),
    [insets.bottom, insets.left, insets.right],
  );
  return (
    <View style={styles.fill}>
      {/* No conversation stands around a layout's page, whatever was on screen before it: a link
          it opens goes to the system's browser, as a tree's own link does. */}
      <ConversationLinksContext.Provider value={null}>
        <AppFrame
          client={host}
          onUiAction={onUiAction}
          path={path}
          pluginId={pluginId}
          tab={tab}
          uiActionsEnabled={focused}
        />
      </ConversationLinksContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { backgroundColor: color.background, flex: 1 },
});
