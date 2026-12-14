import type { AppHostedView } from "@opensteer/core";
import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./host-session-client.js";

/** Restore an exact release only if the one the person saw is still current. */
export function activateAppRelease(
  host: Pick<HostClient, "dispatch">,
  pluginId: string,
  hosted: AppHostedView,
  which: "current" | "previous",
) {
  const current = hosted.releases?.current;
  const target = hosted.releases?.[which];
  if (!current || !target) throw new Error("Refresh the app before choosing a release.");
  return host.dispatch({
    type: "plugins.hosted.deploy",
    pluginId,
    idempotencyKey: mutationIdempotencyKey(`plugin-hosted-deploy:${pluginId}`),
    version: target.sourceVersion,
    reuse: { id: target.id, expectedCurrentId: current.id },
  });
}

/** Never rebuild a verified candidate when the owner selects that version. */
export function publishAppVersion(
  host: Pick<HostClient, "dispatch">,
  pluginId: string,
  version: number | null,
  hosted: AppHostedView | null,
  action: "test" | "publish",
) {
  const preview = hosted?.releases?.preview;
  return host.dispatch({
    type: "plugins.hosted.deploy",
    pluginId,
    idempotencyKey: mutationIdempotencyKey(`plugin-hosted-deploy:${pluginId}`),
    ...(version !== null ? { version } : {}),
    ...(action === "test"
      ? { previewOnly: "test -w ./data" }
      : preview?.state === "verified" && preview.sourceVersion === version
        ? { fromPreview: preview.operationId }
        : {}),
  });
}

/** A local operation can be a private check even when the remote marker is unavailable. */
export function firstSharePending(hosted: AppHostedView | null) {
  return (
    !hosted?.live && (Boolean(hosted?.operation) || hosted?.releases?.preview?.state === "checking")
  );
}

/** Sharing an existing copy never promotes an unfinished local edit. */
export async function shareAppWithLink(
  host: Pick<HostClient, "dispatch">,
  pluginId: string,
  version: number | null,
  hosted: AppHostedView | null,
) {
  if (firstSharePending(hosted))
    throw new Error("Wait for the current operation to finish before sharing.");
  if (!hosted?.live) {
    if (hosted?.status === "archived" && hosted.releases?.current) {
      await activateAppRelease(host, pluginId, hosted, "current");
    } else {
      await publishAppVersion(host, pluginId, version, hosted, "publish");
    }
  }
  return host.dispatch({
    type: "plugins.share.grant",
    pluginId,
    kind: "link",
    idempotencyKey: mutationIdempotencyKey(`plugin-share-grant:${pluginId}`),
  });
}
