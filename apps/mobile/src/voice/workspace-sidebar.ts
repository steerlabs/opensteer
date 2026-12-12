import type { HostClient } from "@opensteer/client/host";
import { workspaceItemLimit, type PhoneAction, type PhoneNode } from "@opensteer/protocol";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";
import type { ScrollViewInstance, ViewInstance } from "react-native";
import { phonePage, textOf } from "../layout/layout-navigation.js";
import type { PhoneTreeScope } from "../sidebar/phone-actions.js";

interface Destination {
  readonly title: string;
  readonly pluginId: string;
  readonly path: string;
}

export interface WorkspaceSidebar {
  readonly hostClient: HostClient;
  readonly docked: boolean;
  readonly visibleTasks: () => readonly string[];
  readonly openTask: PhoneTreeScope["openTask"];
  readonly destinations: ReadonlyMap<string, Destination>;
  readonly openPage: PhoneTreeScope["openPage"] | undefined;
}

export const WorkspaceSidebarContext = createContext<
  ((sidebar: WorkspaceSidebar) => () => void) | null
>(null);

type TaskRows = Map<Pick<ViewInstance, "getBoundingClientRect">, string>;
export const SidebarTaskRows = createContext<TaskRows | null>(null);

/** Track the actual controls, including a custom tree's repeated or reordered tasks. */
export function useSidebarTaskRow(threadId: string | undefined) {
  const rows = useContext(SidebarTaskRows);
  const register = useCallback(
    (row: Pick<ViewInstance, "getBoundingClientRect"> | null) => {
      if (!rows || !threadId || !row) return undefined;
      rows.set(row, threadId);
      return () => {
        rows.delete(row);
      };
    },
    [rows, threadId],
  );
  return rows && threadId ? register : undefined;
}

// Unlike a FlatList, the drawer's ScrollView keeps every task mounted. Measure only on
// a voice read so scrolling costs nothing and nested, pinned and excluded rows stay accurate.
function visibleTasks(
  rows: TaskRows,
  scroll: ScrollViewInstance | null,
  top: number,
  bottom: number,
) {
  if (!scroll || !rows.size) return [];
  const viewport = scroll.getBoundingClientRect();
  const shown = [];
  for (const [row, id] of rows) {
    const box = row.getBoundingClientRect();
    const center = box.top + box.height / 2;
    if (
      !box.width ||
      !box.height ||
      center < viewport.top + top ||
      center >= viewport.bottom - bottom ||
      box.right <= viewport.left ||
      box.left >= viewport.right
    )
      continue;
    shown.push({ id, top: box.top, left: box.left });
  }
  shown.sort((a, b) => a.top - b.top || a.left - b.left);
  return shown.slice(0, workspaceItemLimit).map(({ id }) => id);
}

let nextHandle = 0;

/**
 * The same page destinations offered by the current native tree. Bind labels to opaque, local
 * handles for this render. Replacing a tree (even with a same-titled page) retires its handles.
 * A menu hidden behind a long press, external link, plugin call or form cannot be invoked here.
 */
export function sidebarDestinations(
  tree: readonly PhoneNode[],
  scope: Pick<PhoneTreeScope, "pluginId" | "screens">,
) {
  const result = new Map<string, Destination>();
  const offer = (action: PhoneAction | undefined, title: string) => {
    const target = action && phonePage(action, scope);
    if (target && title.trim()) result.set(`custom/page-${++nextHandle}`, { ...target, title });
  };
  function walk(nodes: readonly PhoneNode[]) {
    for (const node of nodes) {
      if (result.size >= workspaceItemLimit) return;
      if (node.type === "Row") offer(node.onPress, node.title);
      if (node.type === "Section") offer(node.action?.onPress, node.action?.label ?? "");
      if (node.type === "Pressable")
        offer(node.onPress, node.accessibilityLabel ?? textOf(node.children));
      if ("children" in node && typeof node.children !== "string") walk(node.children);
    }
  }
  walk(tree);
  return result;
}

export function useWorkspaceSidebar({
  hostClient,
  docked,
  tree,
  scope,
  openTask,
  scroll,
  top,
  bottom,
}: {
  hostClient: HostClient | null;
  docked: boolean;
  tree: readonly PhoneNode[] | null;
  scope: PhoneTreeScope | null;
  openTask: PhoneTreeScope["openTask"];
  scroll: RefObject<ScrollViewInstance | null>;
  top: number;
  bottom: number;
}) {
  const register = useContext(WorkspaceSidebarContext);
  const [rows] = useState<TaskRows>(() => new Map());
  useLayoutEffect(() => {
    if (!register || !hostClient) return undefined;
    return register({
      hostClient,
      docked,
      visibleTasks: () => visibleTasks(rows, scroll.current, top, bottom),
      openTask,
      openPage: scope?.openPage,
      destinations: tree && scope ? sidebarDestinations(tree, scope) : new Map(),
    });
  }, [bottom, docked, hostClient, openTask, register, rows, scope, scroll, top, tree]);
  return register ? rows : null;
}
