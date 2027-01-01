import {
  hiddenTargetMessage,
  createId,
  OpensteerError,
  raisedBeforeEffect,
  requestOperationCallsMaxLength,
  type AgentConnectionId,
  type AgentGrant,
  type BrowserProfileId,
  type DeviceId,
  type RunnerId,
  type TabId,
  type UserId,
} from "@opensteer/core";
import { browser_connect } from "@opensteer/agent-tools/tools";
import { agentToolFailure } from "../agent-tool-failure.js";
import { agentWorkBinding } from "@opensteer/database";
import { describe, expect, it, vi } from "vitest";
import {
  OperationOutcomeUnknown,
  type AgentWorkService,
  type DirectOperation,
  type DirectOperationContext,
} from "../../agent-work/agent-work-service.js";
import { HomeAddressBook } from "../../browser/home-addresses.js";
import { browserNotOpened } from "../../browser/browser-not-opened.js";
import { BrowserCdpConnectionEnded } from "../../browser/browser-service.js";
import type { BrowserBindingTabActor } from "../../tabs/ports.js";
import type { ConnectionCaller } from "../agent-caller.js";
import { BrowserScriptConfinement, BrowserToolHandlers, type BrowserToolPorts } from "./browser.js";

const owner = createId("user") as UserId;
const runner = createId("runner") as RunnerId;
const device = createId("device") as DeviceId;
const mine = createId("browserProfile") as BrowserProfileId;
const theirs = createId("browserProfile") as BrowserProfileId;
const signIn = createId("browserProfile") as BrowserProfileId;
const myTab = createId("tab") as TabId;
const theirTab = createId("tab") as TabId;
const guestTab = createId("tab") as TabId;
const agent = createId("agentConnection") as AgentConnectionId;
const work = agentWorkBinding(agent, 1);

function connection(grant: AgentGrant): ConnectionCaller {
  return {
    kind: "connection",
    userId: owner,
    connectionId: agent,
    grant,
    grantRevision: 1,
    accessMode: "approval-required",
  } as unknown as ConnectionCaller;
}
const selected = (...profiles: BrowserProfileId[]): AgentGrant => ({
  scope: "selected",
  tasks: false,
  resources: profiles.map((profileId) => ({ kind: "browser-profile", profileId })),
});

function context(signal = new AbortController().signal): DirectOperationContext {
  return {
    connectionId: agent,
    generation: 1,
    operationId: createId("agentOperation"),
    requestId: null,
    grantRevision: 1,
    mode: "approval-required",
    bindingId: work,
    ownerUserId: owner,
    signal,
    deadline: Date.now() + 60_000,
    workingIn: vi.fn(),
    committedStep: vi.fn(),
    beforeBrowserCommand: async () => {},
    recheck: async () => {},
  } as unknown as DirectOperationContext;
}

function fixture(overrides: Partial<BrowserToolPorts> = {}) {
  const operations: DirectOperation<unknown>[] = [];
  const page = (tabId: TabId, profileId: BrowserProfileId | null) => ({
    tabId,
    kind: "page" as const,
    profile: profileId ? { profileId, name: "p" } : null,
  });
  const ports: BrowserToolPorts = {
    agentWork: {
      run: async (operation: DirectOperation<unknown>) => {
        operations.push(operation);
        const result = await operation.execute(context());
        return { status: "completed", operationId: "op", result };
      },
    } as unknown as AgentWorkService,
    tabs: {
      list: vi.fn(async () => ({
        tabs: [page(myTab, mine), page(guestTab, null)],
        groups: [],
        nextCursor: null,
      })),
      connectionTab: vi.fn(async (_actor: unknown, tabId: TabId) => ({
        generation: 4,
        kind: "page",
        profileId: tabId === myTab ? mine : null,
      })),
      open: vi.fn(async () => ({ tab: { tabId: myTab } })),
      bindBrowserScript: vi.fn(async () => ({
        tabId: myTab,
        sessionId: "bss_1",
        backend: "cdp",
        reloaded: false,
      })),
    } as unknown as BrowserToolPorts["tabs"],
    scripts: {
      runBrowserScript: vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] })),
    } as unknown as BrowserToolPorts["scripts"],
    confinement: new BrowserScriptConfinement(),
    profiles: async () => [
      { id: mine, name: "Shopping", home: { runnerId: runner, name: "Studio Mac" } },
      { id: theirs, name: "Banking", home: { runnerId: runner, name: "Studio Mac" } },
    ],
    requireDevice: async () => device,
    issueTicket: vi.fn(async () => ({
      ticket: "t".repeat(43),
      expiresAt: Date.now() + 60_000,
      connectionExpiresAt: Date.now() + 600_000,
      path: `/v1/browser/connect/${"t".repeat(43)}`,
      mode: "whole-context" as const,
    })),
    browserConnectionOrigin: () => "https://home.example.test",
    ...overrides,
  };
  return { ports, operations, handlers: new BrowserToolHandlers(ports) };
}

const call = <Input>(caller: ConnectionCaller, input: Input) => ({
  caller,
  input,
  operationKey: "key",
});
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpensteerError)) throw new Error(`Expected a refusal, got ${error}`);
  return { code: error.code, message: error.message, next: error.next };
}

describe("browser_use and browser_connect targets", () => {
  it("act in the one granted profile, named with its device, with the exact script reviewed", async () => {
    const { handlers, operations, ports } = fixture();
    const code = "// note\u2066\u200B\r\n\tprint('👩\u200D💻')";
    const result = await handlers.browser_use(
      call(connection(selected(mine)), { code, reason: "Look" }) as never,
    );
    expect(operations[0]).toMatchObject({
      tool: "browser_use",
      target: {
        grant: { kind: "browser-profile", profileId: mine },
        name: "Shopping",
        device: { id: device, name: "Studio Mac" },
      },
      effect: "write",
      calls: code,
      reason: "Look",
    });
    expect(ports.scripts.runBrowserScript).toHaveBeenCalledWith(
      expect.objectContaining({
        code,
        authority: { agentBindingId: work, ownerId: owner },
      }),
    );
    expect(result).toMatchObject({
      content: [{ type: "text", text: "ran" }],
      structuredContent: { status: "completed", profileId: mine },
    });
  });

  it("refuses a script larger than the Request before discovering its target", async () => {
    const { handlers, operations, ports } = fixture();
    const caller = connection(selected(mine));
    const tail = "print('last line')";
    const code = " ".repeat(requestOperationCallsMaxLength - tail.length) + tail;
    await expect(
      handlers.browser_use(call(caller, { code: code + "!", tabId: myTab })),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(ports.tabs.list).not.toHaveBeenCalled();
    expect(operations).toEqual([]);
    await handlers.browser_use(call(caller, { code, tabId: myTab }));
    expect(operations[0]).toMatchObject({ calls: code, targetGeneration: "4" });
  });

  it.each(["outcome-unknown", "browser-tab-open-outcome-unknown"])(
    "passes a browser script's %s to the pipeline as an unknown outcome",
    async (reason) => {
      const { handlers, ports } = fixture();
      vi.mocked(ports.scripts.runBrowserScript).mockRejectedValue(
        new OpensteerError({ code: "conflict", reason, message: "No browser reply" }),
      );
      await expect(
        handlers.browser_use(call(connection(selected(mine)), { code: "print(1)" })),
      ).rejects.toThrow(OperationOutcomeUnknown);
    },
  );

  it("refuse another agent's profile or tab exactly as one that does not exist", async () => {
    const { handlers, operations } = fixture();
    const caller = connection(selected(mine));
    for (const tool of ["browser_use", "browser_connect"] as const) {
      const run = (input: object) =>
        refusal(handlers[tool](call(caller, { code: "print(1)", ...input }) as never));
      expect(await run({ profileId: theirs })).toEqual(
        await run({ profileId: createId("browserProfile") }),
      );
      expect(await run({ profileId: theirs, tabId: myTab })).toEqual(
        await run({ profileId: theirs }),
      );
      expect(await run({ tabId: theirTab })).toEqual(await run({ tabId: createId("tab") }));
      expect(await run({ profileId: signIn })).toEqual(
        await run({ profileId: createId("browserProfile") }),
      );
    }
    expect(operations).toEqual([]);
  });

  it.each(["browser_use", "browser_connect"] as const)(
    "%s distinguishes an unavailable profile from an empty grant when no target is named",
    async (tool) => {
      const { handlers, operations } = fixture();
      const answer = (grant: AgentGrant) => {
        const caller = connection(grant);
        return refusal(
          tool === "browser_use"
            ? handlers.browser_use(call(caller, { code: "1" }))
            : handlers.browser_connect(call(caller, {})),
        );
      };
      expect(await answer(selected())).toEqual({
        code: "forbidden",
        message: "No browser profile is shared with this connected agent.",
        next: "The person can share one in Connected agents.",
      });
      expect(await answer(selected(createId("browserProfile")))).toEqual({
        code: "forbidden",
        message: "The browser profile shared with you isn’t available right now.",
        next: "Check again later, or ask the person to look in Opensteer.",
      });
      expect(operations).toEqual([]);
    },
  );

  it("never work in a Guest tab, and ask which profile when several are shared", async () => {
    const { handlers, operations } = fixture();
    expect(
      await refusal(
        handlers.browser_use(
          call(connection(selected(mine)), { code: "1", tabId: guestTab }) as never,
        ),
      ),
    ).toMatchObject({ code: "forbidden", message: expect.stringContaining("Guest") });
    expect(
      await refusal(
        handlers.browser_connect(call(connection(selected(mine, theirs)), {}) as never),
      ),
    ).toMatchObject({ code: "bad_request" });
    // An `everything` grant reaches the person's profiles, never the engine sign-in profile.
    expect(
      await refusal(
        handlers.browser_connect(
          call(connection({ scope: "everything" }), { profileId: signIn }) as never,
        ),
      ),
    ).toMatchObject({ code: "not_found" });
    expect(operations).toEqual([]);
  });

  it("answer an asleep or stopped device with its own refusal, before anyone is asked", async () => {
    const asleep = new OpensteerError({
      code: "conflict",
      reason: "device-asleep",
      message: "Studio Mac is asleep.",
    });
    const { handlers, operations } = fixture({
      requireDevice: async () => {
        throw asleep;
      },
    });
    await expect(
      handlers.browser_use(call(connection(selected(mine)), { code: "1" }) as never),
    ).rejects.toBe(asleep);
    expect(operations).toEqual([]);
  });

  it("refuses task scripts without a review service", async () => {
    const { handlers } = fixture();
    expect(
      await refusal(
        handlers.browser_use({
          caller: { kind: "run", accessMode: "approval-required" },
          input: { code: "1", profileId: mine },
          operationKey: "k",
        } as never),
      ),
    ).toMatchObject({ code: "forbidden" });
  });
});

describe("browser_connect", () => {
  it("keeps the page state warning through output projection", async () => {
    const { handlers, ports } = fixture();
    vi.mocked(ports.tabs.bindBrowserScript).mockResolvedValue({
      tabId: myTab,
      sessionId: "bss_1",
      reopened: true,
    } as never);
    const result = await handlers.browser_connect(call(connection(selected(mine)), {}));
    expect(
      browser_connect.output.parse({ ...result, operationId: createId("agentOperation") }),
    ).toMatchObject({
      reopened: true,
      note: expect.stringContaining("Typed text, scroll position and page state were lost"),
    });
  });
  it("explains an empty grant only when no profile was named", async () => {
    const { handlers, ports } = fixture();
    const profiles = vi.spyOn(ports, "profiles");
    const failure = async (grant: AgentGrant, profileId?: BrowserProfileId) => {
      const error = await handlers
        .browser_connect(call(connection(grant), { profileId }))
        .catch((error: unknown) => error);
      return agentToolFailure(error, "write", undefined, true);
    };
    expect(await failure(selected())).toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("No browser profile"),
    });
    for (const grant of [selected(), selected(mine)])
      for (const profileId of [theirs, signIn, createId("browserProfile")])
        expect(await failure(grant, profileId)).toEqual({
          code: "not_found",
          message: hiddenTargetMessage,
          retryable: false,
        });
    expect(profiles).not.toHaveBeenCalled();
  });
  it("hands out an endpoint on the Home's own origin, bound to the agent's work for one interval", async () => {
    const { handlers, operations, ports } = fixture();
    const before = Date.now();
    const result = await handlers.browser_connect(call(connection(selected(mine)), {}) as never);
    expect(operations[0]?.calls).toBe(
      'Control of the agent\'s own pages in the browser profile "Shopping" on Studio Mac for up to 10 minutes, through a raw browser connection (CDP), with access to every cookie and signed-in site in that profile. It ends sooner if you stop the agent, disconnect it or change its access.',
    );
    expect(ports.tabs.open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "browser-binding",
        owner: { kind: "agent", connectionId: agent },
      }),
      { kind: "page", profileId: mine, url: "about:blank" },
      expect.stringMatching(/^operation:/u),
    );
    const issued = vi.mocked(ports.issueTicket).mock.calls[0]![0];
    expect(issued).toMatchObject({
      authority: { agentBindingId: work, ownerId: owner },
      browserSessionId: "bss_1",
      seedTabId: myTab,
      mode: "whole-context",
    });
    expect(Date.parse(result.expiresAt!)).toBeGreaterThanOrEqual(before + 60_000);
    expect(Date.parse(result.expiresAt!)).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(Date.parse(result.connectionExpiresAt!)).toBeGreaterThanOrEqual(before + 600_000);
    expect(result.duration).toContain("approval lasts up to 10 minutes");
    expect(result).toMatchObject({
      status: "completed",
      endpoint: `wss://home.example.test/v1/browser/connect/${"t".repeat(43)}`,
      mode: "whole-context",
      connect: "chromium.connectOverCDP(endpoint)",
      tabId: myTab,
    });
    expect(operations[0]?.summarize?.(result as never)).toEqual({
      tabId: myTab,
      mode: "whole-context",
    });
  });

  it.each([
    [true, "chromium.connectOverCDP(endpoint)"],
    [false, "chromium.connectOverCDP(endpoint, { noDefaults: true })"],
  ] as const)(
    "gives session connection instructions for runtime defaults %s",
    async (supported, connect) => {
      const { handlers } = fixture({
        issueTicket: async () => ({
          ticket: "test",
          expiresAt: Date.now() + 60_000,
          connectionExpiresAt: Date.now() + 600_000,
          path: "/test",
          mode: "session",
          ...(supported ? { standardCdpDefaults: true } : {}),
        }),
      });
      expect(
        await handlers.browser_connect(call(connection(selected(mine)), {}) as never),
      ).toMatchObject({ connect });
    },
  );

  it("reaches a tab that is not on the first page of the list", async () => {
    const { handlers, ports } = fixture();
    const { tabs, ...rest } = await ports.tabs.list({} as never, {});
    vi.mocked(ports.tabs.connectionTab).mockResolvedValue({
      generation: 4,
      kind: "page",
      profileId: mine,
      openedBy: { connectionId: agent },
    });
    const before = Array.from({ length: 50 }, () => ({ ...tabs[1]!, tabId: createId("tab") }));
    vi.mocked(ports.tabs.list).mockImplementation(async (_actor, _input, _named, select) => ({
      ...rest,
      tabs: [...before, ...tabs].filter((tab) => select?.(tab) ?? true).slice(0, 50),
    }));
    expect(
      await handlers.browser_connect(call(connection(selected(mine)), { tabId: myTab }) as never),
    ).toMatchObject({ status: "completed", tabId: myTab });
  });

  it("refuses a person's page before binding it as the seed", async () => {
    const { handlers, ports } = fixture();
    vi.mocked(ports.tabs.connectionTab).mockResolvedValue({
      generation: 4,
      kind: "page",
      profileId: mine,
      openedBy: "person",
    });
    const connect = (tabId: TabId) =>
      refusal(handlers.browser_connect(call(connection(selected(mine)), { tabId }) as never));
    expect(await connect(myTab)).toEqual(await connect(createId("tab")));
    expect(ports.tabs.bindBrowserScript).not.toHaveBeenCalled();
    expect(ports.issueTicket).not.toHaveBeenCalled();
  });

  it("opens nothing and makes no ticket while the Home has no address to give", async () => {
    const { ports, handlers } = fixture({
      browserConnectionOrigin: () => {
        throw new OpensteerError({ code: "conflict", message: "The address is not ready yet." });
      },
    });
    expect(
      await refusal(handlers.browser_connect(call(connection(selected(mine)), {}) as never)),
    ).toMatchObject({ code: "conflict", message: "The address is not ready yet." });
    expect(ports.tabs.open).not.toHaveBeenCalled();
    expect(ports.issueTicket).not.toHaveBeenCalled();
  });

  it("returns the remote browser address for a call through a Mac Home's remote route", async () => {
    const book = new HomeAddressBook({
      canonicalOrigin: new URL("http://127.0.0.1:4310"),
      listenPort: 4310,
      personalRemoteAccess: true,
      readRoute: async () => null,
    });
    const requestOrigin = "https://mac.connect.test";
    book.publish(requestOrigin);
    const { handlers } = fixture({
      browserConnectionOrigin: (origin) => book.browserConnectionOrigin(origin),
    });
    const caller = { ...connection(selected(mine)), requestOrigin };
    expect(await handlers.browser_connect(call(caller, {}))).toMatchObject({
      endpoint: `wss://mac.connect.test/v1/browser/connect/${"t".repeat(43)}`,
    });
    const local = { ...caller, requestOrigin: "http://127.0.0.1:4310" };
    expect(await handlers.browser_connect(call(local, {}))).toMatchObject({
      endpoint: `ws://127.0.0.1:4310/v1/browser/connect/${"t".repeat(43)}`,
    });
  });

  it("uses ws:// only for a Home served over plain http, and refuses plainly where the browser cannot confine a raw client", async () => {
    const local = fixture({ browserConnectionOrigin: () => "http://127.0.0.1:4310" });
    expect(
      await local.handlers.browser_connect(call(connection(selected(mine)), {}) as never),
    ).toMatchObject({ endpoint: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:4310\/v1\//u) });
    const unconfined = fixture({
      issueTicket: async () => {
        throw new BrowserCdpConnectionEnded(
          "This browser tab does not support direct browser connections.",
        );
      },
    });
    expect(
      await refusal(
        unconfined.handlers.browser_connect(call(connection(selected(mine)), {}) as never),
      ),
    ).toMatchObject({
      code: "conflict",
      message: "This browser tab does not support direct browser connections.",
    });
  });
});

describe("BrowserScriptConfinement", () => {
  const actor = (bindingId: string = work): BrowserBindingTabActor => ({
    kind: "browser-binding",
    authority: { agentBindingId: bindingId, ownerId: owner },
    owner: { kind: "agent", connectionId: agent },
  });
  function tabs() {
    return {
      browserScriptPages: async function* () {
        yield { id: myTab, profileId: mine } as never;
        yield { id: theirTab, profileId: theirs } as never;
      },
      bindBrowserScript: vi.fn(async () => ({}) as never),
      open: vi.fn(async () => ({ tab: { tabId: myTab } }) as never),
      get: vi.fn(async (_owner: UserId, tabId: TabId) => ({
        kind: "page",
        profile: { profileId: tabId === myTab ? mine : theirs, name: "p" },
      })) as never,
    };
  }

  it("keeps a running script to the profile it was reviewed for", async () => {
    const confinement = new BrowserScriptConfinement();
    const inner = tabs();
    const narrowed = confinement.tabs(inner);
    await confinement.run(work, mine, async () => {
      const listed: unknown[] = [];
      for await (const row of narrowed.browserScriptPages(actor())) listed.push(row);
      expect(listed).toEqual([{ id: myTab, profileId: mine }]);
      await narrowed.bindBrowserScript(actor(), myTab);
      await expect(narrowed.bindBrowserScript(actor(), theirTab)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        narrowed.open(actor(), { kind: "page", profileId: theirs, url: "about:blank" }, "k"),
      ).rejects.toMatchObject({ code: "forbidden" });
      await narrowed.open(actor(), { kind: "page", profileId: mine, url: "about:blank" }, "k");
      // A second script of the same work may not run in another profile at the same time.
      await expect(confinement.run(work, theirs, async () => {})).rejects.toMatchObject({
        code: "conflict",
      });
    });
    expect(inner.bindBrowserScript).toHaveBeenCalledTimes(1);
    expect(inner.open).toHaveBeenCalledTimes(1);
    // Nothing runs for a binding with no reviewed script.
    await expect(
      narrowed.open(actor(), { kind: "page", profileId: mine, url: "about:blank" }, "k"),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

it.each([
  [true, "No room for this cloud browser right now."],
  [false, "This cloud browser did not open in time."],
])("says that nothing was done only where that is proved (full: %s)", (full, sentence) => {
  const message = (error: Error) => agentToolFailure(error, "write").message;
  expect(message(raisedBeforeEffect(browserNotOpened(full)))).toBe(`${sentence} Nothing was done.`);
  // An earlier step of the same script may have done something.
  expect(message(browserNotOpened(full))).toBe(sentence);
  // Every other refusal keeps its own words.
  const other = new OpensteerError({ code: "runner_offline", message: "The device is offline." });
  expect(message(raisedBeforeEffect(other))).toBe("The device is offline.");
});
