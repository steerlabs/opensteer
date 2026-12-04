import {
  markColors,
  type App,
  type AppUiSlot,
  type IconName,
  type MarkColor,
} from "@opensteer/core";
import type { AppAction } from "./apps.js";
import type { HostSnapshot } from "./client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { sameTaskMark } from "./task-family.js";
import type { TaskMark } from "./task-marks.js";
import { formatTimeAgo } from "./thread-list-model.js";

/**
 * How every client shows an app in a list: what it is doing, the run controls it offers, the
 * facts worth a glance, which chat made it, and a face of its own. Web and mobile draw these;
 * neither decides them.
 */

export type AppStatusTone = "ok" | "muted" | "bad" | "warn" | "busy";
export interface AppStatus {
  readonly label: string;
  readonly tone: AppStatusTone;
}

/**
 * Whether an app runs a server on its computer, rather than being a page. Every client asks this
 * here, so what an app's kind decides is decided in one place.
 */
export function appIsServer(app: Pick<App, "kind">): boolean {
  return app.kind === "server";
}

const pendingLabels: Record<AppAction, string> = {
  open: "Opening…",
  rename: "Renaming…",
  start: "Starting…",
  stop: "Stopping…",
  delete: "Deleting…",
  "grant-api": "Updating…",
  "revoke-api": "Updating…",
  rollback: "Rolling back…",
};

const serverStatus: Record<App["state"], AppStatus> = {
  running: { label: "Running", tone: "ok" },
  stopped: { label: "Stopped", tone: "muted" },
  failed: { label: "Failed", tone: "bad" },
  offline: { label: "Computer offline", tone: "warn" },
};

/**
 * What an app is doing now: an action of the person's under way, else a server's state. A page
 * has no process, so it has nothing to say until the person acts on it.
 */
export function appStatus(
  app: Pick<App, "kind" | "state">,
  pending: AppAction | null,
): AppStatus | null {
  if (pending !== null) return { label: pendingLabels[pending], tone: "busy" };
  return appIsServer(app) ? serverStatus[app.state] : null;
}

/**
 * The cloud copy: a deploy under way, the last one that did not go live, or a live copy only the
 * person can open. A shared copy says nothing here, since "Shared" already means it is live.
 */
export function appCloudStatus(app: Pick<App, "kind" | "hosted" | "shared">): AppStatus | null {
  const hosted = app.hosted;
  if (!hosted) return null;
  if (hosted.operation)
    return { label: hosted.live ? "Updating cloud copy…" : "Publishing…", tone: "busy" };
  if (hosted.failure)
    return { label: hosted.live ? "Cloud update failed" : "Cloud copy failed", tone: "bad" };
  if (hosted.live && !appIsShared(app)) return { label: "Live in cloud", tone: "ok" };
  return null;
}

/**
 * The run controls a server app offers. Start while it is not wanted running, or after it failed
 * (Start tries again); Stop while it is wanted running, failed or not, so a failing server can be
 * told to stay stopped. A page has neither.
 */
export function appServerControls(app: Pick<App, "kind" | "state" | "server">): {
  readonly start: boolean;
  readonly stop: boolean;
} {
  if (!appIsServer(app)) return { start: false, stop: false };
  const wanted = app.server ? app.server.desiredState === "running" : app.state === "running";
  return { start: !wanted || app.state === "failed", stop: wanted };
}

/** Whether anyone other than the person may open the app now. A server shares only a cloud copy. */
export function appIsShared(app: Pick<App, "kind" | "hosted" | "shared">): boolean {
  return app.shared === true && (!appIsServer(app) || app.hosted != null);
}

/** A version published since the person last approved the app's API access. */
export function appNeedsApiApproval(app: Pick<App, "apiGrant">): boolean {
  return app.apiGrant?.stale === true;
}

const slotWords: Record<AppUiSlot, string> = { home: "Home", sidebar: "Sidebar" };

/**
 * The facts after an app's status, in order: whether it is shared, where it stands in for part of
 * Opensteer, which computer runs it (worth saying once there is more than one), and when it last
 * changed. Words only: each client draws the status itself.
 */
export function appFacts(
  app: Pick<App, "kind" | "hosted" | "shared" | "updatedAt">,
  input: {
    readonly slots: readonly AppUiSlot[];
    readonly computer: string | null;
    readonly now: Date;
  },
): string[] {
  const updated = formatTimeAgo(app.updatedAt, input.now);
  return [
    appIsShared(app) ? "Shared" : null,
    input.slots.length > 0 ? input.slots.map((slot) => slotWords[slot]).join(" & ") : null,
    input.computer,
    updated ? `Updated ${updated}` : null,
  ].filter((fact): fact is string => fact !== null);
}

export type AppsFilter = "all" | "running" | "shared";
export const appsFilters: readonly { readonly label: string; readonly value: AppsFilter }[] = [
  { label: "All", value: "all" },
  { label: "Running", value: "running" },
  { label: "Shared", value: "shared" },
];

/** A server whose process answers now. An HTML page reads "running" but has nothing to run. */
function isRunning(app: Pick<App, "kind" | "state">): boolean {
  return appIsServer(app) && app.state === "running";
}

/** The apps a filter and a typed search keep, in the list's own order. */
export function filterApps<T extends Pick<App, "name" | "kind" | "state" | "hosted" | "shared">>(
  apps: readonly T[],
  filter: AppsFilter,
  query: string,
): T[] {
  const words = query.trim().toLocaleLowerCase();
  return apps.filter(
    (app) =>
      (filter === "all" ||
        (filter === "running" && isRunning(app)) ||
        (filter === "shared" && appIsShared(app))) &&
      (words === "" || app.name.toLocaleLowerCase().includes(words)),
  );
}

/** How many apps there are and how many servers answer now. */
export function appsSummary(apps: readonly Pick<App, "kind" | "state">[]): {
  readonly total: number;
  readonly running: number;
} {
  return { total: apps.length, running: apps.filter(isRunning).length };
}

/**
 * The chat that published an app, while it exists: its title ("" until known) and its mark as the
 * chat holds it. An unnamed chat's icon stays null here, so the app's cover can fall back on the
 * app's own kind; a mark drawn from it fills in the default symbol itself.
 */
export interface AppOrigin {
  readonly threadId: string;
  readonly title: string;
  readonly mark: TaskMark;
}

/** Null once the chat was deleted. Select it with `sameAppOrigin`, or a list rereads forever. */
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

/** An app's face: a symbol on a colour. */
export interface AppCover {
  readonly icon: IconName;
  readonly color: MarkColor;
}

/**
 * The chat that made an app lends it its mark, so an app and its chat read as one thing. Without
 * one (the chat was deleted, or has no mark yet), its kind picks the symbol and its id a colour
 * that never changes between reads or clients.
 */
export function appCover(app: Pick<App, "appId" | "kind">, origin: TaskMark | null): AppCover {
  return {
    icon: origin?.icon ?? (appIsServer(app) ? "server" : "document"),
    color: origin?.color ?? markColors[stableIndex(app.appId, markColors.length)]!,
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
