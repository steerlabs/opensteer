import type { ComponentType, ReactNode } from "react";
import { Platform } from "react-native";
import type { MobileClientState } from "../client/mobile-client.js";
import { useStackCovered } from "../navigation-ref.js";
import { useMobileSelector } from "../ui/mobile-client-context.js";

const selectOpenComputerWanted = (state: MobileClientState): boolean =>
  state.pendingComputer !== null && state.pendingComputer.status !== "empty-account";

/**
 * The Open your computer sheet, over everything while the client has a link that needs sign-in or
 * recovery; `load` brings the sheet in only once one does. The client keeps that link through an
 * account switch started from the sheet, so it stays up until the person sees how that went.
 */
export function OpenComputerOverlay(props: { readonly load: () => ComponentType }): ReactNode {
  const wanted = useMobileSelector(selectOpenComputerWanted);
  // iOS shows nothing presented from under a sheet, then or later, so the link waits for the sheet
  // to go. Android draws a modal in a window of its own, over any sheet.
  const covered = useStackCovered() && Platform.OS === "ios";
  if (!wanted || covered) return null;
  const Sheet = props.load();
  return <Sheet />;
}
