import { desktopBridgeVersion, hostApiVersion } from "@opensteer/deployment-authority";
import type { UiBuild, UiState } from "@opensteer/protocol";

export {
  UiBuildFileSchema,
  UiBuildIdSchema,
  UiBuildManifestSchema,
  type UiBuild,
  type UiBuildFile,
  type UiBuildId,
  type UiBuildManifest,
  type UiState,
} from "@opensteer/protocol";

/** The web build a desktop window may show: active, and one the Home still serves. */
export function usableWebBuild(result: UiState): UiBuild | null {
  const active = result.platforms.web.active;
  return active &&
    active.platform === "web" &&
    active.compatible &&
    active.hostApiVersion <= hostApiVersion &&
    (active.desktopBridgeVersion ?? 1) <= desktopBridgeVersion
    ? active
    : null;
}
