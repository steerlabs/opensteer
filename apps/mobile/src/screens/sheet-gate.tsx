import type { ClientConnection } from "@opensteer/client/connections";
import { useNavigation } from "@react-navigation/native";
import { useCallback, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { MobileClientState } from "../client/mobile-client.js";
import { color, space } from "../theme.js";
import { useMobileSelector } from "../ui/mobile-client-context.js";
import { AppText } from "../ui/primitives.js";
import { ConnectionRouteGate } from "../ui/route-gate.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useSheetChrome } from "../ui/sheet-chrome-context.js";
import { DeploymentGate } from "./deployment-gate.js";

/**
 * What a route sheet says while `useAttachedHost` has no Host for it. "No longer open" is a fact
 * about the computer, said only once another one is open or this one left the phone; until then
 * the sheet waits as every screen does (`DeploymentGate`), and its content arrives in this place.
 */
export function DeploymentSheetGate(props: {
  readonly deploymentId: string;
  readonly title: string;
}): ReactNode {
  const { deploymentId } = props;
  const stillOpen = useMobileSelector(
    useCallback(
      ({ rows, selection }: MobileClientState) =>
        selection.deploymentId === deploymentId &&
        rows.some((row) => row.deploymentId === deploymentId),
      [deploymentId],
    ),
  );
  return (
    <GateSheet title={props.title}>
      {stillOpen ? (
        <DeploymentGate deploymentId={deploymentId} sheet />
      ) : (
        <View style={styles.closed}>
          <AppText role="secondary" style={styles.centred} tone="muted">
            This Opensteer is no longer open.
          </AppText>
        </View>
      )}
    </GateSheet>
  );
}

/**
 * What a route sheet says when its Host is attached but out of reach and this phone holds nothing
 * of what the sheet shows: the shell's pill is behind the sheet, so the sheet says it itself.
 */
export function ConnectionSheetGate(props: {
  readonly connection: ClientConnection;
  /** See `ConnectionRouteGate`. */
  readonly missing?: string;
  readonly title: string;
}): ReactNode {
  return (
    <GateSheet title={props.title}>
      <ConnectionRouteGate connection={props.connection} missing={props.missing} />
    </GateSheet>
  );
}

/** The sheet's own bar, whose Close is the one way out, over the gate. */
function GateSheet(props: { readonly children: ReactNode; readonly title: string }): ReactNode {
  const navigation = useNavigation();
  // Where the platform draws the sheet's bar over the content, the gate stands below it.
  const top = useSheetChrome()?.top ?? 0;
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={() => navigation.goBack()} title={props.title} />
      <View style={[styles.gate, { marginTop: top }]}>{props.children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  closed: { flex: 1, justifyContent: "center", padding: space[24] },
  // A gate fills the room it is given and has no height of its own, which a sheet as tall as its
  // contents would otherwise draw as nothing.
  gate: { flexGrow: 1, minHeight: 320 },
  sheet: { backgroundColor: color.surfaceElevated, flexGrow: 1 },
});
