import { IsoDateTimeSchema, ThreadIdSchema, type ThreadId } from "@opensteer/core";
import { z } from "zod";
import { PhoneSurfaceSchema, PluginPagePathSchema } from "./phone-layout.js";

/**
 * A phone surface's tree: what a layout's surface tool (`PhoneSurfaceSchema`) returns as its value,
 * `{ "tree": <node | node[]> }`, and the phone draws with its own native components. No code
 * reaches the phone; the freedom is the element kit below.
 *
 * A node is a string (text) or an element, a flat object `{ "type": "View", ...props,
 * "children"?: … }`. Children are a node or a list of nodes, lists nested in lists are flattened,
 * and `null`, `undefined`, `true`, `false` and `""` are skipped, while numbers become text: so
 * `cond && x` and `.map()` pass straight through, and a one-line JSX runtime
 * (`(type, props) => typeof type === "function" ? type(props) : { type, ...props }`) writes valid
 * trees. Under `Text` children are text only. Anywhere else a run of text reads as one `Text` of
 * the default role, because only `Text` draws words on a phone.
 *
 * Trees are untrusted data, read once by `readPhoneTree`, which the phone draws from and the Home
 * checks at publish. It is tolerant as a browser is with markup: what does not fit is left out and
 * the rest is drawn, and each thing left out adds one line to `dropped`, written for the agent
 * that wrote the tree, saying where and why. An element keeps going without a prop that does not
 * fit; one missing what it requires (`Row` without `title`, `Task` without `thread`) is left out
 * whole. A prop that is `null`, `undefined` or blank text counts as absent, silently, so a
 * required one is missing and an optional one is simply not there. A tree larger than `phoneTreeMaxBytes`, or nested past any sane depth, is not read at
 * all: one line says so. So the read is bounded whatever the value holds, and within a tree it
 * agrees to read only the element, depth and text bounds leave things out.
 */

export const phoneElementTypes = [
  "View",
  "Text",
  "Pressable",
  "Icon",
  "Section",
  "Row",
  "Tabs",
  "Tasks",
  "Done",
  "Task",
] as const;
export type PhoneElementType = (typeof phoneElementTypes)[number];

/** Colors by the phone's own names, which it maps to its palette; literals are also allowed. */
export const phoneColorTokens = [
  "text",
  "textSoft",
  "muted",
  "ember",
  "emberWash",
  "green",
  "greenWash",
  "amber",
  "amberWash",
  "red",
  "redWash",
  "blue",
  "blueWash",
  "background",
  "surface",
  "surfaceElevated",
  "surfaceRaised",
  "line",
  "lineStrong",
] as const;
export type PhoneColorToken = (typeof phoneColorTokens)[number];
/** A token from `phoneColorTokens`, or a literal `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()` or `rgba()`. */
export type PhoneColor = PhoneColorToken | (string & {});
export function isPhoneColorToken(value: string): value is PhoneColorToken {
  return (phoneColorTokens as readonly string[]).includes(value);
}

/** The phone's own type roles (`theme.ts` `type`). */
export const phoneTextRoles = [
  "displaySmall",
  "title",
  "body",
  "bodyMedium",
  "secondary",
  "secondaryMedium",
  "caption",
] as const;
export type PhoneTextRole = (typeof phoneTextRoles)[number];
/** A `Text` without a role: the role the sidebar's own rows use. */
export const phoneTextRoleDefault: PhoneTextRole = "secondary";

/** Glyphs the phone draws on both platforms: its own SF Symbol names, so its mapping is the identity. */
export const phoneIconNames = [
  "plus",
  "ellipsis",
  "checkmark",
  "checkmark.circle",
  "checkmark.circle.fill",
  "xmark",
  "chevron.left",
  "chevron.right",
  "chevron.up",
  "chevron.down",
  "arrow.up",
  "arrow.down",
  "arrow.left",
  "arrow.right",
  "arrow.clockwise",
  "arrowshape.turn.up.left",
  "person",
  "person.2",
  "person.3",
  "person.crop.circle",
  "person.badge.plus",
  "folder",
  "doc",
  "doc.text",
  "archivebox",
  "calendar",
  "clock",
  "bell",
  "bolt",
  "sparkles",
  "lightbulb",
  "pause",
  "play",
  "repeat",
  "trash",
  "pencil",
  "square.and.pencil",
  "square.and.arrow.up",
  "square.on.square",
  "gearshape",
  "link",
  "paperclip",
  "magnifyingglass",
  "line.3.horizontal.decrease",
  "list.bullet",
  "checklist",
  "tablecells",
  "bubble.left",
  "bubble.left.and.bubble.right",
  "at",
  "house",
  "globe",
  "lock",
  "eye",
  "pin",
  "exclamationmark.circle",
  "exclamationmark.triangle.fill",
  "questionmark.circle",
  "hand.raised",
  "circle",
] as const;
export type PhoneIconName = (typeof phoneIconNames)[number];

export const phoneRowStatuses = ["working", "asking", "ready", "failed", "done"] as const;
export type PhoneRowStatus = (typeof phoneRowStatuses)[number];

/** The most a tree may hold, about its JSON size in characters; a larger one is not read. */
export const phoneTreeMaxBytes = 128 * 1_024;
export const phoneTreeElementsMax = 500;
/** How deep a node may sit: each element and each list around it is a level. */
export const phoneTreeDepthMax = 24;
/** The longest run of text, form value or link. */
export const phoneTreeTextMax = 2_000;
export const phoneTreeMenuItemsMax = 12;
export const phoneTreeFormFieldsMax = 6;
export const phoneTreeExcludeMax = 200;
/** The most `dropped` lines kept; one more line says how many were not. */
export const phoneTreeDroppedMax = 30;
/** The largest number a length takes, in points. */
export const phoneStyleLengthMax = 1_000;

type Json = z.infer<ReturnType<typeof z.json>>;

/** What a node does when pressed: exactly one of these. */
export type PhoneAction =
  /** Opens a task on this Home. */
  | { readonly task: ThreadId }
  /** Opens one of this interface's own screens at a path. */
  | { readonly screen: string }
  /** Opens the tree's own plugin's page at a path. */
  | { readonly page: { readonly path: string } }
  /** Opens an https link in the phone's browser. */
  | { readonly url: string }
  /**
   * Calls a tool of the tree's own plugin as the person, with `input`; with `form`, the phone
   * first asks for the fields and merges the answers into `input` by name.
   */
  | {
      readonly tool: string;
      readonly input?: { readonly [key: string]: Json };
      readonly form?: PhoneForm;
    };

export interface PhoneForm {
  readonly title: string;
  readonly submit?: string;
  readonly fields: readonly PhoneFormField[];
}
export interface PhoneFormField {
  readonly name: string;
  readonly label: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly multiline?: boolean;
}

/** One item of a control's native menu. */
export interface PhoneMenuItem {
  readonly title: string;
  readonly icon?: PhoneIconName;
  readonly destructive?: boolean;
  readonly onPress: PhoneAction;
}

export interface PhoneView {
  readonly type: "View";
  readonly style?: PhoneViewStyle;
  readonly children: readonly PhoneNode[];
}
export interface PhoneText {
  readonly type: "Text";
  readonly style?: PhoneStyle;
  /** `phoneTextRoleDefault` when absent; `style` overrides it. */
  readonly role?: PhoneTextRole;
  readonly numberOfLines?: number;
  readonly children: string;
}
export interface PhonePressable {
  readonly type: "Pressable";
  readonly style?: PhoneViewStyle;
  readonly onPress?: PhoneAction;
  readonly menu?: readonly PhoneMenuItem[];
  readonly accessibilityLabel?: string;
  readonly children: readonly PhoneNode[];
}
export interface PhoneIcon {
  readonly type: "Icon";
  readonly name: PhoneIconName;
  readonly size?: number;
  readonly color?: PhoneColor;
}
/** The sidebar's own section head, with what follows it. */
export interface PhoneSection {
  readonly type: "Section";
  readonly title: string;
  readonly action?: {
    readonly icon: PhoneIconName;
    readonly label: string;
    readonly onPress: PhoneAction;
  };
  readonly children: readonly PhoneNode[];
}
/** The sidebar's own list row. */
export interface PhoneRow {
  readonly type: "Row";
  readonly title: string;
  readonly subtitle?: string;
  readonly status?: PhoneRowStatus;
  /** A short mark at the row's end, such as a count. */
  readonly badge?: string;
  /** An ISO date-time, shown as an age such as "4m". */
  readonly time?: string;
  readonly icon?: PhoneIconName;
  readonly onPress?: PhoneAction;
  readonly menu?: readonly PhoneMenuItem[];
}
/** The phone's own Tabs row and Done line. */
export interface PhoneTabs {
  readonly type: "Tabs";
}
export interface PhoneDone {
  readonly type: "Done";
}
/** The phone's own open-task list, without the tasks in `exclude`. */
export interface PhoneTasks {
  readonly type: "Tasks";
  readonly exclude?: readonly ThreadId[];
}
/** The phone's own live row for one task. */
export interface PhoneTask {
  readonly type: "Task";
  readonly thread: ThreadId;
  readonly title?: string;
  readonly menu?: readonly PhoneMenuItem[];
}

export type PhoneNode =
  | PhoneView
  | PhoneText
  | PhonePressable
  | PhoneIcon
  | PhoneSection
  | PhoneRow
  | PhoneTabs
  | PhoneTasks
  | PhoneDone
  | PhoneTask;

/** A surface's tree as the reader leaves it, and what it left out. */
export interface PhoneTree {
  readonly tree: readonly PhoneNode[];
  readonly dropped: readonly string[];
}

/** A check on one value, and how a `dropped` line names what it wanted. */
interface Leaf<T> {
  readonly schema: z.ZodType<T>;
  readonly expects: string;
}
function leaf<T>(schema: z.ZodType<T>, expects: string): Leaf<T> {
  return { schema, expects };
}
/** `value` as `expected` reads it, or undefined after a line saying what `name` should be. */
function check<T>(expected: Leaf<T>, value: unknown, name: string, drop: Drop): T | undefined {
  const parsed = expected.schema.safeParse(value);
  if (parsed.success) return parsed.data;
  drop(`${name} ${describe(value)} is not ${expected.expects}`);
  return undefined;
}
const text = (max: number) =>
  leaf(z.string().trim().min(1).max(max), `a string of 1–${max} characters`);
const oneOf = <const T extends readonly [string, ...string[]]>(values: T) =>
  leaf(z.enum(values), `one of ${values.join(", ")}`);
/** `needs-you` is what layouts already in use call `asking`. */
const rowStatus: Leaf<PhoneRowStatus> = leaf(
  z.preprocess((value) => (value === "needs-you" ? "asking" : value), z.enum(phoneRowStatuses)),
  `one of ${phoneRowStatuses.join(", ")}`,
);
const number = (min: number, max: number) =>
  leaf(z.number().min(min).max(max), `a number from ${min} to ${max}`);
const whole = (min: number, max: number) =>
  leaf(z.number().int().min(min).max(max), `a whole number from ${min} to ${max}`);
const percent = z
  .string()
  .regex(/^(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?)%$/u)
  .transform((value) => value as `${number}%`);
const length = (min: number) =>
  leaf(
    z.union([z.number().min(min).max(phoneStyleLengthMax), percent]),
    `a number from ${min} to ${phoneStyleLengthMax} or a percentage such as "50%"`,
  );
// rgb() and rgba() as React Native reads them: channels 0–255, an alpha from 0 to 1.
const space = "[ \\t]*";
const channels = Array(3).fill("(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)").join(`${space},${space}`);
const alpha = "(?:0?\\.\\d+|[01](?:\\.0+)?)";
const colorLeaf = leaf<PhoneColor>(
  z.union([
    z.enum(phoneColorTokens),
    z.string().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu),
    z
      .string()
      .regex(
        new RegExp(
          `^(?:rgb\\(${space}${channels}${space}\\)|rgba\\(${space}${channels}${space},${space}${alpha}${space}\\))$`,
          "u",
        ),
      ),
  ]),
  `a color: ${phoneColorTokens.join(", ")}, or #rrggbb, #rgb, #rrggbbaa, rgb() or rgba()`,
);
const iconLeaf = leaf(
  z.enum(phoneIconNames),
  "an icon the phone draws, such as plus, ellipsis, checkmark, folder or doc",
);
const threadLeaf = leaf(ThreadIdSchema, "a thread id (thr_ and a UUID)");
const booleanLeaf = leaf(z.boolean(), "true or false");

const actionKinds = ["task", "screen", "page", "url", "tool"] as const;
const actionShapes = "{ task }, { screen }, { page: { path } }, { url } or { tool, input?, form? }";
const pathLeaf = leaf(PluginPagePathSchema, 'a path starting with /, such as "/item?id=1"');
const urlLeaf = leaf(z.url({ protocol: /^https$/u }).max(phoneTreeTextMax), "an https link");
const toolLeaf = leaf(PhoneSurfaceSchema.shape.tool, "a tool name of this plugin");
const leafActions = { task: threadLeaf, screen: pathLeaf, url: urlLeaf } as const;
const layoutStyle = {
  flexDirection: oneOf(["row", "column", "row-reverse", "column-reverse"]),
  alignItems: oneOf(["flex-start", "flex-end", "center", "stretch", "baseline"]),
  alignSelf: oneOf(["auto", "flex-start", "flex-end", "center", "stretch", "baseline"]),
  justifyContent: oneOf([
    "flex-start",
    "flex-end",
    "center",
    "space-between",
    "space-around",
    "space-evenly",
  ]),
  flex: number(0, 100),
  flexGrow: number(0, 100),
  flexShrink: number(0, 100),
  flexWrap: oneOf(["wrap", "nowrap", "wrap-reverse"]),
  gap: number(0, phoneStyleLengthMax),
  rowGap: number(0, phoneStyleLengthMax),
  columnGap: number(0, phoneStyleLengthMax),
  padding: length(0),
  paddingHorizontal: length(0),
  paddingVertical: length(0),
  paddingTop: length(0),
  paddingRight: length(0),
  paddingBottom: length(0),
  paddingLeft: length(0),
  margin: length(-phoneStyleLengthMax),
  marginHorizontal: length(-phoneStyleLengthMax),
  marginVertical: length(-phoneStyleLengthMax),
  marginTop: length(-phoneStyleLengthMax),
  marginRight: length(-phoneStyleLengthMax),
  marginBottom: length(-phoneStyleLengthMax),
  marginLeft: length(-phoneStyleLengthMax),
  width: length(0),
  height: length(0),
  minWidth: length(0),
  minHeight: length(0),
  maxWidth: length(0),
  maxHeight: length(0),
  overflow: oneOf(["visible", "hidden"]),
  backgroundColor: colorLeaf,
  borderRadius: number(0, phoneStyleLengthMax),
  borderWidth: number(0, 16),
  borderColor: colorLeaf,
  opacity: number(0, 1),
};
const textStyle = {
  color: colorLeaf,
  fontSize: number(6, 96),
  fontWeight: oneOf([
    "normal",
    "bold",
    "100",
    "200",
    "300",
    "400",
    "500",
    "600",
    "700",
    "800",
    "900",
  ]),
  fontStyle: oneOf(["normal", "italic"]),
  textAlign: oneOf(["auto", "left", "right", "center", "justify"]),
  lineHeight: number(6, 160),
  letterSpacing: number(-10, 20),
};
type Checked<Leaves> = {
  readonly [K in keyof Leaves]?: Leaves[K] extends Leaf<infer T> ? T : never;
};

/** A `Text`'s style: a bounded subset of React Native style, every value already checked. */
export type PhoneStyle = Checked<typeof layoutStyle & typeof textStyle>;
/** A `View`'s or `Pressable`'s style: `PhoneStyle` without the keys only text takes. */
export type PhoneViewStyle = Checked<typeof layoutStyle>;
/** The style keys every styled element takes, and those only `Text` takes. */
export const phoneStyleKeys = Object.keys(layoutStyle) as readonly (keyof typeof layoutStyle)[];
export const phoneTextStyleKeys = Object.keys(textStyle) as readonly (keyof typeof textStyle)[];

/** The longest a `dropped` line is: the Home prints them, and a tree chooses its own keys. */
const lineMax = 400;

/** How deep a tool's value may nest at all, lists and objects alike, for it to be read. */
const valueDepthMax = 64;

/**
 * A tree from a surface tool's value, and what it left out; null when the value has no `tree`.
 * For a JSON value (what `JSON.parse` returns, and `undefined` where a JS caller left a key unset),
 * which is what a tool's value is, it never throws, and its work is bounded by the size of the
 * tree it agrees to read.
 */
export function readPhoneTree(value: unknown): PhoneTree | null {
  const tree = isPlainObject(value) ? own(value, "tree") : undefined;
  if (tree === undefined) return null;
  const over = oversize(tree);
  if (over !== undefined) return { tree: [], dropped: [`tree: nothing was read: it is ${over}`] };
  const reader = new TreeReader();
  return { tree: reader.nodes(tree, "tree", 0), dropped: reader.lines() };
}

/**
 * Why `value` is too large to read, if it is: about its JSON size, counting every key, list slot
 * and value (anything JSON cannot carry as a null), past `phoneTreeMaxBytes`, or nesting past
 * `valueDepthMax`. It stops at the first of these, so it is bounded however large the value is,
 * and every read after it is bounded by the size it allowed.
 */
function oversize(value: unknown): string | undefined {
  let size = 0;
  let deep = false;
  const fits = (item: unknown, depth: number): boolean => {
    size += typeof item === "string" ? item.length + 2 : 4;
    if (size > phoneTreeMaxBytes) return false;
    if (!Array.isArray(item) && !isPlainObject(item)) return true;
    if (depth === valueDepthMax) return !(deep = true);
    if (Array.isArray(item)) {
      // Each slot by index, holes too, so a sparse list counts for its length.
      for (let index = 0; index < item.length; index += 1)
        if (!fits(item[index], depth + 1)) return false;
      return true;
    }
    return Object.keys(item).every((key) => {
      size += key.length + 3;
      return fits(item[key], depth + 1);
    });
  };
  if (fits(value, 0)) return undefined;
  return deep
    ? `nested deeper than ${valueDepthMax} levels`
    : `over ${phoneTreeMaxBytes / 1_024} KiB`;
}

/** Adds a `dropped` line about one place in the tree, such as `tree[2].children[0] (Row)`. */
type Drop = (message: string) => void;

/** One prop: how it reads, and, when it is required, what it should be. */
interface Prop {
  readonly read: (value: unknown, name: string, drop: Drop, reader: TreeReader) => unknown;
  readonly required?: string;
}

function fromLeaf<T>(expected: Leaf<T>, required = false): Prop {
  return {
    read: (value, name, drop) => check(expected, value, name, drop),
    ...(required ? { required: expected.expects } : {}),
  };
}

const styleProp = (forText: boolean): Prop => ({
  read: (value, name, drop) => readStyle(value, name, drop, forText),
});
const actionProp = (required: boolean): Prop => ({
  read: (value, name, drop, reader) => readAction(value, name, drop, reader),
  ...(required ? { required: `an action, one of ${actionShapes}` } : {}),
});
const menuProp: Prop = { read: (value, name, drop, reader) => reader.menu(value, name, drop) };

const menuItemProps: Readonly<Record<string, Prop>> = {
  title: fromLeaf(text(60), true),
  icon: fromLeaf(iconLeaf),
  destructive: fromLeaf(booleanLeaf),
  onPress: actionProp(true),
};
const formProps: Readonly<Record<string, Prop>> = {
  title: fromLeaf(text(80), true),
  submit: fromLeaf(text(40)),
  fields: {
    read: (value, name, drop, reader) => reader.formFields(value, name, drop),
    required: `a list of 1–${phoneTreeFormFieldsMax} fields`,
  },
};
const formFieldProps: Readonly<Record<string, Prop>> = {
  // The phone merges each answer into the tool's input under this name.
  name: fromLeaf(
    leaf(
      z
        .string()
        .regex(/^[A-Za-z_][\w-]{0,63}$/u)
        .refine((name) => !["__proto__", "constructor", "prototype"].includes(name)),
      "a name of up to 64 letters, digits, _ and -, from a letter or _ (not __proto__, constructor or prototype)",
    ),
    true,
  ),
  label: fromLeaf(text(80), true),
  value: fromLeaf(
    leaf(z.string().max(phoneTreeTextMax), `a string of at most ${phoneTreeTextMax} characters`),
  ),
  placeholder: fromLeaf(text(200)),
  multiline: fromLeaf(booleanLeaf),
};
const sectionActionProps: Readonly<Record<string, Prop>> = {
  icon: fromLeaf(iconLeaf, true),
  label: fromLeaf(text(40), true),
  onPress: actionProp(true),
};

/** Each element's props, and what its children are: other nodes, text, or none. */
const elements: Readonly<
  Record<
    PhoneElementType,
    { readonly props: Readonly<Record<string, Prop>>; readonly children?: "nodes" | "text" }
  >
> = {
  View: { props: { style: styleProp(false) }, children: "nodes" },
  Text: {
    props: {
      style: styleProp(true),
      role: fromLeaf(oneOf(phoneTextRoles)),
      numberOfLines: fromLeaf(whole(1, 20)),
    },
    children: "text",
  },
  Pressable: {
    props: {
      style: styleProp(false),
      onPress: actionProp(false),
      menu: menuProp,
      accessibilityLabel: fromLeaf(text(200)),
    },
    children: "nodes",
  },
  Icon: {
    props: {
      name: fromLeaf(iconLeaf, true),
      size: fromLeaf(number(8, 64)),
      color: fromLeaf(colorLeaf),
    },
  },
  Section: {
    props: {
      title: fromLeaf(text(60), true),
      action: {
        read: (value, name, drop, reader) =>
          reader.object(value, sectionActionProps, { name, drop, owner: name }),
      },
    },
    children: "nodes",
  },
  Row: {
    props: {
      title: fromLeaf(text(200), true),
      subtitle: fromLeaf(text(300)),
      status: fromLeaf(rowStatus),
      badge: fromLeaf(text(12)),
      time: fromLeaf(leaf(IsoDateTimeSchema, "an ISO date-time such as 2026-12-09T10:00:00Z")),
      icon: fromLeaf(iconLeaf),
      onPress: actionProp(false),
      menu: menuProp,
    },
  },
  Tabs: { props: {} },
  Tasks: { props: { exclude: { read: (value, name, drop) => readExclude(value, name, drop) } } },
  Done: { props: {} },
  Task: {
    props: { thread: fromLeaf(threadLeaf, true), title: fromLeaf(text(200)), menu: menuProp },
  },
};

/** One read of one tree: its lines, and how many elements it has read. */
class TreeReader {
  readonly #dropped: string[] = [];
  #more = 0;
  #elements = 0;
  /** Set once the tree has all the elements it may: nothing after that is read. */
  #full = false;

  lines(): string[] {
    return this.#more === 0
      ? this.#dropped
      : [
          ...this.#dropped,
          `${this.#more} more left out (only the first ${phoneTreeDroppedMax} are listed)`,
        ];
  }

  drop(where: string, message: string): void {
    const line = `${where}: ${message}`;
    if (this.#dropped.length === phoneTreeDroppedMax) this.#more += 1;
    else this.#dropped.push(line.length > lineMax ? `${line.slice(0, lineMax - 1)}…` : line);
  }

  /** Counts one more element at `where`, or ends the read there when there are enough. */
  #count(where: string): boolean {
    if (this.#full) return false;
    if (++this.#elements <= phoneTreeElementsMax) return true;
    this.#full = true;
    this.drop(
      where,
      `left out with everything after it: a tree has at most ${phoneTreeElementsMax} elements`,
    );
    return false;
  }

  /** Children (or the root) as nodes, each run of text one `Text`. */
  nodes(value: unknown, path: string, depth: number): PhoneNode[] {
    const nodes: PhoneNode[] = [];
    let run: ReturnType<TreeReader["run"]> | undefined;
    const endRun = () => {
      const text = run?.text();
      if (text && this.#count(run!.at)) nodes.push({ type: "Text", children: text });
      run = undefined;
    };
    this.#flatten(value, path, depth, (item, at, level) => {
      if (typeof item === "string") return void (run ??= this.run(at)).add(item, at);
      endRun();
      const node = this.#element(item, at, level);
      if (node) nodes.push(node);
    });
    endRun();
    return nodes;
  }

  /** `Text` children: its text, without the elements. */
  #text(value: unknown, path: string, depth: number): string {
    const run = this.run(path);
    this.#flatten(value, path, depth, (item, at) => {
      if (typeof item === "string") run.add(item, at);
      else this.drop(at, `Text holds only text, so this ${describeNode(item)} is left out`);
    });
    return run.text();
  }

  /** A run of text read as one string of at most `phoneTreeTextMax`, the rest left out once. */
  run(at: string) {
    const parts: string[] = [];
    let length = 0;
    return {
      at,
      add: (part: string, where: string) => {
        if (length > phoneTreeTextMax) return;
        length += part.length;
        if (length <= phoneTreeTextMax) parts.push(part);
        else
          this.drop(
            where,
            `left out with the rest of its text: a run of text is at most ${phoneTreeTextMax} characters`,
          );
      },
      text: () => parts.join(""),
    };
  }

  /**
   * Visits each node in `value` in order, through nested lists, skipping empty ones: text (numbers
   * as text) and anything else, for the caller to read as an element.
   */
  #flatten(
    value: unknown,
    path: string,
    depth: number,
    visit: (item: unknown, path: string, depth: number) => void,
  ): void {
    if (this.#full || value === null || value === undefined || typeof value === "boolean") return;
    if (value === "") return;
    if (depth >= phoneTreeDepthMax)
      this.drop(path, `left out: nested deeper than ${phoneTreeDepthMax} levels`);
    else if (Array.isArray(value))
      for (let index = 0; index < value.length && !this.#full; index += 1)
        this.#flatten(value[index], `${path}[${index}]`, depth + 1, visit);
    else if (typeof value !== "number") visit(value, path, depth);
    else if (Number.isFinite(value)) visit(String(value), path, depth);
    else this.drop(path, `${value} is not a number JSON can carry`);
  }

  #element(value: unknown, path: string, depth: number): PhoneNode | undefined {
    if (this.#full) return undefined;
    if (!isPlainObject(value)) {
      this.drop(
        path,
        `a node is text or an element such as { "type": "View" }, not ${describe(value)}`,
      );
      return undefined;
    }
    if (!this.#count(path)) return undefined;
    const type = own(value, "type");
    // A strip the phone no longer has, which layouts already in use still name: nothing is there.
    if (type === "NeedsYou") return undefined;
    if (typeof type !== "string" || !Object.hasOwn(elements, type)) {
      this.drop(
        path,
        typeof type === "string"
          ? `"${clip(type)}" is not an element; elements are ${phoneElementTypes.join(", ")}`
          : `an element needs a type, one of ${phoneElementTypes.join(", ")}`,
      );
      return undefined;
    }
    const spec = elements[type as PhoneElementType];
    const where = `${path} (${type})`;
    const props = this.object(value, spec.props, {
      name: "",
      drop: (message) => this.drop(where, message),
      owner: type,
      also: spec.children ? ["type", "children"] : ["type"],
    });
    if (props === undefined) return undefined;
    const children = own(value, "children");
    const at = `${path}.children`;
    if (spec.children === "text")
      return { ...props, type, children: this.#text(children, at, depth + 1) } as PhoneNode;
    if (spec.children === "nodes")
      return { ...props, type, children: this.nodes(children, at, depth + 1) } as PhoneNode;
    return { ...props, type } as PhoneNode;
  }

  /**
   * An element's props, or a nested object's fields, each read by its `Prop`: what does not fit
   * is left out with a line, and a required one missing or not fitting leaves out the whole
   * object, with one line saying so. `absent` values count as not there.
   */
  object(
    value: unknown,
    props: Readonly<Record<string, Prop>>,
    at: {
      /** The object's own name in its element (`menu[2]`), empty for an element. */
      readonly name: string;
      readonly drop: Drop;
      /** What `has no prop` lines call it: the element's type, or the name. */
      readonly owner: string;
      /** Keys the caller reads itself. */
      readonly also?: readonly string[];
    },
  ): Record<string, unknown> | undefined {
    const leftOut = (message: string) =>
      void at.drop(at.name === "" ? `left out: ${message}` : `${at.name} left out: ${message}`);
    if (!isPlainObject(value)) return leftOut(`${describe(value)} is not an object`);
    const also = at.also ?? [];
    const takes = [...Object.keys(props), ...also.filter((key) => key !== "type")];
    // Required props first, so an object that is left out says so once and nothing more.
    const required = Object.keys(props).filter((name) => props[name]!.required);
    const rest = Object.keys(value).filter(
      (name) => !own(props, name)?.required && !also.includes(name),
    );
    const fields: Record<string, unknown> = {};
    for (const name of [...required, ...rest]) {
      const raw = own(value, name);
      const prop = own(props, name);
      if (absent(raw)) {
        if (prop?.required) return leftOut(`${at.owner} needs ${name} (${prop.required})`);
      } else if (!prop)
        at.drop(`${at.owner} has no prop "${clip(name)}" (it takes ${takes.join(", ") || "none"})`);
      else {
        let failed: string | undefined;
        const drop: Drop = prop.required ? (message) => void (failed ??= message) : at.drop;
        const read = prop.read(raw, at.name === "" ? name : `${at.name}.${name}`, drop, this);
        if (failed !== undefined) return leftOut(failed);
        if (read !== undefined) fields[name] = read;
      }
    }
    return fields;
  }

  menu(value: unknown, name: string, drop: Drop): PhoneMenuItem[] | undefined {
    if (!Array.isArray(value) || value.length === 0) {
      drop(`${name} ${describe(value)} is not a list of 1–${phoneTreeMenuItemsMax} items`);
      return undefined;
    }
    if (value.length > phoneTreeMenuItemsMax)
      drop(
        `${name} has ${value.length} items; a menu holds ${phoneTreeMenuItemsMax}, so the rest are left out`,
      );
    const items: PhoneMenuItem[] = [];
    for (const [index, item] of value.slice(0, phoneTreeMenuItemsMax).entries()) {
      const at = `${name}[${index}]`;
      const read = this.object(item, menuItemProps, { name: at, drop, owner: at });
      if (read) items.push(read as unknown as PhoneMenuItem);
    }
    return items.length > 0 ? items : undefined;
  }

  /** A form's fields, all or none: a form without one of them would call its tool without it. */
  formFields(value: unknown, name: string, drop: Drop): PhoneFormField[] | undefined {
    if (!Array.isArray(value) || value.length === 0 || value.length > phoneTreeFormFieldsMax) {
      drop(`${name} ${describe(value)} is not a list of 1–${phoneTreeFormFieldsMax} fields`);
      return undefined;
    }
    const fields: PhoneFormField[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const at = `${name}[${index}]`;
      const field = this.object(value[index], formFieldProps, { name: at, drop, owner: at });
      if (!field) return undefined;
      if (fields.some((other) => other.name === field["name"])) {
        drop(`${at}.name "${String(field["name"])}" is taken; each field has its own name`);
        return undefined;
      }
      fields.push(field as unknown as PhoneFormField);
    }
    return fields;
  }
}

function readStyle(
  value: unknown,
  name: string,
  drop: Drop,
  forText: boolean,
): PhoneStyle | undefined {
  if (!isPlainObject(value)) {
    drop(`${name} ${describe(value)} is not an object of style values`);
    return undefined;
  }
  const style: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (absent(raw)) continue;
    const textOnly = Object.hasOwn(textStyle, key);
    const expected: Leaf<unknown> | undefined = Object.hasOwn(layoutStyle, key)
      ? layoutStyle[key as keyof typeof layoutStyle]
      : textOnly
        ? textStyle[key as keyof typeof textStyle]
        : undefined;
    if (!expected) drop(`${name}.${clip(key)} is not a style the phone takes`);
    else if (textOnly && !forText) drop(`${name}.${key} applies to Text only`);
    else {
      const read = check(expected, raw, `${name}.${key}`, drop);
      if (read !== undefined) style[key] = read;
    }
  }
  return Object.keys(style).length > 0 ? (style as PhoneStyle) : undefined;
}

function readExclude(value: unknown, name: string, drop: Drop): ThreadId[] | undefined {
  if (!Array.isArray(value)) {
    drop(`${name} ${describe(value)} is not a list of thread ids`);
    return undefined;
  }
  if (value.length > phoneTreeExcludeMax)
    drop(
      `${name} has ${value.length} ids; it holds ${phoneTreeExcludeMax}, so the rest are left out`,
    );
  const ids: ThreadId[] = [];
  for (let index = 0; index < Math.min(value.length, phoneTreeExcludeMax); index += 1) {
    const id = check(threadLeaf, value[index], `${name}[${index}]`, drop);
    if (id !== undefined) ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

/** An action, exactly one of the five, or none, with a line saying why. */
function readAction(
  value: unknown,
  name: string,
  drop: Drop,
  reader: TreeReader,
): PhoneAction | undefined {
  const fail = (message: string) => void drop(`${name} ${message}`);
  if (!isPlainObject(value))
    return fail(`${describe(value)} is not an action, one of ${actionShapes}`);
  const action = present(value);
  const keys = Object.keys(action);
  const kinds = actionKinds.filter((kind) => keys.includes(kind));
  if (kinds.length !== 1)
    return fail(
      kinds.length === 0
        ? `is not an action, one of ${actionShapes}`
        : `has ${kinds.join(" and ")}; an action is exactly one of ${actionShapes}`,
    );
  const kind = kinds[0]!;
  const extra = keys.find(
    (key) => key !== kind && (kind !== "tool" || (key !== "input" && key !== "form")),
  );
  if (extra !== undefined)
    return fail(`has "${clip(extra)}", which a ${kind} action does not take`);
  if (kind === "task" || kind === "screen" || kind === "url") {
    const read = check<string>(leafActions[kind], own(action, kind), `${name}.${kind}`, drop);
    return read === undefined ? undefined : ({ [kind]: read } as PhoneAction);
  }
  if (kind === "page") {
    const page = own(action, "page");
    const fields = isPlainObject(page) ? present(page) : undefined;
    if (!fields || Object.keys(fields).some((key) => key !== "path"))
      return void drop(`${name}.page ${describe(page)} is not { path }`);
    const path = check(pathLeaf, own(fields, "path"), `${name}.page.path`, drop);
    return path === undefined ? undefined : { page: { path } };
  }
  const tool = check(toolLeaf, own(action, "tool"), `${name}.tool`, drop);
  if (tool === undefined) return undefined;
  const raw = own(action, "input");
  const input = raw === undefined ? undefined : cloneJson(raw);
  if (input !== undefined && !isPlainObject(input))
    return void drop(`${name}.input ${describe(raw)} is not an object of JSON values`);
  // A form that does not read leaves out its action: the line already says why.
  const formValue = own(action, "form");
  const at = `${name}.form`;
  const form =
    formValue === undefined
      ? undefined
      : reader.object(formValue, formProps, { name: at, drop, owner: at });
  if (formValue !== undefined && form === undefined) return undefined;
  return {
    tool,
    ...(input === undefined ? {} : { input: input as { readonly [key: string]: Json } }),
    ...(form === undefined ? {} : { form: form as unknown as PhoneForm }),
  };
}

/** A copy of `value` holding only its keys that are not `absent`. */
function present(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => !absent(item)));
}

/**
 * A fresh copy of `value` if it is JSON: plain objects and lists of strings, finite numbers,
 * booleans and null; otherwise not a record (`notJson`). An object's `undefined` members are left
 * out, as JSON leaves them, and so is a `__proto__` key, which no copy may carry.
 */
function cloneJson(value: unknown): Json | typeof notJson {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : notJson;
  if (Array.isArray(value)) {
    const copy = value.map(cloneJson);
    return copy.includes(notJson) ? notJson : (copy as Json[]);
  }
  if (!isPlainObject(value)) return notJson;
  const copy: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || key === "__proto__") continue;
    const cloned = cloneJson(item);
    if (cloned === notJson) return notJson;
    copy[key] = cloned;
  }
  return copy;
}
const notJson = Symbol("not JSON");

/** What a tree leaves out silently wherever a prop may be: `null`, `undefined` and blank text. */
function absent(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && value.trim() === "")
  );
}

/** A plain object, as JSON makes: not a list, and not an instance of anything else. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** An own property only: a tree's `constructor` or `__proto__` is just a key. */
function own<T>(value: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function clip(value: string): string {
  return value.length > 40 ? `${value.slice(0, 40)}…` : value;
}

/** A value as a `dropped` line quotes it: short, and never the whole of something large. */
function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(clip(value));
  if (typeof value === "number" || typeof value === "boolean" || value == null)
    return String(value);
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

function describeNode(value: unknown): string {
  const type = isPlainObject(value) ? own(value, "type") : undefined;
  return typeof type === "string" ? `${clip(type)} element` : describe(value);
}
