import { AgentGrantSchema, createId } from "@opensteer/core";
import {
  BrowserSourceTabAssembly,
  BrowserSourceTabCommandSchema,
  browserSourceTabBufferedBytes,
  browserSourceTabMessageBytes,
  browserSourceTabPending,
  browserSourceTabParts,
  type BrowserSourceTabCommand,
  type BrowserSourceTabEvent,
  type BrowserSourceTabPart,
  type BrowserSourceTabResult,
  type BrowserSourceTabShared,
} from "@opensteer/browser-source-wire/frames";
import {
  standardCdpBufferedMaxBytes,
  standardCdpMaxPending,
  standardCdpMessageMaxBytes,
} from "@opensteer/protocol/standard-cdp";
import type { OpensteerStore } from "@opensteer/database";
import { SessionCdpRouter } from "@opensteer/browser-runtime-core";
import { describe, expect, it, vi } from "vitest";
import { ChromeSharedTabs } from "./chrome-shared-tabs.js";
import { AgentLiveWork, type AgentPlace } from "../agent-sessions/agent-live-work.js";
import { knowSession, placeChanges } from "../agent-sessions/agent-live-work.test-support.js";
import type { TabId } from "@opensteer/core";
import { ChromeTabBackend } from "./chrome-tab-backend.js";

it("shares the standard CDP byte and pending-command budgets", () => {
  expect([
    browserSourceTabMessageBytes,
    browserSourceTabBufferedBytes,
    browserSourceTabPending,
  ]).toEqual([standardCdpMessageMaxBytes, standardCdpBufferedMaxBytes, standardCdpMaxPending]);
});

function shared(openerShareId?: string): BrowserSourceTabShared {
  return {
    type: "tab.shared",
    shareId: crypto.randomUUID(),
    targetId: crypto.randomUUID(),
    title: "Fixture",
    url: "https://example.test/",
    ...(openerShareId ? { openerShareId } : {}),
  };
}

it("keeps shared Chrome titles clean on add and update (the wire caps length)", async () => {
  const admitExecution = vi.fn<OpensteerStore["admitExecution"]>(
    async ({ ownerUserId, subject }) => ({
      ownerUserId,
      subject,
      actor: "native",
      agentConnection: null,
      mode: "full-access",
      runId: null,
      runMode: null,
      threadId: null,
      taskMode: null,
    }),
  );
  const service = new ChromeSharedTabs({ admitExecution });
  const ownerId = createId("user");
  const source = service.connectSource({
    ownerId,
    sourceId: createId("browserSource"),
    name: "Chrome",
    write: () => true,
    fail: () => {},
  });
  const cases = [
    ["Helper\u202E\nDisconnected", "Helper Disconnected"],
    ["#ops\u202E\nOnly you can message this chat", "#ops Only you can message this chat"],
    ["Work\u200DOps", "WorkOps"],
    ["Tab\tName", "Tab Name"],
  ] as const;
  try {
    const actual = [];
    const expected = [];
    for (const [index, [title, cleanTitle]] of cases.entries()) {
      const frame = { ...shared(), url: "https://example.test/?title=%E2%80%AE%09", title };
      const authority = { agentBindingId: "run:fixture", ownerId };
      await source.receive(frame);
      actual.push(
        (await service.listForBinding(authority)).find((tab) => tab.tabId === frame.shareId),
      );
      expected.push(expect.objectContaining({ title: cleanTitle, url: frame.url }));
      const [updated, cleanUpdated] = cases[(index + 1) % cases.length]!;
      await source.receive({ ...frame, title: updated });
      actual.push(
        (await service.listForBinding(authority)).find((tab) => tab.tabId === frame.shareId),
      );
      expected.push(expect.objectContaining({ title: cleanUpdated, url: frame.url }));
    }
    expect(actual).toEqual(expected);
  } finally {
    source.close();
  }
});

function chromePeer(accept: (frame: BrowserSourceTabPart<"tab.result" | "tab.event">) => void) {
  const commands: BrowserSourceTabCommand[] = [];
  const assembly = new BrowserSourceTabAssembly();
  const onCommand = vi.fn((_command: BrowserSourceTabCommand) => ({}));
  const frame = (
    type: "tab.result" | "tab.event",
    data: BrowserSourceTabEvent | BrowserSourceTabResult,
  ) => {
    for (const part of browserSourceTabParts(type, Buffer.from(JSON.stringify(data)))) accept(part);
  };
  return {
    commands,
    onCommand,
    event: (event: BrowserSourceTabEvent) => frame("tab.event", event),
    write(part: BrowserSourceTabPart<"tab.command">) {
      const raw = assembly.read(part);
      if (raw === undefined) return true;
      const command = BrowserSourceTabCommandSchema.parse(raw);
      commands.push(command);
      const result = onCommand(command);
      const { requestId, shareId, attachmentId } = command;
      queueMicrotask(() =>
        frame("tab.result", { requestId, shareId, attachmentId, ok: true, result }),
      );
      return true;
    },
  };
}

it("answers virtual browser questions and detaches Chrome only after its last logical channel", async () => {
  const tab = shared();
  const peer = chromePeer((frame) => backend.read(frame));
  const backend = new ChromeTabBackend(peer.write, () => {});
  backend.update(tab);
  await expect(backend.send("Target.getBrowserContexts")).resolves.toEqual({
    browserContextIds: [],
  });
  await expect(backend.send("Browser.getVersion")).resolves.toMatchObject({
    protocolVersion: "1.3",
  });
  await expect(
    backend.send("Target.getTargetInfo", { targetId: tab.targetId }),
  ).resolves.toMatchObject({
    targetInfo: { title: tab.title, url: tab.url },
  });
  await expect(backend.send("Target.getTargets")).resolves.toMatchObject({
    targetInfos: [{ targetId: tab.targetId }],
  });
  const left = await backend.attach(tab.targetId);
  const right = await backend.attach(tab.targetId);
  expect(peer.commands).toEqual([]);
  await left.send("Runtime.enable");
  const { attachmentId } = peer.commands[0]!;
  const params = { context: { id: 44 } };
  peer.event({
    shareId: tab.shareId,
    attachmentId,
    method: "Runtime.executionContextCreated",
    params,
  });
  const replay = vi.fn();
  right.onEvent(replay);
  await right.send("Runtime.enable");
  expect(replay).toHaveBeenCalledWith("Runtime.executionContextCreated", params);
  expect(peer.commands).toHaveLength(1);
  await left.close();
  await right.send("Runtime.evaluate", { expression: "1" });
  expect(peer.commands.at(-1)?.attachmentId).toBe(attachmentId);
  await right.close();
  expect(peer.commands.at(-1)).toMatchObject({ action: "detach", attachmentId });
  await expect(backend.send("Target.createTarget")).rejects.toThrow("unavailable");
});

it("bridges nested flat child events through the router without exposing the physical session IDs", async () => {
  const tab = shared();
  const peer = chromePeer((frame) => backend.read(frame));
  const backend = new ChromeTabBackend(peer.write, () => {});
  const router = new SessionCdpRouter(backend);
  router.registerSession("first-share", tab.targetId, async () => false, "/");
  backend.update(tab);
  const client = router.openStandardClient("first-share", { wholeContext: false });
  const events = vi.fn();
  client.onEvent(events);
  const { sessionId } = (await client.send({
    method: "Target.attachToTarget",
    parameters: { targetId: tab.targetId, flatten: true },
  })) as { sessionId: string };
  const autoAttach = (id: string) =>
    client.send({
      sessionId: id,
      method: "Target.setAutoAttach",
      parameters: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
  await autoAttach(sessionId);
  const { attachmentId } = peer.commands[0]!;
  expect(peer.commands[0]).toMatchObject({ params: { flatten: true } });
  const child = (physical: string, parent?: string) => {
    peer.event({
      shareId: tab.shareId,
      attachmentId,
      ...(parent ? { sessionId: parent } : {}),
      method: "Target.attachedToTarget",
      params: {
        sessionId: physical,
        waitingForDebugger: false,
        targetInfo: { targetId: physical, type: "iframe" },
      },
    });
    const virtual = events.mock.lastCall?.[0].parameters.sessionId as string;
    expect(virtual).not.toBe(physical);
    return virtual;
  };
  const first = child("flat-first");
  await autoAttach(first);
  const second = child("flat-second", "flat-first");
  await client.send({
    sessionId: second,
    method: "Runtime.evaluate",
    parameters: { expression: "1" },
  });
  expect(peer.commands.at(-1)).toMatchObject({
    method: "Runtime.evaluate",
    sessionId: "flat-second",
    attachmentId,
  });
  await client.send({ sessionId, method: "Network.getAllCookies" });
  expect(peer.commands.at(-1)).toMatchObject({ method: "Network.getAllCookies" });
  for (const method of [
    "Storage.getCookies",
    "Browser.grantPermissions",
    "Browser.setDownloadBehavior",
  ]) {
    await expect(client.send({ method })).rejects.toThrow("whole browser context");
  }
  for (const method of ["Target.createTarget", "Target.closeTarget"]) {
    await expect(client.send({ method })).rejects.toThrow("unavailable");
  }
  await expect(client.send({ sessionId, method: "Page.startScreencast" })).rejects.toThrow(
    "unavailable",
  );
  await expect(
    client.send({ sessionId, method: "Emulation.setDeviceMetricsOverride" }),
  ).rejects.toThrow("unavailable");
  await router.close();
});

it.each(["binding stop", "unshare", "source disconnect", "client disconnect"] as const)(
  "releases a live shared tab on %s",
  async (ending) => {
    const admitExecution = vi.fn<OpensteerStore["admitExecution"]>(
      async ({ ownerUserId, subject }) => ({
        ownerUserId,
        subject,
        actor: "native",
        agentConnection: null,
        mode: "full-access",
        runId: null,
        runMode: null,
        threadId: null,
        taskMode: null,
      }),
    );
    const service = new ChromeSharedTabs({ admitExecution });
    const ownerId = createId("user");
    const sourceId = createId("browserSource");
    const first = shared();
    const second = shared();
    const popup = shared(first.shareId);
    const authority = { agentBindingId: "run:fixture", ownerId };
    const peer = chromePeer((frame) => {
      expect(source.receive(frame)).toBeUndefined();
    });
    const source = service.connectSource({
      ownerId,
      sourceId,
      fail: () => {},
      name: "Chrome",
      write: peer.write,
    });
    await source.receive(first);
    await source.receive(second);
    const ticket = await service.issueStandardCdpTicket({ authority, tabId: first.shareId });
    const claims = service.standardCdpTickets.consume(ticket.ticket)!;
    const signal = new AbortController();
    const client = await service.attachStandardCdpForAgent(claims, signal.signal);
    await source.receive(popup);
    const frame = Promise.withResolvers<Buffer>();
    client.onFrame(frame.resolve);
    await client.send(Buffer.from(JSON.stringify({ id: 1, method: "Target.getTargets" })));
    expect(
      JSON.parse(String(await frame.promise)).result.targetInfos.map(
        ({ targetId }: { targetId: string }) => targetId,
      ),
    ).toEqual([first.targetId, popup.targetId]);
    await expect(
      service.listForBinding({ ...authority, ownerId: createId("user") }),
    ).resolves.toEqual([]);
    admitExecution.mockResolvedValueOnce({
      ...(await admitExecution.mock.results[0]!.value),
      mode: "read-only",
    });
    await expect(client.reauthorize()).rejects.toThrow("access mode");
    let stopping: Promise<void> | undefined;
    if (ending === "binding stop")
      stopping = service.closeForBinding(authority.agentBindingId, "Stopped");
    else if (ending === "unshare")
      expect(source.receive({ type: "tab.unshared", shareId: first.shareId })).toBeUndefined();
    else if (ending === "source disconnect") source.close();
    else signal.abort();
    expect(client.signal.aborted).toBe(true);
    await stopping;
    if (ending === "client disconnect")
      await expect(
        service.issueStandardCdpTicket({ authority, tabId: first.shareId }),
      ).resolves.toMatchObject({ mode: "session" });
    else
      await expect(
        service.issueStandardCdpTicket({ authority, tabId: first.shareId }),
      ).rejects.toThrow("no longer shared");
    service.close();
  },
);

it("asks again when a command's grant check does not answer, and ends at once when it is refused", async () => {
  const admitExecution = vi.fn<OpensteerStore["admitExecution"]>(
    async ({ ownerUserId, subject }) => ({
      ownerUserId,
      subject,
      actor: "native",
      agentConnection: null,
      mode: "full-access",
      runId: null,
      runMode: null,
      threadId: null,
      taskMode: null,
    }),
  );
  const service = new ChromeSharedTabs({ admitExecution });
  const ownerId = createId("user");
  const tab = shared();
  const authority = { agentBindingId: "run:fixture", ownerId };
  const peer = chromePeer((frame) => {
    expect(source.receive(frame)).toBeUndefined();
  });
  const source = service.connectSource({
    ownerId,
    sourceId: createId("browserSource"),
    fail: () => {},
    name: "Chrome",
    write: peer.write,
  });
  try {
    await source.receive(tab);
    const ticket = await service.issueStandardCdpTicket({ authority, tabId: tab.shareId });
    const claims = service.standardCdpTickets.consume(ticket.ticket)!;
    const client = await service.attachStandardCdpForAgent(claims, new AbortController().signal);
    const frames: Buffer[] = [];
    client.onFrame((frame) => frames.push(frame));
    const command = (id: number) =>
      client.send(Buffer.from(JSON.stringify({ id, method: "Target.getTargets" })));

    // The store does not answer twice (a busy Home), then does: the command is written once.
    const asked = admitExecution.mock.calls.length;
    admitExecution
      .mockRejectedValueOnce(new Error("the store did not answer"))
      .mockRejectedValueOnce(new Error("the store did not answer"));
    await command(1);
    expect(admitExecution.mock.calls.length - asked).toBe(3);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(JSON.parse(String(frames[0])).id).toBe(1);
    expect(client.signal.aborted).toBe(false);

    // The person lowers the agent to read-only right after that positive check (within any
    // freshness window): a command to the person's own Chrome is checked as it is written, always,
    // so the next one is refused. A refusal is not asked again, and nothing is written.
    const before = admitExecution.mock.calls.length;
    admitExecution.mockResolvedValueOnce({
      ...(await admitExecution.mock.results[0]!.value),
      mode: "read-only",
    });
    await expect(command(2)).rejects.toThrow("access mode");
    expect(admitExecution.mock.calls.length - before).toBe(1);
    expect(frames).toHaveLength(1);
  } finally {
    source.close();
    service.close();
  }
});

it("checks the current Chrome grant before each command and awaits detach evidence on Stop", async () => {
  const ownerId = createId("user");
  const sourceId = createId("browserSource");
  const deviceId = createId("device");
  const connectionId = "connected-agent";
  const authority = { ownerId, agentBindingId: "session:fixture" };
  const tab = shared();
  let grant = AgentGrantSchema.parse({ scope: "everything" });
  const admitExecution: OpensteerStore["admitExecution"] = async ({ ownerUserId, subject }) => ({
    ownerUserId,
    subject,
    actor: "agent",
    agentConnection: {
      agentConnectionId: connectionId,
      grant,
      grantRevision: 1,
      consentVersion: 2,
      accessMode: "full-access",
    },
    mode: "full-access",
    runId: null,
    threadId: createId("thread"),
    runMode: null,
    taskMode: "full-access",
  });
  const open = vi.fn(async () => {});
  const finish = vi.fn(async () => {});
  const service = new ChromeSharedTabs(
    { admitExecution },
    {
      attempts: { open, finish, recordDetach: async () => {}, recover: async () => {} },
      device: async () => "Work Mac",
    },
  );
  const peer = chromePeer((frame) => {
    expect(source.receive(frame)).toBeUndefined();
  });
  const source = service.connectSource({
    ownerId,
    sourceId,
    deviceId,
    detachReceipts: true,
    fail: () => {},
    name: "Chrome",
    write: peer.write,
  });
  try {
    await source.receive(tab);
    const port = service.browserUsePort(async () => authority, tab.shareId);
    const call = {
      contextKey: "fixture",
      signal: new AbortController().signal,
      deadline: Date.now() + 5_000,
      maxBytes: 4096,
      maxDepth: 16,
      maxEntries: 256,
    };
    const target = await port.openPage(tab.shareId, call);
    await port.command(target, "Runtime.evaluate", { expression: "1" }, undefined, call);
    expect(open).toHaveBeenCalledOnce();
    expect(peer.commands).toHaveLength(1);
    grant = AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [] });
    await expect(
      port.command(target, "Runtime.evaluate", { expression: "2" }, undefined, call),
    ).rejects.toThrow("This Chrome tab is no longer shared.");
    expect(peer.commands).toHaveLength(1);
    const stopping = service.closeForBinding(authority.agentBindingId, "Stopped");
    expect(peer.commands).toContainEqual(expect.objectContaining({ action: "unshare" }));
    expect(finish).not.toHaveBeenCalled();
    const revoked = vi.fn();
    const revoking = service.stopSource(sourceId).then(revoked);
    await source.receive(shared());
    grant = AgentGrantSchema.parse({ scope: "everything" });
    await expect(service.listForBinding(authority)).resolves.toEqual([]);
    expect(revoked).not.toHaveBeenCalled();
    const detached = source.receive({ type: "tab.detached", shareId: tab.shareId });
    await Promise.all([stopping, revoking, detached]);
    expect(finish).toHaveBeenCalledExactlyOnceWith(connectionId, expect.any(String), true);
  } finally {
    source.close();
  }
});

it("rejects a stale reviewed Chrome mode at ticket issue, attach, and command dispatch", async () => {
  const ownerId = createId("user");
  const sourceId = createId("browserSource");
  const threadId = createId("thread");
  const authority = { ownerId, agentBindingId: "session:fixture" };
  const tab = shared();
  const agentConnection = {
    agentConnectionId: "connected-agent",
    grant: AgentGrantSchema.parse({ scope: "everything" }),
    grantRevision: 1,
    consentVersion: 2,
    accessMode: "full-access",
  } as const;
  let mode: "full-access" | "approval-required" = "full-access";
  const admitExecution: OpensteerStore["admitExecution"] = async ({ ownerUserId, subject }) => ({
    ownerUserId,
    subject,
    actor: "agent",
    agentConnection,
    mode,
    runId: null,
    threadId,
    runMode: null,
    taskMode: mode,
  });
  const open = vi.fn(async () => {});
  const service = new ChromeSharedTabs(
    { admitExecution },
    {
      attempts: {
        open,
        finish: async () => {},
        recordDetach: async () => {},
        recover: async () => {},
      },
      device: async () => "Work Mac",
    },
  );
  const peer = chromePeer((frame) => {
    expect(source.receive(frame)).toBeUndefined();
  });
  const source = service.connectSource({
    ownerId,
    sourceId,
    deviceId: createId("device"),
    detachReceipts: true,
    fail: () => {},
    name: "Chrome",
    write: peer.write,
  });
  try {
    await source.receive(tab);
    const signal = new AbortController().signal;
    const input = {
      authority,
      tabId: tab.shareId,
      expectedAccess: { accessMode: "full-access", grantRevision: 1 } as const,
    };
    const claims = async () => {
      const { ticket } = await service.issueStandardCdpTicket(input);
      return service.standardCdpTickets.consume(ticket)!;
    };
    const beforeLowering = await claims();
    const stale = await claims();
    const client = await service.attachStandardCdpForAgent(beforeLowering, signal);
    const reply = Promise.withResolvers<{ result?: { sessionId: string } }>();
    client.onFrame((frame) => {
      const message = JSON.parse(frame.toString("utf8"));
      if (message.id === 1) reply.resolve(message);
    });
    await client.send(
      Buffer.from(
        JSON.stringify({
          id: 1,
          method: "Target.attachToTarget",
          params: { targetId: tab.targetId, flatten: true },
        }),
      ),
    );
    const attached = await reply.promise;
    expect(attached).toMatchObject({ result: { sessionId: expect.any(String) } });
    const sessionId = attached.result!.sessionId;

    mode = "approval-required";
    const ended = {
      name: "BrowserCdpConnectionEnded",
      message: "This browser authority changed. Request a new attachment.",
    };
    await expect(service.issueStandardCdpTicket(input)).rejects.toMatchObject(ended);
    await expect(service.attachStandardCdpForAgent(stale, signal)).rejects.toMatchObject(ended);
    await expect(client.reauthorize()).rejects.toMatchObject(ended);
    await expect(
      client.send(
        Buffer.from(
          JSON.stringify({
            id: 2,
            sessionId,
            method: "Runtime.evaluate",
            params: { expression: "1" },
          }),
        ),
      ),
    ).rejects.toMatchObject(ended);
    expect(peer.commands).toEqual([]);
    expect(open).toHaveBeenCalledOnce();
  } finally {
    source.close();
  }
});

it("answers a connection on a shared tab the one sentence for a command outside the list, before the tab's own check", async () => {
  const sentence = (method: string) =>
    `${method} is not available to a connected agent. Its CDP acts on its own pages through the Accessibility, Console, CSS, Debugger, DOM, DOMSnapshot, Emulation, Fetch, Input, Log, Network, Page, Performance, Runtime, Target domains, and at the browser root only through Target and Browser.getVersion.`;
  const outside = [
    "Page.close",
    "Page.startScreencast",
    "Page.setViewport",
    "Page.setDeviceMetricsOverride",
    "Emulation.setVisibleSize",
    "Emulation.setPageScaleFactor",
    "Emulation.resetPageScaleFactor",
  ];
  for (const connection of [true, false]) {
    const tab = shared();
    const peer = chromePeer((frame) => backend.read(frame));
    const backend = new ChromeTabBackend(peer.write, () => {});
    const router = new SessionCdpRouter(backend);
    router.registerSession("first-share", tab.targetId, async () => false, "/");
    backend.update(tab);
    const client = router.openStandardClient("first-share", {
      wholeContext: false,
      ...(connection ? { connection: true } : {}),
    });
    const { sessionId } = (await client.send({
      method: "Target.attachToTarget",
      parameters: { targetId: tab.targetId, flatten: true },
    })) as { sessionId: string };
    const refusal = (method: string, parameters = {}) =>
      client.send({ method, parameters, sessionId }).then(
        () => "sent",
        (error: unknown) => (error as Error).message,
      );
    for (const method of outside)
      expect(await refusal(method), `${method} ${connection}`).toBe(
        connection ? sentence(method) : `${method} is unavailable on a shared Chrome tab.`,
      );
    // A listed command the tab cannot take keeps the tab's own sentence, for both.
    expect(
      await refusal("Emulation.setDeviceMetricsOverride", {
        width: 1,
        height: 1,
        deviceScaleFactor: 1,
        mobile: false,
      }),
    ).toBe("Emulation.setDeviceMetricsOverride is unavailable on a shared Chrome tab.");
    await router.close();
  }
});

it("names no shared tab on an extension's page to a connection, however it was reported (P6)", async () => {
  const ownerId = createId("user");
  const authority = { ownerId, agentBindingId: "session:fixture" };
  let connected = true;
  const admitExecution: OpensteerStore["admitExecution"] = async ({ ownerUserId, subject }) => ({
    ownerUserId,
    subject,
    actor: connected ? "agent" : "native",
    agentConnection: connected
      ? {
          agentConnectionId: "connected-agent",
          grant: AgentGrantSchema.parse({ scope: "everything" }),
          grantRevision: 1,
          consentVersion: 2,
          accessMode: "full-access",
        }
      : null,
    mode: "full-access",
    runId: null,
    threadId: createId("thread"),
    runMode: null,
    taskMode: "full-access",
  });
  const service = new ChromeSharedTabs(
    { admitExecution },
    {
      attempts: {
        open: async () => {},
        finish: async () => {},
        recordDetach: async () => {},
        recover: async () => {},
      },
      device: async () => "Work Mac",
    },
  );
  const peer = chromePeer((frame) => {
    expect(source.receive(frame)).toBeUndefined();
  });
  const source = service.connectSource({
    ownerId,
    sourceId: createId("browserSource"),
    deviceId: createId("device"),
    detachReceipts: true,
    fail: () => {},
    name: "Chrome",
    write: peer.write,
  });
  const web = shared();
  // The Home takes the address the extension sends; a source that sends an extension's page.
  const extension = {
    ...shared(),
    title: "My Extension Options",
    url: `chrome-extension://${"a".repeat(32)}/options.html`,
  };
  const call = {
    contextKey: "fixture",
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000,
    maxBytes: 4096,
    maxDepth: 16,
    maxEntries: 256,
  };
  try {
    await source.receive(web);
    await source.receive(extension);
    const listed = await service.listForBinding(authority);
    expect(listed.map(({ tabId }) => tabId)).toEqual([web.shareId]);
    const places = await service.tabPlaces(ownerId, {
      kind: "binding",
      bindingId: authority.agentBindingId,
    });
    expect(places.map(({ tabId }) => tabId)).toEqual([web.shareId]);
    const pages = await service.browserUsePort(async () => authority).listPages(call);
    expect(JSON.stringify(pages)).not.toContain("chrome-extension:");
    // Opening it answers as a share that does not exist.
    const absent = await service
      .browserUsePort(async () => authority, crypto.randomUUID())
      .openPage(crypto.randomUUID(), call)
      .catch((error: unknown) => error);
    const hidden = await service
      .browserUsePort(async () => authority, extension.shareId)
      .openPage(extension.shareId, call)
      .catch((error: unknown) => error);
    expect(String(hidden)).toBe(String(absent));
    // Your own agents, as before.
    connected = false;
    expect((await service.listForBinding(authority)).map(({ tabId }) => tabId).sort()).toEqual(
      [web.shareId, extension.shareId].sort(),
    );
  } finally {
    source.close();
  }
});

it("names no shared tab on an address of this Home to any agent, a connected agent or the person's own (rule 1)", async () => {
  const { ThisHomeAddressSet } = await import("@opensteer/shared/homeAddress");
  const ownerId = createId("user");
  const authority = { ownerId, agentBindingId: "session:fixture" };
  let connected = true;
  const admitExecution: OpensteerStore["admitExecution"] = async ({ ownerUserId, subject }) => ({
    ownerUserId,
    subject,
    actor: connected ? "agent" : "native",
    agentConnection: connected
      ? {
          agentConnectionId: "connected-agent",
          grant: AgentGrantSchema.parse({ scope: "everything" }),
          grantRevision: 1,
          consentVersion: 2,
          accessMode: "full-access",
        }
      : null,
    mode: "full-access",
    runId: null,
    threadId: createId("thread"),
    runMode: null,
    taskMode: "full-access",
  });
  const home = new ThisHomeAddressSet({
    origins: ["https://home.example.com"],
    loopbackPorts: [4310],
  });
  const service = new ChromeSharedTabs(
    { admitExecution },
    {
      attempts: {
        open: async () => {},
        finish: async () => {},
        recordDetach: async () => {},
        recover: async () => {},
      },
      device: async () => "Work Mac",
      homeAddresses: () => home,
    },
  );
  const peer = chromePeer((frame) => {
    expect(source.receive(frame)).toBeUndefined();
  });
  const source = service.connectSource({
    ownerId,
    sourceId: createId("browserSource"),
    deviceId: createId("device"),
    detachReceipts: true,
    fail: () => {},
    name: "Chrome",
    write: peer.write,
  });
  const web = shared();
  const devServer = { ...shared(), title: "Dev", url: "http://localhost:5173/" };
  const onHome = [
    { ...shared(), title: "Opensteer", url: "http://127.0.0.1:4310/tasks" },
    { ...shared(), title: "Opensteer", url: "https://home.example.com/" },
  ];
  const call = {
    contextKey: "fixture",
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000,
    maxBytes: 4096,
    maxDepth: 16,
    maxEntries: 256,
  };
  try {
    for (const tab of [web, devServer, ...onHome]) await source.receive(tab);
    for (const who of [true, false]) {
      connected = who;
      const listed = await service.listForBinding(authority);
      expect(listed.map(({ tabId }) => tabId).sort(), String(who)).toEqual(
        [web.shareId, devServer.shareId].sort(),
      );
      const pages = await service.browserUsePort(async () => authority).listPages(call);
      // The port with its colon: a random tab id is hex and can hold "4310" by chance.
      expect(JSON.stringify(pages)).not.toMatch(/:4310|home\.example/u);
      const absent = await service
        .browserUsePort(async () => authority, crypto.randomUUID())
        .openPage(crypto.randomUUID(), call)
        .catch((error: unknown) => error);
      for (const tab of onHome) {
        const hidden = await service
          .browserUsePort(async () => authority, tab.shareId)
          .openPage(tab.shareId, call)
          .catch((error: unknown) => error);
        expect(String(hidden), `${String(who)} ${tab.url}`).toBe(String(absent));
        await expect(
          service.issueStandardCdpTicket({ authority, tabId: tab.shareId }),
        ).rejects.toThrow();
      }
    }
  } finally {
    source.close();
  }
});

describe("a shared Chrome tab's agent never touches the Home's own cookies in the person's Chrome (G3)", () => {
  const home = { origins: ["https://home.example.com"], loopbackPorts: [4310] };
  const setup = async () => {
    const tab = shared();
    const peer = chromePeer((frame) => backend.read(frame));
    const backend = new ChromeTabBackend(
      peer.write,
      () => {},
      () => home,
    );
    backend.update(tab);
    const page = await backend.attach(tab.targetId);
    return { peer, page };
  };

  it("reads the page's cookies without the Home's, chosen by the Home's addresses", async () => {
    const { peer, page } = await setup();
    peer.onCommand.mockImplementation(() => ({
      cookies: [
        { name: "__Host-opensteer.session", domain: "home.example.com", value: "s" },
        { name: "anything", domain: ".home.example.com", value: "s" },
        { name: "opensteer.session", domain: "127.0.0.1", value: "s" },
        // A local site of the person's own on the loopback host, and another site's own cookie
        // that happens to share a name prefix: both stay (finding 9).
        { name: "theirs", domain: "127.0.0.1", value: "kept" },
        { name: "better-auth.session_token", domain: "web.test", value: "kept" },
        { name: "opensteer.session", domain: "web.test", value: "kept" },
      ],
    }));
    for (const method of ["Network.getCookies", "Network.getAllCookies", "Storage.getCookies"]) {
      const read = (await page.send(method, {})) as { cookies: { name: string; domain: string }[] };
      expect(
        read.cookies.map(({ name, domain }) => `${name}@${domain}`),
        method,
      ).toEqual([
        "theirs@127.0.0.1",
        "better-auth.session_token@web.test",
        "opensteer.session@web.test",
      ]);
    }
  });

  it("refuses to write, overwrite, delete or clear the Home's cookies, or load the Home with them", async () => {
    const { peer, page } = await setup();
    const refusals: [string, Record<string, unknown>][] = [
      [
        "Network.setCookie",
        { name: "__Host-opensteer.session", value: "x", url: "https://home.example.com/" },
      ],
      ["Network.setCookie", { name: "opensteer.session", value: "x", domain: "127.0.0.1" }],
      ["Network.deleteCookies", { name: "__Host-opensteer.session", domain: "home.example.com" }],
      ["Network.deleteCookies", { name: "opensteer.session", url: "http://localhost:4310/" }],
      ["Network.setCookies", { cookies: [{ name: "a", value: "b", domain: "home.example.com" }] }],
      [
        "Storage.setCookies",
        { cookies: [{ name: "opensteer.session", value: "b", domain: "localhost" }] },
      ],
      ["Page.deleteCookie", { cookieName: "x", url: "https://home.example.com/" }],
      ["Network.clearBrowserCookies", {}],
      ["Storage.clearCookies", {}],
      ["Network.loadNetworkResource", { url: "https://home.example.com/v1/me", options: {} }],
      ["Network.loadNetworkResource", { url: "http://127.0.0.1:4310/v1/me", options: {} }],
    ];
    for (const [method, params] of refusals)
      await expect(page.send(method, params), method).rejects.toMatchObject({ code: "forbidden" });
    expect(peer.commands).toEqual([]);
    // Another site's cookies are the page's to change, as before.
    await page.send("Network.setCookie", { name: "theirs", value: "x", url: "https://web.test/" });
    await page.send("Network.deleteCookies", { name: "theirs", url: "http://127.0.0.1:5173/" });
    expect(
      peer.commands.map((command) => ("method" in command ? command.method : command.action)),
    ).toEqual(["Network.setCookie", "Network.deleteCookies"]);
  });
});

describe("a networked Home's apps are the Home's in a shared Chrome tab too", () => {
  const suffix = "home.apps.example.net";
  const appHost = `${"a".repeat(26)}.${suffix}`;
  const home = { origins: ["https://home.example.com"], loopbackPorts: [], appHostSuffix: suffix };
  const setup = async () => {
    const tab = shared();
    const peer = chromePeer((frame) => backend.read(frame));
    const backend = new ChromeTabBackend(
      peer.write,
      () => {},
      () => home,
    );
    backend.update(tab);
    const page = await backend.attach(tab.targetId);
    return { peer, page };
  };

  it("tells the extension the app host suffix when an attachment starts", async () => {
    const { peer, page } = await setup();
    await page.send("Runtime.evaluate", { expression: "1" });
    expect(peer.commands[0]).toMatchObject({
      homeAddresses: {
        origins: ["https://home.example.com"],
        loopbackPorts: [],
        appHostSuffix: suffix,
      },
    });
  });

  it("reads no app's cookie and writes or deletes none (the reviewer's four probes)", async () => {
    const { peer, page } = await setup();
    peer.onCommand.mockImplementation(() => ({
      cookies: [
        { name: "__Host-opensteer-app", domain: appHost, value: "s" },
        { name: "__Host-login", domain: `x.${appHost}`, value: "s" },
        // A cookie for the suffix itself is sent to every app of the Home.
        { name: "tossed", domain: `.${suffix}`, value: "s" },
        { name: "theirs", domain: "web.test", value: "kept" },
      ],
    }));
    for (const method of ["Network.getAllCookies", "Network.getCookies", "Storage.getCookies"]) {
      const read = (await page.send(method, {})) as { cookies: { name: string; domain: string }[] };
      expect(
        read.cookies.map(({ name, domain }) => `${name}@${domain}`),
        method,
      ).toEqual(["theirs@web.test"]);
    }
    const sent = peer.commands.length;
    for (const [method, params] of [
      ["Network.setCookie", { name: "__Host-opensteer-app", value: "x", domain: appHost }],
      ["Network.setCookie", { name: "a", value: "x", url: `https://${appHost}/` }],
      ["Network.deleteCookies", { name: "__Host-opensteer-app", domain: appHost }],
      ["Network.setCookies", { cookies: [{ name: "a", value: "b", domain: `.${appHost}` }] }],
      ["Network.setCookie", { name: "tossed", value: "x", domain: `.${suffix}` }],
    ] as const)
      await expect(page.send(method, params), method).rejects.toMatchObject({ code: "forbidden" });
    expect(peer.commands.length).toBe(sent);
  });
});

it.each(["unshare", "source disconnect"] as const)(
  "clears where a connected agent works when its shared Chrome tab stops being shared (%s), and tells the owner",
  async (ending) => {
    const service = new ChromeSharedTabs(
      { admitExecution: vi.fn() as never },
      { removed: (ownerId, tabId) => working.forgetTab(ownerId, tabId) },
    );
    const told: AgentPlace[] = [];
    const working = new AgentLiveWork(placeChanges((_owner, notice) => told.push(notice)));
    const ownerId = createId("user");
    const sessionId = createId("agentSession");
    const threadId = createId("thread");
    const source = service.connectSource({
      ownerId,
      sourceId: createId("browserSource"),
      name: "Chrome",
      write: () => true,
      fail: () => {},
    });
    const tab = shared();
    try {
      await source.receive(tab);
      knowSession(working, sessionId, threadId, ownerId);
      working.note(`session:${sessionId}`, tab.shareId as TabId);
      expect(working.places(ownerId)).toEqual([{ threadId, sessionId, tabId: tab.shareId }]);
      if (ending === "unshare")
        await source.receive({ type: "tab.unshared", shareId: tab.shareId });
      else source.close();
      expect(told.at(-1)).toEqual({ threadId, sessionId, tabId: null });
      expect(working.places(ownerId)).toEqual([]);
    } finally {
      service.close();
    }
  },
);
