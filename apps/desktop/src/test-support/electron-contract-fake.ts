import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { BrowserWindowConstructorOptions, IpcMain, Protocol, Session } from "electron";

type ProtocolHandler = Parameters<Protocol["handle"]>[1];
type BeforeRequestHandler = Parameters<Session["webRequest"]["onBeforeRequest"]>[0];
type PermissionCheckHandler = Parameters<Session["setPermissionCheckHandler"]>[0];
type PermissionRequestHandler = Parameters<Session["setPermissionRequestHandler"]>[0];
type DisplayMediaRequestHandler = Parameters<Session["setDisplayMediaRequestHandler"]>[0];
type IpcHandler = Parameters<IpcMain["handle"]>[1];

class FakeSession {
  readonly protocolHandlers = new Map<string, ProtocolHandler>();
  readonly handlers = {
    beforeRequest: null as BeforeRequestHandler,
    permissionCheck: null as PermissionCheckHandler,
    permissionRequest: null as PermissionRequestHandler,
    displayMediaRequest: null as DisplayMediaRequestHandler,
  };
  readonly protocol = {
    handle: (scheme: string, handler: ProtocolHandler) => {
      if (this.protocolHandlers.has(scheme)) {
        throw new Error(`Attempted to register a second handler for '${scheme}'`);
      }
      this.protocolHandlers.set(scheme, handler);
    },
    unhandle: (scheme: string) => {
      this.protocolHandlers.delete(scheme);
    },
    isProtocolHandled: (scheme: string) => this.protocolHandlers.has(scheme),
  };
  readonly webRequest = {
    onBeforeRequest: (handler: BeforeRequestHandler) => {
      this.handlers.beforeRequest = handler;
    },
  };

  setPermissionCheckHandler(handler: PermissionCheckHandler): void {
    this.handlers.permissionCheck = handler;
  }

  setPermissionRequestHandler(handler: PermissionRequestHandler): void {
    this.handlers.permissionRequest = handler;
  }

  setDisplayMediaRequestHandler(handler: DisplayMediaRequestHandler): void {
    this.handlers.displayMediaRequest = handler;
  }
}

class FakeFrame {
  destroyed = false;

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

class FakePort extends EventEmitter {
  peer?: FakePort;
  #queue: unknown[] = [];
  #started = false;
  #closed = false;
  readonly #openPorts: Set<FakePort>;

  constructor(openPorts: Set<FakePort>) {
    super();
    this.#openPorts = openPorts;
    this.#openPorts.add(this);
  }

  postMessage(data: unknown): void {
    const peer = this.peer;
    if (!peer || peer.#closed) return;
    if (peer.#started) peer.emit("message", { data });
    else peer.#queue.push(data);
  }

  start(): void {
    this.#started = true;
    for (const data of this.#queue) this.emit("message", { data });
    this.#queue = [];
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#openPorts.delete(this);
    this.#queue = [];
    this.peer?.close();
    this.emit("close");
    this.removeAllListeners();
  }
}

class FakeWebContents extends EventEmitter {
  readonly ipc = new EventEmitter();
  readonly mainFrame = new FakeFrame();
  readonly messages: Array<{ channel: string; payload: unknown; ports: readonly FakePort[] }> = [];
  readonly #rendererPorts = new Set<FakePort>();
  readonly #ipcMain: EventEmitter;
  invalidations = 0;

  constructor(ipcMain: EventEmitter) {
    super();
    this.#ipcMain = ipcMain;
  }

  postMessage(channel: string, payload: unknown, ports: readonly FakePort[] = []): void {
    if (this.isDestroyed()) throw new Error("Object has been destroyed");
    this.messages.push({ channel, payload, ports });
    for (const port of ports) {
      this.#rendererPorts.add(port);
      port.once("close", () => this.#rendererPorts.delete(port));
    }
  }

  send(channel: string, payload: unknown): void {
    this.postMessage(channel, payload);
  }

  emitRendererMessage(channel: string, payload: unknown): void {
    const event = { sender: this, senderFrame: this.mainFrame };
    this.ipc.emit(channel, event, payload);
    this.#ipcMain.emit(channel, event, payload);
  }

  invalidate(): void {
    this.invalidations++;
  }

  isDestroyed(): boolean {
    return this.mainFrame.destroyed;
  }

  destroy(): void {
    if (this.isDestroyed()) return;
    this.mainFrame.destroyed = true;
    this.ipc.removeAllListeners();
    for (const port of this.#rendererPorts) port.close();
    this.emit("destroyed");
    this.removeAllListeners();
  }
}

/** One fake Electron main process. Each partition and invoke handler belongs to that process. */
export function createElectronContractFake() {
  const partitions = new Map<string, FakeSession>();
  const ipcHandlers = new Map<string, IpcHandler>();
  const openPorts = new Set<FakePort>();

  const session = {
    fromPartition(name: string, _options?: { cache: boolean }): FakeSession {
      const existing = partitions.get(name);
      if (existing) return existing;
      const partition = new FakeSession();
      partitions.set(name, partition);
      return partition;
    },
  };

  const ipcMain = Object.assign(new EventEmitter(), {
    handle(channel: string, handler: IpcHandler): void {
      if (ipcHandlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      ipcHandlers.set(channel, handler);
    },
    removeHandler(channel: string): void {
      ipcHandlers.delete(channel);
    },
  });

  const windows: BrowserWindow[] = [];
  class BrowserWindow extends EventEmitter {
    readonly options: BrowserWindowConstructorOptions;
    readonly webContents = new FakeWebContents(ipcMain);
    readonly navigations: string[] = [];

    constructor(options: BrowserWindowConstructorOptions = {}) {
      super();
      this.options = options;
      windows.push(this);
    }

    loadURL(url: string): Promise<void> {
      this.navigations.push(url);
      return Promise.resolve();
    }

    isDestroyed(): boolean {
      return this.webContents.isDestroyed();
    }

    destroy(): void {
      if (this.isDestroyed()) return;
      this.webContents.destroy();
      this.emit("closed");
      this.removeAllListeners();
    }
  }

  class MessageChannelMain {
    readonly port1 = new FakePort(openPorts);
    readonly port2 = new FakePort(openPorts);

    constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }

  const electron = { BrowserWindow, MessageChannelMain, ipcMain, session };
  return {
    electron,
    windows,
    openPorts,
    assertNoLeaks(): void {
      assert.equal(windows.filter((window) => !window.isDestroyed()).length, 0, "Open windows");
      for (const [name, partition] of partitions) {
        assert.equal(partition.protocolHandlers.size, 0, `Protocol handlers in ${name}`);
        assert.deepEqual(
          Object.values(partition.handlers),
          [null, null, null, null],
          `Session handlers in ${name}`,
        );
      }
      assert.equal(ipcHandlers.size, 0, "Registered ipcMain invoke handlers");
      assert.deepEqual(ipcMain.eventNames(), [], "Active ipcMain listeners");
      assert.equal(openPorts.size, 0, "Open message ports");
    },
  };
}
