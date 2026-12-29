import { ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import { describe, expect, it, vi } from "vitest";
import { OwnPages, OwnRequests } from "./own-pages.js";
import {
  OwnDocumentGates,
  SessionCdpRouter,
  type BrowserCdpBackend,
  type CdpChannel,
  type CdpCommand,
  type CdpEvent,
  type CdpParameters,
  type LeaveToPerson,
} from "./session-cdp-router.js";

/*
 * Opensteer's own pages stay with the person: the Home's and the Account's. Whatever browser is
 * behind the router and however an agent is attached, it is not given such a page, its requests or
 * its cookies, while everything else in the browser stays as readable as it was.
 */
const account = "https://accounts.example.test";
const home = "https://home.example.test";
const site = "https://shop.example.test/orders";
const addresses = { origins: [home], loopbackPorts: [4310], accountOrigins: [account] };
type Listener = (method: string, parameters: CdpParameters) => void;

class Pipe {
  readonly sent: { method: string; parameters: CdpParameters | undefined }[] = [];
  readonly listeners = new Set<Listener>();
  answer: (method: string, parameters?: CdpParameters) => unknown = () => ({});
  onEvent = (listener: Listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  send = async (method: string, parameters?: CdpParameters): Promise<unknown> => {
    this.sent.push({ method, parameters });
    if (method === "Runtime.enable")
      this.emit("Runtime.executionContextCreated", {
        context: {
          id: 1,
          uniqueId: "one",
          name: "",
          origin: site,
          auxData: { frameId: "page", isDefault: true, type: "default" },
        },
      });
    return this.answer(method, parameters);
  };
  closed = 0;
  /** The browser's own word that the session is over. */
  gone = Promise.resolve();
  emit(method: string, parameters: CdpParameters): void {
    for (const listener of this.listeners) listener(method, parameters);
  }
  methods = () => this.sent.map(({ method }) => method);
}

const cookie = (name: string, domain: string) => ({
  name,
  value: `${name}-value`,
  domain,
  path: "/",
  secure: true,
  httpOnly: true,
  session: true,
});
const own = cookie("__Host-opensteer.account", "accounts.example.test");
const homes = cookie("__Host-opensteer.session", "home.example.test");
const shop = cookie("basket", ".shop.example.test");
const local = cookie("opensteer.session", "localhost");

/** The page `page`, on the shop; an agent attached to it as each kind of agent is. */
async function browser(kind: "client" | "shared client" | "own client" | "script" | "own script") {
  const root = new Pipe();
  const page = new Pipe();
  const infos = new Map<string, Record<string, unknown>>(
    ["page", "other"].map((targetId) => [targetId, { targetId, type: "page", url: site }]),
  );
  let jar = [own, homes, shop, local];
  root.answer = (method, parameters) => {
    if (method === "Target.getTargets") return { targetInfos: [...infos.values()] };
    if (method === "Target.getTargetInfo")
      return { targetInfo: infos.get(String(parameters?.targetId)) };
    if (method === "Storage.getCookies") return { cookies: jar };
    if (method === "Storage.setCookies") {
      const { cookies } = parameters as { cookies: { name: string; expires?: number }[] };
      const gone = cookies.filter(({ expires }) => expires === 1).map(({ name }) => name);
      jar = jar.filter(({ name }) => !gone.includes(name));
    }
    return {};
  };
  page.answer = (method) =>
    method === "Network.getCookies" || method === "Network.getAllCookies"
      ? { cookies: [own, shop] }
      : {};
  const backend: BrowserCdpBackend = {
    dedicatedContext: true,
    attach: async (targetId): Promise<CdpChannel> => {
      const pipe = targetId === "page" ? page : new Pipe();
      return {
        send: pipe.send,
        onEvent: pipe.onEvent,
        close: async () => void pipe.closed++,
        gone: () => pipe.gone,
      };
    },
    send: root.send,
    onEvent: root.onEvent,
  };
  const router = new SessionCdpRouter(backend);
  router.registerSession("session", "page", async () => true, "/files");
  router.claimTarget("session", "other");
  let leave: LeaveToPerson = async () => undefined;
  backend.setHomeAddresses = (_home, ends) => void (leave = ends);
  await router.setHomeAddresses(addresses);
  const events: CdpEvent[] = [];
  const connection = !kind.startsWith("own ");
  let send: (command: CdpCommand) => Promise<unknown>;
  if (kind.endsWith("client")) {
    const client = router.openStandardClient("session", {
      wholeContext: kind !== "shared client",
      connection,
      signInConsent: true,
    });
    client.onEvent((event) => events.push(event));
    send = (command) => client.send(command);
    await send({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
  } else {
    router.openScriptAttachment(
      "session",
      "script",
      "page",
      { maxBytes: 1_000_000, maxDepth: 32, maxEntries: 16_384 },
      (event) => events.push(event),
      { connection },
    );
    send = (command) =>
      router.send("session", {
        ...command,
        scriptAttachmentId: "script",
        ...(connection ? { signInConsent: true as const } : {}),
      });
  }
  const attach = async () =>
    (
      (await send({
        method: "Target.attachToTarget",
        parameters: { targetId: "page", flatten: true },
      })) as { sessionId: string }
    ).sessionId;
  const go = (url: string) => {
    infos.set("page", { ...infos.get("page"), url });
    root.emit("Target.targetInfoChanged", { targetInfo: infos.get("page")! });
  };
  const sets = () => root.sent.filter(({ method }) => method === "Storage.setCookies");
  return { root, page, events, send, attach, go, router, sets, leave: () => leave("page") };
}
const kinds = ["client", "shared client", "own client", "script", "own script"] as const;

describe.each(kinds)("Opensteer's own pages stay with the person, beside an agent's %s", (kind) => {
  it.each([
    `${account}/consent?client_id=one`,
    `${account.toUpperCase()}/sign-in`,
    `${account}:8443/`,
    `${account.replace("https:", "http:")}/`,
    `view-source:${account}/sign-in`,
    `wss://accounts.example.test/socket`,
    `${home}/settings`,
    "http://localhost:4310/",
  ])("opens none for it: %s", async (url) => {
    const { send, attach } = await browser(kind);
    const sessionId = await attach();
    const unavailable = { message: "That page is not available here." };
    await expect(
      send({ method: "Page.navigate", parameters: { url }, sessionId }),
    ).rejects.toMatchObject(unavailable);
    await expect(
      send({ method: "Target.createTarget", parameters: { url } }),
    ).rejects.toMatchObject(unavailable);
  });

  it.each([
    "https://opensteer.example.test/docs",
    "https://example.test/",
    "http://localhost:5173/sign-in",
    "https://accounts.example.test.evil.example/",
    `${site}?next=${encodeURIComponent(account)}`,
  ])("leaves every other address as it was: %s", async (url) => {
    const { send, attach, page } = await browser(kind);
    const sessionId = await attach();
    await send({ method: "Page.navigate", parameters: { url }, sessionId });
    expect(page.sent).toContainEqual({ method: "Page.navigate", parameters: { url } });
  });

  it("lets go of a tab while the person is on one, and gives it back once they leave", async () => {
    const { send, attach, go, events } = await browser(kind);
    const sessionId = await attach();
    const evaluate = () =>
      send({ method: "Runtime.evaluate", parameters: { expression: "1" }, sessionId });
    await evaluate();
    events.length = 0;
    go(`${account}/consent`);
    await expect(evaluate()).rejects.toMatchObject({ code: "not_found" });
    await expect(attach()).rejects.toMatchObject({ code: "not_found" });
    const { targetInfos } = (await send({ method: "Target.getTargets" })) as {
      targetInfos: { targetId: string }[];
    };
    expect(targetInfos.map(({ targetId }) => targetId)).not.toContain("page");
    expect(JSON.stringify(events)).not.toContain("accounts.example.test");
    go(site);
    const again = await attach();
    await expect(
      send({ method: "Runtime.evaluate", parameters: { expression: "1" }, sessionId: again }),
    ).resolves.toBeDefined();
  });

  // A script has one page, and ends with it.
  const listens = !kind.endsWith("script");
  it.runIf(listens)(
    "says that the tab is gone while the person is on one, and is there again after",
    async () => {
      const { send, go, events } = await browser(kind);
      await send({ method: "Target.setDiscoverTargets", parameters: { discover: true } });
      const told = () =>
        events
          .splice(0)
          .map(({ method, parameters }) => [
            method,
            (parameters.targetInfo as { targetId?: string } | undefined)?.targetId ??
              parameters.targetId,
          ]);
      told();
      go(`${account}/consent`);
      go(`${account}/signed-in`);
      expect(told()).toEqual([["Target.targetDestroyed", "page"]]);
      go(site);
      go(`${site}further`);
      expect(told()).toEqual([
        ["Target.targetCreated", "page"],
        ["Target.targetInfoChanged", "page"],
      ]);
    },
  );

  it.runIf(listens)("says so on every line a client listens on", async () => {
    const { send, go, events } = await browser(kind);
    const { sessionId } = (await send({ method: "Target.attachToBrowserTarget" })) as {
      sessionId: string;
    };
    await send({ method: "Target.setDiscoverTargets", parameters: { discover: true }, sessionId });
    events.length = 0;
    go(`${account}/consent`);
    go(site);
    const told = events.map((event) => [event.method, event.sessionId]);
    for (const line of [undefined, sessionId])
      expect(told.filter(([, on]) => on === line).map(([method]) => method)).toEqual([
        "Target.targetDestroyed",
        "Target.targetCreated",
      ]);
  });

  it("tells an agent what its own page and that page's site say, the way there included", async () => {
    const { send, attach, page, events } = await browser(kind);
    const sessionId = await attach();
    await send({ method: "Network.enable", parameters: {}, sessionId });
    events.length = 0;
    const heard = () => events.splice(0).map(({ method }) => method);
    page.emit("Network.requestWillBeSent", { requestId: "go", request: { url: `${site}go` } });
    const headers = { location: `${account}/consent` };
    page.emit("Network.responseReceivedExtraInfo", { requestId: "go", headers, statusCode: 302 });
    expect(heard()).toContain("Network.requestWillBeSent");
    // From here on it is the Account that speaks.
    page.emit("Network.requestWillBeSent", {
      requestId: "go",
      request: { url: `${account}/consent` },
      redirectResponse: { url: `${site}go`, headers },
    });
    page.emit("Network.responseReceivedExtraInfo", {
      requestId: "go",
      headers: { location: `${account}/sign-in`, "set-cookie": "session=secret" },
    });
    page.emit("Network.responseReceived", {
      requestId: "go",
      response: { url: `${account}/consent`, headers: { "x-of-theirs": "1" } },
    });
    expect(heard()).toEqual([]);
  });

  it("has left the page before one loads there, and comes back only where it went elsewhere", async () => {
    const { send, attach, go, leave, page } = await browser(kind);
    const sessionId = await attach();
    const unanswered = Promise.withResolvers<unknown>();
    page.answer = (method) => (method === "Runtime.evaluate" ? unanswered.promise : {});
    const evaluate = () =>
      send({ method: "Runtime.evaluate", parameters: { expression: "1" }, sessionId });
    const waiting = evaluate().catch((error: unknown) => error);
    // Its work under way holds nothing up, and nothing it prepared for the next page is left.
    await leave();
    expect(page.closed).toBe(1);
    unanswered.resolve({});
    await waiting;
    await expect(evaluate()).rejects.toMatchObject({ code: "not_found" });
    const over = Promise.withResolvers<void>();
    page.gone = over.promise;
    // The page it left can still give itself another address of its own.
    go(`${site}another`);
    await expect(attach()).rejects.toMatchObject({ code: "not_found" });
    go("https://elsewhere.example.test/");
    await attach();
    // It is left once the browser says so.
    let left = false;
    const leaving = leave().then(() => (left = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(left).toBe(false);
    over.resolve();
    await leaving;
  });

  it("ends a session its agent let go of that still waits for an answer", async () => {
    const { send, attach, leave, page } = await browser(kind);
    const sessionId = await attach();
    page.answer = (method) => (method === "Runtime.evaluate" ? new Promise(() => undefined) : {});
    void send({
      method: "Runtime.evaluate",
      parameters: { expression: "waits" },
      sessionId,
    }).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    await send({ method: "Target.detachFromTarget", parameters: { sessionId } });
    await leave();
    expect(page.closed).toBe(1);
  });

  it("says where an agent's session there can't be ended", async () => {
    const { attach, leave, page } = await browser(kind);
    await attach();
    page.gone = Promise.reject(new Error("no way to end it"));
    await expect(leave()).rejects.toThrow("no way to end it");
  });

  it("gives a page that set out back only on its own word, however long it was on its way", async () => {
    vi.useFakeTimers();
    try {
      const { attach, leave, page } = await browser(kind);
      await attach();
      await leave();
      await vi.advanceTimersByTimeAsync(60_000);
      // On its way it answers nothing.
      page.answer = () => new Promise(() => undefined);
      const refused = expect(attach()).rejects.toMatchObject({ code: "not_found" });
      await vi.advanceTimersByTimeAsync(2_000);
      await refused;
      const at = (url: string) => () => ({ frameTree: { frame: { id: "page", url } } });
      page.answer = at(`${account}/consent`);
      await expect(attach()).rejects.toMatchObject({ code: "not_found" });
      // It never got there: stopped, or answered with a file.
      page.answer = at(site);
      await attach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends its session as the page itself says where it went, before the browser does", async () => {
    const { send, attach, page, events } = await browser(kind);
    const sessionId = await attach();
    page.emit("Page.frameNavigated", { frame: { id: "page", url: `${account}/sign-in` } });
    await expect(
      send({ method: "Page.captureScreenshot", parameters: {}, sessionId }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(JSON.stringify(events)).not.toContain("accounts.example.test");
  });

  it.skipIf(kind.startsWith("own "))(
    "says a frame that went to one is gone, so that nothing waits for it to load",
    async () => {
      const { send, attach, page, events } = await browser(kind);
      const sessionId = await attach();
      await send({ method: "Page.enable", parameters: {}, sessionId });
      const frames = {
        shown: { url: `${account}/consent` },
        refused: { url: "chrome-error://chromewebdata/", unreachableUrl: `${account}/consent` },
      };
      for (const [frameId, frame] of Object.entries(frames)) {
        page.emit("Page.frameAttached", { frameId, parentFrameId: "page" });
        events.length = 0;
        // The browser says where a frame is going before it goes.
        if (frameId === "shown")
          page.emit("Page.frameStartedNavigating", { frameId, url: frame.url, loaderId: "one" });
        page.emit("Page.frameNavigated", { frame: { id: frameId, parentId: "page", ...frame } });
        page.emit("Page.frameStoppedLoading", { frameId });
        expect(events).toMatchObject([
          { method: "Page.frameDetached", parameters: { frameId, reason: "remove" } },
        ]);
      }
      // In a process of its own it is a target, which the agent is not given either.
      page.emit("Page.frameAttached", { frameId: "apart", parentFrameId: "page" });
      events.length = 0;
      page.emit("Target.attachedToTarget", {
        sessionId: "physical",
        targetInfo: { targetId: "apart", type: "iframe", url: `${account}/consent` },
        waitingForDebugger: false,
      });
      expect(events).toMatchObject([
        { method: "Page.frameDetached", parameters: { frameId: "apart" } },
      ]);
    },
  );

  it("tells it nothing of a request there, and holds none up", async () => {
    const { send, attach, page, events } = await browser(kind);
    const sessionId = await attach();
    await send({ method: "Network.enable", parameters: {}, sessionId });
    events.length = 0;
    page.emit("Network.requestWillBeSentExtraInfo", {
      requestId: "one",
      headers: { Cookie: "__Host-opensteer.account=secret" },
      associatedCookies: [{ blockedReasons: [], cookie: own }],
    });
    page.emit("Network.requestWillBeSent", { requestId: "one", request: { url: `${account}/` } });
    page.emit("Network.responseReceivedExtraInfo", {
      requestId: "one",
      headers: { "set-cookie": "__Host-opensteer.account=secret" },
    });
    page.emit("Fetch.requestPaused", {
      requestId: "held",
      networkId: "one",
      request: { url: `${account}/consent` },
    });
    expect(events).toEqual([]);
    expect(page.sent).toContainEqual({
      method: "Fetch.continueRequest",
      parameters: { requestId: "held" },
    });
    page.emit("Fetch.requestPaused", {
      requestId: "answered",
      request: { url: `${account}/consent` },
      responseStatusCode: 200,
    });
    expect(page.sent).toContainEqual({
      method: "Fetch.continueResponse",
      parameters: { requestId: "answered" },
    });
    await expect(
      send({ method: "Network.getResponseBody", parameters: { requestId: "one" }, sessionId }),
    ).rejects.toMatchObject({ code: "not_found" });
    // Beside an address of the same site the browser lists the sign-in as one it did not send.
    page.emit("Network.requestWillBeSentExtraInfo", {
      requestId: "two",
      associatedCookies: [
        { blockedReasons: ["DomainMismatch"], cookie: own },
        { blockedReasons: [], cookie: shop },
      ],
    });
    page.emit("Network.requestWillBeSent", { requestId: "two", request: { url: site } });
    page.emit("Network.responseReceived", { requestId: "two", response: { url: site } });
    expect(events.map(({ method }) => method)).toEqual([
      "Network.requestWillBeSentExtraInfo",
      "Network.requestWillBeSent",
      "Network.responseReceived",
    ]);
    expect(events[0]!.parameters.associatedCookies).toEqual([{ blockedReasons: [], cookie: shop }]);
  });

  // A connected agent's script reads no cookies at all, as before.
  it.skipIf(kind === "script")("leaves only the person's sign-in out of the cookies", async () => {
    const { send, attach, page } = await browser(kind);
    expect(await send({ method: "Storage.getCookies" })).toEqual({ cookies: [shop, local] });
    const mine = { name: "__Host-opensteer.account", value: "planted" };
    const places = [
      { url: `${account}/` },
      { domain: "accounts.example.test" },
      // A browser keeps it by the host alone, and sends one of a domain above along.
      { url: `${account.replace("https:", "http:")}/` },
      { url: `${account}:8443/`, secure: true },
      { domain: ".example.test" },
      { url: `${account}:8443/`, cookies: [] },
      // A browser reads a domain as it reads an address.
      { domain: "%61ccounts.example.test" },
      { domain: "accounts\u3002example.test" },
      { domain: ".\uFF45xample.test" },
      { domain: "accounts.example.test:8443" },
      { domain: "accounts.example.test/x" },
      { domain: "u@accounts.example.test" },
      { domain: "acc\tounts.example.test" },
      { domain: "accounts.example.test\0" },
      { url: "https://accounts.example.test:x/" },
    ];
    for (const place of places)
      await expect(
        send({ method: "Storage.setCookies", parameters: { cookies: [{ ...mine, ...place }] } }),
      ).rejects.toMatchObject({ code: "not_found" });
    await send({ method: "Storage.setCookies", parameters: { cookies: [shop] } });
    if (kind === "own client") return;
    const sessionId = await attach();
    const urls = [account, site];
    for (const method of ["Network.getCookies", "Network.getAllCookies"].slice(
      0,
      kind === "own script" ? 2 : 1,
    ))
      expect(await send({ method, parameters: { urls }, sessionId })).toEqual({ cookies: [shop] });
    for (const method of ["Network.setCookie", "Network.deleteCookies"])
      for (const place of places)
        await expect(
          send({ method, parameters: { ...mine, ...place }, sessionId }),
        ).rejects.toMatchObject({ code: "not_found" });
    expect(page.methods()).not.toContain("Network.setCookie");
  });

  it.skipIf(kind === "script")("clears every cookie but the person's sign-in", async () => {
    const { send, root, sets } = await browser(kind);
    await send({ method: "Storage.clearCookies" });
    expect(root.methods()).not.toContain("Storage.clearCookies");
    const dropped = (cookies: unknown[]) => ({
      method: "Storage.setCookies",
      parameters: { cookies },
    });
    const gone = [shop, local].map(({ name }) => expect.objectContaining({ name, expires: 1 }));
    expect(sets()).toEqual([dropped(gone)]);
  });

  // One the browser can't name again keeps no other from going, and the agent is told.
  it.skipIf(kind === "script")("says when a cookie could not be cleared", async () => {
    const { send, root, sets } = await browser(kind);
    const answer = root.answer;
    root.answer = (command, parameters) => {
      const cookies = (parameters?.cookies ?? []) as { name: string }[];
      if (cookies.some(({ name }) => name === shop.name)) throw new Error("Invalid cookie fields");
      return answer(command, parameters);
    };
    await expect(send({ method: "Storage.clearCookies" })).rejects.toThrow(
      "Some cookies could not be cleared.",
    );
    const names = sets().map(({ parameters }) =>
      (parameters!.cookies as { name: string }[]).map(({ name }) => name),
    );
    expect(names).toEqual([[shop.name, local.name], [shop.name], [local.name]]);
  });
});

it("keeps the person's visits there out of a tab's history, and their data out of a clearing", async () => {
  const { send, attach, page } = await browser("own script");
  const sessionId = await attach();
  const entries = [
    { id: 1, url: site },
    { id: 2, url: `${account}/consent` },
  ];
  page.answer = (method) =>
    method === "Page.getNavigationHistory" ? { currentIndex: 0, entries } : {};
  expect(await send({ method: "Page.getNavigationHistory", sessionId })).toEqual({
    currentIndex: 0,
    entries: [entries[0]],
  });
  for (const origin of ["*", account])
    await expect(
      send({
        method: "Storage.clearDataForOrigin",
        parameters: { origin, storageTypes: "all" },
        sessionId,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
});

describe("a browser whose root takes no Fetch", () => {
  const at = (url: string) => ({ frameTree: { frame: { id: "main", url } } });
  function gates(answer: (method: string) => unknown = () => at(site)) {
    const own: { method: string; parameters: unknown }[] = [];
    const paused: ((event: CdpParameters) => void)[] = [];
    const close = vi.fn(async () => undefined);
    const held = new OwnDocumentGates(async (_targetId, onPaused) => {
      paused.push(onPaused);
      return {
        send: async (method, parameters) => {
          own.push({ method, parameters });
          return answer(method);
        },
        close,
      };
    });
    const leave = vi.fn<LeaveToPerson>(async () => undefined);
    void held.set(new ThisHomeAddressSet(addresses), leave);
    const sent: string[] = [];
    const agent = (targetId = "page") => {
      const line = held.line(targetId);
      return (method: string, onHeld?: () => void, parameters?: CdpParameters) =>
        line(
          method,
          parameters,
          async (go) => {
            sent.push(`${targetId} ${method}`);
            go();
            return method;
          },
          onHeld,
        );
    };
    return { held, own, paused, close, leave, sent, agent };
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("asks on one session of its own, once an agent works there, for the person's documents alone", async () => {
    const { held, own, paused, sent, agent } = gates();
    const [one, two] = [agent(), agent()];
    expect(paused).toHaveLength(0);
    // A client says as much to every tab as it connects, a sleeping one's too.
    await one("Page.enable");
    await one("Emulation.setEmulatedMedia");
    await one("Page.setFontFamilies");
    await one("Page.getFrameTree");
    await one("Page.addScriptToEvaluateOnNewDocument", undefined, { source: "", worldName: "own" });
    expect(paused).toHaveLength(0);
    sent.length = 0;
    await Promise.all([one("Runtime.evaluate"), one("Page.enable"), two("DOM.getDocument")]);
    await one("Page.navigate");
    expect(sent).toHaveLength(4);
    expect(sent.indexOf("page Runtime.evaluate")).toBeLessThan(sent.indexOf("page Page.enable"));
    expect(paused).toHaveLength(1);
    expect(own.map(({ method }) => method)).toEqual([
      "Fetch.enable",
      "Page.getFrameTree",
      "Page.getNavigationHistory",
    ]);
    const { patterns } = own[0]!.parameters as { patterns: Record<string, unknown>[] };
    expect(patterns).toContainEqual({
      urlPattern: "*accounts.example.test*",
      resourceType: "Document",
      requestStage: "Request",
    });
    expect(patterns.every(({ resourceType }) => resourceType === "Document")).toBe(true);
    held.drop("page");
    await one("Page.reload");
    expect(paused).toHaveLength(2);
  });

  it("holds one back until the agents have left, and loads none they can't be made to leave", async () => {
    const { own, paused, leave, close, agent } = gates();
    await agent()("DOM.getDocument");
    own.length = 0;
    const left = Promise.withResolvers<void>();
    leave.mockReturnValueOnce(left.promise);
    paused[0]!({ requestId: "one", request: { url: `${account}/consent` } });
    paused[0]!({ requestId: "two", request: { url: `${site}?${account}` } });
    await settled();
    expect(own).toEqual([{ method: "Fetch.continueRequest", parameters: { requestId: "two" } }]);
    expect(close).not.toHaveBeenCalled();
    left.resolve();
    await settled();
    // Letting go of the session lets go of the page, on whatever page the tab was.
    expect(close).toHaveBeenCalledOnce();
    expect(leave.mock.calls).toEqual([["page"]]);
    await agent()("DOM.getDocument");
    leave.mockRejectedValueOnce(new Error("still there"));
    paused[1]!({ requestId: "three", request: { url: account } });
    await settled();
    expect(own.at(-1)).toEqual({ method: "Page.stopLoading", parameters: {} });
    expect(close).toHaveBeenCalledTimes(2);
  });

  describe("a tab's history", () => {
    const behind = [{ url: `${account}/consent` }, { url: site }];
    const reset = { method: "Page.resetNavigationHistory", parameters: {} };

    it("starts anew when an agent starts to work in it and it holds one of theirs", async () => {
      const { own, sent, agent } = gates((method) =>
        method === "Page.getNavigationHistory" ? { entries: behind } : at(site),
      );
      await agent()("Runtime.evaluate");
      expect(own).toContainEqual(reset);
      expect(sent).toEqual(["page Runtime.evaluate"]);
    });

    it("gives no agent the page the tab is on by then", async () => {
      let url = site;
      const { own, sent, close, agent } = gates((method) => {
        if (method !== "Page.getNavigationHistory") return at(url);
        url = `${account}/consent`;
        return { entries: behind };
      });
      await expect(agent()("Runtime.evaluate")).rejects.toMatchObject({ code: "not_found" });
      // Nor a command that would bring back a page that does not answer.
      await expect(agent()("Page.reload")).rejects.toMatchObject({ code: "not_found" });
      expect(own).toContainEqual(reset);
      expect(sent).toEqual([]);
      expect(close).toHaveBeenCalledTimes(2);
    });

    it("may be kept from us only on a page of the browser's own, which an agent can but leave", async () => {
      let url = "chrome://version/";
      const { held, own, paused, close, agent } = gates((method) => {
        if (method !== "Page.getNavigationHistory") return at(url);
        if (url !== site) throw new Error("Not for this tab.");
        return { entries: behind };
      });
      const line = held.line("page");
      const sent: string[] = [];
      const go = (method: string, then = () => {}) =>
        line(method, undefined, async (onItsWay) => {
          sent.push(method);
          then();
          onItsWay();
        });
      // All at once: what comes after the way out is asked again where it led.
      const early = go("Runtime.evaluate");
      const [refused, , ...rest] = await Promise.allSettled([
        early,
        go("Page.navigate", () => (url = site)),
        go("Page.addScriptToEvaluateOnNewDocument"),
        go("Runtime.evaluate"),
      ]);
      expect(refused).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
      expect(rest.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
      expect(sent).toEqual([
        "Page.navigate",
        "Page.addScriptToEvaluateOnNewDocument",
        "Runtime.evaluate",
      ]);
      expect(own.filter(({ method }) => method === reset.method)).toHaveLength(1);
      own.length = 0;
      await go("Runtime.evaluate");
      expect(own).toEqual([]);
      expect(paused).toHaveLength(1);
      url = "https://other.example/";
      await expect(agent("other")("Page.navigate")).rejects.toThrow("Not for this tab.");
      expect(close).toHaveBeenCalledOnce();
    });

    it("lets nobody work on such a page, however two connections cross there", async () => {
      for (let apart = 0; apart < 40; apart++) {
        const { sent, agent } = gates((method) => {
          if (method === "Page.getNavigationHistory") throw new Error("Not for this tab.");
          return at("chrome://version/");
        });
        const [one, two] = [agent(), agent()];
        const working = [one("DOM.getDocument")];
        for (let step = 0; step < apart; step++) await Promise.resolve();
        working.push(two("Runtime.evaluate"), one("Runtime.evaluate"));
        const came = await Promise.allSettled(working);
        expect(came.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
        expect(sent, `${apart} apart`).toEqual([]);
      }
    });

    it("lets a client prepare the next page there, as it does when it connects", async () => {
      const { paused, sent, agent } = gates((method) => {
        if (method === "Page.getNavigationHistory") throw new Error("Not for this tab.");
        return at("chrome://version/");
      });
      const one = agent();
      const script = (more: CdpParameters) =>
        one("Page.addScriptToEvaluateOnNewDocument", undefined, { source: "1", ...more });
      await script({});
      for (const method of [
        "Emulation.setDeviceMetricsOverride",
        "Network.setExtraHTTPHeaders",
        "Runtime.addBinding",
      ])
        await one(method);
      expect(sent).toHaveLength(4);
      expect(paused).toHaveLength(1);
      await expect(script({ runImmediately: true })).rejects.toMatchObject({ code: "conflict" });
    });

    it("never holds up the answer a page on its way waits for", async () => {
      const arrived = Promise.withResolvers<unknown>();
      let onItsWay = false;
      const { sent, agent } = gates((method) => {
        if (method === "Page.getNavigationHistory" && !onItsWay)
          throw new Error("Not for this tab.");
        return onItsWay ? arrived.promise : at("chrome://version/");
      });
      const one = agent();
      await one("Fetch.enable");
      await one("Page.navigate");
      onItsWay = true;
      const title = one("Runtime.evaluate");
      await one("Fetch.continueRequest");
      expect(sent).toContain("page Fetch.continueRequest");
      expect(sent).not.toContain("page Runtime.evaluate");
      arrived.resolve(at(site));
      await title;
    });

    it("lets an agent bring back a tab whose page has ended, and do nothing else there", async () => {
      let ended = true;
      const { own, paused, sent, agent } = gates((method) => {
        if (method === "Page.getNavigationHistory") return { entries: behind };
        if (ended && method === "Page.getFrameTree") throw new Error("Its process has ended.");
        return at(site);
      });
      const one = agent();
      await expect(one("Runtime.evaluate")).rejects.toThrow("Its process has ended.");
      await one("Page.reload");
      ended = false;
      await one("Runtime.evaluate");
      expect(own).toContainEqual(reset);
      expect(sent).toEqual(["page Page.reload", "page Runtime.evaluate"]);
      // The person's own pages waited for the agents from the first command on.
      expect(paused).toHaveLength(1);
    });

    it("leaves no session behind on a page that went to the person meanwhile", async () => {
      let url = "chrome://version/";
      const { close, agent } = gates((method) => {
        if (method === "Page.getNavigationHistory") throw new Error("Not for this tab.");
        return at(url);
      });
      const one = agent();
      await one("Page.navigate");
      url = `${account}/consent`;
      await expect(one("Page.navigate")).rejects.toMatchObject({ code: "not_found" });
      expect(close).toHaveBeenCalledOnce();
    });
  });

  it("gives an agent no page that was already on its way there", async () => {
    const arrived = Promise.withResolvers<unknown>();
    const { close, sent, agent } = gates((method) =>
      method === "Page.getFrameTree" ? arrived.promise : {},
    );
    const refused = expect(
      agent()("Page.addScriptToEvaluateOnNewDocument", undefined, { source: "work()" }),
    ).rejects.toThrow("That page is not available here.");
    await settled();
    expect(sent).toEqual([]);
    arrived.resolve(at(`${account}/consent`));
    await refused;
    expect(sent).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("asks an open page for the new addresses when the Home's change", async () => {
    const { held, own, paused, leave, agent } = gates();
    await agent()("DOM.getDocument");
    own.length = 0;
    await held.set(
      new ThisHomeAddressSet({ ...addresses, origins: ["https://moved.test"] }),
      leave,
    );
    expect(JSON.stringify(own)).toContain("*moved.test*");
    paused[0]!({ requestId: "one", request: { url: "https://moved.test/" } });
    await settled();
    expect(leave).toHaveBeenCalledOnce();
    expect(paused).toHaveLength(1);
  });

  it("lets nobody prepare a page before it is asked for the new addresses", async () => {
    const asked = Promise.withResolvers<unknown>();
    let changing = false;
    const { held, sent, leave, agent } = gates((method) => {
      if (method === "Page.getNavigationHistory") throw new Error("Not for this tab.");
      return changing && method === "Fetch.enable" ? asked.promise : at("chrome://version/");
    });
    const one = agent();
    await one("Runtime.addBinding");
    changing = true;
    const changed = held.set(new ThisHomeAddressSet({ ...addresses, origins: [site] }), leave);
    const preparing = one("Page.addScriptToEvaluateOnNewDocument", undefined, { source: "1" });
    await settled();
    expect(sent).toEqual(["page Runtime.addBinding"]);
    asked.resolve({});
    await Promise.all([changed, preparing]);
    expect(sent).toHaveLength(2);
  });

  it("leaves an open page to the person when it is on one of the new addresses", async () => {
    const { held, leave, close, sent, agent } = gates();
    await agent()("DOM.getDocument");
    const changed = held.set(new ThisHomeAddressSet({ ...addresses, origins: [site] }), leave);
    await expect(agent()("Runtime.evaluate")).rejects.toMatchObject({ code: "not_found" });
    await changed;
    expect(leave).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalled();
    expect(sent).toEqual(["page DOM.getDocument"]);
  });

  it("lets go of the page where the browser doesn't say that a request went on", async () => {
    vi.useFakeTimers();
    try {
      const { paused, leave, close, agent } = gates((method) =>
        method === "Fetch.continueRequest" ? new Promise(() => undefined) : at(site),
      );
      await agent()("DOM.getDocument");
      paused[0]!({ requestId: "one", request: { url: `${site}?${account}` } });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(leave).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an agent help a page that does not answer, and go on elsewhere meanwhile", async () => {
    vi.useFakeTimers();
    try {
      const { sent, agent } = gates((method) =>
        method === "Page.getFrameTree" ? new Promise(() => undefined) : {},
      );
      const stuck = agent();
      const onHeld = vi.fn();
      const refused = expect(stuck("Runtime.evaluate", onHeld)).rejects.toMatchObject({
        code: "conflict",
        unsent: true,
      });
      expect(onHeld).toHaveBeenCalledOnce();
      await stuck("Page.handleJavaScriptDialog");
      const back = stuck("Page.reload");
      const armed = expect(
        stuck("Page.reload", undefined, { scriptToEvaluateOnLoad: "work()" }),
      ).rejects.toMatchObject({ code: "conflict" });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(sent).toEqual(["page Page.handleJavaScriptDialog"]);
      await vi.advanceTimersByTimeAsync(1);
      await refused;
      await back;
      await armed;
      expect(sent).toEqual(["page Page.handleJavaScriptDialog", "page Page.reload"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(["own client", "client"] as const)(
  "checks a finished frame document against its parent for %s",
  async (kind) => {
    const { send, attach, page, events, router, go } = await browser(kind);
    const parent = await attach();
    const response = (id: string, frameId = "frame", url = site, type = "Document") =>
      page.emit("Network.responseReceived", {
        requestId: id,
        loaderId: id,
        type,
        frameId,
        response: { url },
      });
    response("document");
    const child = (message: object) =>
      page.emit("Target.receivedMessageFromTarget", {
        sessionId: "physical",
        message: JSON.stringify(message),
      });
    let revoke: (() => void) | undefined;
    page.answer = (method, parameters) => {
      if (method === "Target.sendMessageToTarget") {
        const { id, method: nested } = JSON.parse(String(parameters?.message)) as {
          id: number;
          method: string;
        };
        if (nested === "Network.getResponseBody") revoke?.();
        child({ id, result: { body: "frame" } });
      }
      return {};
    };
    page.emit("Target.attachedToTarget", {
      sessionId: "physical",
      targetInfo: { targetId: "frame", type: "iframe", url: site },
    });
    const sessionId = String(
      events.find((e) => e.method === "Target.attachedToTarget" && e.sessionId === parent)
        ?.parameters.sessionId,
    );
    const read = (requestId: string, method = "Network.getResponseBody") =>
      send({ method, sessionId, parameters: { requestId } });
    const finish = (requestId: string) =>
      child({ method: "Network.loadingFinished", params: { requestId } });
    const refused = { code: "not_found", message: "That request is not available here." };
    await expect(read("document")).rejects.toMatchObject(refused);
    finish("document");
    await expect(read("document", "Network.getRequestPostData")).rejects.toMatchObject(refused);
    if (kind === "client") await expect(read("document")).rejects.toMatchObject(refused);
    else await expect(read("document")).resolves.toEqual({ body: "frame" });
    response("sibling", "other");
    response("image", "frame", site, "Image");
    response("hidden", "frame", account);
    for (const id of ["sibling", "image", "unknown", "hidden"]) {
      finish(id);
      await expect(read(id)).rejects.toMatchObject(refused);
    }
    if (kind === "own client") {
      await expect(read("document")).resolves.toEqual({ body: "frame" });
      await send({ method: "Network.disable", sessionId });
      await expect(read("document")).rejects.toMatchObject(refused);
      await send({ method: "Network.enable", sessionId });
      response("next");
      finish("next");
      await send({ method: "Network.disable", sessionId: parent });
      await expect(read("next")).rejects.toMatchObject(refused);
      await send({ method: "Network.enable", sessionId: parent });
      response("next");
      await expect(read("next")).rejects.toMatchObject(refused);
      finish("next");
      page.emit("Network.requestWillBeSent", { requestId: "next", request: { url: site } });
      await expect(read("next")).rejects.toMatchObject(refused);
      response("private");
      finish("private");
      child({
        method: "Network.requestWillBeSent",
        params: { requestId: "private", request: { url: account } },
      });
      await expect(read("private")).rejects.toMatchObject(refused);
      response("last");
      finish("last");
      revoke = () => response("last", "frame", home);
      await expect(read("last")).rejects.toMatchObject(refused);
      response("leaving");
      finish("leaving");
      revoke = () => go(home);
      await expect(read("leaving")).rejects.toMatchObject({ code: "not_found" });
    }
    await router.close();
  },
);

it("keeps a finished frame document private when the frame's hidden request list is full", () => {
  const ownPages = new OwnPages(new ThisHomeAddressSet(addresses));
  const parent = new OwnRequests();
  const child = new OwnRequests();
  child.frame = { id: "frame", parent: () => parent };
  const document = { requestId: "one", loaderId: "one", frameId: "frame", type: "Document" };
  parent.observe(ownPages, "Network.responseReceived", { ...document, response: { url: site } });
  child.observe(ownPages, "Network.loadingFinished", { requestId: "one" });
  for (let i = 0; i < 10_000; i++)
    child.observe(ownPages, "Network.requestWillBeSent", {
      requestId: String(i),
      request: { url: home },
    });
  child.observe(ownPages, "Network.requestWillBeSent", {
    requestId: "one",
    request: { url: home },
  });
  expect(child.isNamedBy(ownPages, "Network.getResponseBody", { requestId: "one" })).toBe(true);
});

it("lets an agent name only the requests it was told of, and none that went on to the person's", async () => {
  const { send, attach, page } = await browser("client");
  const sessionId = await attach();
  const body = (requestId: string, method = "Network.getResponseBody") =>
    send({ method, parameters: { requestId }, sessionId });
  const refused = { code: "not_found", message: "That request is not available here." };
  // The next number is easily guessed.
  await expect(body("interception-job-2.0", "Fetch.fulfillRequest")).rejects.toMatchObject(refused);
  page.emit("Network.requestWillBeSent", { requestId: "one", request: { url: `${site}/bounce` } });
  await expect(body("one")).resolves.toEqual({});
  // An answer on its way when the request goes on there is not given either.
  const answer = page.answer;
  page.answer = (method) => {
    page.emit("Network.requestWillBeSent", {
      requestId: "one",
      request: { url: `${account}/session` },
      redirectResponse: { url: `${site}/bounce` },
    });
    return method === "Network.getResponseBody" ? { body: "theirs" } : answer(method, {});
  };
  await expect(body("one")).rejects.toMatchObject(refused);
  page.emit("Network.loadingFinished", { requestId: "one" });
  await expect(body("one")).rejects.toMatchObject(refused);
});

it("counts a request as told only by its address, and never forgets one of the person's", async () => {
  const { send, attach, page, events } = await browser("client");
  const sessionId = await attach();
  const body = (requestId: string) =>
    send({ method: "Network.getResponseBody", parameters: { requestId }, sessionId });
  const refused = { code: "not_found", message: "That request is not available here." };
  const started = (requestId: string, url: string) =>
    page.emit("Network.requestWillBeSent", { requestId, request: { url } });
  const heard = () => events.splice(0).map(({ method }) => method);
  heard();

  // Begun before the agent listened: its end names no address.
  page.emit("Network.loadingFinished", { requestId: "before" });
  await expect(body("before")).rejects.toMatchObject(refused);

  // So does the opening of a socket, but it has headers; what comes over one the page can read.
  heard();
  const cookie = { headers: { Cookie: "__Host-opensteer.account=secret" } };
  page.emit("Network.webSocketWillSendHandshakeRequest", { requestId: "socket", request: cookie });
  page.emit("Network.webSocketHandshakeResponseReceived", {
    requestId: "socket",
    response: cookie,
  });
  expect(heard()).toEqual([]);
  page.emit("Network.webSocketFrameReceived", {
    requestId: "socket",
    response: { payloadData: "" },
  });
  expect(heard()).toEqual(["Network.webSocketFrameReceived"]);

  // Headers that come first wait for the address, and go with it.
  const headers = { "set-cookie": "__Host-opensteer.account=secret" };
  heard();
  page.emit("Network.responseReceivedExtraInfo", { requestId: "early", headers });
  started("early", `${account}/`);
  expect(heard()).toEqual([]);
  page.emit("Network.responseReceivedExtraInfo", { requestId: "site", headers: {} });
  expect(heard()).toEqual([]);
  started("site", site);
  expect(heard()).toEqual(["Network.responseReceivedExtraInfo", "Network.requestWillBeSent"]);
  await expect(body("site")).resolves.toEqual({});

  // While it does not listen, a request may go on to the person's unheard.
  const answer = page.answer;
  page.answer = (method, parameters) => {
    if (method === "Network.disable") started("late", site);
    return answer(method, parameters);
  };
  await send({ method: "Network.disable", sessionId });
  await send({ method: "Network.enable", sessionId });
  page.emit("Network.loadingFinished", { requestId: "site" });
  await expect(body("site")).rejects.toMatchObject(refused);
  await expect(body("late")).rejects.toMatchObject(refused);

  // However many follow, the first stays unknown, and after very many so does each new one.
  started("slow", `${account}/`);
  started("kept", site);
  heard();
  for (let count = 0; count < 12_000; count++) started(`many-${count}`, `${account}/`);
  for (const requestId of ["slow", "many-0", "many-11999"]) {
    page.emit("Network.responseReceivedExtraInfo", { requestId, headers });
    page.emit("Network.loadingFinished", { requestId });
    await expect(body(requestId)).rejects.toMatchObject(refused);
  }
  started("new", site);
  expect(heard()).toEqual([]);
  await expect(body("kept")).resolves.toEqual({});
});

it("lets an agent connect to the whole browser while the person is on one", async () => {
  const { send, go, events } = await browser("client");
  go(`${account}/consent`);
  await send({ method: "Target.setAutoAttach", parameters: { autoAttach: true, flatten: true } });
  const attached = () =>
    events
      .filter(({ method }) => method === "Target.attachedToTarget")
      .map(({ parameters }) => (parameters.targetInfo as { targetId: string }).targetId);
  await vi.waitFor(() => expect(attached()).toEqual(["other"]));
  go(site);
  await vi.waitFor(() => expect(attached()).toEqual(["other", "page"]));
});

it("asks nothing and answers as before where the Home told it no address", async () => {
  const { router, send, attach } = await browser("client");
  await router.setHomeAddresses({ origins: [], loopbackPorts: [] });
  const sessionId = await attach();
  await send({ method: "Page.navigate", parameters: { url: `${account}/` }, sessionId });
  expect(await send({ method: "Storage.getCookies" })).toEqual({
    cookies: [own, homes, shop, local],
  });
});
