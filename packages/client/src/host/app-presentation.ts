import {
  markColors,
  type AppAccessView,
  type AppHostedView,
  type IconName,
  type MarkColor,
} from "@opensteer/core";
import type {
  PluginServerSummaryView,
  PluginServerView,
  PluginSummaryView,
} from "@opensteer/protocol";
import type { AppAction } from "./apps.js";
import type { HostSnapshot } from "./client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { sameTaskMark } from "./task-family.js";
import type { TaskMark } from "./task-marks.js";
import { formatTimeAgo } from "./thread-list-model.js";

/**
 * How every client shows a plugin with a page or server: what it is doing, the run controls it
 * offers, the facts worth a glance, which chat made it, and a face of its own. Web and mobile
 * draw these; neither decides them.
 */

export type AppStatusTone = "ok" | "muted" | "bad" | "warn" | "busy";
export interface AppStatus {
  readonly label: string;
  readonly tone: AppStatusTone;
}

/**
 * Whether a plugin runs a server on a computer, rather than being a page or sandbox only.
 */
export function appIsServer(plugin: { readonly server: PluginServerSummaryView | null }): boolean {
  return plugin.server !== null;
}

const pendingLabels: Record<AppAction, string> = {
  open: "Opening…",
  rename: "Renaming…",
  start: "Starting…",
  stop: "Stopping…",
  delete: "Deleting…",
};

const serverStatus: Record<PluginServerSummaryView["state"], AppStatus> = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "muted" },
  failed: { label: "Failed", tone: "bad" },
  offline: { label: "Computer offline", tone: "warn" },
};

/**
 * What a plugin's server is doing now: an action of the person's under way, else the server's
 * state. A page without a server has no process, so it has nothing to say until the person acts.
 */
export function appStatus(
  plugin: { readonly server: PluginServerSummaryView | null },
  pending: AppAction | null,
): AppStatus | null {
  if (pending !== null) return { label: pendingLabels[pending], tone: "busy" };
  return plugin.server ? serverStatus[plugin.server.state] : null;
}

/**
 * The cloud copy: a deploy under way, the last one that did not go live, or a live copy only the
 * person can open. A shared copy says nothing here, since "Shared" already means it is live.
 */
export function appCloudStatus(plugin: {
  readonly server: PluginServerSummaryView | null;
  readonly hosted: AppHostedView | null;
  readonly share?: AppAccessView | null;
}): AppStatus | null {
  const hosted = plugin.hosted;
  if (!hosted) return null;
  if (hosted.operation)
    return { label: hosted.live ? "Updating cloud copy…" : "Publishing…", tone: "busy" };
  if (hosted.failure)
    return { label: hosted.live ? "Cloud update failed" : "Cloud copy failed", tone: "bad" };
  if (hosted.live && !appIsShared({ server: plugin.server, hosted, share: plugin.share ?? null }))
    return { label: "Live in cloud", tone: "ok" };
  return null;
}

/**
 * The run controls a server plugin offers. Start while it is not wanted running, or after it
 * failed (Start tries again); Stop while it is wanted running, failed or not, so a failing server
 * can be told to stay stopped. A plugin without a server has neither.
 */
export function appServerControls(plugin: {
  readonly server:
    | (Pick<PluginServerSummaryView, "state"> & {
        readonly desiredState?: PluginServerView["desiredState"];
      })
    | null;
}): {
  readonly start: boolean;
  readonly stop: boolean;
} {
  if (!plugin.server) return { start: false, stop: false };
  const wanted =
    plugin.server.desiredState !== undefined
      ? plugin.server.desiredState === "running"
      : plugin.server.state === "running";
  return { start: !wanted || plugin.server.state === "failed", stop: wanted };
}

/** Whether anyone other than the person may open the page now. A server shares only a cloud copy. */
export function appIsShared(plugin: {
  readonly server: PluginServerSummaryView | null;
  readonly hosted: AppHostedView | null;
  readonly share: AppAccessView | null;
}): boolean {
  return (plugin.share?.entries.length ?? 0) > 0 && (!appIsServer(plugin) || plugin.hosted != null);
}

/**
 * The facts after a plugin's status, in order: whether it is shared (when detail is loaded), which
 * computer runs it (worth saying once there is more than one), and when it last changed.
 */
export function appFacts(
  plugin: {
    readonly updatedAt: string;
    readonly server?: PluginServerSummaryView | null;
    readonly hosted?: AppHostedView | null;
    readonly share?: AppAccessView | null;
  },
  input: {
    readonly computer: string | null;
    readonly now: Date;
  },
): string[] {
  const updated = formatTimeAgo(plugin.updatedAt, input.now);
  const shared =
    plugin.share !== undefined
      ? appIsShared({
          server: plugin.server ?? null,
          hosted: plugin.hosted ?? null,
          share: plugin.share,
        })
      : false;
  return [shared ? "Shared" : null, input.computer, updated ? `Updated ${updated}` : null].filter(
    (fact): fact is string => fact !== null,
  );
}

export type AppsFilter = "all" | "running";
export const appsFilters: readonly { readonly label: string; readonly value: AppsFilter }[] = [
  { label: "All", value: "all" },
  { label: "Running", value: "running" },
];

/** A server whose process answers now. A page without a server has nothing to run. */
function isRunning(plugin: Pick<PluginSummaryView, "server">): boolean {
  return plugin.server !== null && plugin.server.state === "running";
}

/** The plugins a filter and a typed search keep, in the list's own order. */
export function filterApps<T extends Pick<PluginSummaryView, "name" | "server">>(
  plugins: readonly T[],
  filter: AppsFilter,
  query: string,
): T[] {
  const words = query.trim().toLocaleLowerCase();
  return plugins.filter(
    (plugin) =>
      (filter === "all" || (filter === "running" && isRunning(plugin))) &&
      (words === "" || plugin.name.toLocaleLowerCase().includes(words)),
  );
}

/** How many page plugins there are and how many servers answer now. */
export function appsSummary(plugins: readonly Pick<PluginSummaryView, "server">[]): {
  readonly total: number;
  readonly running: number;
} {
  return { total: plugins.length, running: plugins.filter(isRunning).length };
}

/**
 * The chat that published a plugin, while it exists: its title ("" until known) and its mark as
 * the chat holds it. An unnamed chat's icon stays null here, so the cover can fall back on the
 * plugin's own kind; a mark drawn from it fills in the default symbol itself.
 */
export interface AppOrigin {
  readonly threadId: string;
  readonly title: string;
  readonly mark: TaskMark;
}

/** Null when published without a task (or once that task is gone). Select with `sameAppOrigin`. */
export function appOrigin(snapshot: HostSnapshot, threadId: string | null): AppOrigin | null {
  if (threadId === null) return null;
  const thread = threadInDirectory(threadId, snapshot);
  return {
    threadId,
    title: thread?.title.trim() ?? "",
    mark: { icon: thread?.icon ?? null, color: thread?.color ?? null },
  };
}

export function sameAppOrigin(left: AppOrigin | null, right: AppOrigin | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.threadId === right.threadId &&
    left.title === right.title &&
    sameTaskMark(left.mark, right.mark)
  );
}

/** A plugin's face: a symbol on a colour. */
export interface AppCover {
  readonly icon: IconName;
  readonly color: MarkColor;
}

/**
 * The chat that made a plugin lends it its mark, so they read as one thing. Without one (no task,
 * or the chat has no mark yet), whether it has a server picks the symbol and its id a colour that
 * never changes between reads or clients.
 */
export function appCover(
  plugin: Pick<PluginSummaryView, "id" | "server">,
  origin: TaskMark | null,
): AppCover {
  return {
    icon: origin?.icon ?? (appIsServer(plugin) ? "server" : "document"),
    color: origin?.color ?? markColors[stableIndex(plugin.id, markColors.length)]!,
  };
}

function stableIndex(text: string, size: number): number {
  // FNV-1a: small, stable across engines, and spreads the ids' shared prefix.
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % size;
}
