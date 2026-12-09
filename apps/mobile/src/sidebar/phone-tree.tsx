import { MenuView, type MenuComponentRef } from "@expo/ui/community/menu";
import { formatRelativeTime } from "@opensteer/client/host";
import {
  isPhoneColorToken,
  phoneTextRoleDefault,
  type PhoneColor,
  type PhoneDone,
  type PhoneMenuItem,
  type PhoneNeedsYou,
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
 * one it knows. Tabs, Needs you, Tasks, Done and a single task are the drawer's own blocks, which
 * it hands in through `SidebarBlocksContext`, so they are the same views in a tree as in the
 * standard order, and only they draw again when the drawer's tasks change.
 */

/** The standard sidebar, as a tree. */
export const standardSidebar: readonly PhoneNode[] = [
  { type: "Tabs" },
  { type: "NeedsYou" },
  { type: "Tasks" },
  { type: "Done" },
];

/** The drawer's own blocks; each is nothing while what it shows is not loaded. */
export interface SidebarBlocks {
  readonly tabs: ReactNode;
  readonly needsYou: ReactNode;
  /** The open tasks, leaving out `exclude`. */
  readonly tasks: (exclude: readonly string[] | undefined) => ReactNode;
  readonly done: ReactNode;
  /** The live row of one task, or null when the drawer does not hold it. */
  readonly task: (
    threadId: string,
    title: string | undefined,
    menu: readonly TaskMenuItem[] | undefined,
  ) => ReactNode;
}

export const SidebarBlocksContext = createContext<SidebarBlocks | null>(null);

/** Draws again only for a new tree. */
export const PhoneTreeView = memo(function PhoneTreeView(props: {
  readonly nodes: readonly PhoneNode[];
}): ReactNode {
  return <Nodes nodes={props.nodes} />;
});

function Nodes(props: { readonly nodes: readonly PhoneNode[] }): ReactNode {
  return props.nodes.map((node, index) => <Node key={index} node={node} />);
}

function Node(props: { readonly node: PhoneNode }): ReactNode {
  const { node } = props;
  switch (node.type) {
    case "View":
      return (
        <View style={nativeStyle(node.style)}>
          <Nodes nodes={node.children} />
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
      return <TreePressable node={node} />;
    case "Section":
      return <TreeSection node={node} />;
    case "Row":
      return <TreeRow node={node} />;
    case "Task":
      return <TreeTask node={node} />;
    default:
      return <Block node={node} />;
  }
}

function Block(props: {
  readonly node: PhoneTabs | PhoneNeedsYou | PhoneTasks | PhoneDone;
}): ReactNode {
  const blocks = use(SidebarBlocksContext)!;
  const { node } = props;
  switch (node.type) {
    case "Tabs":
      return blocks.tabs;
    case "NeedsYou":
      return blocks.needsYou;
    case "Tasks":
      return blocks.tasks(node.exclude);
    case "Done":
      return blocks.done;
  }
}

function TreePressable(props: { readonly node: PhonePressable }): ReactNode {
  const { node } = props;
  const { busy, dismiss, line, menu: items, performs, run } = useTreeAction(node.menu);
  const menu = useRef<MenuComponentRef>(null);
  const press = performs(node.onPress) ? node.onPress : undefined;
  const title = node.accessibilityLabel ?? textOf(node.children);
  const pick = (item: PhoneMenuItem) => run(item.onPress, item.title);
  // Held in a menu, the control's place among its siblings is the menu's box's to take.
  const { inner, outer } = splitStyle(node.style, items !== undefined);
  return (
    <>
      <WithMenu items={items} menu={menu} onItem={pick} style={outer}>
        {(width) => (
          <Pressable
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
            <Nodes nodes={node.children} />
          </Pressable>
        )}
      </WithMenu>
      <Outcome dismiss={dismiss} line={line} />
    </>
  );
}

/** The sidebar's own section head, with its one action as a small glyph button. */
function TreeSection(props: { readonly node: PhoneSection }): ReactNode {
  const { node } = props;
  const { busy, dismiss, line, performs, run } = useTreeAction();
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
      <Nodes nodes={node.children} />
    </View>
  );
}

const statusTone = {
  working: "ember",
  "needs-you": "amber",
  ready: "green",
  failed: "red",
  done: "muted",
} as const;

/** The sidebar's own list row. */
function TreeRow(props: { readonly node: PhoneRow }): ReactNode {
  const { node } = props;
  const { busy, dismiss, line, menu: items, performs, run } = useTreeAction(node.menu);
  const menu = useRef<MenuComponentRef>(null);
  const press = performs(node.onPress) ? node.onPress : undefined;
  const time = node.time === undefined ? null : formatRelativeTime(node.time, new Date());
  const label = [node.title, node.status?.replace("-", " "), node.subtitle, node.badge, time]
    .filter(Boolean)
    .join(", ");
  const pick = (item: PhoneMenuItem) => run(item.onPress, item.title);
  return (
    <>
      <WithMenu items={items} menu={menu} onItem={pick}>
        {(width) => (
          <Pressable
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
function TreeTask(props: { readonly node: PhoneTask }): ReactNode {
  const { node } = props;
  const blocks = use(SidebarBlocksContext)!;
  const { busy, dismiss, line, menu: items, run } = useTreeAction(node.menu);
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
  const live = blocks.task(node.thread, node.title, menu);
  if (live === null)
    return (
      <TreeRow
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

/** The words a control holds, for a page it opens to be titled by. */
function textOf(nodes: readonly PhoneNode[]): string {
  return nodes
    .map((node) =>
      node.type === "Text"
        ? node.children
        : "children" in node && typeof node.children !== "string"
          ? textOf(node.children)
          : "",
    )
    .filter(Boolean)
    .join(" ");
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
