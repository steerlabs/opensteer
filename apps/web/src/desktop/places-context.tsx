import { usePageVisible } from "../ui-utils.js";
import { createContext, useContext, useEffect } from "react";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import type { ComputerFactsStore } from "./computer-facts.js";

/**
 * Everything a list of places needs, provided once by the Desktop shell to
 * every screen it shows — the full window before a place is open and the
 * sidebar inside one. A browser has no list of places, so it has no provider,
 * and its sidebar keeps the plain menu.
 */
export interface DesktopPlaces {
  readonly bridge: OpensteerDesktopBridge;
  /** What each computer last said about itself, kept between one list's opening and the next. */
  readonly facts: ComputerFactsStore;
  /** Opens the screen that adds a computer or server. */
  readonly onAddPlace: () => void;
  readonly snapshot: DeploymentAccessSnapshot;
}

const DesktopPlacesContext = createContext<DesktopPlaces | null>(null);

export const DesktopPlacesProvider = DesktopPlacesContext.Provider;

export function useDesktopPlaces(): DesktopPlaces | null {
  return useContext(DesktopPlacesContext);
}

/** Often enough that a list left open stays true; rarely enough to cost nothing. */
const recheckIntervalMilliseconds = 30_000;
/** For its first minute: right after a switch the account names the new way in within that. */
const firstRechecks = { every: 5_000, times: 12 };

/**
 * Keeps a list of places checked for as long as it is on screen: once when it
 * opens, often for a minute, then now and then. The Desktop shares one check among
 * every caller, so a list that opens twice in a row costs one check, not two.
 */
export function usePlaceChecks(
  bridge: Pick<OpensteerDesktopBridge, "checkDeployments">,
  visible: boolean,
): void {
  const shown = usePageVisible();
  useEffect(() => {
    if (!visible || !shown) return;
    let checks = 0;
    let timer: number | undefined;
    const check = () => {
      void bridge.checkDeployments().catch(() => undefined);
      timer = window.setTimeout(
        check,
        checks++ < firstRechecks.times ? firstRechecks.every : recheckIntervalMilliseconds,
      );
    };
    check();
    return () => window.clearTimeout(timer);
  }, [bridge, visible, shown]);
}
