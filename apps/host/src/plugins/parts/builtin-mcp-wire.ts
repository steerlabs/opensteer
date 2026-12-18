import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { ComputerAppOperationSchema, type ComputerAppOperation } from "@opensteer/integration-core";
import {
  ComputerAppErrorCodeSchema,
  type ComputerAppFiles,
  type ComputerAppErrorCode,
} from "@opensteer/protocol";
import { z } from "zod";

/**
 * What a plugin that comes with a device says over MCP, as the Home reads it. Apart from the
 * session that carries it, so `builtin-mcp-wire.test.ts` can read the Swift responder's own
 * answers with it.
 */
const failure = z.object({
  error: z.object({
    code: ComputerAppErrorCodeSchema.or(z.literal("unavailable")),
    message: z.string().min(1).max(16_384),
  }),
});

export async function listDeviceTools(
  client: Pick<Client, "request">,
  options: RequestOptions,
): Promise<ComputerAppOperation[]> {
  const { tools } = await client.request({ method: "tools/list" }, ListToolsResultSchema, options);
  const names = new Set<string>();
  return tools.map((tool) => {
    if (names.has(tool.name) || names.size >= 64) throw new Error("Invalid device tool list");
    names.add(tool.name);
    return ComputerAppOperationSchema.parse({
      name: tool.name,
      title: tool.title ?? tool.name,
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? null,
      effect: tool.annotations?.readOnlyHint === true ? "read" : "write",
    });
  });
}

export type BuiltinToolOutcome =
  | { readonly kind: "ok"; readonly value: Record<string, unknown> }
  | {
      readonly kind: "error";
      readonly code: ComputerAppErrorCode | "lost" | "offline";
      readonly message: string;
    };

export async function callDeviceTool(
  client: Pick<Client, "request">,
  call: {
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly files?: ComputerAppFiles | undefined;
  },
  options: RequestOptions,
): Promise<BuiltinToolOutcome> {
  // The SDK's callTool checks even a structured error against the success schema.
  // Parse the envelope first so a permission refusal reaches the usual setup path.
  const answer = await client.request(
    {
      method: "tools/call",
      params: {
        name: call.name,
        arguments: { ...call.arguments },
        ...(call.files ? { _meta: { "opensteer/files": call.files } } : {}),
      },
    },
    CallToolResultSchema,
    options,
  );
  if (answer.isError) {
    const { error } = failure.parse(answer.structuredContent);
    return {
      kind: "error",
      code: error.code === "unavailable" ? "failed" : error.code,
      message: error.message,
    };
  }
  return { kind: "ok", value: z.record(z.string(), z.json()).parse(answer.structuredContent) };
}
