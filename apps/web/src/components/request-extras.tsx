import { createContext, useContext, type ReactNode } from "react";

/**
 * What a request card carries beside its title when no one is named above it:
 * "Open the page" and the "1/2" pager. With an asker or a task named, they
 * stand in that line instead; alone, a line of their own would be an empty
 * row, so the panel's title line holds them at its end.
 */
export const RequestExtras = createContext<ReactNode>(null);

/** The extras at the end of a panel's title line, or nothing. */
export function RequestExtrasSlot() {
  const extras = useContext(RequestExtras);
  return extras === null ? null : <span className="request-card__extras">{extras}</span>;
}
