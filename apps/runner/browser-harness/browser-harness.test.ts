import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi, afterEach, onTestFinished } from "vitest";
// @ts-expect-error Standalone JavaScript executable.
import { CdpClient, createBrowserHarness, networkIdle } from "./cdp.mjs";
// @ts-expect-error Standalone JavaScript executable.
import { CdpProtocolError } from "./page.mjs";
// @ts-expect-error Standalone JavaScript executable.
import { createFacade } from "./browser-harness.mjs";

class Client {
  calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  listeners = new Set<(event: Record<string, unknown>) => void>();
  closers = new Set<(error: Error) => void>();
  closed = false;
  constructor(readonly target = "target") {}
  async command(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    this.calls.push({ method, params, sessionId });
    if (method === "Opensteer.resumeTab")
      return {
        surfaceId: params.surfaceId,
        targetId: this.target,
        documentId: "document",
        reloaded: false,
        dialog: null,
        userActivity: null,
        pageResize: null,
      };
    if (method === "Target.attachToTarget")
      return { sessionId: `cdp-${this.target}`, dialog: null };
    if (method === "Target.getTargetInfo")
      return {
        targetInfo: {
          targetId: this.target,
          title: this.target,
          url: `https://${this.target}.test/`,
        },
      };
    if (method === "Runtime.evaluate")
      return params.expression === "document"
        ? { result: { objectId: "document" } }
        : { result: { value: this.target } };
    if (method === "Runtime.callFunctionOn") return { result: { value: this.target } };
    return {};
  }
  onEvent(listener: (event: Record<string, unknown>) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (error: Error) => void) {
    this.closers.add(listener);
    return () => this.closers.delete(listener);
  }
  drainEvents() {
    return [];
  }
  emit(method: string, params: object = {}, sessionId = `cdp-${this.target}`) {
    for (const listener of this.listeners) listener({ method, params, sessionId });
  }
  close() {
    this.closed = true;
    for (const listener of this.closers) listener(new Error("closed"));
  }
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("attaches by resume alone and final cleanup never waits for a detach response", async () => {
  const client = new Client();
  const harness = createBrowserHarness(client, "tab");
  await harness.attach();
  expect(client.calls.map((call) => call.method)).toEqual([
    "Opensteer.resumeTab",
    "Target.attachToTarget",
  ]);
  await harness.detach({ final: true });
  expect(client.calls.some((call) => call.method === "Target.detachFromTarget")).toBe(false);
});

it("keeps two page handles and initial aliases bound across different profiles", async () => {
  const first = new Client("one"),
    second = new Client("two");
  const clients = [first, second];
  vi.spyOn(CdpClient, "connect").mockImplementation(async () => clients.shift());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: URL, options: RequestInit) => {
      const input = JSON.parse(String(options.body)) as { tabId: string };
      return Response.json({
        tabId: input.tabId,
        sessionId: `session-${input.tabId}`,
        backend: "cdp",
        reloaded: false,
      });
    }),
  );
  const { facade, bindInitial, close } = createFacade("ws://127.0.0.1/relay", fetch);
  await bindInitial("first");
  const original = facade.page;
  const other = await facade.openPage("second");
  expect(await other.evaluate("2")).toBe("two");
  expect(await original.evaluate("1")).toBe("one");
  expect(await facade.js("1")).toBe("one");
  expect(facade.page).toBe(original);
  expect(original.tabId).toBe("first");
  expect(other.tabId).toBe("second");
  expect(
    first.calls
      .filter((call) => call.method === "Runtime.evaluate")
      .every((call) => call.sessionId === "cdp-one"),
  ).toBe(true);
  await close();
  expect(first.closed && second.closed).toBe(true);
});

it("returns shared ToolError results and preserves content blocks for tools without structured output", async () => {
  const error = { error: { code: "access_denied", message: "Denied", next: null } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: URL, options: RequestInit) => {
      const input = JSON.parse(String(options.body)) as { callId: string; name: string };
      expect(input.callId).toMatch(/^[0-9a-f-]{36}$/u);
      return Response.json(
        input.name === "denied"
          ? {
              content: [{ type: "text", text: JSON.stringify(error) }],
              structuredContent: error,
              isError: true,
            }
          : { content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] },
        input.name === "denied" ? { status: 400 } : {},
      );
    }),
  );
  const { facade, close } = createFacade("ws://127.0.0.1/relay", fetch);
  expect(await facade.opensteer.callTool("denied", {})).toEqual(error);
  expect(await facade.opensteer.callTool("image", {})).toMatchObject({
    content: [{ type: "image" }],
  });
  expect(() => facade.page.title()).toThrow("Use --tab");
  await close();
});

it("observes network idle per handle, settles redirects and streaming responses, and stops at its deadline", async () => {
  vi.useFakeTimers();
  const client = new Client();
  const idle = networkIdle(
    client,
    () => Promise.resolve({}),
    () => "cdp-target",
    { idleMs: 50, timeout: 200 },
  );
  await vi.advanceTimersByTimeAsync(0);
  client.emit("Network.requestWillBeSent", { requestId: "request" });
  client.emit("Network.requestWillBeSent", { requestId: "request", redirectResponse: {} });
  client.emit("Network.requestWillBeSent", { requestId: "foreign" }, "other-handle");
  client.emit("Network.requestWillBeSent", { requestId: "stream", type: "EventSource" });
  await vi.advanceTimersByTimeAsync(100);
  client.emit("Network.loadingFinished", { requestId: "request" });
  await vi.advanceTimersByTimeAsync(50);
  expect(await idle).toBe(true);
  const deadline = networkIdle(
    client,
    () => Promise.resolve({}),
    () => "cdp-target",
    { idleMs: 50, timeout: 100 },
  );
  client.emit("Network.requestWillBeSent", { requestId: "never-finished" });
  await vi.advanceTimersByTimeAsync(100);
  expect(await deadline).toBe(false);
  expect(client.listeners.size).toBe(0);
  const closed = networkIdle(
    client,
    () => Promise.resolve({}),
    () => "cdp-target",
  );
  const rejection = expect(closed).rejects.toThrow("closed");
  client.close();
  await rejection;
  expect(client.listeners.size).toBe(0);
});

it("a newer dialog event beats an older snapshot when answering", async () => {
  const client = new Client();
  const send = client.command.bind(client);
  client.command = async (method, params = {}, sessionId) => {
    if (method === "Target.getTargetInfo") {
      client.emit("Page.javascriptDialogOpening", {
        dialogId: "new",
        type: "confirm",
        message: "New dialog",
      });
      return {
        targetInfo: {
          targetId: "target",
          dialog: { id: "old", type: "confirm", message: "Old dialog" },
        },
      };
    }
    return send(method, params, sessionId);
  };
  const harness = createBrowserHarness(client, "tab");
  await harness.attach();
  expect(await harness.currentTab()).toMatchObject({ dialog: { id: "new" } });
  await harness.respondDialog({ accept: true });
  expect(client.calls.at(-1)?.params).toMatchObject({ dialogId: "new" });
  await harness.detach({ final: true });
  client.close();
});

it("reloading one sleeping page invalidates that handle and its network wait alone", async () => {
  const firstClient = new Client("one"),
    secondClient = new Client("two");
  const first = createBrowserHarness(firstClient, "first"),
    second = createBrowserHarness(secondClient, "second");
  await first.attach();
  await second.attach();
  const wait = first.waitForNetworkIdle({ idleMs: 1000 });
  const failed = expect(wait).rejects.toThrow("stale");
  const send = firstClient.command.bind(firstClient);
  firstClient.command = async (method, params = {}, sessionId) =>
    method === "Opensteer.resumeTab"
      ? { surfaceId: "first", targetId: "replacement", documentId: "new", reloaded: true }
      : send(method, params, sessionId);
  await first.cdp("Opensteer.resumeTab", { surfaceId: "first" });
  await failed;
  await expect(first.js("true")).rejects.toThrow("stale");
  expect(await second.js("true")).toBe("two");
  await first.detach({ final: true });
  await second.detach({ final: true });
  firstClient.close();
  secondClient.close();
});

it("refuses the removed hidden target argument without sending a command", async () => {
  const client = new Client();
  const harness = createBrowserHarness(client, "first");
  await expect(harness.js("1", "other")).rejects.toThrow("openPage");
  expect(client.calls).toEqual([]);
});

it.each(["hbt:browser-1:guest:42", "hbt::x-browser-2:guest:42"])(
  "binds a hosted tab without splitting its guest ID or allowing a path: %s",
  async (tabId) => {
    const post = vi.fn(async () =>
      Response.json({ tabId, sessionId: "session", backend: "cdp", reloaded: false }),
    );
    vi.spyOn(CdpClient, "connect").mockResolvedValue(new Client("one"));
    const { facade, bindInitial, close } = createFacade("ws://127.0.0.1/relay", post);
    try {
      for (const invalid of ["hbt::guest", "hbt:b:", "hbt:b:../x", "x:y"]) {
        await expect(facade.openPage(invalid)).rejects.toThrow("tabId");
      }
      expect(post).not.toHaveBeenCalled();
      await bindInitial(tabId);
      expect(facade.page.tabId).toBe(tabId);
    } finally {
      await close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "runs when started through a file symlink or a symlinked directory, not silently exiting 0",
  () => {
    const realScript = fileURLToPath(new URL("./browser-harness.mjs", import.meta.url));
    const realDir = fileURLToPath(new URL(".", import.meta.url));
    const scratch = mkdtempSync(join(tmpdir(), "opensteer-harness-link-"));
    try {
      const fileLink = join(scratch, "harness-link.mjs");
      const dirLink = join(scratch, "harness-dir");
      symlinkSync(realScript, fileLink);
      symlinkSync(realDir, dirLink);

      for (const candidate of [fileLink, join(dirLink, "browser-harness.mjs")]) {
        const version = execFileSync(process.execPath, [candidate, "--version"], {
          encoding: "utf8",
        });
        expect(version.trim()).toBe("0.5.0-opensteer");
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

function cloudPage(
  files: Array<{ id: string; name: string; tabId: string; size: number; done: boolean }>,
  read: (offset: number) => Promise<{ data: string; eof: boolean }>,
) {
  const client = new Client();
  const send = client.command.bind(client);
  vi.spyOn(client, "command").mockImplementation(async (method, params = {}, sessionId) => {
    if (method === "Opensteer.downloads" || method === "Opensteer.readDownload") {
      expect(sessionId).toBeUndefined();
      if (method === "Opensteer.downloads") return { files: structuredClone(files) };
      expect(params.id).toBe("new");
      return read(Number(params.offset));
    }
    return send(method, params, sessionId);
  });
  vi.spyOn(CdpClient, "connect").mockResolvedValue(client);
  const tabId = "hbt::x-profile:page:42";
  const harness = createFacade("ws://127.0.0.1/relay", async () =>
    Response.json({ tabId, sessionId: "session", backend: "cdp" }),
  );
  return { harness, tabId, client };
}

it("waits for a new cloud download on this page and saves it atomically across a chunk boundary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "save-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "résumé.csv");
  const first = Buffer.alloc(256 * 1024, 17);
  const next = {
    id: "new",
    name: "site.csv",
    tabId: "page:42",
    size: first.length + 1,
    done: false,
  };
  const files = [{ ...next, id: "old", done: true }];
  const { harness, tabId, client } = cloudPage(files, async (offset) => {
    expect(existsSync(path)).toBe(false);
    if (offset === 0) return { data: first.toString("base64"), eof: false };
    expect(offset).toBe(first.length);
    return { data: "YQ==", eof: true };
  });
  onTestFinished(() => harness.close());
  const page = await harness.facade.openPage(tabId);
  const waiting = page.waitForEvent("download");
  await page.evaluate("1");
  files.push({ ...next, tabId: "page:43", id: "other", done: true }, next);
  const download = await waiting;
  expect(download.suggestedFilename()).toBe("site.csv");
  expect((await page.downloads()).map((d: { id: string }) => d.id)).toEqual(["old"]);
  const saving = download.saveAs(path);
  next.done = true;
  await saving;
  expect(readFileSync(path).equals(Buffer.concat([first, Buffer.from("a")]))).toBe(true);
  expect(readdirSync(directory)).toEqual(["résumé.csv"]);
  expect(client.calls.some((c) => c.method === "Runtime.evaluate")).toBe(true);
});

it.each(["lost", "short", "empty"])(
  "keeps an existing file intact until a cloud download is complete (%s)",
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "save-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "invoice.pdf");
    writeFileSync(path, "old");
    const { harness, tabId } = cloudPage(
      [
        {
          id: "new",
          name: "invoice.pdf",
          size: kind === "empty" ? 0 : 1,
          tabId: "page:42",
          done: true,
        },
      ],
      async () => {
        if (kind === "lost") throw new Error("disconnected");
        return { data: "", eof: true };
      },
    );
    onTestFinished(() => harness.close());
    const page = await harness.facade.openPage(tabId);
    const [download] = await page.downloads();
    if (kind === "empty") await download.saveAs(path);
    else await expect(download.saveAs(path)).rejects.toThrow(/disconnected|incomplete/iu);
    expect(readFileSync(path, "utf8")).toBe(kind === "empty" ? "" : "old");
    expect(readdirSync(dir)).toEqual(["invoice.pdf"]);
  },
);

it("times out without treating an existing download as new", async () => {
  const { harness, tabId } = cloudPage(
    [{ id: "old", name: "prior", size: 1, done: true, tabId: "page:42" }],
    async () => {
      throw new Error("unexpected");
    },
  );
  onTestFinished(() => harness.close());
  const page = await harness.facade.openPage(tabId);
  await expect(page.waitForEvent("download", { timeout: 20 })).rejects.toThrow(/timed out/iu);
});

it("stops before publication if this page closes during the last read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "save-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { harness, tabId, client } = cloudPage(
    [{ id: "new", name: "closed", size: 1, done: true, tabId: "page:42" }],
    async () => {
      client.close();
      return { data: "YQ==", eof: true };
    },
  );
  onTestFinished(() => harness.close());
  const page = await harness.facade.openPage(tabId);
  const [download] = await page.downloads();
  await expect(download.saveAs(join(dir, "closed"))).rejects.toThrow(/closed/u);
  expect(readdirSync(dir)).toEqual([]);
});

it("lets the next page command through after a stalled download snapshot times out", async () => {
  vi.useFakeTimers();
  const { harness, tabId, client } = cloudPage([], async () => {
    throw new Error("unexpected");
  });
  onTestFinished(() => harness.close());
  const page = await harness.facade.openPage(tabId);
  const stalled = Promise.withResolvers<Record<string, unknown>>();
  vi.mocked(client.command).mockReturnValueOnce(stalled.promise);
  const waiting = expect(page.waitForEvent("download", { timeout: 25 })).rejects.toThrow(
    /timed out/i,
  );
  const queued = expect(page.evaluate("1")).rejects.toThrow(/timed out/i);
  await vi.advanceTimersByTimeAsync(26);
  expect(client.calls.some((call) => call.method === "Runtime.evaluate")).toBe(false);
  const next = page.evaluate("2");
  await vi.advanceTimersByTimeAsync(0);
  expect(client.calls.some((call) => call.method === "Runtime.evaluate")).toBe(true);
  expect(await next).toBe("target");
  await Promise.all([waiting, queued]);
});

it("keeps the shared snapshot ahead of a click while another download waiter remains", async () => {
  vi.useFakeTimers();
  const files: Parameters<typeof cloudPage>[0] = [];
  const { harness, tabId, client } = cloudPage(files, async () => {
    throw new Error("unexpected");
  });
  onTestFinished(() => harness.close());
  const page = await harness.facade.openPage(tabId);
  const slow = Promise.withResolvers<Record<string, unknown>>();
  const command = vi.mocked(client.command).mockReturnValueOnce(slow.promise);
  const first = expect(page.waitForEvent("download", { timeout: 25 })).rejects.toThrow(
    /timed out/i,
  );
  const second = page.waitForEvent("download", { timeout: 500 });
  const click = page.evaluate("1");
  await vi.advanceTimersByTimeAsync(26);
  await first;
  expect(command.mock.calls.filter(([method]) => method === "Opensteer.downloads")).toHaveLength(1);
  expect(client.calls.some((call) => call.method === "Runtime.evaluate")).toBe(false);
  slow.resolve({ files: [] });
  await click;
  files.push({ id: "instant", name: "export", tabId: "page:42", size: 1, done: true });
  await vi.advanceTimersByTimeAsync(250);
  expect((await second).id).toBe("instant");
});

function pendingCommands() {
  const socket = Object.assign(new EventTarget(), { send: vi.fn(), close: vi.fn() });
  const receive = (message: unknown) =>
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  return { socket, receive, client: new CdpClient(socket) };
}

it.each(["error", "close"])(
  "keeps the interrupted write unknown when a socket emits %s",
  async (event) => {
    const { client, socket } = pendingCommands();
    const input = client.command("Input.insertText", { text: "a" }, "session");
    const read = client.command("Runtime.evaluate", { expression: "document" }, "session");
    const check = read.catch((error: unknown) => error);
    socket.dispatchEvent(new Event(event));
    await expect(input).rejects.toMatchObject({
      reason: "outcome-unknown",
      message:
        "The connection broke while this ran. The action may have happened. Check the page before trying again.",
    });
    expect(await check).not.toMatchObject({ reason: "outcome-unknown" });
    await expect(client.command("Input.insertText")).rejects.not.toMatchObject({
      reason: "outcome-unknown",
    });
    expect(socket.send).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ["target-suspended", "Resume this tab before using its new document."],
  ["outcome-unknown", "The tab was closed while this ran. The action may have happened."],
  [undefined, "CDP session detached."],
] as const)(
  "waits for the tab's status when its target disappears (%s)",
  async (reason, message) => {
    const { client, receive, socket } = pendingCommands();
    const page = createBrowserHarness(client, "hbt:fixture:tab");
    socket.send.mockImplementation((frame: string) => {
      const { id, method } = JSON.parse(frame);
      if (method === "Opensteer.resumeTab") receive({ id, result: { targetId: "one" } });
      if (method === "Target.attachToTarget") receive({ id, result: { sessionId: "page" } });
    });
    await page.attach();
    const pending = page.cdp("Input.insertText", { text: "a" }).catch((error: unknown) => error);
    const other = client.command("Runtime.evaluate", {}, "other", "two");
    receive({ method: "Target.targetDestroyed", params: { targetId: "one" } });
    receive({ id: 4, result: { answer: 42 } });
    await expect(other).resolves.toEqual({ answer: 42 });
    receive({ id: 3, error: { code: -32000, reason, message } });
    const answer = await pending;
    expect(answer).toMatchObject({ reason: "outcome-unknown" });
    expect(answer).not.toBeInstanceOf(CdpProtocolError);
    if (reason === "target-suspended")
      expect(answer).toMatchObject({
        message: expect.stringMatching(/Resume.*may have happened/i),
      });
    else if (reason) expect(answer).toMatchObject({ message });
    else expect(answer).toMatchObject({ message: expect.stringMatching(/may have happened/i) });
    expect(socket.send).toHaveBeenCalledTimes(4);
    client.close();
  },
);

it("answers an ended target without a status or a reply, without guessing that it closed", async () => {
  vi.useFakeTimers();
  const { client, receive, socket } = pendingCommands();
  const input = client.command("Input.insertText", { text: "a" }, "page", "one");
  const read = client.command("Page.enable", {}, "page", "one");
  const answers = Promise.allSettled([input, read]);
  receive({ method: "Target.targetDestroyed", params: { targetId: "one" } });
  await vi.advanceTimersByTimeAsync(1000);
  const [writeResult, readResult] = await answers;
  expect(writeResult).toMatchObject({
    status: "rejected",
    reason: { reason: "outcome-unknown", message: expect.stringMatching(/did not confirm/i) },
  });
  expect(readResult).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringMatching(/did not confirm/i) },
  });
  expect(socket.send).toHaveBeenCalledTimes(2);
  client.close();
});

it("keeps the answer when the target ends before the reply gets here", async () => {
  const { client, receive } = pendingCommands();
  const input = client.command("Input.insertText", { text: "a" }, "page", "one");
  receive({ method: "Target.targetDestroyed", params: { targetId: "one" } });
  receive({ id: 1, result: { received: true } });
  await expect(input).resolves.toEqual({ received: true });
  client.close();
});

it("keeps Home's unknown outcome distinct from a retryable CDP error", async () => {
  const { client, receive, socket } = pendingCommands();
  const input = client.command("Input.insertText", { text: "a" }, "session");
  receive({
    id: 1,
    error: { code: -32000, reason: "outcome-unknown", message: "The page stopped answering." },
  });
  await expect(input).rejects.not.toBeInstanceOf(CdpProtocolError);
  await expect(input).rejects.toMatchObject({
    reason: "outcome-unknown",
    message: "The page stopped answering.",
  });
  expect(socket.send).toHaveBeenCalledOnce();
  client.close();
});
