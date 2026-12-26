import { describe, expect, it } from "vitest";
import { parseElicitationForm } from "./elicitation-form.js";

describe("parseElicitationForm", () => {
  for (const type of ["string", "array"] as const) {
    it.each([
      { labels: ["padded", '""', "plain"], values: [" padded ", "", "plain"] },
      { labels: ['" a"', '"a"', "b"], values: [" a", "a", "b"] },
      { labels: ['" a"', '"a"', '"\\"a\\""'], values: [" a", "a", '"a"'] },
    ])(
      `preserves ${type} enum values with distinct readable labels: $values`,
      ({ labels, values }) => {
        const form = parseElicitationForm(
          {
            properties: {
              answer:
                type === "array"
                  ? { items: { enum: values, type: "string" }, type }
                  : { enum: values, type },
            },
            required: ["answer"],
            type: "object",
          },
          "Choose",
        );
        expect(form).toBeDefined();
        const field = form!.fields[0]!;
        expect(field.choices?.map((choice) => choice.label)).toEqual(labels);
        expect(field.choices?.every((choice) => choice.value.length >= 1)).toBe(true);
        expect(field.custom).toBe(false);
        expect(field.multiSelect).toBe(type === "array");
        for (const [index, schemaValue] of values.entries()) {
          const wireValue = field.choices![index]!.value;
          expect(form!.content({ answer: [wireValue] })).toEqual({
            answer: type === "array" ? [schemaValue] : schemaValue,
          });
        }
      },
    );
  }

  it("parses titled oneOf single-select and items.anyOf multi-select choices including empty values", () => {
    const choices = [
      { const: "", title: "" },
      { const: "fast", description: "Skips slow checks", title: "Fast" },
    ];
    const form = parseElicitationForm(
      {
        properties: {
          mode: { oneOf: choices, title: "Which mode?", type: "string" },
          tags: { items: { anyOf: choices }, minItems: 1, title: "Which tags?", type: "array" },
        },
        required: ["mode", "tags"],
        type: "object",
      },
      "Configure this run",
    );
    expect(form).toBeDefined();
    expect(form!.fields.map((field) => field.prompt)).toEqual(["Which mode?", "Which tags?"]);
    expect(form!.fields[0]!.choices?.map((choice) => choice.label)).toEqual(['""', "Fast"]);
    expect(form!.fields[0]!.choices?.[1]?.description).toBe("Skips slow checks");
    const emptyModeWire = form!.fields[0]!.choices![0]!.value;
    const emptyTagWire = form!.fields[1]!.choices![0]!.value;
    expect(form!.content({ mode: [emptyModeWire], tags: [emptyTagWire] })).toEqual({
      mode: "",
      tags: [""],
    });
    // Single selected item in a multi-select MUST remain an array, never unwrap to string.
    expect(form!.content({ mode: ["fast"], tags: ["fast"] })).toEqual({
      mode: "fast",
      tags: ["fast"],
    });
  });

  it("uses title and description for prompt without appending fake optional text", () => {
    const form = parseElicitationForm(
      {
        properties: {
          q1: {
            oneOf: [
              { const: "a", title: "Alpha" },
              { const: "b", title: "Beta" },
            ],
            title: "Which version?",
            type: "string",
          },
          q2: {
            description: "Explains the choice",
            title: "Target environment",
            type: "string",
          },
          q3: {
            description: "Only a description",
            type: "string",
          },
        },
        type: "object",
      },
      "Fallback message",
    );
    expect(form).toBeDefined();
    expect(form!.fields.map((field) => [field.id, field.prompt, field.required])).toEqual([
      ["q1", "Which version?", false],
      ["q2", "Target environment\nExplains the choice", false],
      ["q3", "Only a description", false],
    ]);
  });

  it("folds optional single-select <id>__other and <id>_other companions into one custom field", () => {
    const ask = (question: string) => ({
      oneOf: [
        { const: "Yes", title: "Yes" },
        { const: "No", title: "No" },
      ],
      title: question,
      type: "string",
    });
    const doubleUnderscore = parseElicitationForm(
      {
        properties: {
          q0: ask("Use Postgres?"),
          q0__other: { title: "Other (type your own)", type: "string" },
          q1: ask("Deploy staging first?"),
          q1__other: { title: "Other (type your own)", type: "string" },
        },
        type: "object",
      },
      "Answer 2 questions",
      { foldOther: true },
    );
    expect(doubleUnderscore).toBeDefined();
    expect(
      doubleUnderscore!.fields.map((field) => [field.id, field.custom, field.required]),
    ).toEqual([
      ["q0", true, false],
      ["q1", true, false],
    ]);
    expect(doubleUnderscore!.content({ q0: ["Yes"], q1: ["Only on Fridays"] })).toEqual({
      q0: "Yes",
      q1__other: "Only on Fridays",
    });

    const singleUnderscore = parseElicitationForm(
      {
        properties: {
          q1: ask("Use Postgres?"),
          q1_other: { title: "Other", type: "string" },
        },
        type: "object",
      },
      "The agent has a question.",
      { foldOther: true },
    );
    expect(singleUnderscore).toBeDefined();
    expect(singleUnderscore!.fields.map((field) => field.id)).toEqual(["q1"]);
    expect(singleUnderscore!.content({ q1: ["SQLite"] })).toEqual({ q1_other: "SQLite" });
    expect(singleUnderscore!.content({})).toEqual({});
  });

  it("keeps multi-select and companion separate in generic parser so both options and text work", () => {
    const form = parseElicitationForm(
      {
        properties: {
          q0: {
            items: { anyOf: [{ const: "Postgres", title: "Postgres" }] },
            title: "DBs?",
            type: "array",
          },
          q0__other: { title: "Other", type: "string" },
        },
        type: "object",
      },
      "DBs?",
    );
    expect(form).toBeDefined();
    expect(form!.fields.map((field) => [field.id, field.required])).toEqual([
      ["q0", false],
      ["q0__other", false],
    ]);
    expect(form!.content({ q0: ["Postgres"], q0__other: ["SQLite"] })).toEqual({
      q0: ["Postgres"],
      q0__other: "SQLite",
    });
  });

  it("enforces required minItems on multi-select and allows empty selection otherwise", () => {
    const items = { enum: ["web", "mobile"], type: "string" };
    const form = parseElicitationForm(
      {
        properties: {
          extras: { items, type: "array" },
          platforms: { items, minItems: 1, type: "array" },
          requiredEmptyOk: { items, minItems: 0, type: "array" },
          targets: { items, minItems: 1, type: "array" },
        },
        required: ["targets", "requiredEmptyOk"],
        type: "object",
      },
      "Choose",
    );
    expect(form).toBeDefined();
    expect(form!.fields.map((field) => [field.id, field.required])).toEqual([
      ["extras", false],
      ["platforms", false],
      ["requiredEmptyOk", false],
      ["targets", undefined],
    ]);
    expect(form!.content({ extras: [], platforms: [], targets: ["web"] })).toEqual({
      extras: [],
      requiredEmptyOk: [],
      targets: ["web"],
    });
    expect(form!.content({ targets: [] })).toBeUndefined();
  });

  it("coerces boolean, number, and integer answers and lets optional ones be skipped", () => {
    const form = parseElicitationForm(
      {
        properties: {
          confirm: { title: "Confirm?", type: "boolean" },
          extras: { title: "Extras?", type: "boolean" },
          limit: { title: "Limit", type: "integer" },
          ratio: { title: "Ratio", type: "number" },
          retries: { title: "Retries", type: "integer" },
          threshold: { title: "Threshold", type: "number" },
        },
        required: ["confirm", "retries", "threshold"],
        type: "object",
      },
      "Configure run",
    );
    expect(form).toBeDefined();
    expect(form!.fields.map((field) => [field.id, field.required])).toEqual([
      ["confirm", undefined],
      ["extras", false],
      ["limit", false],
      ["ratio", false],
      ["retries", undefined],
      ["threshold", undefined],
    ]);
    expect(form!.content({ confirm: ["true"], retries: ["3"], threshold: ["0.5"] })).toEqual({
      confirm: true,
      retries: 3,
      threshold: 0.5,
    });
    expect(
      form!.content({
        confirm: ["false"],
        extras: ["true"],
        limit: ["10"],
        ratio: ["0.25"],
        retries: ["3"],
        threshold: ["0.5"],
      }),
    ).toEqual({
      confirm: false,
      extras: true,
      limit: 10,
      ratio: 0.25,
      retries: 3,
      threshold: 0.5,
    });
    // Non-integer for integer field fails closed.
    expect(
      form!.content({ confirm: ["true"], retries: ["3.5"], threshold: ["0.5"] }),
    ).toBeUndefined();
    // Missing required field fails closed.
    expect(form!.content({ retries: ["3"], threshold: ["0.5"] })).toBeUndefined();
  });

  it("omits skipped optional text that has minLength > 0 and preserves password secret flag", () => {
    const form = parseElicitationForm(
      {
        properties: {
          nickname: { minLength: 1, title: "Nickname", type: "string" },
          token: { format: "password", title: "API token", type: "string" },
        },
        required: ["token"],
        type: "object",
      },
      "Credentials",
    );
    expect(form).toBeDefined();
    expect(form!.fields[1]!.secret).toBe(true);
    expect(form!.content({ nickname: [""], token: ["secret-1"] })).toEqual({ token: "secret-1" });
    expect(form!.content({ token: ["secret-1"] })).toEqual({ token: "secret-1" });
    expect(form!.content({ nickname: ["sam"], token: ["secret-1"] })).toEqual({
      nickname: "sam",
      token: "secret-1",
    });
  });

  it("supports allowOther for single-select choices", () => {
    const form = parseElicitationForm(
      {
        properties: {
          mode: { enum: ["fast", "safe"], title: "Mode", type: "string" },
        },
        required: ["mode"],
        type: "object",
      },
      "Choose mode",
      { allowOther: true },
    );
    expect(form).toBeDefined();
    expect(form!.fields[0]!.custom).toBe(true);
    expect(form!.content({ mode: ["balanced"] })).toEqual({ mode: "balanced" });
  });

  it("declines unaskable schemas (unsupported types, empty properties, __proto__, >16 fields)", () => {
    expect(parseElicitationForm({ properties: {}, type: "object" }, "Empty")).toBeUndefined();
    expect(
      parseElicitationForm({ properties: { x: { type: "object" } }, type: "object" }, "Nested"),
    ).toBeUndefined();
    expect(
      parseElicitationForm(
        { properties: { ["__proto__"]: { type: "string" } }, type: "object" },
        "Proto",
      ),
    ).toBeUndefined();
    const seventeen = Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => [`f${i}`, { type: "string" }]),
    );
    expect(
      parseElicitationForm({ properties: seventeen, type: "object" }, "Too many"),
    ).toBeUndefined();
  });

  it("enforces numeric minimum, maximum, exclusive bounds, and declines impossible ranges", () => {
    const form = parseElicitationForm(
      {
        properties: {
          retries: { maximum: 10, minimum: 0, title: "Retries", type: "integer" },
          ratio: { exclusiveMaximum: 1, exclusiveMinimum: 0, title: "Ratio", type: "number" },
        },
        required: ["retries", "ratio"],
        type: "object",
      },
      "Bounds",
    )!;
    expect(form.respond({ ratio: ["0.5"], retries: ["0"] })).toEqual({
      action: "accept",
      content: { ratio: 0.5, retries: 0 },
    });
    expect(form.respond({ ratio: ["0.99"], retries: ["10"] })).toEqual({
      action: "accept",
      content: { ratio: 0.99, retries: 10 },
    });
    expect(form.respond({ ratio: ["0.5"], retries: ["-1"] })).toEqual({ action: "cancel" });
    expect(form.respond({ ratio: ["0.5"], retries: ["11"] })).toEqual({ action: "cancel" });
    expect(form.respond({ ratio: ["0"], retries: ["5"] })).toEqual({ action: "cancel" });
    expect(form.respond({ ratio: ["1"], retries: ["5"] })).toEqual({ action: "cancel" });

    // Impossible or malformed numeric bounds fail closed so the caller declines.
    expect(
      parseElicitationForm(
        { properties: { n: { maximum: 2, minimum: 5, type: "integer" } }, type: "object" },
        "Inverted",
      ),
    ).toBeUndefined();
    expect(
      parseElicitationForm(
        { properties: { n: { maximum: 1.8, minimum: 1.2, type: "integer" } }, type: "object" },
        "No integer in range",
      ),
    ).toBeUndefined();
    expect(
      parseElicitationForm(
        {
          properties: { n: { exclusiveMaximum: 2, exclusiveMinimum: 1, type: "integer" } },
          type: "object",
        },
        "Empty exclusive integer range",
      ),
    ).toBeUndefined();
  });

  it("enforces string minLength and maxLength bounds on text and companion fields", () => {
    const form = parseElicitationForm(
      {
        properties: {
          code: { maxLength: 6, minLength: 3, title: "Code", type: "string" },
          env: {
            oneOf: [{ const: "prod", title: "Prod" }],
            title: "Env",
            type: "string",
          },
          env_other: { maxLength: 8, minLength: 2, title: "Other", type: "string" },
        },
        required: ["code"],
        type: "object",
      },
      "Lengths",
      { foldOther: true },
    )!;
    expect(form.respond({ code: ["abc"], env: ["qa"] })).toEqual({
      action: "accept",
      content: { code: "abc", env_other: "qa" },
    });
    expect(form.respond({ code: ["ab"] })).toEqual({ action: "cancel" });
    expect(form.respond({ code: ["abcdefg"] })).toEqual({ action: "cancel" });
    expect(form.respond({ code: ["abc"], env: ["x"] })).toEqual({ action: "cancel" });
    expect(form.respond({ code: ["abc"], env: ["too-long-env"] })).toEqual({ action: "cancel" });
    expect(
      parseElicitationForm(
        { properties: { bad: { maxLength: 2, minLength: 5, type: "string" } }, type: "object" },
        "Inverted length",
      ),
    ).toBeUndefined();
  });

  it("leaves a property named like another with _other alone unless its asker folds them", () => {
    const form = parseElicitationForm(
      {
        properties: {
          region: { enum: ["eu", "us"], type: "string" },
          region_other: { title: "Second region", type: "string" },
        },
        type: "object",
      },
      "Where?",
    )!;
    expect(form.fields.map(({ custom, id }) => [id, custom])).toEqual([
      ["region", false],
      ["region_other", false],
    ]);
    expect(form.content({ region: ["eu"], region_other: ["ap"] })).toEqual({
      region: "eu",
      region_other: "ap",
    });
  });

  it.each([
    ["authToken", true],
    ["authtoken", true],
    ["api_key", true],
    ["client-secret", true],
    ["myAPIKey2", true],
    ["db.passwords", true],
    ["passwordconfirmation", true],
    ["tokenizer", false],
    ["secretary", false],
    ["max_tokens", false],
    ["keyboard", false],
  ])("keeps %s secret: %s, however it is asked", (id, secret) => {
    for (const property of [
      { type: "string" },
      { enum: ["a", "b"], type: "string" },
      { items: { type: "string" }, type: "array" },
      { type: "integer" },
      { type: "boolean" },
    ]) {
      const form = parseElicitationForm({ properties: { [id]: property }, type: "object" }, "Set");
      expect(form!.fields[0]!.secret, JSON.stringify(property)).toBe(secret);
    }
  });

  it("offers the choices that are there, whichever way the schema writes them", () => {
    const named = [
      { const: "a", title: "First" },
      { const: "b", title: "Second" },
    ];
    const choices = [
      { label: "First", value: "a" },
      { label: "Second", value: "b" },
    ];
    for (const items of [
      { anyOf: named, type: "string" },
      { oneOf: named, type: "string" },
      { anyOf: named },
    ]) {
      for (const property of [{ items, type: "array" }, items]) {
        const form = parseElicitationForm({ properties: { pick: property } }, "Pick");
        expect(form?.fields[0], JSON.stringify(property)).toMatchObject({ choices, custom: false });
        expect(form!.content({ pick: ["b"] })).toEqual({
          pick: "items" in property ? ["b"] : "b",
        });
      }
    }
  });

  it("takes typed text where the schema offers no choices, and nothing it cannot show truly", () => {
    const form = parseElicitationForm(
      {
        properties: { note: { title: "Note" }, tags: { items: { type: "string" }, type: "array" } },
      },
      "Describe",
    )!;
    expect(form.fields.map(({ choices, id }) => [id, choices])).toEqual([
      ["note", undefined],
      ["tags", undefined],
    ]);
    expect(form.content({ note: ["hello"], tags: ["one"] })).toEqual({
      note: "hello",
      tags: ["one"],
    });
    // What the schema says of an item holds for the one that is typed.
    const items = { format: "password", minLength: 3, type: "string" };
    const codes = parseElicitationForm({ properties: { codes: { items, type: "array" } } }, "Set")!;
    expect(codes.fields[0]!.secret).toBe(true);
    expect(codes.content({ codes: ["ab"] })).toBeUndefined();
    expect(codes.content({ codes: ["abc"] })).toEqual({ codes: ["abc"] });
    for (const property of [
      { items: false, type: "array" },
      { items: { type: "integer" }, type: "array" },
      { items: { type: "string" }, minItems: 2, type: "array" },
      { $ref: "#/$defs/region" },
      { anyOf: [{ type: "integer" }, { type: "null" }] },
    ])
      expect(
        parseElicitationForm({ properties: { value: property } }, "Set"),
        JSON.stringify(property),
      ).toBeUndefined();
  });
});
