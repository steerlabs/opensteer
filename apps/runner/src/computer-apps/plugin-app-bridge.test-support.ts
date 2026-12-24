import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { WebSocketServer, type WebSocket } from "ws";
import type { PluginAppBridge } from "./plugin-app-session.js";

type Message = Readonly<Record<string, unknown>>;

/** The desktop's end of a session with a plugin's Mac app, answered as a test says. */
export interface FakePluginAppBridge {
  readonly bridge: PluginAppBridge;
  /** What each session was opened with. */
  readonly opened: Message[];
  /** Every message the app was sent, across sessions. */
  readonly received: Message[];
  /** The app's end: `undefined` leaves a request unanswered. */
  respond: (message: Message) => Message | undefined | Promise<Message | undefined>;
  /** Refuses to open, with the desktop's sentence. */
  refusal: string | undefined;
  send(message: Message): void;
  /** The app or the desktop goes, saying nothing. */
  drop(): void;
  readonly sessions: number;
  close(): Promise<void>;
}

export const pluginAppToken = "p".repeat(43);

export async function startFakePluginAppBridge(): Promise<FakePluginAppBridge> {
  const http = createServer();
  const websockets = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  http.on("upgrade", (request, socket, head) => {
    if (
      request.url !== "/bridge/plugin-app" ||
      request.headers.authorization !== `Bearer ${pluginAppToken}`
    ) {
      socket.destroy();
      return;
    }
    websockets.handleUpgrade(request, socket, head, (websocket) => {
      let open = false;
      sockets.add(websocket);
      websocket.once("close", () => sockets.delete(websocket));
      websocket.on("message", (raw) => {
        const message = JSON.parse(rawDataBuffer(raw).toString("utf8")) as Message;
        if (!open) {
          fake.opened.push(message);
          if (fake.refusal !== undefined) {
            websocket.send(JSON.stringify({ error: { message: fake.refusal } }));
            websocket.close();
            return;
          }
          open = true;
          websocket.send(JSON.stringify({ opened: true }));
          return;
        }
        fake.received.push(message);
        void Promise.resolve(fake.respond(message)).then((answer) => {
          if (answer) websocket.send(JSON.stringify(answer));
        });
      });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const fake: FakePluginAppBridge = {
    bridge: {
      token: pluginAppToken,
      url: new URL(`ws://127.0.0.1:${(http.address() as AddressInfo).port}/bridge`),
    },
    opened: [],
    received: [],
    respond: () => undefined,
    refusal: undefined,
    send: (message) => {
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    drop: () => {
      for (const socket of sockets) socket.terminate();
    },
    get sessions() {
      return sockets.size;
    },
    close: async () => {
      for (const socket of sockets) socket.terminate();
      websockets.close();
      http.close();
      await once(http, "close");
    },
  };
  return fake;
}
