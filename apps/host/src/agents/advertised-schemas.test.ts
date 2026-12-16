import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { agentTools, connectionToolSchema, isRemovedConnectionTool } from "@opensteer/agent-tools";
import { discover } from "@opensteer/agent-tools/discover";
import { advertisedJsonSchema } from "@opensteer/shared/advertisedJsonSchema";
import { expect, it } from "vitest";
import type { z } from "zod";
import { measureMcpContext } from "./agent-context-budget.test-support.js";

const schemaMapKeywords = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const schemaArrayKeywords = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValueKeywords = new Set([
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

function assertCompactSchema(name: string, schema: Record<string, unknown>) {
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    expect(rec, `${name} should normalize oneOf to anyOf`).not.toHaveProperty("oneOf");
    expect(rec, `${name} should not advertise pattern`).not.toHaveProperty("pattern");
    expect(rec, `${name} should not advertise $schema`).not.toHaveProperty("$schema");
    if (Array.isArray(rec.enum)) {
      expect(
        rec.enum.filter((item) => typeof item !== "string"),
        `${name} non-string enum values`,
      ).toEqual([]);
    }
    if (Array.isArray(rec.anyOf)) {
      const keys = rec.anyOf.map((branch) => JSON.stringify(branch));
      expect(new Set(keys).size, `${name} duplicate anyOf branches`).toBe(keys.length);
    }
    for (const [key, value] of Object.entries(rec)) {
      if (
        schemaMapKeywords.has(key) &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        for (const child of Object.values(value)) walk(child);
      } else if (schemaArrayKeywords.has(key) && Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (schemaValueKeywords.has(key)) {
        walk(value);
      }
    }
  };
  walk(schema);
}

it.each(["run", "program", "connection"] as const)(
  "advertises compact schemas for %s callers with full input validation",
  async (kind) => {
    const context = await measureMcpContext(kind);
    const listed = JSON.parse(context.toolsJson) as {
      name: string;
      inputSchema: Record<string, unknown>;
    }[];
    const specs = (kind === "connection" ? [...agentTools, discover] : agentTools).filter(
      (t) =>
        t.callers.some((c) => c === kind) &&
        // This fixture is full access. The script route is for tasks that need review.
        (kind === "connection" || t.name !== "browser_use") &&
        !(kind === "connection" && isRemovedConnectionTool(t.name)),
    );
    expect(listed.map((t) => t.name)).toEqual(specs.map((t) => t.name));
    for (const spec of specs) {
      const schema = listed.find((t) => t.name === spec.name)!.inputSchema;
      const input: z.ZodObject = spec.input;
      const expected = advertisedJsonSchema(
        kind === "connection"
          ? connectionToolSchema(spec, { scope: "everything" })
          : toJsonSchemaCompat(
              "operationId" in input.shape ? input.omit({ operationId: true }) : input,
              {
                strictUnions: true,
                pipeStrategy: "input",
              },
            ),
      );
      expect(schema).toEqual(expected);
      expect(schema.type).toBe("object");
      expect(Object.keys(schema)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(?:oneOf|anyOf|allOf)$/u)]),
      );
      assertCompactSchema(spec.name, schema);
    }
    if (kind === "run") {
      // Lossless checks: nullable optional fields and per-variant union requirements survive intact.
      const queueSchema = listed.find((t) => t.name === "opensteer_task_queue")!.inputSchema as {
        properties: { beforeMessageId: { anyOf?: unknown[] } };
      };
      expect(queueSchema.properties.beforeMessageId.anyOf).toEqual([
        { type: "string" },
        { type: "null" },
      ]);
      const tabOpenSchema = listed.find((t) => t.name === "tab_open")!.inputSchema as {
        properties: { target: { anyOf?: { required?: string[] }[] } };
      };
      expect(
        tabOpenSchema.properties.target.anyOf?.some((v) => v.required?.includes("pluginId")),
      ).toBe(true);
    }
    expect(context.toolsJson).not.toMatch(/"(?:pattern|\$schema)":/u);
  },
);
