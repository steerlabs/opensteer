import type { Socket } from "node:net";
import {
  PluginAppSessionOpenSchema,
  PluginToolRefusalSchema,
  imessageParams,
  pluginAppMaxFrameBytes,
  type PluginAppSessionOpened,
} from "@opensteer/protocol";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import type { RawData, WebSocket } from "ws";
import { z } from "zod";
import { PluginAppError, type PluginApps } from "./plugin-apps.js";

/** The plugins' apps on this Mac, as one Home's Runner reaches them. */
export type PluginAppsPort = ReturnType<PluginApps["for"]>;

/** How long a Runner has to say which app it opened the session for. */
const openTimeoutMs = 10_000;
const toolMethods: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "notifications/initialized",
  "notifications/cancelled",
]);
const channelMethods: ReadonlySet<string> = new Set([
  "notifications/cancelled",
  ...Object.keys(imessageParams),
]);

/**
 * One Runner's session with one plugin's app: the first message says which, and from then on each
 * is one JSON-RPC message, carried as it is.
 *
 * What the app does for this desktop alone never comes from a Runner: `opensteer/*` puts macOS's
 * questions on the person's screen and ends the app. Neither do the chat channel's calls come from
 * an agent's session, nor a tool from the channel's.
 */
export function servePluginAppSession(websocket: WebSocket, apps: PluginAppsPort): void {
  let app: Socket | null = null;
  const end = () => {
    clearTimeout(timer);
    app?.destroy();
    websocket.terminate();
  };
  const timer = setTimeout(end, openTimeoutMs);
  websocket.on("error", end);
  websocket.once("close", end);
  websocket.once("message", (raw) => {
    clearTimeout(timer);
    void begin(raw).catch(end);
  });

  const begin = async (raw: RawData): Promise<void> => {
    const open = PluginAppSessionOpenSchema.parse(read(raw));
    // A message this early has nowhere to go; the Runner waits to be told.
    websocket.on("message", () => {
      if (!app) end();
    });
    let connected: Socket;
    try {
      if ("prepare" in open && open.prepare) {
        await apps.prepare(open.launch);
        // The Runner ends it. Nothing is carried meanwhile.
        websocket.send(answer({ opened: true }));
        return;
      }
      connected = await apps.open(open);
    } catch (error) {
      const message =
        error instanceof PluginAppError ? error.message : "The plugin's app did not start.";
      websocket.send(answer({ error: { message } }));
      websocket.close();
      return;
    }
    app = connected;
    if (connected.destroyed || websocket.readyState !== websocket.OPEN) {
      end();
      return;
    }
    connected.on("error", end);
    connected.once("close", end);
    carry(connected, "channel" in open ? channelMethods : toolMethods, open.launch.bundleId);
    websocket.send(answer({ opened: true }));
  };

  const carry = (connected: Socket, methods: ReadonlySet<string>, bundleId: string): void => {
    websocket.on("message", (raw) => {
      try {
        const message = read(raw) as { readonly id?: unknown; readonly method?: unknown };
        if (typeof message.method !== "string") throw new Error("Not a request");
        if (methods.has(message.method)) {
          connected.write(encodeLengthPrefixedJson(message, pluginAppMaxFrameBytes));
          return;
        }
        if (message.id === undefined) return;
        const error = { code: -32_601, message: "Only this Mac's Opensteer asks that." };
        websocket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, error }));
      } catch {
        end();
      }
    });
    const reader = new LengthPrefixedJsonReader(pluginAppMaxFrameBytes);
    /** A channel asks every few seconds, and is refused every time. */
    const told = new Set<string>();
    connected.on("data", (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) {
          websocket.send(JSON.stringify(frame));
          // The app is the first to know that a permission is gone: ask it what it still has.
          const lacking = permissionLacking(frame);
          if (!lacking || told.has(lacking)) continue;
          told.add(lacking);
          void apps.refused(bundleId).catch(() => undefined);
        }
      } catch {
        end();
      }
    });
    connected.resume();
  };
}

const RefusalSchema = z.union([
  z
    .object({ result: PluginToolRefusalSchema })
    .transform(({ result }) => result.structuredContent.error.permission),
  z
    .object({ error: z.object({ data: z.object({ permission: z.string() }) }) })
    .transform(({ error }) => error.data.permission),
]);

/** The macOS permission an answer was refused for: a tool's, or one of the channel's. */
function permissionLacking(frame: unknown): string | undefined {
  return RefusalSchema.safeParse(frame).data;
}

function read(raw: RawData): unknown {
  const message: unknown = JSON.parse(rawDataBuffer(raw).toString("utf8"));
  if (typeof message !== "object" || message === null || Array.isArray(message))
    throw new Error("Not a message");
  return message;
}

function answer(opened: PluginAppSessionOpened): string {
  return JSON.stringify(opened);
}
