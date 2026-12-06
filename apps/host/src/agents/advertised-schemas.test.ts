import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { agentTools, connectionToolSchema, isRemovedConnectionTool } from "@opensteer/agent-tools";
import { discover } from "@opensteer/agent-tools/discover";
import { advertisedJsonSchema } from "@opensteer/shared/advertisedJsonSchema";
import { expect, it } from "vitest";
import type { z } from "zod";
import { measureMcpContext } from "./agent-context-budget.test-support.js";

function assertProviderSafeSchema(name: string, schema: Record<string, unknown>) {
  const json = JSON.stringify(schema);
  expect(Buffer.byteLength(json, "utf8"), `${name} schema bytes`).toBeLessThanOrEqual(3_000);
  const walk = (node: unknown, unionDepth: number): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, unionDepth);
      return;
    }
    const rec = node as Record<string, unknown>;
    expect(rec, `${name} should not advertise oneOf`).not.toHaveProperty("oneOf");
    expect(rec, `${name} should not advertise const`).not.toHaveProperty("const");
    if (Array.isArray(rec.enum)) {
      expect(
        rec.enum.filter((item) => typeof item !== "string"),
        `${name} non-string enum values`,
      ).toEqual([]);
    }
    if (Array.isArray(rec.anyOf)) {
      expect(unionDepth, `${name} nested anyOf depth`).toBeLessThan(1);
      const keys = rec.anyOf.map((branch) => JSON.stringify(branch));
      expect(new Set(keys).size, `${name} duplicate anyOf branches`).toBe(keys.length);
    }
    for (const [key, value] of Object.entries(rec)) {
      walk(value, key === "anyOf" ? unionDepth + 1 : unionDepth);
    }
  };
  walk(schema, 0);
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
      assertProviderSafeSchema(spec.name, schema);
    }
    expect(context.toolsJson).not.toMatch(/"(?:pattern|\$schema)":/u);
  },
);
