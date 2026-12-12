import type { PhoneNode, PhoneAction } from "@opensteer/protocol";
import type { AppUiNavigateTarget } from "@opensteer/shared/appSdk";

/**
 * Where a page opened from the phone layout may go itself: another of the interface's screens,
 * only from one of them; a plugin's page at a path, never the interface's screens (a plugin page
 * would choose their query); `standard` for what any app may do; `null` for nothing.
 *
 * `screens` is the active interface's screens' page id, null without any, and `undefined` while
 * the phone has not read it: then nothing opens at a page id, since it may be theirs.
 */
export function layoutPageTarget(
  target: AppUiNavigateTarget,
  page: { readonly pluginId: string; readonly screens: string | null | undefined },
): { readonly pluginId: string; readonly path: string } | "standard" | null {
  const { pluginId, screens } = page;
  const onScreen = screens != null && pluginId === screens;
  if ("screen" in target) return onScreen ? { pluginId, path: target.screen } : null;
  if ("appId" in target && target.path !== undefined) {
    if (screens === undefined) return null;
    if (target.appId === screens && !onScreen) return null;
    return { pluginId: target.appId, path: target.path };
  }
  return "standard";
}

/** The words a control holds, for a page it opens to be titled by. */
export function textOf(nodes: readonly PhoneNode[]): string {
  return nodes
    .map((node) =>
      node.type === "Text"
        ? node.children
        : "children" in node && typeof node.children !== "string"
          ? textOf(node.children)
          : "",
    )
    .filter(Boolean)
    .join(" ");
}

/** Only a native navigation destination. Tool calls, forms and URLs require another path. */
export function phonePage(
  action: PhoneAction,
  scope: { readonly pluginId: string; readonly screens: string | null },
) {
  if ("screen" in action && scope.screens) return { pluginId: scope.screens, path: action.screen };
  if ("page" in action) return { pluginId: scope.pluginId, path: action.page.path };
  return null;
}
