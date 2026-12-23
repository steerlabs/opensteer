import {
  currentPlaces,
  placesHeading,
  type HostClient,
  type NamedPlace,
} from "@opensteer/client/host";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useMemo, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useOpenPlace } from "../tabs/viewer-open.js";
import { color, space } from "../theme.js";
import { PlaceRow, placeRowInset } from "../thread/place-row.js";
import { useTabSource } from "../thread/tab-source.js";
import { useFitSheetHeight } from "../ui/fit-sheet.js";
import { useContentInsets } from "../ui/pane.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useAttachedHost } from "./deployment-gate.js";
import { DeploymentSheetGate } from "./sheet-gate.js";

export type ReplyPlacesScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly places: readonly NamedPlace[];
  readonly threadId: string;
}>;

/**
 * What a reply used, from the pill under it: one row per page, app or phone, in the order the
 * reply first used them. A finished reply's places never change, so they are handed over and the
 * sheet opens at its full height; only whether each is still open is read here. A row closes the
 * sheet and opens that tab.
 */
export function ReplyPlacesScreen(props: ReplyPlacesScreenProps): ReactNode {
  const { deploymentId, places, threadId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={placesHeading(places)} />;
  return (
    <PlacesSheet
      deploymentId={deploymentId}
      hostClient={hostClient}
      places={places}
      threadId={threadId}
    />
  );
}

function PlacesSheet(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly places: readonly NamedPlace[];
  readonly threadId: string;
}): ReactNode {
  const navigation = useNavigation();
  const insets = useContentInsets();
  const tallest = useFitSheetHeight();
  const close = useCallback(() => navigation.goBack(), [navigation]);
  const open = useOpenPlace(props.deploymentId, props.threadId, close);
  const source = useTabSource(props.hostClient);
  const places = useMemo(() => currentPlaces(props.places, source), [props.places, source]);
  return (
    <ScrollView
      // The bar is held over the rows as they scroll, and measured with them.
      stickyHeaderIndices={[0]}
      // As tall as the list, so a long one stops short of the screen's top and scrolls.
      style={[styles.sheet, { maxHeight: tallest }]}
    >
      <SheetBar onClose={close} title={placesHeading(places)} />
      <View
        style={[
          styles.rows,
          {
            paddingBottom: insets.bottom + space[12],
            paddingLeft: insets.left + barEdge - placeRowInset,
            paddingRight: insets.right + barEdge - placeRowInset,
          },
        ]}
      >
        {places.map((place) => (
          <PlaceRow
            hostClient={props.hostClient}
            key={place.key}
            onOpen={open}
            place={place}
          />
        ))}
      </View>
    </ScrollView>
  );
}

/** Where the bar's title starts (`SheetBar`), which the icons stand under. */
const barEdge = space[16];

const styles = StyleSheet.create({
  rows: { paddingTop: space[4] },
  sheet: { backgroundColor: color.surfaceElevated },
});
