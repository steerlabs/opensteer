import { createHash } from "node:crypto";
import { OpensteerError, type DeviceId } from "@opensteer/core";
import { pluginReads, type PluginCallResult } from "@opensteer/protocol";
import type { z } from "zod";

const ownToolInput = pluginReads["plugins.call"].input;

/** The Host binds the invocation's authority before handing it to this entry. */
export interface OwnPluginToolPrincipal {
  readonly call: (
    input: z.infer<typeof ownToolInput>,
    signal: AbortSignal | undefined,
    generation: number,
  ) => Promise<{ readonly result: PluginCallResult }>;
}

/** The call's result, the same as the owner's `plugins.call` answers in its `result`. */
export async function callOwnPluginTool(
  principal: OwnPluginToolPrincipal,
  pluginId: string,
  name: string,
  input: Record<string, unknown>,
  identity: {
    readonly version: number;
    /** The computer that answers, for a plugin on several. */
    readonly deviceId?: DeviceId;
    readonly generation: number;
    readonly operationKey: string;
    readonly signal?: AbortSignal;
  },
) {
  const parsed = ownToolInput.safeParse({
    pluginId,
    version: identity.version,
    ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
    tool: name,
    input,
    idempotencyKey: createHash("sha256")
      .update(JSON.stringify([pluginId, identity.generation, identity.operationKey]))
      .digest("hex"),
  });
  if (!parsed.success)
    throw new OpensteerError({
      code: "bad_request",
      message: "Invalid plugin tool call.",
    });
  const { result } = await principal.call(parsed.data, identity.signal, identity.generation);
  return result;
}
