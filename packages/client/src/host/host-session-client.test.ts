import { hostApiVersion, type HostCapability } from "@opensteer/deployment-authority";
import { CapabilityVerificationError } from "../connections/operation-error.js";
import { clientLoginId, createId } from "@opensteer/core";
import { createClientAction } from "../actions/client-action.js";
import {
  expectedMutationSessionHeader,
  lastTabIcon,
  homeLeavingCloseCode,
  unsupportedVersionCloseCode,
} from "@opensteer/protocol";
import type { ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import type { ClientLifecycle, ClientNetworkPath, ClientNetworkState } from "./lifecycle.js";
import { MockPersonalHost, MockPersonalSocket } from "../mock/mock-personal-host.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { describe, expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { shouldShowAccessNotice, sendWithAccessNotice } from "./agent-access-notices.js";
import { HttpHostClient, type WebSocketClient } from "./host-session-client.js";
import { createPersonalStreamCache } from "./personal-stream-cache.js";
import { mainComputerNotice } from "../computers/main-computer.js";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";

it("recognizes an included account from an older Home without retaining its config", async () => {
  const host = new MockPersonalHost();
  let ended = false;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    webSocketFactory: host.connect,
    fetch: async (input, init) => {
      const response = await host.fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.pathname.endsWith("/resources.detail.get")) return response;
      const result = await response.json();
      if (result.data?.data?.kind === "harness") {
        const row = result.data.data.harnesses[0];
        row.config = { includedAi: true };
        if (ended) row.includedAi = "ended";
      }
      return Response.json(result);
    },
  });
  const release = client.watchPersonalResource("harness", () => {});
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().harnesses.length).toBeGreaterThan(0));
    const account = client.getSnapshot().harnesses[0];
    expect(account).toMatchObject({ includedAi: "managed" });
    expect(account).not.toHaveProperty("config");
    ended = true;
    await client.refresh({ resources: ["harness"] });
    expect(client.getSnapshot().harnesses[0]).toMatchObject({ includedAi: "ended" });
  } finally {
    release();
    client.dispose();
    host.dispose();
  }
});

it("times a pause from the Home's measurement even when the app opens late", async () => {
  const host = new MockPersonalHost();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    webSocketFactory: host.connect,
    fetch: host.fetch,
  });
  try {
    host.client.mockMainComputer("moving-waiting");
    const snapshot = host.client.getSnapshot();
    const moving = snapshot.mainComputer!;
    const read = vi.spyOn(host.client, "getSnapshot");
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 180_000 } });
    await client.load();
    const start = client.getSnapshot().mainComputerPauseStart;
    expect(mainComputerNotice(client.getSnapshot())?.detail).toContain("about 3 minutes");
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 1_000 } });
    host.repairShell();
    await vi.waitFor(() => expect(client.getSnapshot().mainComputer?.pausedForMs).toBe(1_000));
    expect(client.getSnapshot().mainComputerPauseStart).toBe(start);
    read.mockReturnValue({
      ...snapshot,
      mainComputer: {
        ...moving,
        startedAt: "2026-12-29T00:00:00.000Z",
        pausedForMs: 5_000,
      },
    });
    host.repairShell();
    await vi.waitFor(() =>
      expect(client.getSnapshot().mainComputer?.startedAt).toBe("2026-12-29T00:00:00.000Z"),
    );
    expect(client.getSnapshot().mainComputerPauseStart).not.toBe(start);
    expect(mainComputerNotice(client.getSnapshot())?.detail).toBe("Agents are paused.");
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: undefined } });
    host.repairShell();
    await vi.waitFor(() => expect(client.getSnapshot().mainComputerPauseStart).toBeUndefined());
    expect(mainComputerNotice(client.getSnapshot())?.detail).toBe("Agents are paused.");
    read.mockReturnValue({ ...snapshot, mainComputer: undefined });
    host.repairShell();
    await vi.waitFor(() => expect(client.getSnapshot().mainComputer).toBeUndefined());
    expect(client.getSnapshot().mainComputerPauseStart).toBeUndefined();
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("anchors a mid-pause open without repairing, and skips repair on older Homes", async () => {
  const host = new MockPersonalHost();
  host.client.mockMainComputer("moving-waiting");
  const snapshot = host.client.getSnapshot();
  const moving = snapshot.mainComputer!;
  const read = vi.spyOn(host.client, "getSnapshot");
  read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 180_000 } });
  let repairs = 0;
  const connectedDetails: (string | undefined)[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: host.fetch,
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        const frame = JSON.parse(String(data)) as ScopedClientMessage;
        if (frame.type === "client.subscribe" && frame.subscriptionId === "shell") repairs++;
        send(data);
      };
      return socket;
    },
  });
  const unsub = client.subscribe(() => {
    const current = client.getSnapshot();
    if (current.connection === "connected")
      connectedDetails.push(mainComputerNotice(current)?.detail);
  });
  let olderClient: HttpHostClient | undefined;
  try {
    await client.load();
    expect(repairs).toBe(0);
    expect(connectedDetails.length).toBeGreaterThan(0);
    expect(connectedDetails.every((detail) => detail?.includes("about 3 minutes"))).toBe(true);

    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: undefined } });
    let olderRepairs = 0;
    olderClient = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          const frame = JSON.parse(String(data)) as ScopedClientMessage;
          if (frame.type === "client.subscribe" && frame.subscriptionId === "shell") olderRepairs++;
          send(data);
        };
        return socket;
      },
    });
    await olderClient.load();
    expect(olderRepairs).toBe(0);
    expect(olderClient.getSnapshot().mainComputerPauseStart).toBeUndefined();
    olderClient.connection.retry();
    await olderClient.load();
    expect(olderRepairs).toBe(0);
    expect(olderClient.getSnapshot().mainComputerPauseStart).toBeUndefined();
  } finally {
    unsub();
    olderClient?.dispose();
    client.dispose();
    host.dispose();
  }
});

it("re-anchors a pause after reconnect on cursor resume, snapshot, or warm cache", async () => {
  const host = new MockPersonalHost();
  host.client.mockMainComputer("moving-waiting");
  const snapshot = host.client.getSnapshot();
  const moving = snapshot.mainComputer!;
  const read = vi.spyOn(host.client, "getSnapshot");
  read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 30_000 } });
  let repairs = 0;
  let stripCursor = false;
  let holdRepair: (() => void) | undefined;
  let deferRepair = false;
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  let visibility: "foreground" | "background" = "foreground";
  const bgListeners = new Set<() => void>();
  const fgListeners = new Set<() => void>();
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility }),
    onNetworkChange: () => () => {},
    onBackground: (listener) => {
      bgListeners.add(listener);
      return () => {
        bgListeners.delete(listener);
      };
    },
    onForeground: (listener) => {
      fgListeners.add(listener);
      return () => {
        fgListeners.delete(listener);
      };
    },
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: host.fetch,
    lifecycle,
    streamCache: cache,
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        const frame = JSON.parse(String(data)) as ScopedClientMessage;
        if (frame.type === "client.attach" && stripCursor) {
          stripCursor = false;
          const { cursor: _cursor, ...withoutCursor } = frame;
          send(JSON.stringify(withoutCursor));
          return;
        }
        if (frame.type === "client.subscribe" && frame.subscriptionId === "shell") {
          repairs++;
          if (deferRepair) {
            holdRepair = () => send(data);
            return;
          }
        }
        send(data);
      };
      return socket;
    },
  });
  let warmClient: HttpHostClient | undefined;
  try {
    await client.load();
    const firstStart = client.getSnapshot().mainComputerPauseStart;
    expect(firstStart).toBeDefined();
    expect(repairs).toBe(0);
    expect(mainComputerNotice(client.getSnapshot())?.detail).toBe("Agents are paused.");
    visibility = "background";
    for (const listener of bgListeners) listener();
    await vi.waitFor(() => expect(storage.values.size).toBeGreaterThan(0));
    visibility = "foreground";
    for (const listener of fgListeners) listener();

    // Cursor resume after sleep: drops stale start while repair is in flight, then re-anchors.
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 600_000 } });
    deferRepair = true;
    client.connection.retry();
    await client.load();
    expect(repairs).toBe(1);
    expect(client.getSnapshot().mainComputerPauseStart).toBeUndefined();
    expect(holdRepair).toBeDefined();
    deferRepair = false;
    holdRepair!();
    await vi.waitFor(() => expect(client.getSnapshot().mainComputerPauseStart).toBeDefined());
    expect(client.getSnapshot().mainComputerPauseStart).not.toBe(firstStart);
    expect(mainComputerNotice(client.getSnapshot())?.detail).toContain("about 10 minutes");

    // Reconnect with a fresh snapshot (e.g. offline unseal and re-seal on the same move).
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 5_000 } });
    repairs = 0;
    stripCursor = true;
    client.connection.retry();
    await client.load();
    expect(repairs).toBe(0);
    expect(mainComputerNotice(client.getSnapshot())?.detail).toBe("Agents are paused.");

    // Warm start from disk cache on cursor resume repairs once instead of trusting the saved age.
    read.mockReturnValue({ ...snapshot, mainComputer: { ...moving, pausedForMs: 600_000 } });
    let warmRepairs = 0;
    warmClient = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      streamCache: cache,
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          const frame = JSON.parse(String(data)) as ScopedClientMessage;
          if (frame.type === "client.subscribe" && frame.subscriptionId === "shell") warmRepairs++;
          send(data);
        };
        return socket;
      },
    });
    await warmClient.load();
    expect(warmRepairs).toBe(1);
    await vi.waitFor(() =>
      expect(mainComputerNotice(warmClient!.getSnapshot())?.detail).toContain("about 10 minutes"),
    );
  } finally {
    warmClient?.dispose();
    client.dispose();
    host.dispose();
  }
});

it("prefetches only the transcript without visiting, waking a computer or fetching side panels", async () => {
  const host = new MockPersonalHost();
  const shell = host.client.scopedShell();
  const task = shell.tasks[0]!;
  const id = task.id;
  // A finished row can be read without making a Runner send live text.
  task.status = "idle";
  delete task.work;
  vi.spyOn(host.client, "scopedShell").mockReturnValue(shell);
  const fetch = vi.fn(host.fetch);
  const sent: ScopedClientMessage[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        sent.push(JSON.parse(String(data)) as ScopedClientMessage);
        send(data);
      };
      return socket;
    },
  });
  try {
    await client.load();
    const { threadVisits } = client.getSnapshot();
    fetch.mockClear();
    sent.length = 0;
    client.prefetchThread(id);
    await vi.waitFor(() => expect(sent.at(-1)?.type).toBe("client.unsubscribe"));
    client.prefetchThread(id);
    expect(sent.map(({ type }) => type)).toEqual([
      "client.subscribe",
      "client.ack",
      "client.unsubscribe",
    ]);
    expect(sent[0]).toMatchObject({ scope: { kind: "thread", threadId: id } });
    expect(fetch).not.toHaveBeenCalled();
    expect(client.getSnapshot().threadVisits).toEqual(threadVisits);
    client.activateThread(id);
    expect(client.getThreadTranscript(id)?.getSnapshot().entries.length).toBeGreaterThan(0);
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("does not reopen conversation readers for a late screen event after switching Homes", () => {
  const client = new HttpHostClient({ baseUrl: "http://scoped-host" });
  const first = createId("thread");
  const second = createId("thread");
  client.activateThread(first);
  expect(client.getThreadTranscript(first)).toBeDefined();
  const release = client.observeThread(first);
  client.dispose();
  expect(client.getThreadTranscript(first)).toBeUndefined();
  // Navigation can release, refocus or preload the old pane before it unmounts.
  release();
  client.deactivateThread(first);
  client.activateThread(first);
  const stop = client.observeThread(second);
  expect(client.getThreadTranscript(first)).toBeUndefined();
  expect(client.getThreadTranscript(second)).toBeUndefined();
  stop();
});

it("takes a closed tab's last icon only where the Home says it is of the site asked for", async () => {
  const client = new HttpHostClient({ baseUrl: "http://scoped-host" });
  const rpc = vi.fn<(typeof client.rpc)["browser.tabIcon.get"]>();
  Object.defineProperty(client.rpc, "browser.tabIcon.get", { value: rpc });
  const favicon = "data:image/png;base64,Ymx1ZQ==";
  const answers = [
    { favicon, site: "https://map.example" },
    { favicon, site: "https://shop.example" },
    { favicon: null },
  ];
  for (const data of answers) rpc.mockResolvedValueOnce({ data, ok: true });
  const read = () => client.readClosedTabIcon("tab", "https://map.example");
  expect([await read(), await read(), await read()]).toEqual([favicon, null, null]);
  expect(rpc.mock.calls[0]![0]).toEqual({ iconRef: lastTabIcon, tabId: "tab" });
  client.dispose();
});

describe("attachment reads", () => {
  const boundedRead = (client: HttpHostClient, id: string, signal?: AbortSignal) =>
    withTimeout(client.readAttachment(id, signal), 1_000, {
      timeoutError: () => new Error("Attachment read did not settle"),
    });
  const content = (size = 4) => ({
    ok: true as const,
    data: {
      bytes: new Uint8Array(size),
      metadata: {
        contentType: "image/png",
        etag: "immutable",
        modifiedAt: null,
        sizeBytes: size,
        truncated: false as const,
      },
    },
  });
  function attachmentRpc(client: HttpHostClient) {
    const rpc = vi.fn<(typeof client.rpc)["attachment.content"]>();
    Object.defineProperty(client.rpc, "attachment.content", { value: rpc });
    return rpc;
  }
  function pendingRead() {
    const client = new HttpHostClient({ baseUrl: "http://scoped-host" });
    let complete!: (value: ReturnType<typeof content>) => void;
    const pending = new Promise<ReturnType<typeof content>>((resolve) => {
      complete = resolve;
    });
    const rpc = attachmentRpc(client).mockReturnValue(pending);
    return { client, rpc, complete };
  }

  it("shares concurrent reads, isolates cancellation, and caches completed bytes", async () => {
    const { client, rpc, complete } = pendingRead();
    try {
      const abort = new AbortController();
      const first = boundedRead(client, "image", abort.signal);
      const rejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
      const second = boundedRead(client, "image");
      abort.abort();
      await rejected;
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0]![1]?.signal?.aborted).toBe(false);
      complete(content());
      expect((await second).size).toBe(4);
      expect((await boundedRead(client, "image")).size).toBe(4);
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
    }
  });

  it("keeps the request through synchronous cleanup and remount, then cancels when unused", async () => {
    const { client, rpc } = pendingRead();
    try {
      const a = new AbortController();
      const first = boundedRead(client, "image", a.signal);
      const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
      a.abort();
      const b = new AbortController();
      const second = boundedRead(client, "image", b.signal);
      const secondRejected = expect(second).rejects.toMatchObject({ name: "AbortError" });
      await firstRejected;
      expect(rpc).toHaveBeenCalledTimes(1);
      const signal = rpc.mock.calls[0]![1]!.signal!;
      expect(signal.aborted).toBe(false);
      b.abort();
      expect(signal.aborted).toBe(false);
      await secondRejected;
      expect(signal.aborted).toBe(true);
    } finally {
      client.dispose();
    }
  });

  it("aborts active reads and refuses cached bytes after disposal", async () => {
    const { client, rpc, complete } = pendingRead();
    try {
      const completed = boundedRead(client, "cached");
      complete(content());
      await completed;
      rpc.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = boundedRead(client, "pending");
      const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      client.dispose();
      await rejected;
      expect(rpc.mock.calls[1]![1]!.signal!.aborted).toBe(true);
      await expect(boundedRead(client, "cached")).rejects.toMatchObject({ name: "AbortError" });
      expect(rpc).toHaveBeenCalledTimes(2);
    } finally {
      client.dispose();
    }
  });

  it("evicts least recently used bytes and excludes oversized items", async () => {
    const client = new HttpHostClient({ baseUrl: "http://scoped-host" });
    const rpc = attachmentRpc(client).mockResolvedValue(content(12 * 1024 * 1024));
    try {
      await boundedRead(client, "a");
      await boundedRead(client, "b");
      await boundedRead(client, "a");
      await boundedRead(client, "c");
      await boundedRead(client, "a");
      expect(rpc).toHaveBeenCalledTimes(3);
      await boundedRead(client, "b");
      expect(rpc).toHaveBeenCalledTimes(4);
      rpc.mockResolvedValue(content(33 * 1024 * 1024));
      await boundedRead(client, "large");
      await boundedRead(client, "large");
      expect(rpc).toHaveBeenCalledTimes(6);
    } finally {
      client.dispose();
    }
  });

  it("does not cache failures or issue a request for an already aborted caller", async () => {
    const client = new HttpHostClient({ baseUrl: "http://scoped-host" });
    const rpc = attachmentRpc(client)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(content());
    try {
      await expect(boundedRead(client, "image")).rejects.toThrow("offline");
      await boundedRead(client, "image");
      expect(rpc).toHaveBeenCalledTimes(2);
      await expect(boundedRead(client, "other", AbortSignal.abort())).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(rpc).toHaveBeenCalledTimes(2);
    } finally {
      client.dispose();
    }
  });
});

describe("personal connection admission", () => {
  const failingSocket = () => {
    const socket = new MockPersonalSocket(() => undefined);
    queueMicrotask(() => socket.emit("error", {}));
    return socket;
  };

  it.each([
    [401, "sign-in"],
    [403, "access-lost"],
    [426, "update-app"],
  ] as const)(
    "reports HTTP %s within one explicit attempt during cooldown",
    async (status, issue) => {
      vi.useFakeTimers();
      const first = Promise.withResolvers<Response>();
      const diagnose = vi
        .fn<typeof globalThis.fetch>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(new Response(null, { status }));
      const open = vi.fn(failingSocket);
      const client = new HttpHostClient({
        baseUrl: "http://scoped-host",
        fetch: (input, init) =>
          String(input).includes("/personal.shell.get")
            ? diagnose(input, init)
            : Promise.resolve(new Response(null, { status: 503 })),
        realtimeLiveness: { idleMs: 12_000, deadlineMs: 4_000, diagnosticCooldownMs: 15_000 },
        reconnectBaseDelayMs: 100,
        random: () => 1,
        webSocketFactory: open,
      });
      try {
        await client.load();
        expect(client.connection.getSnapshot()).toMatchObject({
          phase: "recovering",
          issue: { code: "connection", reason: "unreachable" },
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(open).toHaveBeenCalledTimes(2);
        expect(diagnose).toHaveBeenCalledOnce();

        client.connection.retry();
        await client.load();
        expect(client.connection.getSnapshot()).toMatchObject({
          phase: "blocked",
          scope: null,
          issue: { code: issue },
        });
        expect(open).toHaveBeenCalledTimes(3);
        expect(diagnose).toHaveBeenCalledTimes(2);
        expect(diagnose.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        first.resolve(new Response(null, { status: status === 401 ? 403 : 401 }));
        await vi.advanceTimersByTimeAsync(20_000);
        expect(client.connection.getSnapshot().issue?.code).toBe(issue);
        expect(open).toHaveBeenCalledTimes(3);
      } finally {
        first.resolve(new Response(null, { status: 503 }));
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("bounds a silent explicit diagnostic at five seconds and cools down subsequent automatic retries", async () => {
    vi.useFakeTimers();
    const diagnose = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
    const open = vi.fn(failingSocket);
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: diagnose,
      random: () => 1,
      realtimeLiveness: { idleMs: 12_000, deadlineMs: 4_000, diagnosticCooldownMs: 15_000 },
      reconnectBaseDelayMs: 100,
      webSocketFactory: open,
    });
    try {
      client.connection.retry();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(client.connection.getSnapshot().trying).toBe(true);
      expect(open).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "recovering",
        issue: { code: "connection", reason: "unreachable" },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(open).toHaveBeenCalledTimes(2);
      expect(diagnose).toHaveBeenCalledOnce();
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves cooldown on ordinary unreachable errors and diagnoses replacement attachments promptly", async () => {
    vi.useFakeTimers();
    const diagnose = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new HostTransportError("unreachable"))
      .mockRejectedValueOnce(new HostTransportError("deployment-changed"))
      .mockResolvedValue(new Response(null, { status: 403 }));
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: diagnose,
      random: () => 1,
      realtimeLiveness: { idleMs: 12_000, deadlineMs: 4_000, diagnosticCooldownMs: 10_000 },
      reconnectBaseDelayMs: 100,
      webSocketFactory: failingSocket,
    });
    try {
      await client.load();
      await vi.advanceTimersByTimeAsync(450);
      // Same unchanged attachment returning unreachable stays in cooldown across rapid retries.
      expect(diagnose).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() - 3_600_000);
      // After the 10s cooldown expires, call 2 gets deployment-changed, which resets cooldown so
      // the next backoff retry diagnoses without waiting another 10s.
      await vi.advanceTimersByTimeAsync(13_000);
      expect(diagnose).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(diagnose).toHaveBeenCalledTimes(3);
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "blocked",
        issue: { code: "access-lost" },
      });
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("acts on a definitive detached response after an automatic attempt has already failed", async () => {
    const diagnosis = Promise.withResolvers<Response>();
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: () => diagnosis.promise,
      reconnectBaseDelayMs: 10_000,
      webSocketFactory: failingSocket,
    });
    try {
      await client.load();
      expect(client.connection.getSnapshot().phase).toBe("recovering");
      diagnosis.resolve(new Response(null, { status: 403 }));
      await vi.waitFor(() =>
        expect(client.connection.getSnapshot()).toMatchObject({
          phase: "blocked",
          issue: { code: "access-lost" },
        }),
      );
    } finally {
      client.dispose();
    }
  });

  it.each([
    {
      opened: false,
      label: "default",
      liveness: undefined,
      deadline: 15_000,
    },
    {
      opened: false,
      label: "mobile",
      liveness: { idleMs: 12_000, deadlineMs: 4_000, openDeadlineMs: 5_000 },
      deadline: 5_000,
    },
    {
      opened: true,
      label: "mobile",
      liveness: { idleMs: 12_000, deadlineMs: 4_000, openDeadlineMs: 5_000 },
      deadline: 15_000,
    },
    {
      opened: true,
      label: "short liveness",
      liveness: { idleMs: 400, deadlineMs: 400 },
      deadline: 800,
    },
  ])(
    "uses a $deadline ms socket deadline (opened: $opened, $label)",
    async ({ opened, liveness, deadline }) => {
      vi.useFakeTimers();
      const close = vi.fn();
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
      const client = new HttpHostClient({
        baseUrl: "http://scoped-host",
        fetch,
        ...(liveness ? { realtimeLiveness: liveness } : {}),
        webSocketFactory: () => {
          if (opened) return new MockPersonalSocket(() => undefined);
          return {
            readyState: 0,
            binaryType: "arraybuffer",
            close,
            send: vi.fn(),
            addEventListener: vi.fn(),
          };
        },
      });
      try {
        const loaded = client.load();
        await vi.advanceTimersByTimeAsync(deadline - 1);
        expect(client.connection.getSnapshot().trying).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await loaded;
        expect(client.connection.getSnapshot()).toMatchObject({
          phase: "recovering",
          issue: { code: "connection", reason: "unreachable" },
        });
        if (!opened) expect(close).toHaveBeenCalledOnce();
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("keeps live access alerts in every other window even when they beat the reply", async () => {
    const host = new MockPersonalHost();
    const here = createId("notification");
    const elsewhere = createId("notification");
    const connection = createId("agentConnection");
    const options = {
      baseUrl: "http://scoped-host",
      webSocketFactory: host.connect,
      fetch: host.fetch,
    };
    const first = new HttpHostClient({
      ...options,
      fetch: async (input, init) => {
        if (!String(input).endsWith("/commands.dispatch")) return host.fetch(input, init);
        for (const id of [here, elsewhere])
          for (const socket of host.sockets)
            socket.deliver({
              type: "host.notification",
              notification: {
                id,
                agentConnectionId: connection,
                kind: "agent-access",
                body: "“Helper” connected",
                title: "Access",
                occurredAt: new Date().toISOString(),
                threadId: null,
                messageId: null,
                requestId: null,
                runId: null,
              },
            });
        return Response.json({
          ok: true,
          data: {
            type: "connection.authorize",
            completionPath: "/oauth/mcp/complete?done",
            accessNoticeId: here,
          },
        });
      },
    });
    const other = new HttpHostClient(options);
    const shownHere: string[] = [];
    const shownThere: string[] = [];
    for (const [client, shown] of [
      [first, shownHere],
      [other, shownThere],
    ] as const) {
      client.subscribeNotifications((row) => {
        void Promise.resolve(shouldShowAccessNotice(client, row)).then((allowed) => {
          if (allowed) shown.push(row.id);
        });
      });
    }
    try {
      await Promise.all([first.load(), other.load()]);
      await first.dispatch({
        type: "connection.authorize",
        requestId: "r".repeat(43),
        idempotencyKey: "access-approval",
        decision: {
          kind: "approve",
          label: "Helper",
          accessMode: "auto",
          grant: { scope: "everything" },
        },
      });
      await vi.waitFor(() => expect(shownThere).toEqual([here, elsewhere]));
      expect(shownHere).toEqual([elsewhere]);
    } finally {
      first.dispose();
      other.dispose();
      host.dispose();
    }
  });

  it.each(["sign out", "dispose"])(
    "forgets access decisions and pending replies on %s",
    async (end) => {
      const host = new MockPersonalHost();
      const client = new HttpHostClient({
        baseUrl: "http://scoped-host",
        webSocketFactory: host.connect,
        fetch: host.fetch,
      });
      const command = {
        type: "connection.authorize",
        requestId: "r".repeat(43),
        idempotencyKey: "approval",
        decision: {
          kind: "approve",
          label: "Helper",
          accessMode: "auto",
          grant: { scope: "everything" },
        },
      } as const;
      const result = {
        type: command.type,
        completionPath: "/oauth/mcp/complete?done",
        accessNoticeId: createId("notification"),
      };
      const held = Promise.withResolvers<void>();
      try {
        await client.load();
        await sendWithAccessNotice(client, command, async () => result);
        expect(shouldShowAccessNotice(client, { id: result.accessNoticeId })).toBe(false);
        const late = { ...result, accessNoticeId: createId("notification") };
        const pending = sendWithAccessNotice(client, command, async () => {
          await held.promise;
          return late;
        });
        const pendingNotice = { id: late.accessNoticeId };
        const previous = shouldShowAccessNotice(client, pendingNotice);
        expect(previous).toBeInstanceOf(Promise);
        if (end === "sign out") {
          for (const socket of host.sockets)
            socket.deliver({
              type: "host.error",
              error: { code: "forbidden", retryable: false, message: "Signed out" },
            });
          await vi.waitFor(() =>
            expect(client.getSnapshot().session).toBe("authentication-required"),
          );
        } else client.dispose();
        expect(shouldShowAccessNotice(client, { id: result.accessNoticeId })).toBe(true);
        expect(shouldShowAccessNotice(client, pendingNotice)).toBe(true);
        expect(await previous).toBe(false);
        held.resolve();
        await pending;
        expect(shouldShowAccessNotice(client, pendingNotice)).toBe(true);
      } finally {
        held.resolve();
        client.dispose();
        host.dispose();
      }
    },
  );

  it("clears access notices when a Home sends a machine snapshot without them", async () => {
    const host = new MockPersonalHost();
    const notice = {
      id: createId("notification"),
      agentConnectionId: createId("agentConnection"),
      body: "“Helper” connected",
      occurredAt: new Date().toISOString(),
    };
    let include = true;
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: host.connect,
      fetch: async (input, init) => {
        const response = await host.fetch(input, init);
        if (
          !include ||
          !new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(
            "/resources.detail.get",
          )
        )
          return response;
        const result = await response.json();
        if (result.data?.data?.kind === "machine") result.data.data.agentAccessNotices = [notice];
        return Response.json(result);
      },
    });
    const release = client.watchPersonalResource("machine", () => {});
    try {
      await client.load();
      await vi.waitFor(() => expect(client.getSnapshot().agentAccessNotices).toEqual([notice]));
      include = false;
      await client.refresh({ resources: ["machine"] });
      expect(client.getSnapshot().agentAccessNotices).toEqual([]);
    } finally {
      release();
      client.dispose();
      host.dispose();
    }
  });

  it("admits a scoped connection before a ready-gated action and names its computer", async () => {
    const host = new MockPersonalHost();
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      webSocketFactory: host.connect,
    });
    const releaseMachines = client.watchPersonalResource("machine", () => {});
    const execute = vi.fn(async () => "confirmed");
    const action = createClientAction(client, {
      key: "open:test",
      label: "open this",
      done: "opened",
      execute,
    });
    try {
      await client.load();
      const connected = client.getSnapshot();
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "ready",
        readyRevision: 1,
        scope: {
          loginId: connected.sessionId,
          deploymentId: connected.deploymentId,
          viewerId: connected.user?.id,
        },
      });
      await vi.waitFor(() =>
        expect(client.connection.getSnapshot().name).toBe(
          host.client.getSnapshot().machines.find(({ kind }) => kind === "home")?.name,
        ),
      );
      await expect(action.run(undefined)).resolves.toMatchObject({
        kind: "confirmed",
        value: "confirmed",
      });
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      releaseMachines();
      action.dispose();
      client.dispose();
      host.dispose();
    }
  });

  it.each([true, false])(
    "re-verifies a stale descriptor once on 4011 and retries with the negotiated version (accepted=%s)",
    async (accepted) => {
      const host = new MockPersonalHost();
      let version = hostApiVersion - 1;
      const reverify = vi.fn(async () => {
        version = hostApiVersion + 3;
        return ["chat-tasks-v1"] as const;
      });
      const sockets: MockPersonalSocket[] = [];
      const client = new HttpHostClient({
        baseUrl: "http://scoped-host",
        fetch: host.fetch,
        currentApiVersion: () => version,
        capabilities: reverify,
        webSocketFactory: () => {
          const socket: MockPersonalSocket =
            sockets.length && accepted
              ? host.connect()
              : new MockPersonalSocket(() =>
                  socket.emit("close", { code: unsupportedVersionCloseCode }),
                );
          sockets.push(socket);
          return socket;
        },
      });
      try {
        await client.load();
        expect(reverify).toHaveBeenCalledExactlyOnceWith({ revalidate: true });
        expect(sockets.map((socket) => JSON.parse(socket.sent[0]!).apiVersion)).toEqual([
          hostApiVersion - 1,
          hostApiVersion,
        ]);
        expect(client.connection.getSnapshot()).toMatchObject(
          accepted ? { phase: "ready" } : { phase: "blocked", issue: { code: "update-app" } },
        );
      } finally {
        client.dispose();
        host.dispose();
      }
    },
  );

  it("identifies an older Home when HTTP refuses the upgrade before attach", async () => {
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: failingSocket,
      fetch: async () => new Response(null, { status: 426 }),
      capabilities: async () => {
        throw new CapabilityVerificationError("host-too-old");
      },
    });
    try {
      await client.load();
      await vi.waitFor(() =>
        expect(client.connection.getSnapshot()).toMatchObject({
          phase: "blocked",
          issue: { code: "update-server" },
        }),
      );
    } finally {
      client.dispose();
    }
  });

  it("identifies an older Home on re-verification without retrying a disjoint window", async () => {
    const open = vi.fn(() => {
      const socket = new MockPersonalSocket(() =>
        socket.emit("close", { code: unsupportedVersionCloseCode }),
      );
      return socket;
    });
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: open,
      capabilities: async () => {
        throw new CapabilityVerificationError("host-too-old");
      },
    });
    try {
      await client.load();
      expect(open).toHaveBeenCalledOnce();
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "blocked",
        issue: { code: "update-server" },
      });
    } finally {
      client.dispose();
    }
  });

  it("does not reopen a retired attachment when verification finishes late", async () => {
    const pending = Promise.withResolvers<readonly []>();
    const verify = vi.fn(() => pending.promise);
    const open = vi.fn(() => {
      const socket = new MockPersonalSocket(() =>
        socket.emit("close", { code: unsupportedVersionCloseCode }),
      );
      return socket;
    });
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: open,
      capabilities: verify,
    });
    const loaded = client.load();
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    client.dispose();
    pending.resolve([]);
    await loaded;
    await Promise.resolve();
    expect(open).toHaveBeenCalledOnce();
  });

  it("reports an exact Personal version refusal immediately", async () => {
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: () => {
        const socket = new MockPersonalSocket(() => undefined);
        socket.addEventListener("open", () =>
          socket.emit("close", { code: unsupportedVersionCloseCode, reason: "Update Opensteer" }),
        );
        return socket;
      },
    });
    try {
      await client.load();
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "blocked",
        showInterruption: true,
        issue: { code: "update-app" },
      });
    } finally {
      client.dispose();
    }
  });

  it.each([
    { said: "updating", hears: "updating" },
    { said: "switching", hears: "switching" },
    // A word from a newer Home is no reason to doubt the code.
    { said: "something newer", hears: "updating" },
  ])("hears why its Home goes away ($said), and forgets it once it is back", async (word) => {
    const host = new MockPersonalHost();
    const sockets: MockPersonalSocket[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: () => {
        const socket = host.connect() as MockPersonalSocket;
        sockets.push(socket);
        return socket;
      },
    });
    const leave = () =>
      sockets.at(-1)!.emit("close", { code: homeLeavingCloseCode, reason: word.said });
    const issue = () => client.connection.getSnapshot().issue;
    try {
      await client.load();
      expect(client.connection.getSnapshot().phase).toBe("ready");
      leave();
      await vi.waitFor(() => expect(issue()).toMatchObject({ reason: word.hears }));
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(1));
      await vi.waitFor(() => expect(client.connection.getSnapshot().phase).toBe("ready"));
      expect(issue()).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("attempts personal attach even while OS reports offline, promotes network on ready, and aborts the old path on handover", async () => {
    const listeners = new Set<(network: ClientNetworkState, path: ClientNetworkPath) => void>();
    const change = (state: ClientNetworkState, path: ClientNetworkPath) =>
      listeners.forEach((listener) => listener(state, path));
    const lifecycle: ClientLifecycle = {
      getSnapshot: () => ({ network: "offline", visibility: "foreground" }),
      onNetworkChange: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      onBackground: () => () => {},
      onForeground: () => () => {},
    };
    const host = new MockPersonalHost();
    const first = Promise.withResolvers<void>();
    const prepareSocket = vi
      .fn<() => Promise<void>>(async () => undefined)
      .mockReturnValueOnce(first.promise);
    const open = vi.fn(host.connect);
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      lifecycle,
      prepareSocket,
      webSocketFactory: open,
    });
    try {
      void client.load();
      await vi.waitFor(() => expect(prepareSocket).toHaveBeenCalledOnce());
      change("online", "changed");
      await client.load();
      expect(prepareSocket).toHaveBeenCalledTimes(2);
      expect(client.connection.getSnapshot()).toMatchObject({
        phase: "ready",
        network: "online",
      });
      first.resolve();
      await first.promise;
      expect(open).toHaveBeenCalledOnce();
    } finally {
      first.resolve();
      client.dispose();
      host.dispose();
    }
  });

  it("escalates openDeadlineMs across retries and skips blocking explicit diagnostic after open timeout", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const diagnose = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
    const open = vi.fn(() => ({
      readyState: 0,
      binaryType: "arraybuffer" as const,
      close,
      send: vi.fn(),
      addEventListener: vi.fn(),
    }));
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: diagnose,
      random: () => 1,
      reconnectBaseDelayMs: 100,
      realtimeLiveness: { idleMs: 15_000, deadlineMs: 6_000, openDeadlineMs: 5_000 },
      webSocketFactory: open,
    });
    try {
      // Attempt 0: 5 s open deadline
      client.connection.retry();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(open).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      // Timeout failed immediately without waiting 5s for the hanging explicit diagnostic GET.
      expect(client.connection.getSnapshot().phase).toBe("recovering");
      expect(close).toHaveBeenCalledTimes(1);
      // Attempt 1 (after 100ms backoff): 10 s open deadline
      await vi.advanceTimersByTimeAsync(100);
      expect(open).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(close).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(2);
      // Attempt 2 (after 200ms backoff): 20 s open deadline
      await vi.advanceTimersByTimeAsync(200);
      expect(open).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(close).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(3);
      // Attempt 3 (after 400ms backoff): capped at 25 s open deadline
      await vi.advanceTimersByTimeAsync(400);
      expect(open).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(24_999);
      expect(close).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(4);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("takes its opening deadlines in turn, and keeps trying often through the first minutes", async () => {
    vi.useFakeTimers();
    const opened: number[] = [];
    const closed: number[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: () => new Promise(() => {}),
      random: () => 1,
      realtimeLiveness: {
        idleMs: 15_000,
        deadlineMs: 6_000,
        openDeadlineMs: [15_000, 3_000, 6_000],
        retryAtMostMs: 1_000,
      },
      webSocketFactory: () => {
        opened.push(Date.now());
        return {
          readyState: 0,
          binaryType: "arraybuffer" as const,
          close: () => void closed.push(Date.now()),
          send: vi.fn(),
          addEventListener: vi.fn(),
        };
      },
    });
    try {
      client.connection.retry();
      await vi.advanceTimersByTimeAsync(120_000);
      const held = closed.map((at, index) => at - opened[index]!);
      expect(held.slice(0, 6)).toEqual([15_000, 3_000, 6_000, 15_000, 3_000, 6_000]);
      const pauses = opened.slice(1).map((at, index) => at - closed[index]!);
      expect(Math.max(...pauses)).toBeLessThanOrEqual(1_000);
      // A Home that stays away is asked less often in the end.
      await vi.advanceTimersByTimeAsync(600_000);
      const late = opened.at(-1)! - closed[opened.length - 2]!;
      expect(late).toBeGreaterThan(5_000);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("replaces a silently dead socket on time when the clock goes back an hour", async () => {
    vi.useFakeTimers();
    const host = new MockPersonalHost();
    const sockets: MockPersonalSocket[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      realtimeLiveness: { idleMs: 15_000, writingIdleMs: 4_000, deadlineMs: 10_000 },
      webSocketFactory: () => {
        const socket = host.connect();
        sockets.push(socket);
        return socket;
      },
    });
    try {
      client.connection.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(client.connection.getSnapshot().phase).toBe("ready");
      sockets[0]!.deliver = () => {};
      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sockets[0]!.sent.some((frame) => frame.includes('"client.ping"'))).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets).toHaveLength(2);
      expect(client.connection.getSnapshot()).toMatchObject({ phase: "ready", readyRevision: 2 });
    } finally {
      client.dispose();
      host.dispose();
      vi.useRealTimers();
    }
  });

  it("resets the attach deadline on valid frames before synchronization up to a 2x total cap", async () => {
    vi.useFakeTimers();
    let socket!: MockPersonalSocket;
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      realtimeLiveness: { idleMs: 400, deadlineMs: 400 },
      webSocketFactory: () => {
        socket = new MockPersonalSocket(() => undefined);
        return socket;
      },
    });
    try {
      const loaded = client.load();
      // Attach silence deadline is 800ms; total cap is 2x (1,600ms), even across a clock change.
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(600);
      socket.emit("message", { data: JSON.stringify({ type: "host.pong", nonce: "progress-1" }) });
      await vi.advanceTimersByTimeAsync(600);
      expect(client.connection.getSnapshot().trying).toBe(true);
      // Even with another valid frame at 1,200ms, total duration caps at 1,600ms.
      socket.emit("message", { data: JSON.stringify({ type: "host.pong", nonce: "progress-2" }) });
      await vi.advanceTimersByTimeAsync(399);
      expect(client.connection.getSnapshot().trying).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.connection.getSnapshot().phase).toBe("recovering");
      await loaded;
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("reuses initial capability evidence on first attach and revalidates only on reattach", async () => {
    const host = new MockPersonalHost();
    const calls: Array<{ readonly revalidate?: boolean } | undefined> = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      capabilities: async (options) => {
        calls.push(options);
        return ["chat-tasks-v1"];
      },
      webSocketFactory: host.connect,
    });
    try {
      await client.load();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toBeUndefined();
      expect(client.getSnapshot().chatTasksAvailable).toBe(true);

      client.connection.retry();
      await client.load();
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[1]).toEqual({ revalidate: true });
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("treats a synchronous socket.send error during liveness probe as retryable instead of blocking", async () => {
    vi.useFakeTimers();
    let throwOnPing = true;
    const host = new MockPersonalHost();
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: host.fetch,
      reconnectBaseDelayMs: 50,
      realtimeLiveness: { idleMs: 500, deadlineMs: 500 },
      webSocketFactory: () => {
        const socket = host.connect();
        const realSend = socket.send.bind(socket);
        socket.send = (data) => {
          if (throwOnPing && typeof data === "string" && data.includes('"client.ping"')) {
            throwOnPing = false;
            throw new Error("Socket is already in CLOSING or CLOSED state");
          }
          realSend(data);
        };
        return socket;
      },
    });
    try {
      const initial = client.load();
      await vi.advanceTimersByTimeAsync(0);
      await initial;
      expect(client.connection.getSnapshot().phase).toBe("ready");
      await vi.advanceTimersByTimeAsync(500);
      expect(client.connection.getSnapshot().phase).not.toBe("blocked");
      await vi.advanceTimersByTimeAsync(100);
      expect(client.connection.getSnapshot().phase).toBe("ready");
    } finally {
      client.dispose();
      host.dispose();
      vi.useRealTimers();
    }
  });
});

it("refreshes unchanged detail cursors after synchronization with at most two side reads in flight", async () => {
  const host = new MockPersonalHost();
  const threadId = host.client.getSnapshot().threads.find(({ listed }) => listed)!.id;
  const sideMethods = ["thread.assignments.list", "triggers.list", "thread.browserUsage.get"];
  const calls: string[] = [];
  const releaseReads = Promise.withResolvers<void>();
  const heldSync: (() => void)[] = [];
  const detailCursors: string[] = [];
  let reattaching = false;
  let detailSnapshots = 0;
  let inFlight = 0;
  let peak = 0;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      const method = new URL(String(input)).pathname.split("/").at(-1)!;
      if (!sideMethods.includes(method)) return host.fetch(input, init);
      calls.push(method);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (reattaching) await releaseReads.promise;
        return await host.fetch(input, init);
      } finally {
        inFlight--;
      }
    },
    webSocketFactory: () => {
      const socket = host.connect();
      const deliver = socket.deliver.bind(socket);
      socket.deliver = (frame) => {
        if ("scope" in frame && frame.scope.kind === "thread" && frame.type === "host.snapshot")
          detailSnapshots++;
        if (
          "scope" in frame &&
          frame.scope.kind === "thread" &&
          frame.type === "host.synchronized"
        ) {
          detailCursors.push(frame.throughSequence);
          if (reattaching) {
            heldSync.push(() => deliver(frame));
            return;
          }
        }
        deliver(frame);
      };
      return socket;
    },
  });
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() => {
      expect(calls).toEqual(sideMethods);
      expect(client.getSnapshot().browserUsage?.[threadId]?.loading).toBe(false);
    });
    const retained = client.getSnapshot().browserUsage?.[threadId];
    const firstSnapshotCount = detailSnapshots;
    expect(firstSnapshotCount).toBeGreaterThan(0);
    calls.length = 0;
    peak = 0;
    reattaching = true;
    client.connection.retry();
    await client.load();
    await vi.waitFor(() => expect(heldSync).toHaveLength(1));
    expect(detailSnapshots).toBe(firstSnapshotCount);
    expect(detailCursors).toHaveLength(2);
    expect(detailCursors[1]).toBe(detailCursors[0]);
    expect(calls).toEqual([]);
    expect(client.getSnapshot().browserUsage?.[threadId]).toBe(retained);
    heldSync[0]!();
    expect(calls).toEqual(sideMethods.slice(0, 2));
    expect(inFlight).toBe(2);
    releaseReads.resolve();
    await vi.waitFor(() => expect(calls).toEqual(sideMethods));
    expect(peak).toBe(2);
  } finally {
    releaseReads.resolve();
    client.dispose();
    host.dispose();
  }
});

it("sends a task its group and where it was written before the Home has said what it can do", async () => {
  const host = new MockPersonalHost();
  const groupId = await host.client.createTaskGroup("Sales");
  const { environmentId, harnessInstanceId, modelSelection } =
    host.client.getSnapshot().threads[0]!;
  const sent: unknown[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: () => new Promise(() => {}),
    origin: { app: "web", device: "computer" },
    fetch: (input, init) => {
      if (String(input).endsWith("/commands.dispatch")) sent.push(JSON.parse(String(init!.body)));
      return host.fetch(input, init);
    },
    webSocketFactory: () => host.connect(),
  });
  try {
    await client.load();
    await client.dispatch({
      type: "thread.start",
      environmentId,
      content: [{ type: "text", text: "Call the supplier" }],
      execution: { harnessInstanceId, modelSelection },
      groupId,
      idempotencyKey: "start",
    });
    expect(sent).toMatchObject([
      { type: "thread.start", groupId, origin: { app: "web", device: "computer" } },
    ]);
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("reads a task whole at once, not knowing yet what its Home can do", async () => {
  const host = new MockPersonalHost();
  const threadId = host.client.getSnapshot().threads.find(({ listed }) => listed)!.id;
  const calls: string[] = [];
  const reads: object[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: () => new Promise(() => {}),
    fetch: (input, init) => {
      calls.push(new URL(String(input)).pathname.split("/").at(-1)!);
      return host.fetch(input, init);
    },
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        const frame = JSON.parse(String(data)) as ScopedClientMessage;
        if (frame.type === "client.attach" && frame.selected) reads.push(frame.selected);
        if (frame.type === "client.subscribe" && frame.scope.kind === "thread") reads.push(frame);
        send(data);
      };
      return socket;
    },
  });
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().threadAutomations[threadId]).toBeDefined());
    expect(calls.filter((name) => name === "triggers.list")).toHaveLength(1);
    expect(reads).toMatchObject([{ acceptDeferredWork: true }]);
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("holds that a task has no automation once that was read, and nothing while it wasn't", async () => {
  const host = new MockPersonalHost();
  const threadId = host.client.getSnapshot().threads.find(({ listed }) => listed)!.id;
  let readable = false;
  let asked = 0;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      if (!String(input).includes("/triggers.list")) return host.fetch(input, init);
      asked++;
      if (!readable)
        return Response.json(
          { error: { code: "internal", message: "Not now", retryable: true } },
          { status: 500 },
        );
      const answer = (await (await host.fetch(input, init)).json()) as { data: object };
      return Response.json({ ...answer, data: { ...answer.data, triggers: [] } });
    },
    webSocketFactory: () => host.connect(),
  });
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() => expect(asked).toBe(1));
    expect(client.getSnapshot().threadAutomations[threadId]).toBeUndefined();
    readable = true;
    client.connection.retry();
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().threadAutomations[threadId]).toEqual([]));
  } finally {
    client.dispose();
    host.dispose();
  }
});

it("reads a task once the Home has made it, in every view that was open before", async () => {
  const host = new MockPersonalHost();
  const [client, other] = [0, 1].map(
    () =>
      new HttpHostClient({
        baseUrl: "http://scoped-host",
        fetch: host.fetch,
        webSocketFactory: host.connect,
      }),
  ) as [HttpHostClient, HttpHostClient];
  try {
    const threadId = createId("thread");
    for (const viewer of [client, other]) {
      await viewer.load();
      viewer.activateThread(threadId);
      await vi.waitFor(() => expect(viewer.getSnapshot().threadLookups[threadId]).toBe("missing"));
    }
    const seed = host.client.getSnapshot();
    const harness = seed.harnesses[0]!;
    const started = await client.dispatch({
      type: "thread.start",
      threadId,
      content: [{ type: "text", text: "Start task" }],
      idempotencyKey: crypto.randomUUID(),
      environmentId: harness.environmentId,
      execution: {
        harnessInstanceId: harness.id,
        modelSelection: seed.threads[0]!.modelSelection,
      },
    });
    expect(started).toMatchObject({ type: "thread.start", thread: { id: threadId } });
    for (const viewer of [client, other])
      await vi.waitFor(() =>
        expect(viewer.getThreadTranscript(threadId)?.getSnapshot()).toMatchObject({
          synchronized: true,
          entries: expect.arrayContaining([
            expect.objectContaining({ kind: "message", body: "Start task" }),
          ]),
        }),
      );
  } finally {
    client.dispose();
    other.dispose();
    host.dispose();
  }
});

it("keeps a task the Home just made while its view asks for it again", async () => {
  const host = new MockPersonalHost();
  // What the Home tells over its connection waits here while the test holds it.
  let held: (() => void)[] | null = null;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: host.fetch,
    webSocketFactory: () => {
      const socket = host.connect();
      const deliver = socket.deliver.bind(socket);
      socket.deliver = (frame) => {
        if (held) held.push(() => deliver(frame));
        else deliver(frame);
      };
      return socket;
    },
  });
  try {
    const threadId = createId("thread");
    await client.load();
    client.activateThread(threadId);
    await vi.waitFor(() => expect(client.getSnapshot().threadLookups[threadId]).toBe("missing"));
    const seed = host.client.getSnapshot();
    const harness = seed.harnesses[0]!;
    held = [];
    await client.dispatch({
      type: "thread.start",
      threadId,
      content: [{ type: "text", text: "Start task" }],
      idempotencyKey: crypto.randomUUID(),
      environmentId: harness.environmentId,
      execution: {
        harnessInstanceId: harness.id,
        modelSelection: seed.threads[0]!.modelSelection,
      },
    });
    const drawn = () => client.getSnapshot().threads.some(({ id }) => id === threadId);
    expect(drawn()).toBe(true);
    const seen: boolean[] = [];
    client.subscribe(() => seen.push(drawn()));
    // The list names the task, the view asks again, and only then the Home shows it.
    await vi.waitFor(() => {
      held!.splice(0).forEach((tell) => tell());
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true);
    });
    expect(seen).not.toHaveLength(0);
    expect(seen).not.toContain(false);
  } finally {
    client.dispose();
    host.dispose();
  }
});

describe("mutation session fencing", () => {
  it("sends the Host AuthSessionId rather than a mobile viewLoginId in x-opensteer-expected-session", async () => {
    const host = new MockPersonalHost();
    const viewLoginId = clientLoginId(crypto.randomUUID());
    const sentDispatches: { readonly type: string; readonly session: string | null }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch") && typeof init?.body === "string") {
        const command = JSON.parse(init.body) as { type: string };
        sentDispatches.push({
          type: command.type,
          session: new Headers(init.headers).get(expectedMutationSessionHeader),
        });
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch,
      webSocketFactory: host.connect,
      clientScope: () => {
        const snapshot = client.getSnapshot();
        return snapshot.deploymentId && snapshot.user
          ? {
              authorityKey: "mobile-authority",
              deploymentId: snapshot.deploymentId,
              viewerId: snapshot.user.id,
              loginId: viewLoginId,
            }
          : null;
      },
    });
    try {
      await client.load();
      const scope = client.connection.getSnapshot().scope;
      const hostSessionId = client.getSnapshot().sessionId;
      expect(scope?.loginId).toBe(viewLoginId);
      expect(hostSessionId).toMatch(/^ses_/);
      expect(hostSessionId).not.toBe(viewLoginId);

      const seed = host.client.getSnapshot();
      const harness = seed.harnesses[0]!;
      const modelSelection = seed.threads[0]!.modelSelection;
      const thread = await client.dispatch(
        {
          type: "thread.start" as const,
          content: [{ type: "text" as const, text: "Start task" }],
          idempotencyKey: crypto.randomUUID(),
          environmentId: harness.environmentId,
          execution: {
            accessMode: seed.executionPreferences.accessMode,
            harnessInstanceId: harness.id,
            modelSelection,
          },
          title: "Mobile task",
        },
        { expectedLogin: scope! },
      );
      if (thread.type !== "thread.start") throw new Error("Expected task");
      expect(thread.thread.title).toBe("Mobile task");

      await client.dispatch(
        {
          type: "thread.sendMessage",
          threadId: thread.thread.id,
          content: [{ type: "text", text: "Hello from iPhone" }],
          idempotencyKey: "msg_mobile_1",
        },
        { expectedLogin: scope! },
      );
      expect(
        sentDispatches.filter(
          ({ type }) => type === "thread.start" || type === "thread.sendMessage",
        ),
      ).toEqual([
        { type: "thread.start", session: hostSessionId },
        { type: "thread.sendMessage", session: hostSessionId },
      ]);
      const dispatchedBeforeStale = sentDispatches.length;

      // A stale scope is rejected locally without touching the Host or expiring the active login.
      await expect(
        client.dispatch(
          {
            type: "thread.start" as const,
            content: [{ type: "text" as const, text: "Start task" }],
            idempotencyKey: crypto.randomUUID(),
            environmentId: harness.environmentId,
            execution: {
              accessMode: seed.executionPreferences.accessMode,
              harnessInstanceId: harness.id,
              modelSelection,
            },
            title: "Stale task",
          },
          { expectedLogin: { ...scope!, loginId: clientLoginId(crypto.randomUUID()) } },
        ),
      ).rejects.toMatchObject({ failure: { reason: "session-changed" } });
      expect(sentDispatches).toHaveLength(dispatchedBeforeStale);
      expect(client.getSnapshot().session).toBe("authenticated");
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("expires the session when the Host reports session-changed for the active AuthSessionId", async () => {
    const host = new MockPersonalHost();
    const viewLoginId = clientLoginId(crypto.randomUUID());
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch")) {
        return Response.json(
          {
            ok: false,
            error: {
              code: "forbidden",
              reason: "session-changed",
              message: "This request belongs to another sign-in.",
              retryable: false,
            },
          },
          { status: 403 },
        );
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch,
      webSocketFactory: host.connect,
      clientScope: () => {
        const snapshot = client.getSnapshot();
        return snapshot.deploymentId && snapshot.user
          ? {
              authorityKey: "mobile-authority",
              deploymentId: snapshot.deploymentId,
              viewerId: snapshot.user.id,
              loginId: viewLoginId,
            }
          : null;
      },
    });
    const reauthenticate = vi.spyOn(client, "reauthenticate").mockResolvedValue(undefined);
    try {
      await client.load();
      const scope = client.connection.getSnapshot().scope!;
      const seed = host.client.getSnapshot();
      const harness = seed.harnesses[0]!;
      const modelSelection = seed.threads[0]!.modelSelection;
      await expect(
        client.dispatch(
          {
            type: "thread.start" as const,
            content: [{ type: "text" as const, text: "Start task" }],
            idempotencyKey: crypto.randomUUID(),
            environmentId: harness.environmentId,
            execution: {
              accessMode: seed.executionPreferences.accessMode,
              harnessInstanceId: harness.id,
              modelSelection,
            },
            title: "Rotated session task",
          },
          { expectedLogin: scope },
        ),
      ).rejects.toMatchObject({ reason: "session-changed" });
      expect(client.getSnapshot().session).toBe("authentication-required");
      expect(client.connection.getSnapshot().scope).toBeNull();
      expect(reauthenticate).toHaveBeenCalledOnce();
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("refuses expectedLogin mutations locally when no Host AuthSessionId is known", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch,
    });
    const scope = {
      authorityKey: "mobile-authority",
      deploymentId: "dep_0192f4a1-4444-4000-8000-000000000004",
      viewerId: "usr_0192f4a1-4444-4000-8000-000000000001",
      loginId: clientLoginId(crypto.randomUUID()),
    };
    vi.spyOn(client.connection, "getSnapshot").mockReturnValue({
      ...client.connection.getSnapshot(),
      phase: "ready",
      scope,
    });
    try {
      await expect(
        client.dispatch(
          {
            type: "thread.sendMessage",
            threadId: "thr_0192f4a1-4444-4000-8000-000000000001",
            content: [{ type: "text", text: "Unfenced send" }],
            idempotencyKey: "msg_unfenced",
          },
          { expectedLogin: scope },
        ),
      ).rejects.toMatchObject({ failure: { reason: "session-changed" } });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it("blocks an old login's task creation between a replacement shell snapshot and synchronization", async () => {
    const host = new MockPersonalHost();
    const sessionB = createId("authSession");
    let holdSync = false;
    let rewriteSession: typeof sessionB | null = null;
    const heldSync: (() => void)[] = [];
    const dispatched: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch")) dispatched.push(url.pathname);
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      reconnectBaseDelayMs: 0,
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        const deliver = socket.deliver.bind(socket);
        socket.send = (data) => {
          if (rewriteSession && typeof data === "string") {
            const frame = JSON.parse(data) as Record<string, unknown>;
            if (frame.type === "client.attach") {
              const { cursor: _ignored, ...rest } = frame;
              return send(JSON.stringify(rest));
            }
          }
          send(data);
        };
        socket.deliver = (frame) => {
          if (
            rewriteSession &&
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            const snapshot = frame.snapshot as Record<string, unknown>;
            return deliver({
              ...frame,
              snapshot: {
                ...snapshot,
                session: {
                  ...(snapshot.session as Record<string, unknown>),
                  sessionId: rewriteSession,
                },
              },
            } as typeof frame);
          }
          if (
            holdSync &&
            frame.type === "host.synchronized" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            heldSync.push(() => deliver(frame));
            return;
          }
          deliver(frame);
        };
        return socket as unknown as WebSocketClient;
      },
    });
    try {
      await client.load();
      const scopeA = client.connection.getSnapshot().scope!;
      const sessionA = client.getSnapshot().sessionId!;
      expect(scopeA.loginId).toBe(sessionA);

      // Reconnect delivers session B's shell snapshot while holding synchronization,
      // leaving connection.scope on scopeA while snapshot.sessionId has moved to sessionB.
      rewriteSession = sessionB;
      holdSync = true;
      for (const socket of host.sockets) socket.close();
      await vi.waitFor(() => expect(client.getSnapshot().sessionId).toBe(sessionB));
      expect(client.connection.getSnapshot().scope).toEqual(scopeA);

      const seed = host.client.getSnapshot();
      const harness = seed.harnesses[0]!;
      await expect(
        client.dispatch(
          {
            type: "thread.start" as const,
            content: [{ type: "text" as const, text: "Start task" }],
            idempotencyKey: crypto.randomUUID(),
            environmentId: harness.environmentId,
            execution: {
              accessMode: seed.executionPreferences.accessMode,
              harnessInstanceId: harness.id,
              modelSelection: seed.threads[0]!.modelSelection,
            },
            title: "Cross-session task",
          },
          { expectedLogin: scopeA },
        ),
      ).rejects.toMatchObject({ failure: { reason: "session-changed" } });
      expect(dispatched).toEqual([]);

      // Releasing synchronization admits session B cleanly.
      for (const release of heldSync.splice(0)) release();
      await vi.waitFor(() => expect(client.connection.getSnapshot().scope?.loginId).toBe(sessionB));
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("ignores a delayed 401 from an earlier session once a replacement session is active", async () => {
    const host = new MockPersonalHost();
    const sessionB = createId("authSession");
    let rewriteSession: typeof sessionB | null = null;
    const held401 = Promise.withResolvers<Response>();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/machines.list")) return held401.promise;
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      reconnectBaseDelayMs: 0,
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        const deliver = socket.deliver.bind(socket);
        socket.send = (data) => {
          if (rewriteSession && typeof data === "string") {
            const frame = JSON.parse(data) as Record<string, unknown>;
            if (frame.type === "client.attach") {
              const { cursor: _ignored, ...rest } = frame;
              return send(JSON.stringify(rest));
            }
          }
          send(data);
        };
        socket.deliver = (frame) => {
          if (
            rewriteSession &&
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            const snapshot = frame.snapshot as Record<string, unknown>;
            return deliver({
              ...frame,
              snapshot: {
                ...snapshot,
                session: {
                  ...(snapshot.session as Record<string, unknown>),
                  sessionId: rewriteSession,
                },
              },
            } as typeof frame);
          }
          deliver(frame);
        };
        return socket as unknown as WebSocketClient;
      },
    });
    try {
      await client.load();
      const staleRead = client.rpc["machines.list"]({});

      rewriteSession = sessionB;
      host.repairShell();
      await vi.waitFor(() => expect(client.getSnapshot().sessionId).toBe(sessionB));

      held401.resolve(
        Response.json(
          { ok: false, error: { code: "unauthorized", message: "Signed out", retryable: false } },
          { status: 401 },
        ),
      );
      await staleRead;
      expect(client.getSnapshot().session).toBe("authenticated");
      expect(client.getSnapshot().sessionId).toBe(sessionB);
    } finally {
      held401.resolve(Response.json({ ok: true, data: { machines: [] } }));
      client.dispose();
      host.dispose();
    }
  });

  it("sends no follow-up write when the session changes during a task start", async () => {
    const host = new MockPersonalHost();
    const sessionB = createId("authSession");
    let rewriteSession: typeof sessionB | null = null;
    const holdCreate = Promise.withResolvers<void>();
    const commandTypes: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch") && typeof init?.body === "string") {
        const command = JSON.parse(init.body) as { type: string };
        commandTypes.push(command.type);
        if (command.type === "thread.start") await holdCreate.promise;
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      reconnectBaseDelayMs: 0,
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        const deliver = socket.deliver.bind(socket);
        socket.send = (data) => {
          if (rewriteSession && typeof data === "string") {
            const frame = JSON.parse(data) as Record<string, unknown>;
            if (frame.type === "client.attach") {
              const { cursor: _ignored, ...rest } = frame;
              return send(JSON.stringify(rest));
            }
          }
          send(data);
        };
        socket.deliver = (frame) => {
          if (
            rewriteSession &&
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            const snapshot = frame.snapshot as Record<string, unknown>;
            return deliver({
              ...frame,
              snapshot: {
                ...snapshot,
                session: {
                  ...(snapshot.session as Record<string, unknown>),
                  sessionId: rewriteSession,
                },
              },
            } as typeof frame);
          }
          deliver(frame);
        };
        return socket as unknown as WebSocketClient;
      },
    });
    try {
      await client.load();
      const scopeA = client.connection.getSnapshot().scope!;
      const seed = host.client.getSnapshot();
      const harness = seed.harnesses[0]!;
      const creating = client.dispatch(
        {
          type: "thread.start" as const,
          content: [{ type: "text" as const, text: "Start task" }],
          idempotencyKey: crypto.randomUUID(),
          environmentId: harness.environmentId,
          execution: {
            accessMode: seed.executionPreferences.accessMode,
            harnessInstanceId: harness.id,
            modelSelection: seed.threads[0]!.modelSelection,
          },
          title: "In-flight create",
        },
        { expectedLogin: scopeA },
      );
      await vi.waitFor(() => expect(commandTypes).toContain("thread.start"));

      rewriteSession = sessionB;
      host.repairShell();
      await vi.waitFor(() => expect(client.getSnapshot().sessionId).toBe(sessionB));

      holdCreate.resolve();
      await creating;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(commandTypes).toEqual(["thread.start"]);
    } finally {
      holdCreate.resolve();
      client.dispose();
      host.dispose();
    }
  });

  it("enforces expectedLogin and sends AuthSessionId for thread.icon.set", async () => {
    const host = new MockPersonalHost();
    const sent: { readonly type: string; readonly session: string | null }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch") && typeof init?.body === "string") {
        const command = JSON.parse(init.body) as { type: string };
        sent.push({
          type: command.type,
          session: new Headers(init.headers).get(expectedMutationSessionHeader),
        });
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      webSocketFactory: host.connect,
    });
    try {
      await client.load();
      const scope = client.connection.getSnapshot().scope!;
      const hostSessionId = client.getSnapshot().sessionId!;
      const threadId = host.client.getSnapshot().threads[0]!.id;

      await expect(
        client.dispatch(
          { type: "thread.icon.set", threadId, icon: "star", idempotencyKey: "icon_stale" },
          { expectedLogin: { ...scope, loginId: clientLoginId(crypto.randomUUID()) } },
        ),
      ).rejects.toMatchObject({ failure: { reason: "session-changed" } });
      expect(sent).toEqual([]);

      await client.dispatch(
        { type: "thread.icon.set", threadId, icon: "star", idempotencyKey: "icon_live" },
        { expectedLogin: scope },
      );
      expect(sent).toEqual([{ type: "thread.icon.set", session: hostSessionId }]);
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("preserves scoped mutations across an inline same-session shell history repair", async () => {
    const host = new MockPersonalHost();
    const sent: { readonly type: string; readonly session: string | null }[] = [];
    let rewrittenEpoch: string | null = null;
    let repaired = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/commands.dispatch") && typeof init?.body === "string") {
        const command = JSON.parse(init.body) as { type: string };
        sent.push({
          type: command.type,
          session: new Headers(init.headers).get(expectedMutationSessionHeader),
        });
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      webSocketFactory: () => {
        const socket = host.connect();
        const deliver = socket.deliver.bind(socket);
        socket.deliver = (frame) => {
          if (
            rewrittenEpoch &&
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            repaired = true;
            return deliver({
              ...frame,
              snapshot: { ...(frame.snapshot as Record<string, unknown>), epoch: rewrittenEpoch },
            } as typeof frame);
          }
          deliver(frame);
        };
        return socket as unknown as WebSocketClient;
      },
    });
    try {
      await client.load();
      const scope = client.connection.getSnapshot().scope!;
      const hostSessionId = client.getSnapshot().sessionId!;

      // Inline history repair on the same open socket (same viewer and session, new epoch).
      rewrittenEpoch = crypto.randomUUID();
      host.repairShell();
      await vi.waitFor(() => expect(repaired).toBe(true));
      expect(client.getSnapshot().sessionId).toBe(hostSessionId);
      expect(client.connection.getSnapshot().phase).toBe("ready");
      expect(client.connection.getSnapshot().scope).toEqual(scope);

      const seed = host.client.getSnapshot();
      const harness = seed.harnesses[0]!;
      const created = await client.dispatch(
        {
          type: "thread.start" as const,
          content: [{ type: "text" as const, text: "Start task" }],
          idempotencyKey: crypto.randomUUID(),
          environmentId: harness.environmentId,
          execution: {
            accessMode: seed.executionPreferences.accessMode,
            harnessInstanceId: harness.id,
            modelSelection: seed.threads[0]!.modelSelection,
          },
          title: "Post-repair task",
        },
        { expectedLogin: scope },
      );
      expect(created).toMatchObject({ thread: { title: "Post-repair task" } });
      expect(sent.find(({ type }) => type === "thread.start")).toEqual({
        type: "thread.start",
        session: hostSessionId,
      });
    } finally {
      client.dispose();
      host.dispose();
    }
  });

  it("still honors a 401 and queued preference writes across a same-session shell repair", async () => {
    const host = new MockPersonalHost();
    let rewrittenEpoch: string | null = null;
    let repaired = false;
    const heldFirstRemember = Promise.withResolvers<void>();
    const held401 = Promise.withResolvers<Response>();
    let rememberCount = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/machines.list")) return held401.promise;
      if (url.pathname.endsWith("/commands.dispatch") && typeof init?.body === "string") {
        const command = JSON.parse(init.body) as { type: string };
        if (command.type === "execution.preferences.remember" && ++rememberCount === 1) {
          await heldFirstRemember.promise;
        }
      }
      return host.fetch(input, init);
    };
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      fetch,
      webSocketFactory: () => {
        const socket = host.connect();
        const deliver = socket.deliver.bind(socket);
        socket.deliver = (frame) => {
          if (
            rewrittenEpoch &&
            frame.type === "host.snapshot" &&
            "subscriptionId" in frame &&
            frame.subscriptionId === "shell"
          ) {
            repaired = true;
            return deliver({
              ...frame,
              snapshot: { ...(frame.snapshot as Record<string, unknown>), epoch: rewrittenEpoch },
            } as typeof frame);
          }
          deliver(frame);
        };
        return socket as unknown as WebSocketClient;
      },
    });
    try {
      await client.load();
      const readInFlight = client.rpc["machines.list"]({});
      const firstRemember = client.rememberExecution({ accessMode: "approval-required" });
      const secondRemember = client.rememberExecution({ accessMode: "auto" });
      await vi.waitFor(() => expect(rememberCount).toBe(1));

      // Same-session inline history repair while both the read and preference queue are in flight.
      rewrittenEpoch = crypto.randomUUID();
      host.repairShell();
      await vi.waitFor(() => expect(repaired).toBe(true));

      heldFirstRemember.resolve();
      await expect(firstRemember).resolves.toMatchObject({ accessMode: "approval-required" });
      await expect(secondRemember).resolves.toMatchObject({ accessMode: "auto" });
      expect(rememberCount).toBe(2);

      // An in-flight 401 from the same session still expires the session after the repair.
      held401.resolve(
        Response.json(
          { ok: false, error: { code: "unauthorized", message: "Signed out", retryable: false } },
          { status: 401 },
        ),
      );
      await readInFlight;
      expect(client.getSnapshot().session).toBe("authentication-required");
    } finally {
      heldFirstRemember.resolve();
      held401.resolve(Response.json({ ok: true, data: { machines: [] } }));
      client.dispose();
      host.dispose();
    }
  });
});

it("asks the Home for an optional feature until its capabilities are known to lack it", async () => {
  const called = async (capabilities: readonly HostCapability[] | null) => {
    const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
    const client = new HttpHostClient({ baseUrl: "http://scoped-host", capabilities, fetch });
    try {
      await client.rpc["harness.mcpServers.list"]({
        environmentId: createId("environment"),
        harnessInstanceId: createId("harnessInstance"),
      });
      return fetch.mock.calls.length > 0;
    } finally {
      client.dispose();
    }
  };
  expect(await called(null)).toBe(true);
  expect(await called([])).toBe(false);
});
