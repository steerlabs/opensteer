import type { HostClient, PluginsList } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useAppCover } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { Image } from "expo-image";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, material } from "../theme.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { IconGlyph } from "../ui/icon-glyph.js";
import { AppText } from "../ui/primitives.js";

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

export function OwnAppMark(props: {
  readonly hostClient: HostClient;
  readonly plugin: PluginSummaryView;
  readonly size: number;
}): ReactNode {
  const app = useAppCover(props.hostClient, props.plugin);
  return <AppCoverMark app={app} size={props.size} />;
}

/** A declared logo, then the chat symbol or an app monogram, in the same footprint. */
export function AppCoverMark(props: {
  readonly app: ReturnType<typeof useAppCover>;
  readonly size: number;
}): ReactNode {
  const { cover, image, onError, paint } = props.app;
  const { size } = props;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.cover,
        {
          backgroundColor: image ? color.faviconBacking : paint.surface,
          borderRadius: Math.round(size * 0.29),
          height: size,
          width: size,
        },
      ]}
    >
      {image ? (
        <Image contentFit="contain" onError={onError} source={{ uri: image }} style={styles.logo} />
      ) : "icon" in cover ? (
        <IconGlyph
          color={paint.ink}
          icon={cover.icon}
          size={Math.round(size * 0.52)}
          strokeWidth={1.75}
        />
      ) : (
        <AppText
          maxFontSizeMultiplier={1}
          role="title"
          style={{
            color: paint.ink,
            fontSize: Math.round(size * 0.38),
            lineHeight: Math.round(size * 0.5),
            letterSpacing: -0.5,
          }}
        >
          {cover.initials}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...material.plate,
    alignItems: "center",
    borderCurve: "continuous",
    justifyContent: "center",
  },
  logo: { height: "64%", width: "64%" },
});
