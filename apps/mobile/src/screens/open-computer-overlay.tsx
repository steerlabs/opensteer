import type { ComponentType, ReactNode } from "react";
import { useMobileSelector } from "../ui/mobile-client-context.js";

/**
 * The Open your computer sheet, over everything while the client has a link that needs sign-in or
 * recovery; `load` brings the sheet in only once one does. The client keeps that link through an
 * account switch started from the sheet, so it stays up until the person sees how that went.
 */
export function OpenComputerOverlay(props: { readonly load: () => ComponentType }): ReactNode {
  const wanted = useMobileSelector(
    (state) => state.pendingComputer !== null && state.pendingComputer.status !== "empty-account",
  );
  if (!wanted) return null;
  const Sheet = props.load();
  return <Sheet />;
}
