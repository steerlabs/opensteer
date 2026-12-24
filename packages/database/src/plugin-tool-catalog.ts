import { outsideName } from "@opensteer/shared/outsideName";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  IntegrationToolMaterialSchema,
  type IntegrationToolCatalog,
  type IntegrationConnectionId,
} from "@opensteer/integration-core";
import { materializeToolCatalog } from "@opensteer/integration-core/tool-schemas";
import { OpensteerError } from "@opensteer/core";
import { sql, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
export async function prepareToolCatalog(
  transaction: Transaction<DatabaseSchema>,
  catalog: IntegrationToolCatalog,
  serverId: string,
  connectionId: IntegrationConnectionId | null,
): Promise<ReturnType<typeof materializeToolCatalog>> {
  const tools = catalog.tools.map((tool) => {
    const annotationTitle = tool.annotations?.title;
    const title =
      typeof tool.title === "string"
        ? outsideName(tool.title, 160) ||
          (typeof tool.name === "string" ? outsideName(tool.name, 160) : "") ||
          "Tool"
        : tool.title;
    const annotations =
      typeof annotationTitle === "string"
        ? { ...tool.annotations, title: outsideName(annotationTitle, 160) || title }
        : tool.annotations;
    const parsed = IntegrationToolMaterialSchema.safeParse({ ...tool, annotations, title });
    if (!parsed.success) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Integration tool ${tool.name} on server ${serverId} is invalid: ${parsed.error.message}`,
      });
    }
    if (Buffer.byteLength(parsed.data.name, "utf8") > 512) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Integration tool ${tool.name} on server ${serverId} has a name exceeding 512 bytes`,
      });
    }
    return parsed.data;
  });
  try {
    const definitions = Object.fromEntries(
      Object.entries(
        IntegrationToolMaterialSchema.shape.inputSchema.parse(catalog.definitions),
      ).map(([name, definition]) => [
        name,
        IntegrationToolMaterialSchema.shape.inputSchema.parse(definition),
      ]),
    );
    if (
      Object.keys(definitions).length > 0 &&
      tools.some((tool) => tool.connectionId !== connectionId)
    ) {
      throw new TypeError("A shared catalog must contain only tools in its exact connection scope");
    }
    const material = materializeToolCatalog({ definitions, tools });
    // jsonb text adds spaces and expands numbers; measure its actual representation
    // before any write so a PostgreSQL CHECK is never the first size guard.
    const documents = [
      material.definitions,
      ...material.tools.flatMap((tool) => [tool.inputSchema, tool.outputSchema, tool.annotations]),
    ];
    const sizes = await sql<{ bytes: number; ordinal: number }>`
      select octet_length(value::text) as bytes, ordinality::integer as ordinal
      from jsonb_array_elements(${jsonValue(documents)}) with ordinality
    `.execute(transaction);
    for (const { bytes, ordinal } of sizes.rows) {
      const limit = ordinal === 1 ? 8_388_608 : (ordinal - 2) % 3 === 2 ? 65_536 : 1_048_576;
      if (bytes <= limit) continue;
      const tool = material.tools[Math.floor((ordinal - 2) / 3)];
      throw new OpensteerError({
        code: "bad_request",
        message:
          ordinal === 1
            ? `Integration server ${serverId} definitions exceed ${limit} bytes`
            : `Integration tool ${tool!.name} on server ${serverId} exceeds the ${limit} byte document limit`,
      });
    }
    return material;
  } catch (error) {
    if (error instanceof OpensteerError) throw error;
    throw new OpensteerError({
      code: "bad_request",
      message: `Integration server ${serverId} has invalid tool material: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

export function toolIdentity(tool: {
  readonly connectionId: IntegrationConnectionId | null;
  readonly name: string;
  readonly target?: Readonly<Record<string, unknown>> | null | undefined;
}): string {
  return `${tool.connectionId ?? "deployment"}\0${
    tool.target ? `target\0${canonicalJson(tool.target)}` : `name\0${tool.name}`
  }`;
}
