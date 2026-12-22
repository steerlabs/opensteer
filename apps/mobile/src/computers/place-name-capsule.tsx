import type { HostClient } from "@opensteer/client/host";
import { usePlaceActingTasks } from "@opensteer/client/react";
import type { ComputerAppIdentity } from "@opensteer/protocol";
import { memo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { ActivityLine } from "../browser/activity-line.js";
import { PlaceAgentPill } from "../browser/place-agent-pill.js";
import { ToolbarCapsule, toolbarRoom } from "../browser/toolbar.js";
import { color, headerFontScaleLimit, space, touchTarget } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { MacAppIcon } from "./app-mark.js";

/**
 * The window or phone itself in its bar: its icon, its name on one clean line,
 * and on the trailing edge the inline Ask / Agent pill (`PlaceAgentPill`). A
 * line along its foot is green while an agent acts in it, as a page's address is.
 */
export const PlaceNameCapsule = memo(function PlaceNameCapsule(props: {
  readonly app: ComputerAppIdentity | undefined;
  readonly hostClient: HostClient;
  readonly machineId: string | undefined;
  readonly phone: boolean;
  readonly tabId: string;
  readonly title: string;
  readonly wide?: boolean;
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
      <PlaceAgentPill hostClient={hostClient} tabId={tabId} wide={props.wide} />
      {acting ? <ActivityLine tone="acting" /> : null}
    </ToolbarCapsule>
  );
});

/**
 * What a window's bar needs for the way out, its name (with the inline Ask/Agent
 * pill), Keyboard and More, once Tabs waits in More. Narrower, Keyboard waits
 * there too, so the window's name keeps room to be read.
 */
const windowBarWithKeyboard = toolbarRoom(3);

/**
 * Where a window's or phone's Keyboard stands in a viewer `width` wide (null before it is
 * measured). A phone's stands with its keys, under its screen, never in the bar. A window's
 * stands in its bar, before Tabs: where the bar is narrow Tabs waits in More first
 * (`ToolbarTabs`, given `sharedWidth`, the room the bar every tab has keeps beside it), and
 * narrower still Keyboard too.
 */
export function displayBarRoom(input: {
  readonly interactive: boolean;
  readonly phone: boolean;
  readonly width: number | null;
}): {
  readonly keyboardInBar: boolean;
  readonly keyboardInMore: boolean;
  readonly sharedWidth: number | null;
} {
  const { interactive, phone, width } = input;
  const keyboardInMore = interactive && !phone && width !== null && width < windowBarWithKeyboard;
  const keyboardInBar = interactive && !phone && !keyboardInMore;
  return {
    keyboardInBar,
    keyboardInMore,
    sharedWidth: width === null ? null : width - (keyboardInBar ? touchTarget + space[8] : 0),
  };
}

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
