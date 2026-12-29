import type { AppHostedBlocker, AppHostedView } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./host-session-client.js";

/**
 * What an app's Share control shows: who can open it, its link, and whether that link serves
 * the app now. The Home publishes on share and keeps a shared link on the active version, so
 * there is nothing else to choose.
 */
export interface AppShareView {
  /** Whether its page can be shared at all; a page that needs this Home is never. */
  readonly shareable: boolean;
  /** Anyone with the link may open it. */
  readonly shared: boolean;
  /** The link to copy, once there is one. */
  readonly link: string | null;
  /** Why it cannot be shared from here now; null when it can. */
  readonly blocker: AppHostedBlocker | null;
  /** Why the Home lets nothing of it run, so it publishes nothing either; a link can still go. */
  readonly refused: string | null;
  /**
   * A link serving a different version is `pending` until publishing starts (`updating`).
   * The first publish has no live version yet (`starting`).
   */
  readonly status: "private" | "starting" | "live" | "pending" | "updating" | "failed";
  /** What went wrong with the active version, while `failed`. */
  readonly failure: { readonly message: string; readonly version: number } | null;
}

export function appShareView(
  plugin: Pick<InstalledPluginView, "share" | "hosted"> & {
    readonly plugin: Pick<InstalledPluginView["plugin"], "refused" | "version">;
  },
): AppShareView {
  const { share, hosted } = plugin;
  const entry = share?.entries[0] ?? null;
  const shared = entry !== null;
  // A Home from before it said whether it can publish is taken at its word when sharing.
  const blocker =
    shared || share?.hostedAvailable !== false ? null : (share.hostedBlocker ?? "unavailable");
  // Only the active version's failure is the link's: an earlier one is no longer what it follows.
  const failed =
    hosted?.failure && hosted.failure.sourceVersion === plugin.plugin.version
      ? hosted.failure
      : null;
  return {
    shareable: share !== null,
    shared,
    link: entry?.link ?? null,
    blocker,
    refused: plugin.plugin.refused ?? null,
    status: shared ? sharedStatus(hosted, failed, plugin.plugin.version) : "private",
    failure:
      shared && failed && !hosted?.operation
        ? { message: failed.message, version: failed.sourceVersion }
        : null,
  };
}

function sharedStatus(
  hosted: AppHostedView | null,
  failed: AppHostedView["failure"],
  activeVersion: number | null,
): AppShareView["status"] {
  if (!hosted) return "starting";
  const live = hosted.status === "archived" ? null : hosted.live;
  // A private check of a newer version never touches what the link serves.
  const publishing = hosted.operation !== null && hosted.releases?.preview?.state !== "checking";
  if (publishing) return live ? "updating" : "starting";
  if (failed) return "failed";
  if (!live) return "starting";
  // The link can still serve a different version after an update or a rollback.
  return activeVersion !== null && live.sourceVersion !== activeVersion ? "pending" : "live";
}

/** Anyone with the link may open the app; the Home publishes it first when it needs to. */
export function shareApp(host: Pick<HostClient, "dispatch">, pluginId: string) {
  return host.dispatch({
    type: "plugins.share.grant",
    pluginId,
    kind: "link",
    idempotencyKey: mutationIdempotencyKey(`plugin-share-grant:${pluginId}`),
  });
}

/** Only the person may open the app again: every link stops working. */
export function stopSharingApp(host: Pick<HostClient, "dispatch">, pluginId: string) {
  return host.dispatch({
    type: "plugins.share.revoke",
    pluginId,
    idempotencyKey: mutationIdempotencyKey(`plugin-share-revoke:${pluginId}`),
  });
}

/** Publishes the active version again: a retry after a failure, or new cloud settings. */
export function republishApp(
  host: Pick<HostClient, "dispatch">,
  pluginId: string,
  version: number | null,
  env?: Readonly<Record<string, string | null>>,
) {
  return host.dispatch({
    type: "plugins.hosted.deploy",
    pluginId,
    idempotencyKey: mutationIdempotencyKey(`plugin-hosted-deploy:${pluginId}`),
    ...(version !== null ? { version } : {}),
    ...(env ? { env } : {}),
  });
}

/** Restarts a server's cloud copy on its exact current release, with no rebuild. */
export function restartHostedApp(
  host: Pick<HostClient, "dispatch">,
  pluginId: string,
  hosted: AppHostedView,
) {
  const current = hosted.releases?.current;
  if (!current) throw new Error("Refresh the app before restarting it.");
  return host.dispatch({
    type: "plugins.hosted.deploy",
    pluginId,
    idempotencyKey: mutationIdempotencyKey(`plugin-hosted-deploy:${pluginId}`),
    version: current.sourceVersion,
    reuse: { id: current.id, expectedCurrentId: current.id },
  });
}
