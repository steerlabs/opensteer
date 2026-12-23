import { describe, expect, it } from "vitest";
import {
  phoneTreeDepthMax,
  phoneTreeDroppedMax,
  phoneTreeElementsMax,
  phoneTreeExcludeMax,
  phoneTreeMaxBytes,
  phoneTreeMenuItemsMax,
  phoneTreeTextMax,
  readPhoneTree,
  type PhonePressable,
  type PhoneRow,
  type PhoneStyle,
  type PhoneTasks,
  type PhoneViewStyle,
} from "./phone-tree.js";

const thread = "thr_11111111-1111-4111-8111-111111111111";
const other = "thr_22222222-2222-4222-8222-222222222222";
const archive = { tool: "archive", input: { id: "a1", tags: ["x", 1, null] } };
const menu = [
  { title: "Open", icon: "doc", onPress: { page: { path: "/threads/a1" } } },
  { title: "Archive", icon: "archivebox", destructive: true, onPress: archive },
];

/** Every element, with every prop it takes. */
const everything = [
  { type: "Tabs" },
  {
    type: "Section",
    title: "Elsewhere",
    action: {
      icon: "plus",
      label: "New",
      onPress: {
        tool: "start",
        input: { source: "phone" },
        form: {
          title: "New thread",
          submit: "Start",
          fields: [
            { name: "title", label: "Title", placeholder: "What about?" },
            { name: "note", label: "Note", value: "Draft", multiline: true },
          ],
        },
      },
    },
    children: [
      {
        type: "Row",
        title: "Launch checklist",
        subtitle: "Slack · #launch",
        status: "asking",
        badge: "3",
        time: "2026-12-09T10:00:00Z",
        icon: "bubble.left",
        onPress: { screen: "/thread?row=launch" },
        menu,
      },
      {
        type: "Pressable",
        style: { flexDirection: "row", gap: 8, padding: "5%", backgroundColor: "surfaceRaised" },
        onPress: { url: "https://example.com/a?b=1" },
        menu,
        accessibilityLabel: "Open example",
        children: [
          { type: "Icon", name: "link", size: 16, color: "#e77e76" },
          {
            type: "Text",
            role: "caption",
            numberOfLines: 2,
            style: { color: "rgba(255, 255, 255, 0.5)", fontWeight: "600", textAlign: "center" },
            children: "Example",
          },
        ],
      },
      {
        type: "View",
        style: {
          alignItems: "center",
          alignSelf: "stretch",
          justifyContent: "space-between",
          flex: 1,
          flexGrow: 1,
          flexShrink: 0,
          flexWrap: "wrap",
          rowGap: 4,
          columnGap: 4,
          paddingHorizontal: 12,
          paddingVertical: 6,
          paddingTop: 1,
          paddingRight: 1,
          paddingBottom: 1,
          paddingLeft: 1,
          margin: -4,
          marginHorizontal: 0,
          marginVertical: "10%",
          marginTop: 1,
          marginRight: 1,
          marginBottom: 1,
          marginLeft: 1,
          width: "100%",
          height: 40,
          minWidth: 10,
          minHeight: 10,
          maxWidth: 400,
          maxHeight: 400,
          overflow: "hidden",
          borderRadius: 12,
          borderWidth: 1,
          borderColor: "lineStrong",
          opacity: 0.5,
        },
        children: [],
      },
    ],
  },
  {
    type: "Text",
    style: { fontSize: 13, fontStyle: "italic", lineHeight: 18, letterSpacing: -0.2 },
    children: "Plain",
  },
  { type: "Task", thread, title: "Pinned", menu: [{ title: "Go", onPress: { task: other } }] },
  { type: "Tasks", exclude: [thread] },
  { type: "Done" },
];

describe("readPhoneTree", () => {
  it("reads every element with every prop as written", () => {
    expect(readPhoneTree({ tree: everything })).toEqual({ tree: everything, dropped: [] });
  });

  it("reads a value without a tree as unreadable", () => {
    for (const value of [null, undefined, 3, "tree", [], {}, { rows: [] }, { tree: undefined }])
      expect(readPhoneTree(value)).toBeNull();
    expect(readPhoneTree({ tree: null })).toEqual({ tree: [], dropped: [] });
    expect(readPhoneTree({ tree: { type: "Done" } })).toEqual({
      tree: [{ type: "Done" }],
      dropped: [],
    });
  });

  it("normalizes children: lists flattened, empty values skipped, numbers and runs of text as one Text", () => {
    const read = readPhoneTree({
      tree: [
        null,
        false,
        [true, [{ type: "Tabs" }, undefined]],
        "Hello ",
        3,
        [" open", ""],
        { type: "View", children: { type: "Done" } },
        { type: "View" },
        { type: "Text", children: ["a", ["b", null], 1, false, "c"] },
      ],
    });
    expect(read).toEqual({
      tree: [
        { type: "Tabs" },
        { type: "Text", children: "Hello 3 open" },
        { type: "View", children: [{ type: "Done" }] },
        { type: "View", children: [] },
        { type: "Text", children: "ab1c" },
      ],
      dropped: [],
    });
  });

  it("leaves out what does not fit with one line each, and keeps the rest", () => {
    const read = readPhoneTree({
      tree: [
        { type: "Row", title: "Kept", status: "paused", icon: "rocket", menu: [], extra: 1 },
        { type: "Row", subtitle: "no title" },
        { type: "Row", title: 5 },
        { type: "Task", title: "no thread" },
        { type: "Icon", name: "rocket" },
        { type: "Marquee" },
        { kind: "View" },
        {
          type: "View",
          style: { position: "absolute", color: "red", width: "wide", padding: -1 },
          children: [{ type: "Text", children: ["a", { type: "Icon", name: "plus" }] }],
        },
        { type: "Pressable", onPress: { task: thread, url: "https://a.b" }, children: "x" },
        { type: "Pressable", onPress: { url: "http://insecure.example" } },
        { type: "Pressable", onPress: { tool: "go", form: { title: "T", fields: [] } } },
        { type: "Pressable", onPress: { tool: "go", input: [1] } },
        { type: "Pressable", onPress: { screen: "/x", input: {} } },
        { type: "Pressable", onPress: { page: { path: "/../x" } } },
        {
          type: "Row",
          title: "Menu",
          menu: [
            { title: "No action" },
            { title: "Bad icon", icon: "rocket", onPress: { task: thread } },
          ],
        },
        { type: "Section", title: "S", action: { icon: "plus", label: "Add" } },
        { type: "Tasks", exclude: [thread, "thr_nope", 7] },
        { type: "Icon", name: "plus", children: "x" },
        { type: "Text", color: "red", children: "x" },
        { type: "Text", style: { color: "chartreuse" }, children: "y" },
        Number.NaN,
      ],
    });
    expect(read?.tree).toEqual([
      { type: "Row", title: "Kept" },
      { type: "View", children: [{ type: "Text", children: "a" }] },
      { type: "Pressable", children: [{ type: "Text", children: "x" }] },
      { type: "Pressable", children: [] },
      { type: "Pressable", children: [] },
      { type: "Pressable", children: [] },
      { type: "Pressable", children: [] },
      { type: "Pressable", children: [] },
      {
        type: "Row",
        title: "Menu",
        menu: [{ title: "Bad icon", onPress: { task: thread } }],
      },
      { type: "Section", title: "S", children: [] },
      { type: "Tasks", exclude: [thread] },
      { type: "Icon", name: "plus" },
      { type: "Text", children: "x" },
      { type: "Text", children: "y" },
    ]);
    expect(read?.dropped).toEqual([
      'tree[0] (Row): status "paused" is not one of working, asking, ready, failed, done',
      'tree[0] (Row): icon "rocket" is not an icon the phone draws, such as plus, ellipsis, checkmark, folder or doc',
      "tree[0] (Row): menu a list is not a list of 1–12 items",
      'tree[0] (Row): Row has no prop "extra" (it takes title, subtitle, status, badge, time, icon, onPress, menu)',
      "tree[1] (Row): left out: Row needs title (a string of 1–200 characters)",
      "tree[2] (Row): left out: title 5 is not a string of 1–200 characters",
      "tree[3] (Task): left out: Task needs thread (a thread id (thr_ and a UUID))",
      'tree[4] (Icon): left out: name "rocket" is not an icon the phone draws, such as plus, ellipsis, checkmark, folder or doc',
      'tree[5]: "Marquee" is not an element; elements are View, Text, Pressable, Icon, Section, Row, Tabs, Tasks, Done, Task',
      "tree[6]: an element needs a type, one of View, Text, Pressable, Icon, Section, Row, Tabs, Tasks, Done, Task",
      "tree[7] (View): style.position is not a style the phone takes",
      "tree[7] (View): style.color applies to Text only",
      'tree[7] (View): style.width "wide" is not a number from 0 to 1000 or a percentage such as "50%"',
      'tree[7] (View): style.padding -1 is not a number from 0 to 1000 or a percentage such as "50%"',
      "tree[7].children[0].children[1]: Text holds only text, so this Icon element is left out",
      "tree[8] (Pressable): onPress has task and url; an action is exactly one of { task }, { screen }, { page: { path } }, { url } or { tool, input?, form? }",
      'tree[9] (Pressable): onPress.url "http://insecure.example" is not an https link',
      "tree[10] (Pressable): onPress.form left out: onPress.form.fields a list is not a list of 1–6 fields",
      "tree[11] (Pressable): onPress.input a list is not an object of JSON values",
      'tree[12] (Pressable): onPress has "input", which a screen action does not take',
      'tree[13] (Pressable): onPress.page.path "/../x" is not a path starting with /, such as "/item?id=1"',
      "tree[14] (Row): menu[0] left out: menu[0] needs onPress (an action, one of { task }, { screen }, { page: { path } }, { url } or { tool, input?, form? })",
      'tree[14] (Row): menu[1].icon "rocket" is not an icon the phone draws, such as plus, ellipsis, checkmark, folder or doc',
      "tree[15] (Section): action left out: action needs onPress (an action, one of { task }, { screen }, { page: { path } }, { url } or { tool, input?, form? })",
      'tree[16] (Tasks): exclude[1] "thr_nope" is not a thread id (thr_ and a UUID)',
      "tree[16] (Tasks): exclude[2] 7 is not a thread id (thr_ and a UUID)",
      'tree[17] (Icon): Icon has no prop "children" (it takes name, size, color)',
      'tree[18] (Text): Text has no prop "color" (it takes style, role, numberOfLines, children)',
      'tree[19] (Text): style.color "chartreuse" is not a color: text, textSoft, muted, ember, emberWash, green, greenWash, amber, amberWash, red, redWash, blue, blueWash, background, surface, surfaceElevated, surfaceRaised, line, lineStrong, or #rrggbb, #rgb, #rrggbbaa, rgb() or rgba()',
      "tree[20]: NaN is not a number JSON can carry",
    ]);
  });

  it("treats prototype-ish keys as plain unknown keys", () => {
    const tree = JSON.parse(
      '[{"type":"View","__proto__":{"type":"Done"},"constructor":1,"style":{"__proto__":{"color":"red"},"toString":2,"hasOwnProperty":3}},{"type":"constructor"},{"type":"toString"},{"type":"Row","title":"x","menu":[{"title":"t","__proto__":1,"onPress":{"tool":"t","input":{"__proto__":{"a":1},"b":1}}}]}]',
    ) as unknown;
    const read = readPhoneTree({ tree });
    expect(read?.tree).toEqual([
      { type: "View", children: [] },
      { type: "Row", title: "x", menu: [{ title: "t", onPress: { tool: "t", input: { b: 1 } } }] },
    ]);
    const row = read!.tree[1] as PhoneRow;
    const input = (row.menu![0]!.onPress as { input: object }).input;
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    expect(Object.keys(input)).toEqual(["b"]);
    expect(Object.getPrototypeOf(read!.tree[0])).toBe(Object.prototype);
    expect(read?.dropped).toEqual([
      'tree[0] (View): View has no prop "__proto__" (it takes style, children)',
      'tree[0] (View): View has no prop "constructor" (it takes style, children)',
      "tree[0] (View): style.__proto__ is not a style the phone takes",
      "tree[0] (View): style.toString is not a style the phone takes",
      "tree[0] (View): style.hasOwnProperty is not a style the phone takes",
      expect.stringContaining('tree[1]: "constructor" is not an element'),
      expect.stringContaining('tree[2]: "toString" is not an element'),
      'tree[3] (Row): menu[0] has no prop "__proto__" (it takes title, icon, destructive, onPress)',
    ]);
    expect(({} as Record<string, unknown>)["color"]).toBeUndefined();
  });

  it("reads only own keys of actions, never inherited ones", () => {
    const inherited = {
      input: { x: 1 },
      form: { title: "F", fields: [{ name: "a", label: "A" }] },
      path: "/x",
    };
    for (const [key, value] of Object.entries(inherited))
      Object.defineProperty(Object.prototype, key, { value, configurable: true });
    try {
      expect(
        readPhoneTree({
          tree: [
            { type: "Pressable", onPress: { tool: "t" } },
            { type: "Pressable", onPress: { page: {} } },
          ],
        }),
      ).toEqual({
        tree: [
          { type: "Pressable", onPress: { tool: "t" }, children: [] },
          { type: "Pressable", children: [] },
        ],
        dropped: [
          'tree[1] (Pressable): onPress.page.path undefined is not a path starting with /, such as "/item?id=1"',
        ],
      });
    } finally {
      for (const key of Object.keys(inherited))
        delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it("copies a tool's input as JSON, and leaves out an action whose input is not", () => {
    const input = { a: undefined, b: [1, "two", null, { c: true }], d: { e: -1.5 } };
    const read = readPhoneTree({ tree: { type: "Pressable", onPress: { tool: "t", input } } });
    const onPress = (read!.tree[0] as PhonePressable).onPress as { input: unknown };
    expect(onPress.input).toEqual({ b: [1, "two", null, { c: true }], d: { e: -1.5 } });
    expect(onPress.input).not.toBe(input);
    expect(Object.keys(onPress.input as object)).toEqual(["b", "d"]);
    const nullPrototype = Object.assign(Object.create(null) as object, { a: 1 });
    expect(
      readPhoneTree({ tree: { type: "Pressable", onPress: { tool: "t", input: nullPrototype } } })
        ?.tree,
    ).toEqual([{ type: "Pressable", onPress: { tool: "t", input: { a: 1 } }, children: [] }]);
    for (const bad of [
      { list: [1, undefined, 2] },
      { when: new Date(0) },
      { map: new Map() },
      { pattern: /x/u },
      { error: new Error("x") },
      { number: Number.NaN },
      new Date(0),
      [1],
    ])
      expect(
        readPhoneTree({ tree: { type: "Pressable", onPress: { tool: "t", input: bad } } }),
      ).toEqual({
        tree: [{ type: "Pressable", children: [] }],
        dropped: [
          expect.stringMatching(
            /^tree \(Pressable\): onPress\.input .+ is not an object of JSON values$/u,
          ),
        ],
      });
  });

  it("counts null and undefined as absent in actions, forms, menu items and a section's action", () => {
    const press = (onPress: unknown) => ({ type: "Pressable", onPress });
    const read = readPhoneTree({
      tree: [
        press({
          tool: "t",
          form: {
            title: "T",
            submit: undefined,
            fields: [{ name: "a", label: "A", value: undefined, placeholder: null }],
          },
        }),
        press({ task: thread, url: undefined }),
        press({ tool: "t", input: null }),
        press({ tool: "t", form: null }),
        press({ page: { path: "/x", extra: undefined } }),
        {
          type: "Row",
          title: "r",
          menu: [{ title: "m", icon: null, destructive: undefined, onPress: { task: thread } }],
        },
        {
          type: "Section",
          title: "s",
          action: { icon: "plus", label: "Add", onPress: { url: "https://a.b" }, extra: null },
        },
      ],
    });
    expect(read).toEqual({
      tree: [
        {
          type: "Pressable",
          onPress: { tool: "t", form: { title: "T", fields: [{ name: "a", label: "A" }] } },
          children: [],
        },
        { type: "Pressable", onPress: { task: thread }, children: [] },
        { type: "Pressable", onPress: { tool: "t" }, children: [] },
        { type: "Pressable", onPress: { tool: "t" }, children: [] },
        { type: "Pressable", onPress: { page: { path: "/x" } }, children: [] },
        { type: "Row", title: "r", menu: [{ title: "m", onPress: { task: thread } }] },
        {
          type: "Section",
          title: "s",
          action: { icon: "plus", label: "Add", onPress: { url: "https://a.b" } },
          children: [],
        },
      ],
      dropped: [],
    });
  });

  it("counts blank text as absent: silently for an optional prop, leaving out what requires it", () => {
    const blank = ["", "  ", "\t\n"];
    for (const empty of blank)
      expect(
        readPhoneTree({
          tree: [
            { type: "Row", title: "r", subtitle: empty, badge: empty, icon: empty },
            { type: "Task", thread, title: empty },
            {
              type: "Pressable",
              accessibilityLabel: empty,
              style: { width: empty },
              onPress: {
                tool: "t",
                form: {
                  title: "F",
                  submit: empty,
                  fields: [{ name: "a", label: "A", value: empty, placeholder: empty }],
                },
              },
            },
          ],
        }),
      ).toEqual({
        tree: [
          { type: "Row", title: "r" },
          { type: "Task", thread },
          {
            type: "Pressable",
            onPress: { tool: "t", form: { title: "F", fields: [{ name: "a", label: "A" }] } },
            children: [],
          },
        ],
        dropped: [],
      });
    const tool = (form: unknown) => ({ type: "Pressable", onPress: { tool: "t", form } });
    expect(
      readPhoneTree({
        tree: [
          { type: "Row", title: " " },
          { type: "Section", title: "" },
          { type: "Row", title: "r", menu: [{ title: "", onPress: { task: thread } }] },
          tool({ title: "", fields: [{ name: "a", label: "A" }] }),
          tool({ title: "F", fields: [{ name: "a", label: "" }] }),
          tool({ title: "F", fields: [{ name: "", label: "A" }] }),
        ],
      })?.dropped,
    ).toEqual([
      "tree[0] (Row): left out: Row needs title (a string of 1–200 characters)",
      "tree[1] (Section): left out: Section needs title (a string of 1–60 characters)",
      "tree[2] (Row): menu[0] left out: menu[0] needs title (a string of 1–60 characters)",
      "tree[3] (Pressable): onPress.form left out: onPress.form needs title (a string of 1–80 characters)",
      "tree[4] (Pressable): onPress.form left out: onPress.form.fields[0] left out: onPress.form.fields[0] needs label (a string of 1–80 characters)",
      expect.stringMatching(
        /^tree\[5\] \(Pressable\): onPress\.form left out: onPress\.form\.fields\[0\] left out: onPress\.form\.fields\[0\] needs name /u,
      ),
    ]);
  });

  it("takes colors and percentages as React Native reads them", () => {
    const color = (value: string) =>
      readPhoneTree({ tree: { type: "Text", style: { color: value }, children: "x" } })!.dropped
        .length === 0;
    for (const value of [
      "rgba(255, 0, 0, 1.0)",
      "rgba(0,0,0,.5)",
      "rgba(0, 0, 0, 0)",
      "rgb(0,\t0, 0)",
      "rgb(255,255,255)",
      "#fff",
      "#11223344",
      "muted",
    ])
      expect(color(value), value).toBe(true);
    for (const value of [
      "rgb(256, 0, 0)",
      "rgba(0, 0, 0, 1.5)",
      "rgba(0, 0, 0)",
      "rgb(0,\n0,0)",
      "rgb(0, 0, 0)\n",
      "#fff\n",
      "#ffff1",
      "chartreuse",
    ])
      expect(color(value), value).toBe(false);
    const width = (value: string) =>
      readPhoneTree({ tree: { type: "View", style: { width: value } } })!.dropped.length === 0;
    for (const value of ["0%", "0.5%", "50%", "100%", "100.0%"])
      expect(width(value), value).toBe(true);
    for (const value of ["100.5%", "101%", "-1%", "50", "%"])
      expect(width(value), value).toBe(false);
  });

  it("takes form field names a tool input can hold, and trimmed tool names", () => {
    const form = (...names: string[]) =>
      readPhoneTree({
        tree: {
          type: "Pressable",
          onPress: {
            tool: "t",
            form: { title: "F", fields: names.map((name) => ({ name, label: "L" })) },
          },
        },
      })!.dropped;
    expect(form("first_name", "_x", "a-b", "B2")).toEqual([]);
    for (const name of [
      "__proto__",
      "constructor",
      "prototype",
      " a",
      "a b",
      "1a",
      "",
      "x".repeat(65),
    ])
      expect(form(name), name).toEqual([
        expect.stringMatching(
          /^tree \(Pressable\): onPress\.form left out: onPress\.form\.fields\[0\] left out: onPress\.form\.fields\[0\](?: needs name |\.name )/u,
        ),
      ]);
    expect(form("a", "a")).toEqual([
      'tree (Pressable): onPress.form left out: onPress.form.fields[1].name "a" is taken; each field has its own name',
    ]);
    const tool = (name: string) =>
      readPhoneTree({ tree: { type: "Pressable", onPress: { tool: name } } })!.tree[0];
    expect(tool(" go ")).toEqual({ type: "Pressable", onPress: { tool: "go" }, children: [] });
    for (const name of ["   ", "a\u0000b", "a\nb"])
      expect(tool(name), name).toEqual({ type: "Pressable", children: [] });
  });

  it("does not read a value over its size or depth at all, however it is built", () => {
    const nothing = (reason: string) => ({
      tree: [],
      dropped: [`tree: nothing was read: it is ${reason}`],
    });
    const over = nothing(`over ${phoneTreeMaxBytes / 1_024} KiB`);
    const deep = nothing("nested deeper than 64 levels");

    let views: unknown = { type: "Done" };
    for (let index = 0; index < 1_000; index += 1) views = { type: "View", children: views };
    expect(readPhoneTree({ tree: views })).toEqual(deep);
    let lists: unknown = "x";
    for (let index = 0; index < 1_000; index += 1) lists = [lists];
    expect(readPhoneTree({ tree: lists })).toEqual(deep);
    let deepInput: unknown = 1;
    for (let index = 0; index < 1_000; index += 1) deepInput = { a: deepInput };
    expect(
      readPhoneTree({ tree: { type: "Pressable", onPress: { tool: "t", input: deepInput } } }),
    ).toEqual(deep);

    // A leaf JSON cannot carry still counts, so it cannot hide what is beside it.
    const function_ = () => 1;
    const input = { big: "x".repeat(5_000_000), function_ };
    expect(readPhoneTree({ tree: { type: "Pressable", onPress: { tool: "t", input } } })).toEqual(
      over,
    );
    const style: Record<string, unknown> = { function_ };
    for (let index = 0; index < 20_000; index += 1) style[`k${index}`] = 1;
    expect(readPhoneTree({ tree: { type: "View", style } })).toEqual(over);
    // A wide list just above the depth bound, and keys holding only null.
    let wide: unknown = Array.from({ length: 50_000 }, () => null);
    for (let index = 0; index < phoneTreeDepthMax - 1; index += 1)
      wide = { type: "View", children: wide };
    expect(readPhoneTree({ tree: wide })).toEqual(over);
    const nulls: Record<string, unknown> = { type: "Done" };
    for (let index = 0; index < 20_000; index += 1) nulls[`k${index}`] = undefined;
    expect(readPhoneTree({ tree: nulls })).toEqual(over);
    // A sparse list counts for its length.
    const sparse: unknown[] = [];
    sparse.length = 1e9;
    expect(readPhoneTree({ tree: sparse })).toEqual(over);
    expect(readPhoneTree({ tree: "x".repeat(10_000_000) })).toEqual(over);
    expect(
      readPhoneTree({
        tree: Array.from({ length: 200 }, () => ({ type: "Text", children: "x".repeat(2_000) })),
      }),
    ).toEqual(over);
  });

  it("stops at the depth, element, text and line bounds within a tree, saying so", () => {
    let nested: unknown = { type: "Done" };
    for (let index = 0; index < 30; index += 1) nested = { type: "View", children: nested };
    expect(readPhoneTree({ tree: nested })?.dropped).toEqual([
      `${"tree" + ".children".repeat(phoneTreeDepthMax)}: left out: nested deeper than ${phoneTreeDepthMax} levels`,
    ]);

    const limit = `left out with everything after it: a tree has at most ${phoneTreeElementsMax} elements`;
    const many = readPhoneTree({ tree: Array.from({ length: 2_000 }, () => ({ type: "Done" })) });
    expect(many?.tree).toHaveLength(phoneTreeElementsMax);
    expect(many?.dropped).toEqual([`tree[${phoneTreeElementsMax}]: ${limit}`]);
    // A run of text is a Text element too.
    const mixed = readPhoneTree({
      tree: Array.from({ length: 1_001 }, (_, index) => (index % 2 ? "a" : { type: "Done" })),
    });
    expect(mixed?.tree).toHaveLength(phoneTreeElementsMax);
    expect(mixed?.dropped).toEqual([`tree[${phoneTreeElementsMax}]: ${limit}`]);

    const runOver = `left out with the rest of its text: a run of text is at most ${phoneTreeTextMax} characters`;
    const chunks = Array.from({ length: 60 }, () => "x".repeat(phoneTreeTextMax));
    expect(readPhoneTree({ tree: { type: "Text", children: chunks } })).toEqual({
      tree: [{ type: "Text", children: "x".repeat(phoneTreeTextMax) }],
      dropped: [`tree.children[1]: ${runOver}`],
    });
    expect(readPhoneTree({ tree: [...chunks, { type: "Done" }, "y"] })).toEqual({
      tree: [
        { type: "Text", children: "x".repeat(phoneTreeTextMax) },
        { type: "Done" },
        { type: "Text", children: "y" },
      ],
      dropped: [`tree[1]: ${runOver}`],
    });
    expect(
      readPhoneTree({
        tree: ["x".repeat(phoneTreeTextMax + 1), { type: "Row", title: "y".repeat(10_000) }],
      }),
    ).toEqual({
      tree: [],
      dropped: [
        `tree[0]: ${runOver}`,
        `tree[1] (Row): left out: title "${"y".repeat(40)}…" is not a string of 1–200 characters`,
      ],
    });

    const noisy = readPhoneTree({ tree: Array.from({ length: 100 }, () => ({ type: "Nope" })) });
    expect(noisy?.dropped).toHaveLength(phoneTreeDroppedMax + 1);
    expect(noisy?.dropped.at(-1)).toBe(
      `${100 - phoneTreeDroppedMax} more left out (only the first ${phoneTreeDroppedMax} are listed)`,
    );

    const menus = readPhoneTree({
      tree: {
        type: "Row",
        title: "r",
        menu: Array.from({ length: 20 }, (_, index) => ({
          title: `${index}`,
          onPress: { task: thread },
        })),
      },
    });
    expect((menus!.tree[0] as PhoneRow).menu).toHaveLength(phoneTreeMenuItemsMax);
    expect(menus?.dropped).toEqual([
      `tree (Row): menu has 20 items; a menu holds ${phoneTreeMenuItemsMax}, so the rest are left out`,
    ]);

    const excluded = readPhoneTree({
      tree: { type: "Tasks", exclude: Array.from({ length: 300 }, () => thread) },
    });
    expect((excluded!.tree[0] as PhoneTasks).exclude).toHaveLength(phoneTreeExcludeMax);
    expect(excluded?.dropped).toEqual([
      `tree (Tasks): exclude has 300 ids; it holds ${phoneTreeExcludeMax}, so the rest are left out`,
    ]);
  });

  it("keeps every dropped line short, whatever the tree names", () => {
    const long = "k".repeat(5_000);
    const read = readPhoneTree({
      tree: [
        {
          type: "Pressable",
          onPress: {
            tool: "go",
            form: { title: "F", fields: [{ name: "a", label: "A" }], [long]: 1 },
          },
        },
        { type: long },
        { type: "View", [long]: 1, style: { [long]: 1 } },
        { type: "Pressable", onPress: { [long]: 1 } },
        { type: "Text", children: [{ type: long }] },
      ],
    });
    expect(read?.dropped).toHaveLength(6);
    for (const line of read!.dropped) expect(line.length).toBeLessThanOrEqual(400);
    // A long path and a long reason make a line the bound cuts.
    let deep: unknown = { type: "Text", style: { color: "chartreuse" }, children: "x" };
    for (let index = 0; index < 20; index += 1) deep = { type: "View", children: deep };
    const nested = readPhoneTree({ tree: deep })!.dropped;
    expect(nested).toHaveLength(1);
    expect(nested[0]!.length).toBe(400);
    expect(nested[0]!.endsWith("…")).toBe(true);
  });

  it("adds nothing after the element limit's line", () => {
    expect(
      readPhoneTree({
        tree: [
          ...Array.from({ length: phoneTreeElementsMax - 1 }, () => ({ type: "Done" })),
          { type: "View", children: ["hi", new Date(0), { type: "Nope" }] },
        ],
      })?.dropped,
    ).toEqual([
      `tree[${phoneTreeElementsMax - 1}].children[0]: left out with everything after it: a tree has at most ${phoneTreeElementsMax} elements`,
    ]);
  });

  it("reads exclude by index and leaves it out when no id reads", () => {
    const sparse: unknown[] = [thread];
    sparse.length = 2;
    expect(readPhoneTree({ tree: { type: "Tasks", exclude: sparse } })).toEqual({
      tree: [{ type: "Tasks", exclude: [thread] }],
      dropped: ["tree (Tasks): exclude[1] undefined is not a thread id (thr_ and a UUID)"],
    });
    expect(readPhoneTree({ tree: { type: "Tasks", exclude: ["x"] } })?.tree).toEqual([
      { type: "Tasks" },
    ]);
  });

  it("never throws on hostile values", () => {
    const hostile: unknown[] = [
      { tree: { type: "Text", children: Infinity } },
      { tree: { type: "Pressable", onPress: () => 1, children: [Symbol("s"), 10n, () => 1] } },
      { tree: { type: ["View"], style: "big", children: { length: 5 } } },
      { tree: [{ type: "Row", title: "x", time: "yesterday", badge: "x".repeat(13), status: {} }] },
      { tree: { type: "View", style: { width: Infinity, opacity: -0, flex: Number.MAX_VALUE } } },
      {
        tree: {
          type: "Pressable",
          onPress: { tool: "t", form: { title: "f", fields: "no" }, input: { f: () => 1 } },
        },
      },
      { tree: [new Map([["type", "View"]]), new Date(0), Object.create(null) as unknown] },
      { tree: Array.from({ length: 5_000 }, (_, index) => [index, { type: "Done", x: index }]) },
    ];
    for (const value of hostile) {
      const read = readPhoneTree(value);
      expect(read).not.toBeNull();
      expect(read!.dropped.length).toBeLessThanOrEqual(phoneTreeDroppedMax + 1);
    }
  });

  it("types a View's style without the keys only text takes", () => {
    const view: PhoneViewStyle = { flexDirection: "row", width: "50%" };
    // @ts-expect-error `color` is Text's alone.
    const colored: PhoneViewStyle = { color: "muted" };
    const text: PhoneStyle = { ...view, color: "muted" };
    expect([colored, text]).toHaveLength(2);
  });

  it("reads a tree written through a one-line JSX runtime with nothing dropped", () => {
    type Props = Record<string, unknown>;
    const jsx = (type: string | ((props: Props) => unknown), props: Props): unknown =>
      typeof type === "function" ? type(props) : { type, ...props };

    const threads = [
      { id: "a", title: "Launch", waiting: true },
      { id: "b", title: "Pricing", waiting: false },
    ];
    const ThreadRow = ({ id, title, waiting }: Props) =>
      jsx("Row", {
        title,
        status: waiting ? "needs-you" : undefined,
        onPress: { screen: `/thread?row=${String(id)}` },
      });
    const Count = ({ n }: Props) => jsx("Text", { role: "caption", children: [n, " open"] });
    const tree = [
      jsx("Tabs", {}),
      jsx("Section", {
        title: "Elsewhere",
        children: [
          threads.map((entry) => jsx(ThreadRow, entry)),
          threads.length === 0 && jsx("Text", { children: "Nothing here" }),
          [jsx(Count, { n: threads.length }), jsx("Icon", { name: "ellipsis" })],
        ],
      }),
      jsx("Tasks", {}),
    ];
    expect(readPhoneTree({ tree })).toEqual({
      tree: [
        { type: "Tabs" },
        {
          type: "Section",
          title: "Elsewhere",
          children: [
            {
              type: "Row",
              title: "Launch",
              status: "asking",
              onPress: { screen: "/thread?row=a" },
            },
            { type: "Row", title: "Pricing", onPress: { screen: "/thread?row=b" } },
            { type: "Text", role: "caption", children: "2 open" },
            { type: "Icon", name: "ellipsis" },
          ],
        },
        { type: "Tasks" },
      ],
      dropped: [],
    });
  });

  it("reads a tree already in use, whose strip and status had other names, with nothing dropped", () => {
    expect(
      readPhoneTree({
        tree: [
          { type: "Tabs" },
          { type: "NeedsYou" },
          { type: "Row", title: "Launch", status: "needs-you" },
          { type: "Tasks" },
        ],
      }),
    ).toEqual({
      tree: [
        { type: "Tabs" },
        { type: "Row", title: "Launch", status: "asking" },
        { type: "Tasks" },
      ],
      dropped: [],
    });
  });
});
