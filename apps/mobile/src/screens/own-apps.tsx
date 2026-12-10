import {
  appCover,
  appOrigin,
  markColorPaint,
  sameAppOrigin,
  type AppOrigin,
  type HostClient,
  type HostSnapshot,
  type PluginsList,
} from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useHostSelector } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { useCallback, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color } from "../theme.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { IconGlyph } from "../ui/icon-glyph.js";

/** The person's own Opensteer apps: the plugins that have a page to open. */
export const ownAppsFilter = { hasPage: true } as const;

/**
 * Opens an app's page as its one tab, then shows that tab. The list says the app is opening
 * until then, and keeps an open it couldn't confirm for the place that launched it to say.
 */
export function openOwnApp(
  hostClient: HostClient,
  list: PluginsList,
  pluginId: string,
  show: (tabId: TabId) => void,
): void {
  void list.track(pluginId, "open", async () => {
    const tab = await hostClient.openTab({ kind: "plugin", pluginId });
    show(tab.tabId);
  });
}

/** When an open couldn't be confirmed, Check rereads the list. */
export function openFailedLine(name: string, check: () => void): ActionLineValue {
  return {
    key: `open:${name}`,
    text: presentClientIssue({
      code: "unconfirmed",
      happened: `“${name}” was opened`,
    }).title,
    tone: "muted",
    link: { label: "Check", onPress: check },
    haptic: "warning",
  };
}

/**
 * The chat that published an app, while it exists, and the face it lends the app: its symbol on
 * its colour, so the two read as one thing wherever the app is shown.
 */
export function useOwnApp(
  hostClient: HostClient,
  app: PluginSummaryView,
): { readonly cover: ReturnType<typeof appCover>; readonly origin: AppOrigin | null } {
  const taskId = app.taskId;
  const selectOrigin = useCallback(
    (snapshot: HostSnapshot) => appOrigin(snapshot, taskId),
    [taskId],
  );
  const origin = useHostSelector(hostClient, selectOrigin, sameAppOrigin);
  return { cover: appCover(app, origin?.mark ?? null), origin };
}

/** An app's face: its symbol on its colour, rimmed in the colour's lighter end. */
export function AppCoverMark(props: {
  readonly cover: ReturnType<typeof appCover>;
  readonly glyph: number;
  readonly radius: number;
  readonly size: number;
}): ReactNode {
  const paint = markColorPaint[props.cover.color];
  return (
    <View
      style={[
        styles.cover,
        {
          backgroundColor: paint.tile[1],
          borderColor: paint.tile[0],
          borderRadius: props.radius,
          height: props.size,
          width: props.size,
        },
      ]}
    >
      <IconGlyph color={color.text} icon={props.cover.icon} size={props.glyph} strokeWidth={1.8} />
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { alignItems: "center", borderWidth: 1, justifyContent: "center" },
});
