import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import {
  agentTools,
  connectionToolSchema,
  isRemovedConnectionTool,
  toolsFor,
} from "@opensteer/agent-tools";
import { discover } from "@opensteer/agent-tools/discover";
import {
  advertisedJsonSchema,
  schemaArrayKeywords,
  schemaMapKeywords,
  schemaValueKeywords,
} from "@opensteer/shared/advertisedJsonSchema";
import { isRecord } from "@opensteer/shared/isRecord";
import { expect, it } from "vitest";
import {
  TOOL_CALL,
  TOOL_SEARCH,
  toolCallDefinition,
  toolSearchDefinition,
} from "../mcp/tool-exposure.js";
import { measureMcpContext } from "./agent-context-budget.test-support.js";

/**
 * The provider-portable JSON Schema subset every advertised tool input must stay inside.
 * Strict validators (Gemini, OpenCode gateways) reject the rest: `$ref`/`definitions` cycles,
 * `propertyNames`, `const`, exclusive bounds, `oneOf`/`allOf`, and most `format`s.
 */
const portableKeywords = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "description",
  "enum",
  "anyOf",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "default",
  "format",
]);
const portableFormats = new Set(["date-time"]);
const jsonTypes = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

/** Every place `schema` leaves the portable subset, as JSON-Pointer-like paths. */
function unportable(schema: unknown, at = "#"): string[] {
  if (!isRecord(schema)) return [`${at} is ${JSON.stringify(schema)}, not a schema object`];
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    const here = `${at}/${key}`;
    if (!portableKeywords.has(key)) found.push(`${here} is not a portable keyword`);
    if (key === "type" && !jsonTypes.has(value as string)) found.push(`${here} is not one type`);
    if (key === "format" && !portableFormats.has(value as string)) found.push(`${here}=${value}`);
    if (key === "enum" && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
      found.push(`${here} holds non-string values`);
    }
    if (key === "anyOf" && Array.isArray(value)) {
      const branches = value.map((branch) => JSON.stringify(branch));
      if (new Set(branches).size !== branches.length) found.push(`${here} repeats a branch`);
    }
    if (key === "additionalProperties" && value === false) continue;
    if (schemaMapKeywords.has(key) && isRecord(value)) {
      for (const [name, child] of Object.entries(value)) {
        found.push(...unportable(child, `${here}/${name}`));
      }
    } else if (schemaArrayKeywords.has(key) && Array.isArray(value)) {
      value.forEach((child, index) => found.push(...unportable(child, `${here}/${index}`)));
    } else if (schemaValueKeywords.has(key)) {
      found.push(...unportable(value, here));
    }
  }
  return found;
}

function assertPortableTool(tool: { name: string; inputSchema: Record<string, unknown> }) {
  expect(unportable(tool.inputSchema), tool.name).toEqual([]);
  expect(tool.inputSchema.type, tool.name).toBe("object");
  expect(tool.inputSchema, tool.name).not.toHaveProperty("anyOf");
}

it("keeps the guard's own keyword walk honest", () => {
  expect(
    unportable({
      type: "object",
      properties: {
        $ref: { type: "string" },
        pattern: { type: "string", format: "date-time" },
        json: { $ref: "#/definitions/x" },
        when: { type: "string", format: "uri" },
        list: { type: "array", items: { type: ["string", "null"] } },
        map: { type: "object", additionalProperties: { const: true }, propertyNames: {} },
        flag: { anyOf: [{ type: "boolean" }, { type: "boolean" }] },
        open: { type: "object", additionalProperties: true },
      },
      definitions: {},
    }),
  ).toEqual([
    "#/properties/json/$ref is not a portable keyword",
    "#/properties/when/format=uri",
    "#/properties/list/items/type is not one type",
    "#/properties/map/additionalProperties/const is not a portable keyword",
    "#/properties/map/propertyNames is not a portable keyword",
    "#/properties/flag/anyOf repeats a branch",
    "#/properties/open/additionalProperties is true, not a schema object",
    "#/definitions is not a portable keyword",
  ]);
});

it.each(["run", "program", "connection"] as const)(
  "advertises only portable schemas for %s callers with full input validation",
  async (kind) => {
    const context = await measureMcpContext(kind);
    expect(context.tools.filter((tool) => "outputSchema" in tool).map((t) => t.name)).toEqual([]);
    const listed = context.tools as { name: string; inputSchema: Record<string, unknown> }[];
    const specs = (kind === "connection" ? [...agentTools, discover] : agentTools).filter(
      (t) =>
        t.callers.some((c) => c === kind) &&
        // This fixture is full access. The script route is for tasks that need review.
        (kind === "connection" || t.name !== "browser_use") &&
        !(kind === "connection" && isRemovedConnectionTool(t.name)),
    );
    expect(listed.map((t) => t.name)).toEqual(specs.map((t) => t.name));
    const offered = toolsFor({
      kind,
      accessMode: "full-access",
      ...(kind === "connection" ? { grant: { scope: "everything" as const } } : {}),
    });
    for (const spec of specs) {
      const tool = listed.find((t) => t.name === spec.name)!;
      const advertised = offered.find((t) => t.name === spec.name)!.advertisedInputSchema;
      expect(tool.inputSchema).toEqual(
        advertisedJsonSchema(
          kind === "connection"
            ? connectionToolSchema(spec, { scope: "everything" })
            : (advertised ??
                toJsonSchemaCompat(spec.input, { strictUnions: true, pipeStrategy: "input" })),
        ),
      );
      assertPortableTool(tool);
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
  },
);

it("advertises only portable schemas through the deferred proxy", async () => {
  const context = await measureMcpContext("run", { toolExposure: "deferred-proxy" });
  expect(context.tools.filter((tool) => "outputSchema" in tool).map((t) => t.name)).toEqual([]);
  const listed = context.tools as { name: string; inputSchema: Record<string, unknown> }[];
  expect(listed.find((t) => t.name === TOOL_SEARCH)?.inputSchema).toEqual(
    toolSearchDefinition.inputSchema,
  );
  expect(listed.find((t) => t.name === TOOL_CALL)?.inputSchema).toEqual(
    toolCallDefinition.inputSchema,
  );
  for (const tool of listed) assertPortableTool(tool);
});

// The three tools whose `z.json()` inputs once advertised a cyclic `#/definitions/__schema0`.
it("advertises formerly recursive JSON inputs as unconstrained values", async () => {
  const context = await measureMcpContext("run");
  const schemaOf = (name: string) =>
    (context.tools as { name: string; inputSchema: Record<string, unknown> }[]).find(
      (tool) => tool.name === name,
    )!.inputSchema as { properties: Record<string, unknown> };
  const call = {
    type: "object",
    properties: { path: { type: "string", minLength: 1, maxLength: 256 }, input: {} },
    required: ["path", "input"],
    additionalProperties: false,
  };
  expect(schemaOf("plugin_call").properties.calls).toEqual({
    anyOf: [call, { type: "array", minItems: 1, maxItems: 100, items: call }],
  });

  const resourceBranches = (
    schemaOf("opensteer_plugin_resource_update").properties.change as {
      anyOf: Record<string, unknown>[];
    }
  ).anyOf;
  const workflowStart = resourceBranches.find(
    (branch) =>
      (branch.properties as { action?: { enum?: string[] } }).action?.enum?.[0] ===
      "workflow.start",
  );
  expect(workflowStart).toEqual({
    type: "object",
    properties: {
      action: { type: "string", enum: ["workflow.start"] },
      workflow: { type: "string", minLength: 1, maxLength: 256 },
      input: {},
      key: { type: "string", minLength: 1, maxLength: 256 },
    },
    required: ["action", "workflow", "input", "key"],
    additionalProperties: false,
  });

  const responseBranches = (
    schemaOf("opensteer_request_answer").properties.response as {
      anyOf: Record<string, unknown>[];
    }
  ).anyOf;
  const form = responseBranches.find(
    (branch) => (branch.properties as { kind?: { enum?: string[] } }).kind?.enum?.[0] === "form",
  );
  const external = responseBranches.find(
    (branch) =>
      (branch.properties as { kind?: { enum?: string[] } }).kind?.enum?.[0] === "external",
  );
  expect(form).toEqual({
    type: "object",
    properties: {
      answers: {
        type: "object",
        additionalProperties: {
          type: "array",
          maxItems: 100,
          items: { type: "string", maxLength: 100_000 },
        },
      },
      kind: { type: "string", enum: ["form"] },
    },
    required: ["answers", "kind"],
    additionalProperties: false,
  });
  expect(external).toEqual({
    type: "object",
    properties: {
      kind: { type: "string", enum: ["external"] },
      value: { type: "object" },
    },
    required: ["kind"],
    additionalProperties: false,
  });
});
