import { ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import { describe, expect, it } from "vitest";
import { CdpProductIsolation } from "./cdp-product-isolation.js";
import { ConnectionExtensionIsolation } from "./connection-extension-isolation.js";
import type { CdpParameters } from "./portable-session-cdp-router.js";

const extension = `chrome-extension://${"a".repeat(32)}`;

/** A connection's page session on a web page that holds one extension iframe. */
function page(): ConnectionExtensionIsolation {
  const isolation = new ConnectionExtensionIsolation("agent-world:test:", { targetId: "main" });
  expect(
    isolation.observeEvent("Page.frameNavigated", {
      frame: { id: "main", url: "https://web.test/", securityOrigin: "https://web.test" },
    }).action,
  ).toBe("forward");
  expect(
    isolation.observeEvent("Page.frameNavigated", {
      frame: { id: "ext-frame", parentId: "main", url: `${extension}/frame.html` },
    }).action,
  ).toBe("drop");
  return isolation;
}

const contentScriptStack = {
  callFrames: [
    {
      functionName: "",
      scriptId: "99",
      url: `${extension}/content.js`,
      lineNumber: 1,
      columnNumber: 1,
    },
  ],
};

describe.each(["cloud", "desktop"])("uncaught page errors on %s", (road) => {
  const error = {
    text: "Uncaught",
    executionContextId: 3,
    exception: { type: "object", description: "Error: event", objectId: "42.3.5" },
  };
  const script = { scriptId: "83", stackTrace: { callFrames: [{ scriptId: "83", url: "" }] } };

  function session() {
    const product = road === "desktop" ? new CdpProductIsolation() : undefined;
    const connected = new ConnectionExtensionIsolation("agent-world:test:", {
      targetId: "main",
      hides: (url) => url === "https://account.test/",
    });
    const deliver = (method: string, params: CdpParameters) => {
      const event =
        product && !product.observe(method, params) ? product.withoutStack(method, params) : params;
      const result = event && connected.observeEvent(method, event);
      return result?.action === "forward" ? result.params : undefined;
    };
    const context = (id: number, name: string, origin: string, isDefault = false) =>
      deliver("Runtime.executionContextCreated", {
        context: {
          id,
          name,
          origin,
          auxData: { frameId: "main", isDefault, type: isDefault ? "default" : "isolated" },
        },
      });
    context(3, "", "https://web.test", true);
    context(4, "Content script", extension);
    context(5, "Electron Isolated Context", "");
    const thrown = (change: CdpParameters = {}) =>
      deliver("Runtime.exceptionThrown", {
        timestamp: 1,
        exceptionDetails: { ...error, ...script, ...change },
      });
    return { deliver, thrown };
  }

  it("reports the error on both listening sessions without an unknown script or stack", () => {
    for (const listener of [session(), session()]) {
      expect(listener.thrown()).toEqual({ timestamp: 1, exceptionDetails: error });
      listener.deliver("Runtime.executionContextsCleared", {});
      expect(listener.thrown()).toBeUndefined();
    }
  });

  it("keeps errors from foreign worlds and private sources out of the page session", () => {
    const { thrown } = session();
    for (const id of [4, 5, 6, undefined]) {
      expect(
        thrown({ executionContextId: id, exception: { objectId: `42.${id}.5` } }),
      ).toBeUndefined();
      expect(thrown({ exception: { objectId: `42.${id}.5` } })).toBeUndefined();
    }
    expect(thrown({ executionContextId: undefined, exception: undefined })).toBeUndefined();
    for (const url of [
      extension + "/content.js",
      "https://account.test/",
      "file:///app/preload.js",
      "node:internal",
      "electron:preload",
    ]) {
      expect(thrown({ url })).toBeUndefined();
      const parent = { callFrames: [{ url }] };
      expect(thrown({ stackTrace: { ...script.stackTrace, parent } })).toBeUndefined();
    }
  });
});

describe("ConnectionExtensionIsolation: every field of a page session that can name an extension (N2)", () => {
  // Each row: an event a connection's own web page session can receive, carrying an extension's
  // frame, script or address in a field the per-method rules did not inspect.
  const dropped: [string, string, CdpParameters][] = [
    [
      "a frame an extension's content script attached",
      "Page.frameAttached",
      { frameId: "injected", parentFrameId: "main", stack: contentScriptStack },
    ],
    [
      "a frame attached inside an extension frame",
      "Page.frameAttached",
      { frameId: "nested", parentFrameId: "ext-frame" },
    ],
    [
      "a web frame navigated inside an extension frame",
      "Page.frameNavigated",
      { frame: { id: "nested-2", parentId: "ext-frame", url: "https://inner.test/" } },
    ],
    [
      "a request an extension sent (Origin)",
      "Network.requestWillBeSent",
      {
        requestId: "r1",
        frameId: "main",
        documentURL: "https://web.test/",
        request: { url: "https://api.test/", method: "GET", headers: { Origin: extension } },
      },
    ],
    [
      "a request from an extension page (Referer)",
      "Network.requestWillBeSentExtraInfo",
      { requestId: "r2", headers: { Referer: `${extension}/popup.html` } },
    ],
    [
      "a redirect from an extension address",
      "Network.requestWillBeSent",
      {
        requestId: "r3",
        frameId: "main",
        request: { url: "https://web.test/next", method: "GET", headers: {} },
        redirectResponse: { url: `${extension}/redir.html`, status: 302, headers: {} },
      },
    ],
    [
      "a response that names an extension origin",
      "Network.responseReceived",
      {
        requestId: "r4",
        frameId: "main",
        response: {
          url: "https://api.test/",
          status: 200,
          headers: { "Access-Control-Allow-Origin": extension },
        },
      },
    ],
    [
      "an IFRAME node whose frame is an extension's",
      "DOM.childNodeInserted",
      {
        parentNodeId: 4,
        previousNodeId: 5,
        node: { nodeId: 6, nodeName: "IFRAME", frameId: "ext-frame" },
      },
    ],
    [
      "an issue in an extension frame",
      "Audits.issueAdded",
      {
        issue: {
          code: "MixedContentIssue",
          details: { mixedContentIssueDetails: { frame: { frameId: "ext-frame" } } },
        },
      },
    ],
    [
      "an issue at an extension address",
      "Audits.issueAdded",
      {
        issue: {
          code: "CookieIssue",
          details: { cookieIssueDetails: { siteForCookies: `${extension}/` } },
        },
      },
    ],
    [
      "a dialog opened by an extension frame",
      "Page.javascriptDialogOpening",
      { url: `${extension}/frame.html`, message: "hi", type: "alert", hasBrowserHandler: false },
    ],
    [
      "a document opened in an extension frame",
      "Page.documentOpened",
      { frame: { id: "ext-frame", parentId: "main", url: "https://web.test/" } },
    ],
    [
      "a document opened in a frame nested in an extension frame",
      "Page.documentOpened",
      { frame: { id: "child-web", parentId: "ext-frame", url: "https://web.test/" } },
    ],
    [
      "an event shape no rule names, carrying an extension frame's id",
      "Made.upEvent",
      { thing: { id: "ext-frame" } },
    ],
    [
      "an extension frame's id deep in an array",
      "Made.upList",
      { items: [{ nested: [{ ref: "ext-frame" }] }] },
    ],
    [
      "a lifecycle event of an extension frame",
      "Page.lifecycleEvent",
      { frameId: "ext-frame", loaderId: "l1", name: "load", timestamp: 1 },
    ],
  ];
  for (const [name, method, params] of dropped)
    it(`drops ${name}`, () => {
      expect(page().observeEvent(method, params).action).toBe("drop");
    });

  it("treats a frame an extension attached, and one nested in an extension frame, as extension frames", () => {
    const isolation = page();
    isolation.observeEvent("Page.frameAttached", {
      frameId: "injected",
      parentFrameId: "main",
      stack: contentScriptStack,
    });
    isolation.observeEvent("Page.frameAttached", { frameId: "nested", parentFrameId: "ext-frame" });
    for (const frameId of ["injected", "nested"]) {
      expect(
        isolation.observeEvent("Page.frameNavigated", {
          frame: { id: frameId, parentId: "main", url: "https://inner.test/" },
        }).action,
      ).toBe("drop");
      expect(isolation.observeEvent("Page.frameStoppedLoading", { frameId }).action).toBe("drop");
    }
  });

  it.each([
    ["anonymous caller", { callFrames: [{ url: "" }, ...contentScriptStack.callFrames] }],
    [
      "page caller",
      { callFrames: [...contentScriptStack.callFrames, { url: "https://web.test/app.js" }] },
    ],
    [
      "async caller",
      { callFrames: [{ url: "" }], parent: { callFrames: [], parent: contentScriptStack } },
    ],
  ])("remembers a frame attached by an extension through a %s", (_, stack) => {
    const event = { frameId: "mixed", parentFrameId: "main", stack };
    const product = new CdpProductIsolation();
    for (const params of [event, product.withoutStack("Page.frameAttached", event)!]) {
      const isolation = page();
      expect(isolation.observeEvent("Page.frameAttached", params).action).toBe("drop");
      expect(isolation.observeEvent("Page.frameStoppedLoading", { frameId: "mixed" }).action).toBe(
        "drop",
      );
    }
  });

  it("checks unknown script ids when page scripts are known", () => {
    const isolation = page();
    const attach = (id: string, callFrames: CdpParameters[]) =>
      isolation.observeEvent("Page.frameAttached", {
        frameId: id,
        parentFrameId: "main",
        stack: { callFrames },
      }).action;
    const anonymous = { scriptId: "45", url: "" };
    expect(attach("before", [anonymous])).toBe("forward");
    expect(
      isolation.observeEvent("Page.frameNavigated", {
        frame: { id: "before", parentId: "main", url: extension + "/private" },
      }).action,
    ).toBe("drop");
    isolation.observeEvent("Runtime.executionContextCreated", {
      context: { id: 1, name: "", auxData: { frameId: "main", isDefault: true } },
    });
    const known = { scriptId: "1", url: "https://web.test/" };
    isolation.observeEvent("Debugger.scriptParsed", { ...known, executionContextId: 1 });
    expect(attach("page", [known])).toBe("forward");
    expect(attach("unknown", [anonymous])).toBe("drop");
    expect(attach("mixed", [known, anonymous])).toBe("drop");
  });

  it("keeps an extension frame private when the browser restores a cached page", () => {
    const isolation = page();
    isolation.observeEvent("Page.frameNavigated", {
      frame: { id: "main", url: "https://else.test/", loaderId: "new" },
    });
    isolation.observeEvent("Page.frameNavigated", {
      type: "BackForwardCacheRestore",
      frame: { id: "main", url: "https://web.test/", loaderId: "old" },
    });
    expect(
      isolation.observeEvent("Page.frameStoppedLoading", { frameId: "ext-frame" }).action,
    ).toBe("drop");
  });

  it("forwards the page's own events unchanged", () => {
    const isolation = page();
    const own: [string, CdpParameters][] = [
      ["Page.frameAttached", { frameId: "web-child", parentFrameId: "main" }],
      [
        "Network.requestWillBeSent",
        {
          requestId: "r5",
          frameId: "main",
          request: {
            url: "https://api.test/",
            method: "GET",
            headers: { Origin: "https://web.test" },
          },
        },
      ],
      [
        "DOM.childNodeInserted",
        {
          parentNodeId: 1,
          previousNodeId: 2,
          node: { nodeId: 3, nodeName: "IFRAME", frameId: "web-child" },
        },
      ],
      ["Page.lifecycleEvent", { frameId: "main", loaderId: "l2", name: "load", timestamp: 2 }],
    ];
    for (const [method, params] of own)
      expect(isolation.observeEvent(method, params), method).toEqual({ action: "forward", params });
  });

  it("compromises the channel when its main frame opens an extension document (P2)", () => {
    const isolation = page();
    expect(
      isolation.observeEvent("Page.documentOpened", {
        frame: { id: "main", url: `${extension}/page.html` },
      }),
    ).toEqual({ action: "compromised" });
    expect(isolation.compromised).toBe(true);
  });

  it("removes an extension frame's id from a reply under any key (P2)", () => {
    expect(
      page().sanitizeResult("Made.upCommand", {
        thing: { id: "ext-frame", name: "kept" },
        list: ["ext-frame", "web-child"],
      }),
    ).toEqual({ thing: { name: "kept" }, list: ["web-child"] });
  });

  it("removes an extension frame from a reply", () => {
    expect(
      page().sanitizeResult("DOM.getDocument", {
        root: {
          nodeId: 1,
          children: [
            { nodeId: 2, nodeName: "IFRAME", frameId: "ext-frame" },
            { nodeId: 3, nodeName: "IFRAME", frameId: "web-child" },
          ],
        },
      }),
    ).toEqual({
      root: {
        nodeId: 1,
        children: [
          { nodeId: 2, nodeName: "IFRAME" },
          { nodeId: 3, nodeName: "IFRAME", frameId: "web-child" },
        ],
      },
    });
  });
});

describe("a link the page sends as data", () => {
  const link = "https://accounts.test/consent";
  const url = "https://site.test/mine?next=" + encodeURIComponent(link);
  const headers = { Referer: "https://site.test/", "x-next": link };
  const message = (value: string) => ({
    type: "log",
    args: [{ type: "string", value }],
    executionContextId: 4,
    timestamp: 1234,
    stackTrace: {
      callFrames: [{ functionName: "", scriptId: "3", url: "", lineNumber: 0, columnNumber: 8 }],
    },
  });
  const request = {
    requestId: "1581.5",
    loaderId: "loader",
    documentURL: "https://site.test/",
    request: { url, method: "GET", headers },
    type: "Fetch",
    frameId: "main",
    initiator: {
      type: "script",
      stack: {
        callFrames: [{ functionName: "", scriptId: "4", url: "", lineNumber: 0, columnNumber: 0 }],
      },
    },
  };

  function session() {
    const home = new ThisHomeAddressSet({
      origins: [],
      loopbackPorts: [],
      accountOrigins: ["https://accounts.test"],
    });
    const product = new CdpProductIsolation();
    const connected = new ConnectionExtensionIsolation("agent-world:test:", {
      targetId: "main",
      hides: (value) => home.isPersons(value),
    });
    const deliver = (method: string, params: CdpParameters) => {
      const event = product.observe(method, params) ? params : product.withoutStack(method, params);
      return event && connected.observeEvent(method, event);
    };
    const context = (id: number, origin: string) =>
      deliver("Runtime.executionContextCreated", {
        context: {
          id,
          origin,
          name: "",
          uniqueId: String(id),
          auxData: { isDefault: true, type: "default", frameId: "main" },
        },
      });
    context(1, "://");
    deliver("Runtime.executionContextsCleared", {});
    deliver("Runtime.executionContextsCleared", {});
    deliver("Page.frameNavigated", { frame: { id: "main", url: "https://site.test/" } });
    context(4, "https://site.test");
    return deliver;
  }

  it("keeps the page's console argument after removing an unknown script's stack", () => {
    const { stackTrace: _stack, ...bare } = message(link);
    expect(session()("Runtime.consoleAPICalled", message(link))).toEqual({
      action: "forward",
      params: bare,
    });
  });
  it("keeps a request to the page's own site and its extra headers", () => {
    const deliver = session();
    expect(deliver("Network.requestWillBeSent", request)).toEqual({
      action: "forward",
      params: { ...request, initiator: { type: "script" } },
    });
    const extra = { requestId: request.requestId, associatedCookies: [], headers };
    expect(deliver("Network.requestWillBeSentExtraInfo", extra)).toEqual({
      action: "forward",
      params: extra,
    });
  });
  it("still checks the source, destination, world and extension addresses", () => {
    const deliver = session();
    for (const change of [
      { url: link },
      { headers: { Origin: link } },
      { headers: { Referer: link } },
      { headers: { "x-next": extension } },
    ])
      expect(
        deliver("Network.requestWillBeSent", {
          ...request,
          request: { ...request.request, ...change },
        })?.action,
      ).toBe("drop");
    expect(deliver("Runtime.consoleAPICalled", message(extension))?.action).toBe("drop");
    expect(
      deliver("Runtime.consoleAPICalled", { ...message(link), executionContextId: 1 }),
    ).toBeNull();
    deliver("Runtime.executionContextCreated", {
      context: { id: 5, name: "Electron Isolated Context" },
    });
    deliver("Debugger.scriptParsed", { scriptId: "preload", executionContextId: 5 });
    expect(
      deliver("Runtime.consoleAPICalled", { ...message(link), executionContextId: 5 }),
    ).toBeNull();
    expect(
      deliver("Network.requestWillBeSent", {
        ...request,
        initiator: { type: "script", stack: { callFrames: [{ scriptId: "preload", url: "" }] } },
      }),
    ).toBeNull();
    for (const address of ["file:///app/preload.cjs", "node:electron/js2c", "electron:preload"])
      expect(
        deliver("Runtime.consoleAPICalled", {
          ...message(link),
          stackTrace: { callFrames: [{ scriptId: "5", url: address }] },
        }),
      ).toBeNull();
  });
});

it("checks who attached a frame even when the product guard removed its stack", () => {
  const worlds = new CdpProductIsolation();
  const isolation = page();
  for (const [frameId, parentFrameId, stack, action] of [
    ["injected", "main", contentScriptStack, "drop"],
    ["nested", "ext-frame", { callFrames: [{ scriptId: "45" }] }, "drop"],
    ["child", "main", { callFrames: [{ scriptId: "45" }] }, "forward"],
  ] as const) {
    const event = { frameId, parentFrameId, stack };
    const bare = worlds.withoutStack("Page.frameAttached", event);
    expect(bare).toEqual({ frameId, parentFrameId });
    expect(isolation.observeEvent("Page.frameAttached", bare!).action).toBe(action);
    expect(isolation.observeEvent("Page.frameStoppedLoading", { frameId }).action).toBe(action);
  }
});
