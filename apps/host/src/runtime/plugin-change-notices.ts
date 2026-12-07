import type { UserId } from "@opensteer/core";
import type { PluginSettingsStore } from "@opensteer/database";
import type { PluginChange } from "@opensteer/protocol";
import { pluginCategoryResources, type PersonalResourceKind } from "@opensteer/protocol/resources";

export type PluginChangeTarget = Parameters<PluginSettingsStore["affectedViewers"]>[0];

/** The trailing-edge window over which one plugin's data notices coalesce. */
export const pluginDataNoticeWindowMs = 250;

export interface PluginChangeNotices {
  /**
   * The only sender of `host.plugins-changed`. Named IDs reach the owner on the realtime socket;
   * `pluginIds` also refresh the tabs that show those plugins; `categories` bump their resource
   * revisions. A change that names nothing asks every client to reread its plugins.
   */
  pluginChanged(owner: UserId, change: PluginChange): void;
  /**
   * The plugin says its data changed (`ctx.opensteer.changed()`, an MCP `list_changed`). In memory
   * only: coalesced per plugin on the trailing edge of {@link pluginDataNoticeWindowMs}, no payload,
   * nothing stored, nothing queued for an absent client. A notice means "read again".
   */
  dataChanged(owner: UserId, pluginId: string): void;
  /** Called on each coalesced data notice for `pluginId` (the page bridge). Returns its release. */
  observeData(pluginId: string, listener: () => void): () => void;
  /** A change whose viewers the database decides (a runner, a request, an installation). */
  notify(target: PluginChangeTarget, change?: PluginChange): void;
  close(): Promise<void>;
}

export interface PluginChangeTargets {
  readonly send: (
    owner: UserId,
    message: { readonly type: "host.plugins-changed" } & PluginChange,
  ) => void;
  readonly tabs: (pluginIds: readonly string[]) => void;
  readonly announce: (...kinds: PersonalResourceKind[]) => void;
  /** Finding who sees a runner, request or installation change is a database read. */
  readonly viewers: (target: PluginChangeTarget) => Promise<readonly UserId[]>;
}

/**
 * Finding who sees a plugin change is a database read, so it runs beside the change that caused
 * it, never in front of it: a computer's disconnect still recovers its Runs if the read fails.
 * Shutdown waits for reads already started before the database closes, and drops data notices
 * still inside their window.
 */
export function createPluginChangeNotices(targets: PluginChangeTargets): PluginChangeNotices {
  const pending = new Set<Promise<void>>();
  const windows = new Map<string, ReturnType<typeof setTimeout>>();
  const observers = new Map<string, Set<() => void>>();
  let closed = false;

  const deliver = (owner: UserId, change: PluginChange) => {
    const named =
      change.pluginIds !== undefined ||
      change.viewPluginIds !== undefined ||
      change.dataPluginIds !== undefined;
    if (change.categories) {
      targets.announce(...change.categories.map((category) => pluginCategoryResources[category]));
    }
    if (named) {
      const { categories: _categories, ...names } = change;
      targets.send(owner, { type: "host.plugins-changed", ...names });
      if (change.pluginIds?.length) {
        targets.tabs(change.pluginIds);
        targets.announce("tab");
      }
    } else if (!change.categories) {
      // Names nothing: every client rereads its plugins and every plugin tab.
      targets.tabs([]);
      targets.announce("plugin");
    }
  };

  return {
    pluginChanged(owner, change) {
      if (!closed) deliver(owner, change);
    },
    dataChanged(owner, pluginId) {
      if (closed || windows.has(pluginId)) return;
      windows.set(
        pluginId,
        setTimeout(() => {
          windows.delete(pluginId);
          if (closed) return;
          for (const listener of observers.get(pluginId) ?? []) {
            try {
              listener();
            } catch (error) {
              console.warn("Plugin data observer failed", error);
            }
          }
          deliver(owner, { dataPluginIds: [pluginId] });
        }, pluginDataNoticeWindowMs),
      );
    },
    observeData(pluginId, listener) {
      let held = observers.get(pluginId);
      if (!held) observers.set(pluginId, (held = new Set()));
      const entry = () => listener();
      held.add(entry);
      return () => {
        held.delete(entry);
        if (held.size === 0 && observers.get(pluginId) === held) observers.delete(pluginId);
      };
    },
    notify(target, change = {}) {
      if (closed) return;
      const notice: Promise<void> = targets
        .viewers(target)
        .then((viewers) => {
          // A lookup started before shutdown still delivers.
          for (const viewer of viewers) deliver(viewer, change);
        })
        .catch((error: unknown) => console.warn("Plugin change notice failed", error))
        .finally(() => pending.delete(notice));
      pending.add(notice);
    },
    async close() {
      closed = true;
      for (const timer of windows.values()) clearTimeout(timer);
      windows.clear();
      observers.clear();
      await Promise.all(pending);
    },
  };
}
