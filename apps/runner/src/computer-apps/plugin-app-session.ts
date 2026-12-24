import {
  PluginAppSessionOpenedSchema,
  pluginAppBridgePath,
  pluginAppMaxFrameBytes,
  type PluginAppSessionOpen,
} from "@opensteer/protocol";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { WebSocket, type RawData } from "ws";

/** The desktop's loopback bridge, which the computer use bridge client reaches too. */
export interface PluginAppBridge {
  readonly token: string;
  readonly url: URL;
}

/** The session ended before the message could leave, so nothing of it reached the app. */
export class PluginAppClosedError extends Error {
  constructor() {
    super("The plugin's app closed its session.");
    this.name = "PluginAppClosedError";
  }
}

/** Putting an app in place can mean downloading it first. */
const openTimeoutMs = 120_000;
const desktopMissing = "The Opensteer desktop app is not running on this Mac.";

/**
 * One session with a plugin's Mac app. The desktop puts the app in place, starts it and carries
 * each JSON-RPC message as it is; the session is the WebSocket, and ends with it.
 */
export class PluginAppSession {
  readonly #socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
  }

  /** Rejects with the desktop's own sentence when the app cannot be opened. */
  static async open(
    bridge: PluginAppBridge,
    open: PluginAppSessionOpen,
    listener: {
      readonly message: (message: Readonly<Record<string, unknown>>) => void;
      readonly closed: () => void;
    },
    signal?: AbortSignal,
  ): Promise<PluginAppSession> {
    signal?.throwIfAborted();
    const url = new URL(bridge.url);
    if (url.protocol === "http:") url.protocol = "ws:";
    url.pathname = `${url.pathname}/${pluginAppBridgePath}`;
    const socket = new WebSocket(url, {
      followRedirects: false,
      handshakeTimeout: 5_000,
      headers: { authorization: `Bearer ${bridge.token}` },
      maxPayload: pluginAppMaxFrameBytes,
      perMessageDeflate: false,
    });
    let opened = false;
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => {
        clearTimeout(timer);
        socket.terminate();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(new Error("The plugin's app did not open in time.")),
        openTimeoutMs,
      );
      signal?.addEventListener(
        "abort",
        () => {
          if (!opened) fail(new Error("The session was closed."));
        },
        { once: true },
      );
      // Before it opened this is why it did not; after, `close` follows and says it.
      socket.on("error", () => fail(new Error(desktopMissing)));
      socket.on("close", () => {
        if (opened) listener.closed();
        else fail(new Error(desktopMissing));
      });
      socket.once("open", () => socket.send(JSON.stringify(open)));
      socket.on("message", (raw: RawData) => {
        let message: unknown;
        try {
          message = JSON.parse(rawDataBuffer(raw).toString("utf8"));
        } catch {
          socket.terminate();
          return;
        }
        if (opened) {
          if (typeof message === "object" && message !== null && !Array.isArray(message))
            listener.message(message as Readonly<Record<string, unknown>>);
          return;
        }
        const answer = PluginAppSessionOpenedSchema.safeParse(message);
        if (!answer.success) fail(new Error(desktopMissing));
        else if ("error" in answer.data) fail(new Error(answer.data.error.message));
        else {
          opened = true;
          clearTimeout(timer);
          resolve();
        }
      });
    });
    return new PluginAppSession(socket);
  }

  /** Settles when the message has left, or with why it did not. */
  send(message: object): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#socket.readyState !== WebSocket.OPEN) {
        reject(new PluginAppClosedError());
        return;
      }
      this.#socket.send(JSON.stringify(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  close(): void {
    this.#socket.close();
  }
}
