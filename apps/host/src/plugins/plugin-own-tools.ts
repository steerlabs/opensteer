import { createHash } from "node:crypto";
import { OpensteerError } from "@opensteer/core";
import { pluginReads } from "@opensteer/protocol";
import type { z } from "zod";
import { withPluginToolSlot } from "./plugin-home-tools.js";

const ownToolInput = pluginReads["plugins.call"].input;

/** The Host binds the invocation's authority before handing it to this entry. */
export interface OwnPluginToolPrincipal {
  readonly call: (
    input: z.infer<typeof ownToolInput>,
    signal: AbortSignal | undefined,
    generation: number,
  ) => Promise<{ readonly result: unknown }>;
}

export async function callOwnPluginTool(
  principal: OwnPluginToolPrincipal,
  pluginId: string,
  name: string,
  input: Record<string, unknown>,
  identity: {
    readonly version: number;
    readonly generation: number;
    readonly operationKey: string;
    readonly signal?: AbortSignal;
  },
) {
  const parsed = ownToolInput.safeParse({
    pluginId,
    version: identity.version,
    tool: name,
    input,
    idempotencyKey: createHash("sha256")
      .update(JSON.stringify([pluginId, identity.generation, identity.operationKey]))
      .digest("hex"),
  });
  if (!parsed.success)
    throw new OpensteerError({
      code: "bad_request",
      message: parsed.error.issues[0]?.message ?? "Invalid plugin tool call.",
    });
  return withPluginToolSlot(pluginId, async () => {
    const { result } = await principal.call(parsed.data, identity.signal, identity.generation);
    return result;
  });
}
