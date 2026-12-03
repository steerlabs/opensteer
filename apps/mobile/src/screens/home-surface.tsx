import type { HostClient } from "@opensteer/client/host";
import type { UiSurfaceBinding } from "@opensteer/core";
import { useIsFocused } from "@react-navigation/native";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { AppFrame } from "../thread/app-frame.js";
import { useAppUiActionHandler } from "../thread/app-ui-actions.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";

export default function HomeSurfacePane(props: {
  readonly binding: UiSurfaceBinding;
  readonly deploymentId: string;
  readonly fallback: ReactNode;
  readonly hostClient: HostClient;
  readonly onReset: () => void;
  readonly resetPending: boolean;
  readonly topInset: number;
}): ReactNode {
  const insets = useContentInsets();
  const isFocused = useIsFocused();
  const [temporaryDefault, setTemporaryDefault] = useState(false);
  const handleAppUiAction = useAppUiActionHandler(props.deploymentId, props.hostClient);
  const reloadRef = useRef<(() => void) | null>(null);
  const surfaceTab = useMemo(
    () => ({
      chrome: { bottom: insets.bottom, left: insets.left, right: insets.right, top: 0 },
      reloadRef,
    }),
    [insets.bottom, insets.left, insets.right],
  );

  if (temporaryDefault) {
    return (
      <View style={[styles.root, { paddingTop: props.topInset }]}>
        <View style={styles.bar}>
          <AppText numberOfLines={1} role="caption" tone="muted" style={styles.title}>
            Default Home
          </AppText>
          <SecondaryButton
            compact
            label={`Show ${props.binding.appName}`}
            onPress={() => setTemporaryDefault(false)}
          />
        </View>
        <View style={styles.body}>{props.fallback}</View>
      </View>
    );
  }

  const nonIsolatedFallback = (
    <View style={styles.root}>
      <View style={styles.noticeBar}>
        <AppText numberOfLines={2} role="caption" tone="muted" style={styles.title}>
          Custom Home needs an isolated app origin — showing default
        </AppText>
      </View>
      <View style={styles.body}>{props.fallback}</View>
    </View>
  );

  return (
    <View style={[styles.root, { paddingTop: props.topInset }]}>
      <View style={styles.bar}>
        <AppText numberOfLines={1} role="caption" tone="muted" style={styles.title}>
          {props.binding.appName}
        </AppText>
        <View style={styles.actions}>
          <SecondaryButton compact label="Safe view" onPress={() => setTemporaryDefault(true)} />
          <SecondaryButton
            compact
            disabled={props.resetPending}
            label="Default Home"
            onPress={props.onReset}
          />
        </View>
      </View>
      <View style={styles.body}>
        <AppFrame
          appId={props.binding.appId}
          client={props.hostClient}
          nonIsolatedFallback={nonIsolatedFallback}
          onUiAction={handleAppUiAction}
          tab={surfaceTab}
          uiActionsEnabled={isFocused}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: "row",
    gap: space[6],
  },
  bar: {
    alignItems: "center",
    backgroundColor: color.surface,
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    justifyContent: "space-between",
    paddingHorizontal: space[12],
    paddingVertical: space[6],
  },
  body: { flex: 1 },
  noticeBar: {
    backgroundColor: color.surface,
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space[12],
    paddingVertical: space[6],
  },
  root: { flex: 1 },
  title: { flex: 1 },
});
