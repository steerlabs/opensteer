import type { ReactNode } from "react";
import { StyleSheet, useWindowDimensions } from "react-native";
import { initialWindowMetrics, SafeAreaProvider } from "react-native-safe-area-context";
import { loadNativeOnlyWindowView } from "../../modules/native-layout/index.js";
import { Modal, useStandsOver } from "./modal.js";

const NativeOnlyWindowView = loadNativeOnlyWindowView();

/**
 * The only thing on the phone while it is there, whatever was open: iOS brings up one modal at a
 * time and none over a sheet, so it is a window of its own there and the app's others are hidden.
 * They keep everything in them, also what was typed. Android gives every modal such a window.
 */
export function OnlyWindow(props: { readonly children: ReactNode }): ReactNode {
  const size = useWindowDimensions();
  const content = (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>{props.children}</SafeAreaProvider>
  );
  useStandsOver(NativeOnlyWindowView !== null);
  if (NativeOnlyWindowView === null)
    return (
      <Modal animationType="fade" presentationStyle="fullScreen" visible>
        {content}
      </Modal>
    );
  return (
    <NativeOnlyWindowView style={[StyleSheet.absoluteFill, size]}>{content}</NativeOnlyWindowView>
  );
}
