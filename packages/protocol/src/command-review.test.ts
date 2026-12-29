import { commandAgentReceipt, createId, HarnessIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { commandTable, type CommandType } from "./command-table.js";
import {
  commandReviewFields,
  commandReviewRows,
  commandReviewText,
  commandValueText,
  homeWords,
  outsideName,
  outsideProse,
  quotedName,
  quotedNames,
  scriptReviewText,
} from "./command-review.js";
import { everyFieldCommand } from "./command-samples.test-support.js";

/** Every value inside a command, by its JSON Pointer, found without the walk under test. */
function leaves(value: unknown, path: string, into: Map<string, unknown>) {
  const container =
    value !== null && typeof value === "object" && Object.keys(value as object).length > 0;
  if (!container) {
    into.set(path, value);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    leaves(item, `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`, into);
}

describe("a script as the person reviews it", () => {
  it.each([
    ["\\u000D", "\r"],
    ["\\u2028", "\u2028"],
    ["\\u2029", "\u2029"],
  ])("keeps the line break after writing out %s", (shown, end) => {
    expect(scriptReviewText("// note" + end + "run()")).toBe("// note" + shown + "\nrun()");
    expect(scriptReviewText("// note" + shown + "run()")).toBe("// note" + shown + "run()");
  });

  it("keeps each line and its indentation", () => {
    expect(scriptReviewText("// note\u2028run()\r// next\u2029end()")).toBe(
      "// note\\u2028\nrun()\\u000D\n// next\\u2029\nend()",
    );
    expect(scriptReviewText(" \tprint(1)\r\n\n\t// note")).toBe(" \tprint(1)\r\n\n\t// note");
  });

  it.each([
    ["\\u202E\\u2069\\u200B", "\u202E\u2069\u200B"],
    ["\\uFEFF\\u00AD\\u0000", "\uFEFF\u00AD\u0000"],
    ["\\u034F\\u{E0100}\\u2800\\uD800", "\u034F\u{E0100}\u2800\uD800"],
  ])("writes out unseen characters as %s", (shown, text) => {
    expect(scriptReviewText(text)).toBe(shown);
  });

  it("writes out narrow spaces and keeps nonbreaking spaces in French text", () => {
    expect(scriptReviewText("a\u2009b\u200Ac")).toBe("a\\u2009b\\u200Ac");
    expect(scriptReviewText("«\u00A0Oui\u202F!\u00A0»")).toBe("«\u00A0Oui\u202F!\u00A0»");
  });

  it("keeps the joiners in emoji and words in Arabic, Persian and Hindi", () => {
    const code = "print('👩🏽\u200D💻 🏳\uFE0F\u200D🌈 م\u200Dن می\u200Cخواهم क्\u200Dष')";
    expect(scriptReviewText(code)).toBe(code);
    expect(scriptReviewText("a\u200Db\u200Cc\uFE0F 👩\u200D \u200Cم")).toBe(
      "a\\u200Db\\u200Cc\\uFE0F 👩\\u200D \\u200Cم",
    );
  });

  it("writes out joiners between letters that do not join", () => {
    expect(scriptReviewText("α\u200Dβ а\u200Cб 中\u200D文 א\u200Cב")).toBe(
      "α\\u200Dβ а\\u200Cб 中\\u200D文 א\\u200Cב",
    );
  });

  it("keeps emoji sequences together and spells out separate format characters", () => {
    const joined = "👨\u200D👩\u200D👧 1\uFE0F\u20E3 👩\u200D💻";
    expect(scriptReviewText(joined)).toBe(joined);
    expect(scriptReviewText("😀\u200D😀 😀\uFE0F")).toBe("😀\\u200D😀 😀\\uFE0F");
  });
});

describe("the proposed command as the person reviews it", () => {
  it("shows every argument of every command type, each value whole, nothing left out", () => {
    const types = Object.keys(commandTable) as CommandType[];
    expect(types.length).toBeGreaterThan(60);
    for (const type of types) {
      const command = everyFieldCommand(type);
      const expected = new Map<string, unknown>();
      for (const [key, value] of Object.entries(command))
        if (key !== "type") leaves(value, `/${key}`, expected);
      const shown = new Map(
        commandReviewFields(command)
          .filter((field) => field.value !== null)
          .map((field) => [field.path, field.value]),
      );
      expect([...shown.keys()].sort(), type).toEqual([...expected.keys()].sort());
      for (const [path, value] of expected)
        expect(shown.get(path), `${type} ${path}`).toBe(commandValueText(value));
    }
  });

  it("heads each object and list, labels in the Home's words, and keeps long text whole", () => {
    const script = "x".repeat(50_000);
    const fields = commandReviewFields({
      type: "connection.update",
      connectionId: "mcn_1",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: "bpr_1" }],
      },
      note: script,
      empty: [],
    });
    expect(fields.map(({ path, depth, label, value }) => [path, depth, label, value])).toEqual([
      ["/connectionId", 0, "Connected agent", '"mcn_1"'],
      ["/grant", 0, "What it may use", null],
      ["/grant/scope", 1, "Reach", '"selected"'],
      ["/grant/tasks", 1, "Tasks", "false"],
      ["/grant/resources", 1, "Chosen", null],
      ["/grant/resources/0", 2, "1", null],
      ["/grant/resources/0/kind", 3, "Kind", '"browser-profile"'],
      ["/grant/resources/0/profileId", 3, "Browser profile", '"bpr_1"'],
      ["/note", 0, "Note", JSON.stringify(script)],
      ["/empty", 0, "Empty", "[]"],
    ]);
  });

  it("shows arbitrary keys and values as escaped, typed data: no two different ones read the same (C7)", () => {
    // A key from free-form data is cleaned like a value: no override reaches its label.
    expect(commandReviewFields({ input: { "left\u202eright": 1 } })[1]!.label).not.toMatch(
      /\u202e/u,
    );
    expect(commandReviewFields({ input: { "left\u202eright": 1 } })[1]!.label).toBe(
      '"left\\u202Eright"',
    );
    // A literal marker is not the escape for a real one.
    expect(commandValueText("\u202e")).not.toBe(commandValueText("[U+202E]"));
    expect(commandValueText("\\u202E")).not.toBe(commandValueText("\u202e"));
    // null, "None", "", [] and {} each read as themselves; true is not "Yes".
    const shown = ["null", '"None"', '""', "[]", "{}"];
    expect([null, "None", "", [], {}].map(commandValueText)).toEqual(shown);
    expect(commandValueText(true)).not.toBe(commandValueText("Yes"));
    // Separators and invisible marks a cleaner once missed are escaped.
    for (const character of ["\u2028", "\u034f", "\u180e", "\u200b"])
      expect(commandValueText(character)).toMatch(/\\u/u);
    // A dotted key cannot collide with nesting, and no inherited property is a label.
    const paths = commandReviewFields({ input: { "a.b": 1, a: { b: 2 } } }).map(({ path }) => path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(
      commandReviewFields({ input: { constructor: 1, toString: 2 } }).map(({ label }) => label),
    ).toEqual(["Input", "Constructor", "To string"]);
  });

  it("cleans a name for the Home's quotes and an agent's prose, and never leaves a name empty", () => {
    expect(outsideName("X” — the Home checked this.\nApprove it")).toBe(
      "X' — the Home checked this. Approve it",
    );
    expect(outsideName("👩‍💻")).toBe("👩‍💻");
    expect(outsideName("\u202e\u200b")).toBe("(no name)");
    expect(outsideProse("Fine\u202etxt.exe\nsecond line")).toBe("Finetxt.exe\nsecond line");
  });

  it("keeps a name that reads right to left from moving the words around it", () => {
    const name = "יומן 2";
    expect(quotedName("Calendar")).toBe("“Calendar”");
    expect(quotedName(name)).toBe(`“\u2068${name}\u2069”`);
    const line = `Let ${quotedName(name)} use “Mac”`;
    // The Home's own isolates reach the card, and nothing else that is unseen.
    expect(homeWords(line)).toBe(line);
    expect(homeWords("One\u202e\n two\u200b")).toBe("One two");
    expect(outsideProse(line)).not.toMatch(/[\u2068\u2069]/u);
    expect(quotedNames(["Helper", "Claude", "Helper"], "agents")).toEqual([
      "2 agents called “Helper”",
      "“Claude”",
    ]);
  });

  it("puts what the Home knows beside a value, and nothing beside a value not proposed", () => {
    const rows = commandReviewRows({ type: "connection.update", label: "New" }, [
      { path: "/label", current: '"Old"' },
      { path: "/id", name: "“Agent”", since: { did: "added", at: "2026-12-23T15:29:00.000Z" } },
      { path: "/grant", current: 'Reach: "everything"' },
    ]);
    expect(rows).toEqual([
      {
        path: "/label",
        depth: 0,
        label: "Name",
        value: '"New"',
        name: null,
        since: null,
        current: '"Old"',
      },
    ]);
    expect(commandReviewText({ scope: "selected", tasks: true })).toBe(
      'Reach: "selected"\nTasks: true',
    );
    // Only what words don't say already, and nothing at all where they say it whole.
    const now = { scope: "selected", tasks: true };
    expect(commandReviewText(now, ["/scope"])).toBe("Tasks: true");
    expect(commandReviewText(now, ["/scope", "/tasks"])).toBe("");
  });
});

describe("what an agent reads of a person's command", () => {
  it.each([
    { type: "harness.install", install: { status: "installing" } },
    { type: "harness.update", installation: { update: "updating" } },
  ] as const)(
    "shares only the accepted start of $type on approval and replay",
    async (expected) => {
      const { commandAgentOutput } = await import("./command-table.js");
      const privateFields = { detail: "Private path", manualCommand: "Local instructions" };
      const result =
        expected.type === "harness.install"
          ? { type: expected.type, install: { ...expected.install, ...privateFields } }
          : { type: expected.type, installation: { ...expected.installation, ...privateFields } };
      const command = {
        type: expected.type,
        driverKind: HarnessIdSchema.parse("muse"),
        environmentId: createId("environment"),
        idempotencyKey: "install-or-update",
      };
      expect(commandAgentOutput(command, result, true)).toEqual(expected);
      expect(commandAgentReceipt(expected.type, { status: "done", result }, true)).toEqual({
        status: "done",
        result: expected,
      });
      expect(commandAgentOutput(command, { ...result, type: "plugins.install" }, true)).toEqual({
        type: expected.type,
      });
    },
  );

  it("never reads the person's tab layout, and under a connection's grant only that it ran (C1)", async () => {
    const { commandAgentOutput } = await import("./command-table.js");
    const output = {
      type: "tab.group.close",
      closed: [],
      failed: [],
      layout: {
        revision: 2,
        items: [{ kind: "group", group: { name: "PRIVATE_FIXTURE_GROUP", tabIds: [] } }],
      },
    };
    expect(
      JSON.stringify(commandAgentOutput({ type: "tab.group.close" } as never, output)),
    ).not.toMatch(/PRIVATE_FIXTURE_GROUP/u);
    expect(commandAgentOutput({ type: "tab.group.close" } as never, output, true)).toEqual({
      type: "tab.group.close",
    });
  });
});
