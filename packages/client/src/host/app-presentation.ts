import { markColors, type AppAccessView, type IconName, type MarkColor } from "@opensteer/core";
import type {
  PluginServerSummaryView,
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

export type PluginServerInstallationState = NonNullable<
  PluginServerSummaryView["installations"]
>[number]["state"];
export type PluginServerInstallationDesiredState = NonNullable<
  PluginServerSummaryView["installations"]
>[number]["desiredState"];

const serverStatus: Record<PluginServerInstallationState, AppStatus> = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "muted" },
  failed: { label: "Failed", tone: "bad" },
  offline: { label: "Computer offline", tone: "warn" },
};

/** Presentation of one server installation's runtime state. */
export function appServerStatus(state: PluginServerInstallationState): AppStatus {
  return serverStatus[state];
}

/**
 * Shows an open in progress or the server's state, if the plugin has a server.
 */
export function appStatus(
  plugin: { readonly server: Pick<PluginServerSummaryView, "installations"> | null },
  pending: AppAction | null,
): AppStatus | null {
  if (pending === "open") return { label: "Opening…", tone: "busy" };
  if (!plugin.server) return null;
  const installations = plugin.server.installations ?? [];
  if (installations.some((row) => row.state === "running")) return serverStatus.running;
  if (installations.some((row) => row.state === "failed")) return serverStatus.failed;
  if (installations.some((row) => row.state === "offline")) return serverStatus.offline;
  return serverStatus.stopped;
}

/**
 * The run controls a server plugin offers. Start while it is not wanted running, or after it
 * failed (Start tries again); Stop while it is wanted running, failed or not, so a failing server
 * can be told to stay stopped. A plugin without a server has neither.
 */
export function appServerControls(plugin: {
  readonly server:
    | {
        readonly state: PluginServerInstallationState;
        readonly desiredState?: PluginServerInstallationDesiredState;
      }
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

/** Whether anyone with a link may open the page. */
export function appIsShared(plugin: { readonly share: AppAccessView | null }): boolean {
  return (plugin.share?.entries.length ?? 0) > 0;
}

/**
 * The facts after a plugin's status, in order: whether it is shared (when detail is loaded), which
 * computer runs it (worth saying once there is more than one), and when it last changed.
 */
export function appFacts(
  plugin: {
    readonly updatedAt: string;
    /** From the list's summary; a Home from before it said leaves it to the detail's share. */
    readonly shared?: boolean | undefined;
    readonly share?: AppAccessView | null;
  },
  input: {
    readonly computer: string | null;
    readonly now: Date;
  },
): string[] {
  const updated = formatTimeAgo(plugin.updatedAt, input.now);
  const shared = plugin.shared ?? appIsShared({ share: plugin.share ?? null });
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
  if (plugin.server === null) return false;
  return (plugin.server.installations ?? []).some((row) => row.state === "running");
}

/** The plugins a filter keeps, in the list's own order. Search goes through `usePluginsList({ query })`. */
export function filterApps<T extends Pick<PluginSummaryView, "server">>(
  plugins: readonly T[],
  filter: AppsFilter,
): T[] {
  return filter === "all" ? [...plugins] : plugins.filter(isRunning);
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
 * the chat holds it. An unnamed chat leaves its icon null so an app can show its own initials.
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

/** Keep the chat's colour in the symbol, on a near-neutral charcoal tile. */
export const appCoverPaint: Readonly<Record<MarkColor, { ink: string; surface: string }>> = {
  lime: { ink: "#d5cba9", surface: "#24231f" },
  green: { ink: "#b1c9b6", surface: "#1e2320" },
  teal: { ink: "#a8c9c6", surface: "#1e2323" },
  sky: { ink: "#afc7d7", surface: "#1f2225" },
  blue: { ink: "#b7c3dd", surface: "#202227" },
  purple: { ink: "#c8bddb", surface: "#232126" },
  magenta: { ink: "#d9b9bd", surface: "#262123" },
};

export type AppCover = { readonly color: MarkColor } & (
  { readonly icon: IconName } | { readonly initials: string }
);

/** First and last words distinguish related apps with a shared prefix. */
function appInitials(name: string): string {
  const words = name.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
  const first = Array.from(words[0] ?? "")[0] ?? "";
  const last = words.length > 1 ? Array.from(words.at(-1)!)[0]! : "";
  return Array.from((first + last).toUpperCase())
    .slice(0, 2)
    .join("");
}

/** Fallback for an app without artwork. What runs it is independent of how it looks. */
export function appCover(
  plugin: Pick<PluginSummaryView, "id" | "name">,
  origin: TaskMark | null,
): AppCover {
  const color = origin?.color ?? markColors[stableIndex(plugin.id, markColors.length)]!;
  if (origin?.icon) return { color, icon: origin.icon };
  const initials = appInitials(plugin.name);
  return initials ? { color, initials } : { color, icon: "sparkles" };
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
