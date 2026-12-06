import { expect, it } from "vitest";
import { advertisedJsonSchema } from "./advertisedJsonSchema.js";

// Failures: mutating full validation schemas, stripping named properties,
// dropping string constraints, or leaving dialect/regex/safe-integer noise.
it("removes dialect, regex, safe-integer, and non-string enum/const noise without mutating source", () => {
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
      openObj: {
        type: "object",
        additionalProperties: true,
        properties: { a: { type: "string" } },
      },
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
      openObj: { type: "object", properties: { a: { type: "string" } } },
      list: {
        type: "array",
        items: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      },
    },
    $defs: { pattern: { type: "string" } },
    required: ["pattern"],
  });
  expect(schema).toEqual(before);
});

// Failures: leaving nested oneOf/anyOf object unions unmerged, keeping redundant
// duplicate branches after pattern stripping, dropping required nulls, or
// keeping optional nulls.
it("recursively deduplicates unions, merges object unions, and drops optional nulls only", () => {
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
      optionalNullable: { anyOf: [{ type: "string" }, { type: "null" }] },
      requiredNullable: { anyOf: [{ type: "string" }, { type: "null" }] },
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
      group: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: { groupId: { type: "string" } },
            required: ["groupId"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: { name: { type: "string" } },
            required: ["name"],
          },
          { type: "null" },
        ],
      },
    },
    required: ["requiredNullable", "target", "group"],
  };
  const before = structuredClone(schema);
  expect(advertisedJsonSchema(schema)).toEqual({
    type: "object",
    additionalProperties: false,
    properties: {
      deviceId: { type: "string", description: "Computer ID" },
      optionalNullable: { type: "string" },
      requiredNullable: { anyOf: [{ type: "string" }, { type: "null" }] },
      target: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["page", "phone"] },
          url: { type: "string" },
          guest: { type: "boolean" },
          computerId: { type: "string", description: "Computer ID; omit for Home." },
        },
        required: ["kind"],
      },
      group: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              groupId: { type: "string" },
              name: { type: "string" },
            },
          },
          { type: "null" },
        ],
      },
    },
    required: ["requiredNullable", "target", "group"],
  });
  expect(schema).toEqual(before);
});

it("merges a root object union into one object", () => {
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
      access: { type: "string", enum: ["read", "read-write"], description: "app access" },
      reason: { type: "string" },
      kind: { enum: ["computer-app"] },
      target: { type: "string" },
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
});
