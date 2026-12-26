import { textOf } from "../layout/layout-navigation.js";
import { useWorkspaceRow } from "../voice/workspace-items.js";
import { MenuView, type MenuComponentRef } from "../ui/platform-menu.js";
import { formatRelativeTime } from "@opensteer/client/host";
import {
  isPhoneColorToken,
  phoneTextRoleDefault,
  type PhoneAction,
  type PhoneColor,
  type PhoneDone,
  type PhoneMenuItem,
  type PhoneNode,
  type PhonePressable,
  type PhoneRow,
  type PhoneSection,
  type PhoneStyle,
  type PhoneViewStyle,
  type PhoneTabs,
  type PhoneTask,
  type PhoneTasks,
} from "@opensteer/protocol";
import {
  createContext,
  memo,
  use,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type AccessibilityActionEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import type { TaskMenuItem } from "../threads/task-row.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { menuItemAt, menuItemId } from "../ui/menu-items.js";
import { Symbol } from "../ui/symbol.js";
import { IconButton } from "./icon-button.js";
import { useTreeAction } from "./phone-actions.js";

/**
 * The sidebar's body as a tree (`@opensteer/protocol` `phone-tree.ts`), drawn with the phone's own
 * views. The reader has already left out anything this phone does not draw, so every node here is
 * one it knows. Tabs, Tasks, Done and a single task are the drawer's own blocks, which
 * it hands in through `SidebarBlocksContext`, so they are the same views in a tree as in the
 * standard order, and only they draw again when the drawer's tasks change.
 */

/** The standard sidebar, as a tree. */
export const standardSidebar: readonly PhoneNode[] = [
  { type: "Tabs" },
  { type: "Tasks" },
  { type: "Done" },
];

/** The tasks a tree leaves out of the drawer's own list, to show them itself. */
export function excludedTasks(nodes: readonly PhoneNode[]): readonly string[] {
  return nodes.flatMap((node) =>
    node.type === "Tasks"
      ? (node.exclude ?? [])
      : "children" in node && typeof node.children !== "string"
        ? excludedTasks(node.children)
        : [],
  );
}

/** The drawer's own blocks; each is nothing while what it shows is not loaded. */
export interface SidebarBlocks {
  readonly tabs: ReactNode;
  /** The open tasks, leaving out `exclude`. `nested` measures width instead of using sidebar width. */
  readonly tasks: (exclude: readonly string[] | undefined, nested: boolean) => ReactNode;
  readonly done: ReactNode;
  /** The live row of one task, or null when the drawer does not hold it. */
  readonly task: (
    threadId: string,
    title: string | undefined,
    menu: readonly TaskMenuItem[] | undefined,
    nested: boolean,
  ) => ReactNode;
}

export const SidebarBlocksContext = createContext<SidebarBlocks | null>(null);

interface KeyedNode {
  readonly node: PhoneNode;
  readonly baseId: string;
  readonly reactKey: string;
  readonly controlId: string;
  readonly children: readonly KeyedNode[];
}

/** Draws again only for a new tree. */
export const PhoneTreeView = memo(function PhoneTreeView(props: {
  readonly nodes: readonly PhoneNode[];
}): ReactNode {
  const keyed = useMemo(() => keyTree(props.nodes), [props.nodes]);
  return <Nodes nested={false} nodes={keyed} />;
});

function Nodes(props: {
  readonly nested: boolean;
  readonly nodes: readonly KeyedNode[];
}): ReactNode {
  return props.nodes.map((entry) => (
    <Node key={entry.reactKey} entry={entry} nested={props.nested} />
  ));
}

function Node(props: { readonly entry: KeyedNode; readonly nested: boolean }): ReactNode {
  const { entry, nested } = props;
  const { node } = entry;
  switch (node.type) {
    case "View":
      return (
        <View style={nativeStyle(node.style)}>
          <Nodes nested nodes={entry.children} />
        </View>
      );
    case "Text":
      return (
        <AppText
          {...(node.numberOfLines === undefined ? {} : { numberOfLines: node.numberOfLines })}
          role={node.role ?? phoneTextRoleDefault}
          style={nativeStyle(node.style)}
        >
          {node.children}
        </AppText>
      );
    case "Icon":
      return (
        <Symbol
          name={node.name}
          {...(node.size === undefined ? {} : { size: node.size })}
          {...(node.color === undefined ? {} : { tint: paint(node.color) })}
        />
      );
    case "Pressable":
      return (
        <TreePressable childrenNodes={entry.children} controlId={entry.controlId} node={node} />
      );
    case "Section":
      return (
        <TreeSection
          childrenNodes={entry.children}
          controlId={entry.controlId}
          nested={nested}
          node={node}
        />
      );
    case "Row":
      return <TreeRow controlId={entry.controlId} node={node} />;
    case "Task":
      return <TreeTask controlId={entry.controlId} nested={nested} node={node} />;
    default:
      return <Block nested={nested} node={node} />;
  }
}

function Block(props: {
  readonly nested: boolean;
  readonly node: PhoneTabs | PhoneTasks | PhoneDone;
}): ReactNode {
  const blocks = use(SidebarBlocksContext)!;
  const { nested, node } = props;
  switch (node.type) {
    case "Tabs":
      return blocks.tabs;
    case "Tasks":
      return blocks.tasks(node.exclude, nested);
    case "Done":
      return blocks.done;
  }
}

function TreePressable(props: {
  readonly childrenNodes: readonly KeyedNode[];
  readonly controlId: string;
  readonly node: PhonePressable;
}): ReactNode {
  const { childrenNodes, controlId, node } = props;
  const { busy, dismiss, line, menu: items, performs, run } = useTreeAction(controlId, node.menu);
  const menu = useRef<MenuComponentRef>(null);
  const press = performs(node.onPress) ? node.onPress : undefined;
  const title = node.accessibilityLabel ?? textOf(node.children);
  const taskRow = useWorkspaceRow(press && "task" in press ? press.task : undefined);
  const pick = (item: PhoneMenuItem) => run(item.onPress, item.title);
  // Held in a menu, the control's place among its siblings is the menu's box's to take.
  const { inner, outer } = splitStyle(node.style, items !== undefined);
  return (
    <>
      <WithMenu items={items} menu={menu} onItem={pick} style={outer}>
        {(width) => (
          <Pressable
            ref={taskRow}
            {...(node.accessibilityLabel === undefined
              ? {}
              : { accessibilityLabel: node.accessibilityLabel })}
            {...(press === undefined && items === undefined
              ? {}
              : { accessibilityRole: "button" as const })}
            accessibilityState={{ busy }}
            {...menuControl(items, menu, pick)}
            disabled={busy || (press === undefined && items === undefined)}
            onPress={press === undefined ? undefined : () => run(press, title)}
            style={({ pressed }) => [
              inner,
              width !== null && { width },
              (pressed || busy) && styles.held,
            ]}
          >
            <Nodes nested nodes={childrenNodes} />
          </Pressable>
        )}
      </WithMenu>
      <Outcome dismiss={dismiss} line={line} />
    </>
  );
}

/** The sidebar's own section head, with its one action as a small glyph button. */
function TreeSection(props: {
  readonly childrenNodes: readonly KeyedNode[];
  readonly controlId: string;
  readonly nested: boolean;
  readonly node: PhoneSection;
}): ReactNode {
  const { childrenNodes, controlId, nested, node } = props;
  const { busy, dismiss, line, performs, run } = useTreeAction(controlId);
  const action = node.action !== undefined && performs(node.action.onPress) ? node.action : null;
  return (
    <View>
      <View style={[styles.head, action !== null && styles.headWithAction]}>
        <View accessibilityRole="header" style={styles.headTitle}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.title}
            tone="muted"
          >
            {node.title}
          </AppText>
        </View>
        {action === null ? null : (
          <IconButton
            disabled={busy}
            icon={action.icon}
            label={action.label}
            onPress={() => run(action.onPress, action.label)}
            small
          />
        )}
      </View>
      <Outcome dismiss={dismiss} line={line} />
      <Nodes nested={nested} nodes={childrenNodes} />
    </View>
  );
}

const statusTone = {
  working: "ember",
  asking: "amber",
  ready: "green",
  failed: "red",
  done: "muted",
} as const;

/** The sidebar's own list row. */
function TreeRow(props: { readonly controlId: string; readonly node: PhoneRow }): ReactNode {
  const { controlId, node } = props;
  const { busy, dismiss, line, menu: items, performs, run } = useTreeAction(controlId, node.menu);
  const menu = useRef<MenuComponentRef>(null);
  const press = performs(node.onPress) ? node.onPress : undefined;
  const time = node.time === undefined ? null : formatRelativeTime(node.time, new Date());
  const taskRow = useWorkspaceRow(press && "task" in press ? press.task : undefined);
  const label = [node.title, node.status?.replace("-", " "), node.subtitle, node.badge, time]
    .filter(Boolean)
    .join(", ");
  const pick = (item: PhoneMenuItem) => run(item.onPress, item.title);
  return (
    <>
      <WithMenu items={items} menu={menu} onItem={pick}>
        {(width) => (
          <Pressable
            ref={taskRow}
            accessibilityLabel={label}
            accessibilityRole={press === undefined ? "text" : "button"}
            accessibilityState={{ busy }}
            {...menuControl(items, menu, pick)}
            disabled={busy || (press === undefined && items === undefined)}
            onPress={press === undefined ? undefined : () => run(press, node.title)}
            style={({ pressed }) => [
              styles.row,
              width !== null && { width },
              pressed && styles.pressed,
            ]}
          >
            <View style={styles.mark}>
              {node.status !== undefined ? (
                <StatusDot
                  live={node.status === "working"}
                  ring={node.status === "done"}
                  size={6}
                  tone={statusTone[node.status]}
                />
              ) : node.icon !== undefined ? (
                <Symbol name={node.icon} size={15} tint={color.muted} />
              ) : null}
            </View>
            <View style={styles.words}>
              <AppText numberOfLines={1} role="secondary">
                {node.title}
              </AppText>
              {node.subtitle === undefined ? null : (
                <AppText numberOfLines={1} role="caption" tone="muted">
                  {node.subtitle}
                </AppText>
              )}
            </View>
            {node.badge === undefined ? null : (
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                role="caption"
                style={styles.badge}
              >
                {node.badge}
              </AppText>
            )}
            {busy ? (
              <ActivityIndicator color={color.muted} size="small" />
            ) : time === null ? null : (
              <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
                {time}
              </AppText>
            )}
          </Pressable>
        )}
      </WithMenu>
      <Outcome dismiss={dismiss} line={line} />
    </>
  );
}

/**
 * One task: the drawer's live row while it holds the task, its title as the tree names it and its
 * menu after the row's own Done or Reopen, held back while one of its tools runs; otherwise a
 * plain row that opens it.
 */
function TreeTask(props: {
  readonly controlId: string;
  readonly nested: boolean;
  readonly node: PhoneTask;
}): ReactNode {
  const { controlId, nested, node } = props;
  const blocks = use(SidebarBlocksContext)!;
  const { busy, dismiss, line, menu: items, run } = useTreeAction(controlId, node.menu);
  const menu = useMemo(
    () =>
      items?.map((item): TaskMenuItem => ({
        title: item.title,
        ...(item.icon === undefined ? {} : { icon: item.icon }),
        ...(item.destructive === undefined ? {} : { destructive: item.destructive }),
        onPress: () => run(item.onPress, item.title),
      })),
    [items, run],
  );
  const live = blocks.task(node.thread, node.title, menu, nested);
  if (live === null)
    return (
      <TreeRow
        controlId={controlId}
        node={{
          type: "Row",
          title: node.title ?? "Open task",
          onPress: { task: node.thread },
          ...(node.menu === undefined ? {} : { menu: node.menu }),
        }}
      />
    );
  return (
    <>
      <View accessibilityState={{ busy }} style={busy ? styles.held : undefined}>
        {live}
      </View>
      <Outcome dismiss={dismiss} line={line} />
    </>
  );
}

/**
 * A control's own native menu, opened by holding the control as a task row's is. The menu's box
 * sizes itself to what it holds, so it is measured where the control would sit (`style`: the
 * control's place among its siblings) and the control is given that width.
 */
function WithMenu(props: {
  readonly items: readonly PhoneMenuItem[] | undefined;
  readonly menu: RefObject<MenuComponentRef | null>;
  readonly onItem: (item: PhoneMenuItem) => void;
  readonly style?: ViewStyle | undefined;
  readonly children: (width: number | null) => ReactNode;
}): ReactNode {
  const [width, setWidth] = useState<number | null>(null);
  const { items, onItem } = props;
  if (items === undefined) return props.children(null);
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={props.style}>
      {width === null ? (
        props.children(null)
      ) : (
        <MenuView
          actions={items.map((item, index) => ({
            id: menuItemId(items, index),
            title: item.title,
            ...(item.icon === undefined ? {} : { image: item.icon }),
            ...(item.destructive === true ? { attributes: { destructive: true } } : {}),
          }))}
          colorScheme="dark"
          onPressAction={({ nativeEvent }) => {
            const item = menuItemAt(items, nativeEvent.event);
            if (item) onItem(item);
          }}
          ref={props.menu}
          shouldOpenOnLongPress
        >
          {props.children(width)}
        </MenuView>
      )}
    </View>
  );
}

/**
 * A menu's reach from the control itself: each item as an action a screen reader offers, and on
 * Android the hold that opens it (iOS opens its context menu from the hold itself).
 */
function menuControl(
  items: readonly PhoneMenuItem[] | undefined,
  menu: RefObject<MenuComponentRef | null>,
  onItem: (item: PhoneMenuItem) => void,
) {
  if (items === undefined) return {};
  return {
    accessibilityActions: items.map((item, index) => ({
      label: item.title,
      name: menuItemId(items, index),
    })),
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      const item = menuItemAt(items, event.nativeEvent.actionName);
      if (item) onItem(item);
    },
    ...(Platform.OS === "android" ? { onLongPress: () => menu.current?.show() } : {}),
  };
}

/** The keys that place a box among its siblings, rather than shape what it holds. */
const placement = new Set<string>([
  "flex",
  "flexGrow",
  "flexShrink",
  "alignSelf",
  "width",
  "minWidth",
  "maxWidth",
  "margin",
  "marginHorizontal",
  "marginVertical",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
]);

/**
 * A control's style, whole, or, held in a menu, split: its place on the menu's box, which takes
 * it among the siblings, and the rest on the control, which is given the box's width.
 */
function splitStyle(
  style: PhoneViewStyle | undefined,
  held: boolean,
): { readonly inner: ViewStyle | undefined; readonly outer: ViewStyle | undefined } {
  const whole = nativeStyle(style);
  if (!held || whole === undefined) return { inner: whole, outer: undefined };
  const entries = Object.entries(whole);
  return {
    inner: Object.fromEntries(entries.filter(([key]) => !placement.has(key))),
    outer: Object.fromEntries(entries.filter(([key]) => placement.has(key))),
  };
}

/** What a control's last action came to, under it, while the person needs to hear it. */
function Outcome(props: {
  readonly line: ActionLineValue | null;
  readonly dismiss: () => void;
}): ReactNode {
  if (props.line === null) return null;
  return (
    <View style={styles.outcome}>
      <ActionLine line={props.line} onDismiss={props.dismiss} />
    </View>
  );
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function actionKey(action: PhoneAction | undefined): string {
  if (action === undefined) return "";
  if ("task" in action) return `task:${action.task}`;
  if ("screen" in action) return `screen:${action.screen}`;
  if ("page" in action) return `page:${action.page.path}`;
  if ("url" in action) return `url:${action.url}`;
  return `tool:${action.tool}:${action.input === undefined ? "" : stableJson(action.input)}`;
}

function menuKey(menu: readonly PhoneMenuItem[] | undefined): string {
  if (menu === undefined) return "";
  return menu.map((item) => `${item.title}=${actionKey(item.onPress)}`).join("|");
}

function nextOccurrence(counts: Map<string, number>, base: string): string {
  const n = counts.get(base) ?? 0;
  counts.set(base, n + 1);
  return `${base}#${n}`;
}

/**
 * Assigns each node a stable sibling React key and each interactive control a stable whole-tree
 * identity, so reordering rows or sections keeps in-flight calls and outcome lines on the right
 * control.
 */
function keyTree(nodes: readonly PhoneNode[]): readonly KeyedNode[] {
  const controlCounts = new Map<string, number>();
  const walk = (list: readonly PhoneNode[]): readonly KeyedNode[] => {
    const siblingCounts = new Map<string, number>();
    return list.map((node): KeyedNode => {
      const children =
        "children" in node && typeof node.children !== "string" ? walk(node.children) : [];
      let baseId: string;
      let interactive = false;
      switch (node.type) {
        case "Task":
          baseId = `Task:${node.thread}`;
          interactive = true;
          break;
        case "Section":
          baseId = `Section:${node.title}:${actionKey(node.action?.onPress)}`;
          interactive = true;
          break;
        case "Row":
          baseId = `Row:${node.title}:${
            node.onPress !== undefined ? actionKey(node.onPress) : menuKey(node.menu)
          }`;
          interactive = true;
          break;
        case "Pressable":
          baseId = `Pressable:${node.accessibilityLabel ?? textOf(node.children)}:${
            node.onPress !== undefined ? actionKey(node.onPress) : menuKey(node.menu)
          }`;
          interactive = true;
          break;
        case "View":
          baseId = `View:${children
            .slice(0, 4)
            .map((child) => child.baseId)
            .join(",")}`;
          break;
        case "Text":
          baseId = `Text:${node.children.slice(0, 80)}`;
          break;
        case "Icon":
          baseId = `Icon:${node.name}`;
          break;
        default:
          baseId = node.type;
          break;
      }
      const reactKey = nextOccurrence(siblingCounts, baseId);
      const controlId = interactive ? nextOccurrence(controlCounts, baseId) : reactKey;
      return { node, baseId, reactKey, controlId, children };
    });
  };
  return walk(nodes);
}

/** A tree's color: one of the phone's own by name, or the literal it is. */
function paint(value: PhoneColor): string {
  return isPhoneColorToken(value) ? color[value] : value;
}

/** A tree's style as React Native takes it, its colors painted. */
function nativeStyle(style: PhoneStyle | undefined): TextStyle | undefined {
  if (style === undefined) return undefined;
  const { backgroundColor, borderColor, color: ink, ...rest } = style;
  return {
    ...rest,
    ...(backgroundColor === undefined ? {} : { backgroundColor: paint(backgroundColor) }),
    ...(borderColor === undefined ? {} : { borderColor: paint(borderColor) }),
    ...(ink === undefined ? {} : { color: paint(ink) }),
  };
}

const styles = StyleSheet.create({
  badge: {
    backgroundColor: color.emberWash,
    borderRadius: radius.full,
    color: color.ember,
    fontVariant: ["tabular-nums"],
    overflow: "hidden",
    paddingHorizontal: space[6],
  },
  head: {
    alignItems: "center",
    flexDirection: "row",
    paddingBottom: space[4],
    paddingHorizontal: space[12],
    paddingTop: space[16],
  },
  // The glyph button is a full touch target; the head gives it its own padding instead.
  headWithAction: { paddingBottom: 0, paddingRight: 0, paddingTop: space[4] },
  headTitle: { flex: 1, minWidth: 0 },
  held: { opacity: 0.6 },
  mark: { alignItems: "center", width: space[20] },
  outcome: { paddingBottom: space[6], paddingHorizontal: space[12], paddingTop: space[4] },
  pressed: { ...material.quiet },
  row: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[8],
    paddingVertical: space[4],
  },
  title: { fontWeight: "600" },
  words: { flex: 1, minWidth: 0 },
});
