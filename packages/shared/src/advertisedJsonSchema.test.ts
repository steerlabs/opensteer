import { expect, it } from "vitest";
import { z } from "zod";
import { advertisedJsonSchema } from "./advertisedJsonSchema.js";

// Failures: mutating full validation schemas, stripping named properties,
// dropping meaningful nullable branches, or leaving dialect/regex/safe-integer noise.
it("keeps literals that are not strings only where no gateway gets the schema", () => {
  const schema = z.toJSONSchema(
    z.strictObject({ guest: z.literal(true), size: z.union([z.literal(1), z.literal(2)]) }),
  );
  expect(advertisedJsonSchema(schema).properties).toEqual({
    guest: { type: "boolean" },
    size: { type: "number" },
  });
  expect(advertisedJsonSchema(schema, { allLiterals: true }).properties).toEqual({
    guest: { type: "boolean", enum: [true] },
    size: {
      anyOf: [
        { type: "number", enum: [1] },
        { type: "number", enum: [2] },
      ],
    },
  });
});

it("removes dialect, regex, safe-integer, non-string const/enum, and definitions noise without mutating source", () => {
  const schema = {
    $schema: "dialect",
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", pattern: "^x$", minLength: 1, maxLength: 5, default: "x" },
      $schema: {
        type: "integer",
        minimum: Number.MIN_SAFE_INTEGER,
        maximum: Number.MAX_SAFE_INTEGER,
      },
      flag: { type: "boolean", const: true },
      tag: { type: "string", const: "page" },
      numEnum: { type: "number", enum: [1, 2, 3] },
      mixedEnum: { enum: ["a", 2, "b"] },
      openObj: {
        type: "object",
        additionalProperties: true,
        properties: { a: { type: "string" } },
      },
      beforeMessageId: { anyOf: [{ type: "string", pattern: "^msg_" }, { type: "null" }] },
      list: {
        type: "array",
        items: { anyOf: [{ type: "string", pattern: "x", format: "date-time" }, { type: "null" }] },
      },
    },
    $defs: { pattern: { type: "string", pattern: "x" } },
    required: ["pattern"],
  };
  const before = structuredClone(schema);
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", minLength: 1, maxLength: 5, default: "x" },
      $schema: { type: "integer" },
      flag: { type: "boolean" },
      tag: { type: "string", enum: ["page"] },
      numEnum: { type: "number" },
      mixedEnum: { enum: ["a", "b"] },
      openObj: { type: "object", properties: { a: { type: "string" } } },
      // Optional nullable fields keep `null` so explicit null semantics (e.g. move to end) stay expressible.
      beforeMessageId: { anyOf: [{ type: "string" }, { type: "null" }] },
      list: {
        type: "array",
        items: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      },
    },
    required: ["pattern"],
  });
  expect(schema).toEqual(before);
});

// Failures: leaving redundant duplicate branches after pattern stripping, losing
// per-variant required fields inside nested object unions, or flattening nested unions lossily.
it("deduplicates redundant union branches while preserving nested discriminated unions intact", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      deviceId: {
        anyOf: [
          { type: "string", pattern: "^dev_" },
          { type: "string", pattern: "^rnr_" },
        ],
        description: "Computer ID",
      },
      target: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", const: "page" },
              url: { type: "string" },
              guest: { type: "boolean", const: true },
              computerId: {
                anyOf: [
                  { type: "string", pattern: "^dev_" },
                  { type: "string", pattern: "^rnr_" },
                ],
                description: "Computer ID; omit for Home.",
              },
            },
            required: ["kind", "url", "guest"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", const: "phone" },
              computerId: {
                anyOf: [
                  { type: "string", pattern: "^dev_" },
                  { type: "string", pattern: "^rnr_" },
                ],
                description: "Computer ID.",
              },
            },
            required: ["kind", "computerId"],
          },
        ],
      },
    },
    required: ["target"],
  };
  const before = structuredClone(schema);
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    additionalProperties: false,
    properties: {
      deviceId: { type: "string", description: "Computer ID" },
      target: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["page"] },
              url: { type: "string" },
              guest: { type: "boolean" },
              computerId: { type: "string", description: "Computer ID; omit for Home." },
            },
            required: ["kind", "url", "guest"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["phone"] },
              computerId: { type: "string", description: "Computer ID." },
            },
            required: ["kind", "computerId"],
          },
        ],
      },
    },
    required: ["target"],
  });
  expect(schema).toEqual(before);
});

it("merges a root object union into one object and keeps nested unions intact", () => {
  const schema = {
    type: "object",
    description: "root",
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        properties: {
          integration: { type: "string" },
          access: { type: "string", enum: ["read", "read-write"] },
          reason: { type: "string" },
        },
        required: ["integration", "access", "reason"],
      },
      {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { const: "computer-app" },
          access: { type: "string", enum: ["read", "read-write"], description: "app access" },
          reason: { type: "string" },
          target: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["kind", "access", "reason"],
      },
    ],
  };
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    description: "root",
    additionalProperties: false,
    properties: {
      integration: { type: "string" },
      access: {
        anyOf: [
          { type: "string", enum: ["read", "read-write"] },
          { type: "string", enum: ["read", "read-write"], description: "app access" },
        ],
      },
      reason: { type: "string" },
      kind: { enum: ["computer-app"] },
      target: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
    required: ["access", "reason"],
  });
  const open = advertisedJsonSchema({
    anyOf: [
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      { type: "object", additionalProperties: false, properties: { b: { type: "number" } } },
    ],
  });
  expect(open).toEqual({
    type: "object",
    properties: { a: { type: "string" }, b: { type: "number" } },
  });
});

it("refuses a root it cannot advertise as one object", () => {
  expect(() =>
    advertisedJsonSchema({ oneOf: [{ type: "object", properties: {} }, { type: "string" }] }),
  ).toThrow(/root union/u);
  expect(() =>
    advertisedJsonSchema({ type: "object", allOf: [{ type: "object", properties: {} }] }),
  ).toThrow(/root/u);
  expect(() =>
    advertisedJsonSchema({
      type: "object",
      properties: { a: { type: "string" } },
      oneOf: [{ type: "object", properties: {} }],
    }),
  ).toThrow(/root union/u);
  expect(() => advertisedJsonSchema({ anyOf: [{ type: "object", properties: {} }, {}] })).toThrow(
    /root union/u,
  );
});

// Failures: advertising a cyclic `definitions` graph (OpenCode/Muse: "Recursive JSON schemas are not
// currently supported"), unrolling one level of recursion, losing the description beside a
// collapsed `$ref`, or leaving the draft-7 `allOf: [{ $ref }]` wrapper behind.
it("collapses Zod z.json() recursion at its entry point, including draft-7 allOf wrappers", () => {
  const schema = z.toJSONSchema(
    z.strictObject({
      bare: z.json(),
      described: z.json().describe("Any JSON value."),
      optional: z.json().optional(),
      nullable: z.json().nullable().describe("JSON or null."),
      record: z.record(z.string(), z.json()),
      list: z.array(z.json()).max(3),
    }),
    { target: "draft-7", io: "input" },
  ) as Record<string, unknown>;
  expect(JSON.stringify(schema)).toContain('"$ref":"#/definitions/__schema');
  const before = structuredClone(schema);
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    properties: {
      bare: {},
      described: { description: "Any JSON value." },
      optional: {},
      nullable: { description: "JSON or null." },
      record: { type: "object" },
      list: { type: "array", maxItems: 3, items: {} },
    },
    required: ["bare", "described", "nullable", "record", "list"],
    additionalProperties: false,
  });
  expect(schema).toEqual(before);
});

it("collapses a root-recursive $ref and mutually recursive definitions, keeping siblings", () => {
  expect(
    advertisedJsonSchema({
      type: "object",
      properties: {
        name: { type: "string" },
        child: { $ref: "#", description: "Same shape, nested." },
        ping: { $ref: "#/$defs/ping" },
      },
      $defs: {
        ping: { type: "object", properties: { pong: { $ref: "#/$defs/pong" } } },
        pong: { type: "object", properties: { ping: { $ref: "#/$defs/ping" } } },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      name: { type: "string" },
      child: { description: "Same shape, nested." },
      ping: {},
    },
  });
});

// Failures: misreading RFC 6901 escapes, dropping siblings beside an inlined `$ref`, leaving
// `$defs`/`definitions` behind, or collapsing a definition that only uses a recursive one.
it("inlines non-recursive local refs with RFC 6901 escapes and sibling keywords", () => {
  const schema = {
    type: "object",
    properties: {
      slashed: { $ref: "#/$defs/a~1b", description: "Slash key." },
      tilded: { $ref: "#/definitions/c~0d" },
      chained: { $ref: "#/definitions/alias" },
      indexed: { $ref: "#/properties/slashed" },
      wrapper: { $ref: "#/definitions/wrapper" },
      missing: { $ref: "#/definitions/nope", description: "Unresolvable." },
      remote: { $ref: "https://example.com/schema.json" },
    },
    $defs: { "a/b": { type: "string", maxLength: 9, description: "Target text." } },
    definitions: {
      "c~d": { type: "integer", minimum: 1 },
      alias: { $ref: "#/definitions/c~0d", description: "Alias." },
      tree: { type: "array", items: { $ref: "#/definitions/tree" } },
      wrapper: {
        type: "object",
        properties: { tree: { $ref: "#/definitions/tree" }, n: { $ref: "#/definitions/c~0d" } },
      },
    },
  };
  const before = structuredClone(schema);
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    properties: {
      slashed: { type: "string", maxLength: 9, description: "Slash key." },
      tilded: { type: "integer", minimum: 1 },
      chained: { type: "integer", minimum: 1, description: "Alias." },
      indexed: { type: "string", maxLength: 9, description: "Slash key." },
      wrapper: {
        type: "object",
        properties: { tree: {}, n: { type: "integer", minimum: 1 } },
      },
      missing: { description: "Unresolvable." },
      remote: {},
    },
  });
  expect(schema).toEqual(before);
});

// Failures: treating data (`default`, property names) as schema keywords.
it("leaves defaults and properties named like schema keywords untouched", () => {
  const fallback = { $ref: "#", definitions: { x: 1 }, propertyNames: true, format: "uri" };
  expect(
    advertisedJsonSchema({
      type: "object",
      properties: {
        definitions: { type: "string", default: "#/definitions/x" },
        $ref: { type: "string" },
        $defs: { type: "object", default: fallback },
        propertyNames: { type: "boolean" },
      },
      required: ["$ref"],
    }),
  ).toEqual({
    type: "object",
    properties: {
      definitions: { type: "string", default: "#/definitions/x" },
      $ref: { type: "string" },
      $defs: { type: "object", default: fallback },
      propertyNames: { type: "boolean" },
    },
    required: ["$ref"],
  });
});

it("strips open additionalProperties, propertyNames, and non-date-time formats", () => {
  expect(
    advertisedJsonSchema({
      type: "object",
      additionalProperties: {},
      properties: {
        env: {
          type: "object",
          propertyNames: { type: "string", minLength: 1, maxLength: 64 },
          additionalProperties: { type: "string", maxLength: 100 },
        },
        tags: { type: "object", propertyNames: { type: "string" }, additionalProperties: true },
        url: { type: "string", format: "uri", maxLength: 2048 },
        email: { type: "string", format: "email" },
        at: { type: "string", format: "date-time" },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      env: { type: "object", additionalProperties: { type: "string", maxLength: 100 } },
      tags: { type: "object" },
      url: { type: "string", maxLength: 2048 },
      email: { type: "string" },
      at: { type: "string", format: "date-time" },
    },
  });
});

// Failures: advertising exclusive bounds strict validators reject, rounding a float bound,
// loosening an existing tighter inclusive bound, or emitting an unsafe integer bound.
it("rewrites integer exclusive bounds as inclusive ones and drops the rest", () => {
  expect(
    advertisedJsonSchema({
      type: "object",
      properties: {
        version: z.toJSONSchema(z.number().int().positive()),
        below: { type: "integer", exclusiveMaximum: 10, maximum: 5 },
        both: { type: "integer", exclusiveMinimum: -1, exclusiveMaximum: 100 },
        floor: { type: "integer", exclusiveMinimum: Number.MIN_SAFE_INTEGER - 1 },
        edge: { type: "integer", exclusiveMaximum: Number.MAX_SAFE_INTEGER + 1 },
        halfInt: { type: "integer", exclusiveMinimum: 0.5 },
        ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1, maximum: 2 },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      version: { type: "integer", minimum: 1 },
      below: { type: "integer", maximum: 5 },
      both: { type: "integer", minimum: 0, maximum: 99 },
      floor: { type: "integer" },
      edge: { type: "integer" },
      halfInt: { type: "integer" },
      ratio: { type: "number", maximum: 2 },
    },
  });
});

it("handles percent-encoded pointers, boolean ref targets, sibling conflicts, and DAG budgets", () => {
  expect(
    advertisedJsonSchema({
      type: "object",
      properties: {
        spaced: { $ref: "#/$defs/A%20B" },
        triviallyTrue: { description: "Always allowed.", allOf: [true] },
        neverBranch: { anyOf: [{ type: "string" }, { $ref: "#/$defs/never" }] },
        incompatibleRef: {
          $ref: "#/$defs/strictX",
          type: "object",
          properties: { y: { type: "number" } },
        },
        incompatibleAllOf: {
          type: "object",
          properties: { y: { type: "number" } },
          allOf: [
            {
              type: "object",
              properties: { x: { type: "string" } },
              required: ["x"],
              additionalProperties: false,
            },
          ],
        },
      },
      $defs: {
        "A B": { type: "string", minLength: 1 },
        never: false,
        strictX: {
          type: "object",
          properties: { x: { type: "string" } },
          required: ["x"],
          additionalProperties: false,
        },
      },
    }),
  ).toEqual({
    type: "object",
    properties: {
      spaced: { type: "string", minLength: 1 },
      triviallyTrue: { description: "Always allowed." },
      neverBranch: { type: "string" },
      incompatibleRef: { type: "object", properties: { y: { type: "number" } } },
      incompatibleAllOf: {
        type: "object",
        properties: { y: { type: "number" } },
        allOf: [
          {
            type: "object",
            properties: { x: { type: "string" } },
            required: ["x"],
            additionalProperties: false,
          },
        ],
      },
    },
  });

  // A deep acyclic DAG of refs cannot trigger exponential blowup.
  const defs: Record<string, unknown> = { d0: { type: "string" } };
  for (let i = 1; i <= 16; i++) {
    defs[`d${i}`] = {
      type: "object",
      properties: { a: { $ref: `#/$defs/d${i - 1}` }, b: { $ref: `#/$defs/d${i - 1}` } },
    };
  }
  const expanded = advertisedJsonSchema({
    type: "object",
    properties: { root: { $ref: "#/$defs/d16" } },
    $defs: defs,
  });
  expect(JSON.stringify(expanded).length).toBeLessThan(32_000);
});
