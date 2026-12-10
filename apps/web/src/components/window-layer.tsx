import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Draws a layer over the whole window, such as a dialog, a menu, a toast or the theater, at the
 * end of the document, after the app (`#root`).
 *
 * Being above what it covers is not enough for such a layer: it also has to come later in the
 * document. The desktop window moves by the `app-region` boxes the page declares, and Chromium
 * resolves those in document order, the last box over a point winning, whatever the stacking.
 * A titlebar later in the document than a dialog drawn inside the app would keep the dialog's
 * clicks and move the window instead. Drawn here, a layer and everything in it is a hole in the
 * window's drag regions wherever it lies (desktop.css, "Moving the window").
 *
 * Context, focus and React's own events still follow the component tree; only the DOM moves. A
 * server render has no document to draw at the end of, so there the layer is drawn in place.
 */
export function WindowLayer({
  children,
  inPlace = false,
}: {
  readonly children: ReactNode;
  /**
   * Opened inside another layer over the window, such as a dialog from a dialog: it is over the
   * window already, so it is drawn where it is, in that layer and in its look.
   */
  readonly inPlace?: boolean;
}) {
  const drawn = useSyncExternalStore(subscribe, inDocument, onServer);
  return drawn && !inPlace ? createPortal(children, document.body) : <>{children}</>;
}

const subscribe = () => () => {};
const inDocument = () => true;
const onServer = () => false;
