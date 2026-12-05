import type { UiBuild, UiGetResult } from "@opensteer/protocol";

export {
  UiBuildFileSchema,
  UiBuildIdSchema,
  UiBuildManifestSchema,
  type UiBuild,
  type UiBuildFile,
  type UiBuildId,
  type UiBuildManifest,
  type UiGetResult,
} from "@opensteer/protocol";

/** The web build a desktop window may show: active, and one the Home still serves. */
export function usableWebBuild(result: UiGetResult): UiBuild | null {
  const active = result.platforms.web.active;
  return active && active.platform === "web" && active.compatible ? active : null;
}
