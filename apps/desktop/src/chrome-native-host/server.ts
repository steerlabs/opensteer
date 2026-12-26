import { spawn } from "node:child_process";
import { lstat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
  ChromeNativeRequestSchema,
  ChromeNativeResponseSchema,
  chromeNativeMaxRequestBytes,
  chromeNativeMaxResponseBytes,
  type ChromeNativeRequest,
  type ChromeNativeResponse,
} from "@opensteer/protocol/browser-sources";
import {
  encodeLengthPrefixedJson,
  LengthPrefixedJsonReader,
} from "@opensteer/shared/lengthPrefixedJson";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { setFileMode } from "@opensteer/shared/privateFiles";

const defaultPeerVerifyTimeoutMs = 5_000;
const defaultConnectionTimeoutMs = 15_000;
const maximumPeerVerifierErrorBytes = 4 * 1024;

export type ChromeNativePeerVerifier = (helperPath: string, socket: Socket) => Promise<void>;

export interface ChromeNativeHostServerOptions {
  readonly connectionTimeoutMs?: number;
  readonly helperPath: string;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly onConnect: (request: ChromeNativeRequest) => Promise<ChromeNativeResponse>;
  readonly peerVerifyTimeoutMs?: number;
  readonly socketPath: string;
  readonly verifyPeer?: ChromeNativePeerVerifier;
}

/**
 * Pass the paused connection itself to the registered helper. Unix uses
 * descriptor 3. On Windows the verifier needs an inherited Win32 handle,
 * so pass the named pipe as stdin. Neither verifier reads application data.
 */
export async function defaultChromeNativePeerVerifier(
  helperPath: string,
  socket: Socket,
  timeoutMs = defaultPeerVerifyTimeoutMs,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(helperPath, ["--verify-peer", helperPath], {
      stdio:
        process.platform === "win32"
          ? [socket, "ignore", "pipe"]
          : ["ignore", "ignore", "pipe", socket],
      windowsHide: true,
    });
    let diagnostic = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("Chrome native host peer verification timed out."));
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (diagnostic.length < maximumPeerVerifierErrorBytes) {
        diagnostic += chunk.slice(0, maximumPeerVerifierErrorBytes - diagnostic.length);
      }
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0) finish();
      else {
        finish(
          new Error(
            diagnostic.trim() ||
              `Chrome native host peer verification exited with ${signal ? `signal ${signal}` : `code ${String(code)}`}.`,
          ),
        );
      }
    });
  });
}

/**
 * Local named pipe or private Unix domain socket server (`0600`) that answers one-shot
 * connection requests from Chrome's native messaging helper.
 */
export class ChromeNativeHostServer {
  readonly #options: ChromeNativeHostServerOptions;
  readonly #queue = new MutationQueue();
  readonly #sockets = new Set<Socket>();
  #server: Server | null = null;
  #closed = false;

  constructor(options: ChromeNativeHostServerOptions) {
    this.#options = options;
  }

  get socketPath(): string {
    return this.#options.socketPath;
  }

  async start(): Promise<void> {
    if (this.#closed || this.#server) return;
    if (process.platform !== "win32") await removeStaleSocket(this.#options.socketPath);
    const server = createServer((socket) => {
      void this.#handleConnection(socket);
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        rejectPromise(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolvePromise();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#options.socketPath);
    });
    try {
      if (process.platform !== "win32") await setFileMode(this.#options.socketPath, 0o600);
    } catch (error) {
      server.close();
      await unlink(this.#options.socketPath).catch(() => undefined);
      throw error;
    }
    this.#server = server;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    const server = this.#server;
    this.#server = null;
    if (server) {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
    if (process.platform !== "win32")
      await removeStaleSocket(this.#options.socketPath).catch(() => undefined);
  }

  async #handleConnection(socket: Socket): Promise<void> {
    if (this.#closed) {
      socket.destroy();
      return;
    }
    this.#sockets.add(socket);
    socket.pause();
    const timeoutMs = this.#options.connectionTimeoutMs ?? defaultConnectionTimeoutMs;
    const timeout = setTimeout(() => socket.destroy(), timeoutMs);
    timeout.unref?.();
    const cleanup = (): void => {
      clearTimeout(timeout);
      this.#sockets.delete(socket);
    };
    socket.once("close", cleanup);
    socket.once("error", () => socket.destroy());

    try {
      const verify =
        this.#options.verifyPeer ??
        ((helperPath, client) =>
          defaultChromeNativePeerVerifier(
            helperPath,
            client,
            this.#options.peerVerifyTimeoutMs ?? defaultPeerVerifyTimeoutMs,
          ));
      await verify(this.#options.helperPath, socket);
    } catch (error) {
      this.#options.log?.("desktop.chrome-native-host.peer-rejected", {
        message: error instanceof Error ? error.message : String(error),
      });
      socket.destroy();
      return;
    }

    if (socket.destroyed || this.#closed) {
      socket.destroy();
      return;
    }

    const reader = new LengthPrefixedJsonReader(chromeNativeMaxRequestBytes);
    let handled = false;
    const onData = (chunk: Buffer): void => {
      if (handled || socket.destroyed) return;
      let messages: unknown[];
      try {
        messages = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      if (messages.length === 0) return;
      handled = true;
      socket.off("data", onData);
      const parsed = ChromeNativeRequestSchema.safeParse(messages[0]);
      if (!parsed.success) {
        socket.destroy();
        return;
      }
      void this.#queue
        .run(() => this.#options.onConnect(parsed.data))
        .then(
          (response) => ChromeNativeResponseSchema.parse(response),
          (): ChromeNativeResponse => ({ ok: false, reason: "unavailable" }),
        )
        .then((response) => {
          if (socket.destroyed) return;
          const frame = encodeLengthPrefixedJson(response, chromeNativeMaxResponseBytes);
          socket.end(frame);
        })
        .catch(() => {
          if (!socket.destroyed) socket.destroy();
        });
    };
    socket.on("data", onData);
    socket.resume();
  }
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  try {
    const metadata = await lstat(socketPath);
    if (!metadata.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket file at ${socketPath}`);
    }
    await unlink(socketPath);
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") throw error;
  }
}
