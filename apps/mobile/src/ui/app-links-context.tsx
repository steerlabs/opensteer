import { createContext, useContext } from "react";

/**
 * The app root's answers to an open-computer destination, so every trigger
 * supersedes earlier links in the same way.
 */
export interface AppLinks {
  readonly captureNavigationIntent: (externalIntent?: number) => () => boolean;
  /** Opens a computer through the Account. */
  readonly openComputer: (deploymentId: string) => void;
}

const AppLinksContext = createContext<AppLinks | null>(null);

export const AppLinksProvider = AppLinksContext.Provider;

export function useAppLinks(): AppLinks {
  const links = useContext(AppLinksContext);
  if (links === null) throw new Error("This screen was rendered outside the Opensteer app root.");
  return links;
}
