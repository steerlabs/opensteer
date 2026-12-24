import type { HostClient } from "@opensteer/client/host";
import { usePlaceActingTasks } from "@opensteer/client/react";
import type { ComputerAppIdentity } from "@opensteer/protocol";
import { memo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { ActivityLine } from "../browser/activity-line.js";
import { ToolbarCapsule } from "../browser/toolbar.js";
import { color, headerFontScaleLimit, space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { MacAppIcon } from "./app-mark.js";

/**
 * The window or phone itself in its bar: its icon and its name on one clean line. A line along
 * its foot is green while an agent acts in it, as a page's address is.
 */
export const PlaceNameCapsule = memo(function PlaceNameCapsule(props: {
  readonly app: ComputerAppIdentity | undefined;
  readonly hostClient: HostClient;
  readonly machineId: string | undefined;
  readonly phone: boolean;
  readonly tabId: string;
  readonly title: string;
}): ReactNode {
  const { hostClient, tabId } = props;
  const acting = usePlaceActingTasks(hostClient, tabId).length > 0;
  return (
    <ToolbarCapsule style={styles.name}>
      <View style={styles.leading}>
        {props.app !== undefined && props.machineId !== undefined ? (
          <MacAppIcon
            app={props.app}
            hostClient={hostClient}
            machineId={props.machineId}
            size={20}
          />
        ) : (
          <Symbol
            name={props.phone ? "smartphone" : "laptopcomputer"}
            size={15}
            tint={color.muted}
          />
        )}
        <AppText
          maxFontSizeMultiplier={headerFontScaleLimit}
          numberOfLines={1}
          role="secondaryMedium"
          style={styles.title}
        >
          {props.title}
        </AppText>
      </View>
      {acting ? <ActivityLine tone="acting" /> : null}
    </ToolbarCapsule>
  );
});

const styles = StyleSheet.create({
  leading: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[8],
    minWidth: 0,
    paddingEnd: space[8],
    paddingStart: space[14],
  },
  name: { flex: 1, minWidth: 0, paddingEnd: space[6] },
  title: { flexShrink: 1 },
});
