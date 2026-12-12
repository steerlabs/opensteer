import { createContext, useContext, useId, useLayoutEffect } from "react";
import type { WorkspaceView } from "@opensteer/client/voice";

/**
 * A page can describe the object and ordered references it actually displays. Its optional
 * actions are local navigation only (e.g. reveal a panel). Changes to data always go through
 * agent tools, and approving, submitting and calling a plugin as the person stay with the person.
 */
export interface PageView extends Pick<WorkspaceView, "focusedId" | "visibleIds"> {
  readonly screen: string;
  /** Change this when the meaning of an action changes while keeping its name. Local only. */
  readonly viewKey?: string;
  readonly actions?: Readonly<
    Record<
      `custom/${string}`,
      {
        readonly label: string;
        readonly open: () => void;
      }
    >
  >;
}

export const PageViewContext = createContext<((page: PageView) => () => void) | null>(null);

/** Describe the mounted page, or pass null while it is covered or unavailable. */
export function useWorkspaceView(page: PageView | null) {
  const register = useContext(PageViewContext);
  const instance = useId();
  useLayoutEffect(() => {
    if (!page || !register) return;
    return register({ ...page, viewKey: instance + "/" + (page.viewKey ?? "") });
  }, [instance, page, register]);
}
