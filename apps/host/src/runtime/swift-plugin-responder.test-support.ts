import { z } from "zod";
import type { HostToIntegrationsModuleMessage } from "@opensteer/protocol";
import type { openAuxiliaryStream } from "./computer-apps.test-support.js";
import { readFileSync } from "node:fs";
import type { AppleDataPluginsMcpParams } from "@opensteer/protocol";

/** One entry of the tool tables the Mac's and the iPhone's Swift packages embed. */
export interface SwiftPluginTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Json;
  readonly outputSchema?: Json;
  readonly readOnly: boolean;
}
type Json = Readonly<Record<string, unknown>>;
export type SwiftPluginTools = Readonly<Record<string, readonly SwiftPluginTool[]>>;

/** What a provider throws there: `HelperError`, in the helper's own codes. */
export class SwiftHelperError extends Error {
  readonly code: string;
  readonly remedy: string | undefined;
  constructor(code: string, message: string, remedy?: string) {
    super(message);
    this.code = code;
    this.remedy = remedy;
  }
}

const table = (file: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../../${file}`, import.meta.url), "utf8"),
  ) as SwiftPluginTools;

/** The very tables Opensteer Apple Data serves. */
export const macPluginTools: SwiftPluginTools = {
  ...table("packages/apple-data/Sources/OpensteerAppleData/Resources/tools.json"),
  ...table(
    "apps/desktop/native/apple-data-helper/Sources/AppleDataHelperKit/Resources/apple-messages-tools.json",
  ),
};

const iphonePluginTools: SwiftPluginTools = {
  ...table("packages/apple-data/Sources/OpensteerAppleData/Resources/tools.json"),
  ...JSON.parse(
    readFileSync(
      new URL(
        "../../../../apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphonePluginTools.generated.swift",
        import.meta.url,
      ),
      "utf8",
    )
      .split('#"""')[1]!
      .split('"""#')[0]!,
  ),
};

export type SwiftPluginCall = (call: {
  readonly pluginId: string;
  readonly tool: string;
  readonly arguments: Json;
  readonly scratchDirectory: string | undefined;
}) => unknown;

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

/**
 * `PluginMCPResponder.swift`, for a test without a Swift build: the same answer to the same
 * message. `plugins/parts/builtin-mcp-wire.test.ts` holds it to the real responder's bytes, so a Home
 * or a Runner tested against it is tested against what the Mac sends.
 */
export function swiftPluginResponse(
  { message, pluginId, scratchDirectory }: AppleDataPluginsMcpParams,
  tools: SwiftPluginTools,
  serverVersion: string,
  call: SwiftPluginCall,
): Json | null {
  const { id, method, params } = message as {
    readonly id?: string | number;
    readonly method: string;
    readonly params?: Json;
  };
  if (id === undefined) return null;
  const result = (result: Json) => ({ jsonrpc: "2.0", id, result });
  const error = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
  const served = tools[pluginId];
  if (!served) return error(-32602, `Unknown plugin: ${pluginId}`);
  switch (method) {
    case "initialize": {
      const requested = String(params?.protocolVersion);
      return result({
        protocolVersion: supportedVersions.includes(requested) ? requested : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: pluginId, version: serverVersion },
      });
    }
    case "ping":
      return result({});
    case "tools/list":
      return result({
        tools: served.map(({ readOnly, ...tool }) => ({
          ...tool,
          annotations: { readOnlyHint: readOnly },
        })),
      });
    case "tools/call": {
      const name = String(params?.name);
      if (!served.some((tool) => tool.name === name)) return error(-32602, `Unknown tool: ${name}`);
      try {
        const value = call({
          pluginId,
          tool: name,
          arguments: (params?.arguments ?? {}) as Json,
          scratchDirectory,
        });
        return result({
          content: [{ type: "text", text: "The result is in structuredContent." }],
          structuredContent: value,
        });
      } catch (failure) {
        if (!(failure instanceof SwiftHelperError)) throw failure;
        const { code, message, remedy } = failure;
        return result({
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { error: { code, message, ...(remedy ? { remedy } : {}) } },
        });
      }
    }
    default:
      return error(-32601, `Method not found: ${method}`);
  }
}

export function answerPhonePlugins(
  stream: Awaited<ReturnType<typeof openAuxiliaryStream>>,
  call: SwiftPluginCall,
  frames: string[] = [],
) {
  const sessions = new Map<string, string>();
  stream.socket.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as HostToIntegrationsModuleMessage;
    frames.push(frame.type);
    if (frame.type === "host.integrations.mcp.open" && frame.launch.type === "builtin") {
      sessions.set(frame.sessionId, frame.launch.pluginId);
      stream.socket.send(
        JSON.stringify({
          ...stream.fence,
          sessionId: frame.sessionId,
          type: "runner.integrations.mcp.opened",
        }),
      );
    } else if (frame.type === "host.integrations.mcp.message") {
      const pluginId = sessions.get(frame.sessionId)!;
      const message = swiftPluginResponse(
        { pluginId, message: z.record(z.string(), z.json()).parse(frame.message) },
        iphonePluginTools,
        "test",
        call,
      );
      if (message && stream.socket.readyState === stream.socket.OPEN)
        stream.socket.send(
          JSON.stringify({
            ...stream.fence,
            sessionId: frame.sessionId,
            message,
            type: "runner.integrations.mcp.message",
          }),
        );
    }
  });
}
