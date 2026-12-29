import { expect, it, vi } from "vitest";
import { CdpProductIsolation, cdpProfileRefusal } from "./cdp-product-isolation.js";

it("admits page isolated worlds while isolating product preload, platform objects, scripts and IPC", () => {
  const worlds = new CdpProductIsolation();
  for (const [id, name] of [
    [1, ""],
    [2, "agent-world"],
    [3, "Electron Isolated Context"],
    [4, "opensteer-editing"],
  ] as const)
    worlds.observe("Runtime.executionContextCreated", {
      context: {
        id,
        name,
        uniqueId: `world-${id}`,
        auxData: { frameId: "frame", isDefault: id === 1, type: id === 1 ? "default" : "isolated" },
      },
    });
  expect(() =>
    worlds.assertCommand("Runtime.evaluate", { contextId: 2, expression: "42" }),
  ).not.toThrow();
  expect(() => worlds.assertCommand("Runtime.callFunctionOn", { objectId: "1.2.3" })).not.toThrow();
  expect(worlds.observe("Runtime.consoleAPICalled", { executionContextId: 2 })).toBe(true);
  for (const contextId of [3, 4]) {
    expect(() =>
      worlds.assertCommand("Runtime.evaluate", { contextId, expression: "require('electron')" }),
    ).toThrow("Opensteer");
    expect(() =>
      worlds.assertCommand("Runtime.getProperties", { objectId: `1.${contextId}.1` }),
    ).toThrow("Opensteer");
    expect(worlds.observe("Runtime.consoleAPICalled", { executionContextId: contextId })).toBe(
      false,
    );
  }
  worlds.observe("Debugger.scriptParsed", { scriptId: "page-script", executionContextId: 2 });
  worlds.observe("Debugger.scriptParsed", { scriptId: "preload-script", executionContextId: 3 });
  expect(() =>
    worlds.assertCommand("Debugger.getScriptSource", { scriptId: "page-script" }),
  ).not.toThrow();
  expect(() =>
    worlds.assertCommand("Debugger.getScriptSource", { scriptId: "preload-script" }),
  ).toThrow("Opensteer");
  expect(
    worlds.observe("Debugger.paused", {
      callFrames: [{ callFrameId: "preload-frame", location: { scriptId: "preload-script" } }],
    }),
  ).toBe(false);
  expect(() =>
    worlds.assertCommand("Debugger.evaluateOnCallFrame", { callFrameId: "preload-frame" }),
  ).toThrow("Opensteer");
  worlds.observePlatformCommand("Runtime.addBinding", { name: "host-bridge" });
  expect(() => worlds.assertCommand("Runtime.addBinding", { name: "host-bridge" })).toThrow(
    "Opensteer",
  );
  expect(worlds.observe("Runtime.bindingCalled", { name: "host-bridge", payload: "private" })).toBe(
    false,
  );
  expect(() =>
    worlds.assertCommand("Page.createIsolatedWorld", { worldName: "opensteer-frame" }),
  ).toThrow("Opensteer");
  expect(() => worlds.assertCommand("HeapProfiler.takeHeapSnapshot")).toThrow("Opensteer");
});

function cpuProfile(...callFrames: Record<string, unknown>[]) {
  return {
    profile: { nodes: callFrames.map((callFrame, index) => ({ id: index + 1, callFrame })) },
  };
}

const syntheticProfileFrame = (functionName: string) => ({
  scriptId: "0",
  functionName,
  url: "",
  lineNumber: -1,
  columnNumber: -1,
});

it("returns a CPU profile containing only V8 synthetic nodes without a script inventory", async () => {
  const worlds = new CdpProductIsolation();
  const inventory = vi.fn();
  const result = cpuProfile(...["(root)", "(idle)", "(program)"].map(syntheticProfileFrame));

  await expect(worlds.observeProfileResult(result, inventory)).resolves.toBeUndefined();
  expect(inventory).not.toHaveBeenCalled();
  expect(() => worlds.observeResult("Debugger.getStackTrace", {}, result)).toThrow("Opensteer");
  expect(() => worlds.assertCommand("Debugger.getScriptSource", { scriptId: "0" })).toThrow(
    "Opensteer",
  );
});

it("returns page frames in a CPU profile without the client enabling Debugger", async () => {
  const worlds = new CdpProductIsolation();
  const result = cpuProfile(syntheticProfileFrame("(root)"), {
    scriptId: "17",
    functionName: "work",
    url: "https://page.test/code.js",
    lineNumber: 4,
    columnNumber: 2,
  });

  await expect(
    worlds.observeProfileResult(result, async (observe) => {
      observe("Runtime.executionContextCreated", { context: { id: 2, name: "" } });
      observe("Debugger.scriptParsed", { scriptId: "17", executionContextId: 2 });
    }),
  ).resolves.toBeUndefined();
  expect(() => worlds.assertCommand("Debugger.getScriptSource", { scriptId: "17" })).toThrow(
    "Opensteer",
  );
});

it("refuses CPU profiles containing an internal or unclassified script", async () => {
  const worlds = new CdpProductIsolation();
  const result = cpuProfile(syntheticProfileFrame("(root)"), {
    scriptId: "17",
    functionName: "privateCode",
    url: "opensteer://preload",
    lineNumber: 4,
    columnNumber: 2,
  });

  for (const name of ["Electron Isolated Context", "opensteer-editing"]) {
    await expect(
      worlds.observeProfileResult(result, async (observe) => {
        observe("Runtime.executionContextCreated", { context: { id: 2, name } });
        observe("Debugger.scriptParsed", { scriptId: "17", executionContextId: 2 });
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(worlds.observeProfileResult(result, async () => {})).rejects.toMatchObject({
    code: "forbidden",
  });
  expect(() =>
    worlds.observeResult("Profiler.stop", {}, cpuProfile({ ...syntheticProfileFrame("work") })),
  ).toThrow("Opensteer");
});

it("names why a CPU profile was refused, in the same words to the agent", async () => {
  const pageFrame = {
    scriptId: "17",
    functionName: "work",
    url: "https://page.test/code.js",
    lineNumber: 4,
    columnNumber: 2,
  };
  const refusal = async (
    frames: Record<string, unknown>[],
    inspect: (observe: (method: string, parameters: Record<string, unknown>) => void) => void,
  ) => {
    const error = await new CdpProductIsolation()
      .observeProfileResult(
        cpuProfile(syntheticProfileFrame("(root)"), ...frames),
        async (observe) => inspect(observe),
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    if (error)
      expect(error).toMatchObject({
        code: "forbidden",
        message: "Profiler.stop returned Opensteer's preload or platform state.",
      });
    return error && cdpProfileRefusal(error);
  };
  const page = (observe: (method: string, parameters: Record<string, unknown>) => void) => {
    observe("Runtime.executionContextCreated", { context: { id: 2, name: "" } });
    observe("Runtime.executionContextCreated", { context: { id: 3, name: "opensteer-editing" } });
    observe("Debugger.scriptParsed", { scriptId: "17", executionContextId: 2 });
    observe("Debugger.scriptParsed", { scriptId: "18", executionContextId: 3 });
  };
  expect(await refusal([pageFrame], page)).toBeNull();
  // A platform frame is the reason even beside frames the guard cannot place.
  expect(
    await refusal(
      [
        { ...pageFrame, scriptId: "99" },
        syntheticProfileFrame("work"),
        { ...pageFrame, scriptId: "18" },
      ],
      page,
    ),
  ).toBe("platform-script");
  expect(await refusal([pageFrame, syntheticProfileFrame("work")], page)).toBe("native-frame");
  expect(await refusal([pageFrame, { ...pageFrame, scriptId: "99" }], page)).toBe("unknown-script");
  expect(await refusal([pageFrame], () => {})).toBe("uninspected");
  expect(await refusal([{ ...pageFrame, executionContextId: 3 }], page)).toBe("platform-state");
  expect(
    cdpProfileRefusal(new Error("Profiler.stop returned Opensteer's preload or platform state.")),
  ).toBeNull();
});

it("never places a script in a context it was not reported in", () => {
  const worlds = new CdpProductIsolation();
  // A page context reported without a unique id, and a script with no context.
  worlds.observe("Runtime.executionContextCreated", { context: { id: 1, name: "" } });
  worlds.observe("Debugger.scriptParsed", { scriptId: "5", executionContextId: null });
  worlds.observe("Debugger.scriptParsed", { scriptId: "6", executionContextId: "1" });
  worlds.observe("Debugger.scriptParsed", { scriptId: "7", executionContextId: 1 });
  for (const scriptId of ["5", "6"])
    expect(() => worlds.assertCommand("Debugger.getScriptSource", { scriptId })).toThrow(
      "Opensteer",
    );
  expect(() => worlds.assertCommand("Debugger.getScriptSource", { scriptId: "7" })).not.toThrow();
});

it("refuses Debugger.setBreakpointByUrl with a non-empty condition outside explicit http(s)/extension URLs while keeping conditionless breakpoints available to your own agents (N1 preload, S2)", () => {
  const worlds = new CdpProductIsolation();
  worlds.observe("Runtime.executionContextCreated", { context: { id: 1, name: "" } });
  worlds.observe("Runtime.executionContextCreated", {
    context: { id: 2, name: "Electron Isolated Context" },
  });
  worlds.observe("Debugger.scriptParsed", { scriptId: "page-1", executionContextId: 1 });
  worlds.observe("Debugger.scriptParsed", { scriptId: "preload-1", executionContextId: 2 });

  // Non-empty condition with urlRegex, scriptHash, or non-http(s)/extension URL is refused.
  for (const params of [
    { urlRegex: ".*", lineNumber: 0, condition: "window.pwn = true, false" },
    { scriptHash: "deadbeef", lineNumber: 0, condition: "window.pwn = true, false" },
    {
      url: "file:///app/browser-page-preload.cjs",
      lineNumber: 0,
      condition: "window.pwn = true, false",
    },
    { url: "opensteer://preload", lineNumber: 0, condition: "window.pwn = true, false" },
    { url: "blob:https://example.test/x", lineNumber: 0, condition: "window.pwn = true, false" },
    { url: "data:text/javascript,1", lineNumber: 0, condition: "window.pwn = true, false" },
    { lineNumber: 0, condition: "window.pwn = true, false" },
  ]) {
    expect(
      () => worlds.assertCommand("Debugger.setBreakpointByUrl", params),
      JSON.stringify(params),
    ).toThrow();
  }

  // S2: without a non-empty condition, your own agents keep urlRegex, scriptHash, relative sourceURLs
  // (such as electron-browser-smoke's `smoke-break.js`), and file:/blob:/data: URLs.
  for (const params of [
    { url: "smoke-break.js", lineNumber: 1 },
    { urlRegex: ".*", lineNumber: 0 },
    { urlRegex: ".*", lineNumber: 0, condition: "" },
    { scriptHash: "deadbeef", lineNumber: 0 },
    { url: "file:///app/page.js", lineNumber: 0 },
    { url: "blob:https://example.test/x", lineNumber: 0 },
    { url: "data:text/javascript,1", lineNumber: 0 },
    { url: "https://example.test/app.js", lineNumber: 0, condition: "x > 1" },
    {
      url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/content.js",
      lineNumber: 0,
      condition: "x > 1",
    },
  ]) {
    expect(
      () => worlds.assertCommand("Debugger.setBreakpointByUrl", params),
      JSON.stringify(params),
    ).not.toThrow();
  }

  // Result locations naming preload or unseen scripts are stripped instead of throwing after setting.
  const result = {
    breakpointId: "bp-1",
    locations: [
      { scriptId: "page-1", lineNumber: 0 },
      { scriptId: "preload-1", lineNumber: 0 },
      { scriptId: "unseen-9", lineNumber: 0 },
    ],
  };
  expect(() =>
    worlds.observeResult(
      "Debugger.setBreakpointByUrl",
      { url: "https://example.test/app.js", lineNumber: 0 },
      result,
    ),
  ).not.toThrow();
  expect(result.locations).toEqual([{ scriptId: "page-1", lineNumber: 0 }]);

  // S-f: when a Debugger.paused event is dropped because a lower call frame is in a preload
  // script, any page call frames recorded earlier in the same stack are cleared.
  expect(
    worlds.observe("Debugger.paused", {
      callFrames: [
        { callFrameId: "page-frame-1", location: { scriptId: "page-1", lineNumber: 0 } },
        { callFrameId: "preload-frame-2", location: { scriptId: "preload-1", lineNumber: 0 } },
      ],
    }),
  ).toBe(false);
  expect(() =>
    worlds.assertCommand("Debugger.evaluateOnCallFrame", {
      callFrameId: "page-frame-1",
      expression: "1",
    }),
  ).toThrow();

  // S-f fifth-look: when a Debugger.paused event has valid synchronous callFrames but is dropped
  // afterwards because asyncStackTrace references an unobserved script, page call frames collected
  // earlier in the same event are still cleared.
  expect(
    worlds.observe("Debugger.paused", {
      callFrames: [
        { callFrameId: "page-frame-async", location: { scriptId: "page-1", lineNumber: 0 } },
      ],
      asyncStackTrace: {
        callFrames: [{ scriptId: "unseen-async-1", lineNumber: 0 }],
      },
    }),
  ).toBe(false);
  expect(() =>
    worlds.assertCommand("Debugger.evaluateOnCallFrame", {
      callFrameId: "page-frame-async",
      expression: "1",
    }),
  ).toThrow();
});

it("tells of a request or message of the page's own without a stack it can't place", () => {
  const worlds = new CdpProductIsolation();
  for (const [id, name] of [
    [1, ""],
    [3, "Electron Isolated Context"],
  ] as const)
    worlds.observe("Runtime.executionContextCreated", {
      context: { id, name, uniqueId: `world-${id}`, auxData: { frameId: "frame" } },
    });
  worlds.observe("Debugger.scriptParsed", { scriptId: "preload", executionContextId: 3 });
  const stack = (scriptId: string) => ({ callFrames: [{ scriptId, functionName: "work" }] });
  const request = (scriptId: string) => ({
    requestId: "1",
    request: { url: "https://site.test/x.json" },
    initiator: { type: "script", stack: { ...stack("page"), parent: stack(scriptId) } },
  });
  expect(worlds.observe("Network.requestWillBeSent", request("page"))).toBe(false);
  expect(worlds.withoutStack("Network.requestWillBeSent", request("page"))).toEqual({
    requestId: "1",
    request: { url: "https://site.test/x.json" },
    initiator: { type: "script" },
  });
  expect(worlds.withoutStack("Network.requestWillBeSent", request("preload"))).toBeNull();
  // Nobody announced this script either, but its address says that it is the product's.
  expect(
    worlds.withoutStack("Network.requestWillBeSent", {
      ...request("page"),
      initiator: { type: "script", url: "file:///app/preload.cjs", stack: stack("page") },
    }),
  ).toBeNull();

  const message = (executionContextId: number) => ({
    type: "log",
    executionContextId,
    args: [{ type: "string", value: "hi" }],
    stackTrace: stack("page"),
  });
  expect(worlds.withoutStack("Runtime.consoleAPICalled", message(1))).toEqual({
    type: "log",
    executionContextId: 1,
    args: [{ type: "string", value: "hi" }],
  });
  expect(worlds.withoutStack("Runtime.consoleAPICalled", message(3))).toBeNull();
  const thrown = {
    exceptionDetails: {
      text: "Uncaught",
      executionContextId: 1,
      scriptId: "page",
      stackTrace: stack("page"),
    },
  };
  expect(worlds.withoutStack("Runtime.exceptionThrown", thrown)).toEqual({
    exceptionDetails: { text: "Uncaught", executionContextId: 1 },
  });
  const { executionContextId: _world, ...unplaced } = thrown.exceptionDetails;
  expect(worlds.withoutStack("Runtime.exceptionThrown", { exceptionDetails: unplaced })).toBeNull();
  expect(worlds.withoutStack("Debugger.paused", { callFrames: [] })).toBeNull();
});

it("tells an agent why its script failed, without the script's traces", () => {
  const worlds = new CdpProductIsolation();
  const context = { id: 1, name: "", origin: "https://site.test", uniqueId: "one" };
  worlds.observe("Runtime.executionContextCreated", { context });
  const exception = {
    type: "object",
    subtype: "error",
    className: "Error",
    description: "Error: no button",
    objectId: "1.1.2",
  };
  const place = { lineNumber: 0, columnNumber: 6 };
  const failed = (url: string, more: object = {}) => ({
    result: exception,
    exceptionDetails: {
      exceptionId: 1,
      text: "Uncaught",
      ...place,
      scriptId: "12",
      stackTrace: { callFrames: [{ functionName: "", scriptId: "12", url, ...place }] },
      exception,
      ...more,
    },
  });
  for (const method of ["Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.awaitPromise"]) {
    const answer = failed("");
    worlds.observeResult(method, {}, answer);
    expect(answer).toEqual({
      result: exception,
      exceptionDetails: { exceptionId: 1, text: "Uncaught", ...place, exception },
    });
    // One that comes from the app's own code still doesn't go at all.
    for (const url of ["file:///app/preload.cjs", "node:electron/js2c/sandbox_bundle"])
      expect(() => worlds.observeResult(method, {}, failed(url))).toThrow("platform state");
  }
  worlds.observe("Runtime.executionContextCreated", {
    context: { ...context, id: 2, uniqueId: "two", name: "Electron Isolated Context" },
  });
  const inside = { exception: { ...exception, objectId: "1.2.3" } };
  expect(() => worlds.observeResult("Runtime.evaluate", {}, failed("", inside))).toThrow(
    "platform state",
  );
});

it("keeps a script-created frame in the tree when its stack is unknown", () => {
  const worlds = new CdpProductIsolation();
  const method = "Page.frameAttached";
  const ids = { frameId: "child", parentFrameId: "main" };
  const stack = { callFrames: [{ scriptId: "45", url: "", functionName: "eval" }] };
  const event = { ...ids, stack };
  expect(worlds.observe(method, event)).toBe(false);
  expect(worlds.withoutStack(method, event)).toEqual(ids);
  expect(event.stack).toBe(stack);
  expect(worlds.withoutStack(method, { ...event, executionContextId: 3 })).toBeNull();

  worlds.observe("Runtime.executionContextCreated", { context: { id: 1, name: "" } });
  worlds.observe("Debugger.scriptParsed", { scriptId: "45", executionContextId: 1 });
  expect(worlds.observe(method, event)).toBe(true);
});

it("withholds a frame attached by a product script even in a parent stack", () => {
  const worlds = new CdpProductIsolation();
  worlds.observe("Runtime.executionContextCreated", {
    context: { id: 3, name: "Electron Isolated Context" },
  });
  worlds.observe("Debugger.scriptParsed", { scriptId: "preload", executionContextId: 3 });
  for (const frame of [
    { scriptId: "preload", url: "" },
    { scriptId: "unknown", url: "file:///app/preload.cjs" },
    { scriptId: "unknown", url: "node:internal" },
    { scriptId: "unknown", url: "electron:preload" },
  ]) {
    const event = {
      frameId: "child",
      parentFrameId: "main",
      stack: { callFrames: [{ scriptId: "45" }], parent: { callFrames: [frame] } },
    };
    expect(worlds.observe("Page.frameAttached", event)).toBe(false);
    expect(worlds.withoutStack("Page.frameAttached", event)).toBeNull();
    if (frame.scriptId === "preload") {
      const hub = new CdpProductIsolation();
      const bare = hub.withoutStack("Page.frameAttached", event)!;
      expect(worlds.observe("Page.frameAttached", bare)).toBe(false);
      expect(worlds.withoutStack("Page.frameAttached", bare)).toBeNull();
    }
  }
});

it("keeps events and evaluation errors from bundles with absolute sourceURL names", () => {
  const product = new CdpProductIsolation();
  for (const url of ["/src/app.ts", String.raw`C:\proj\app.ts`]) {
    const stack = { callFrames: [{ scriptId: "12", url }] };
    const ids = { frameId: "web", parentFrameId: "main" };
    expect(product.withoutStack("Page.frameAttached", { ...ids, stack })).toEqual(ids);
    const request = { initiator: { type: "script", stack } };
    expect(product.withoutStack("Network.requestWillBeSent", request)).toEqual({
      initiator: { type: "script" },
    });
    const exception = { description: "Error: missing title" };
    const result = { exceptionDetails: { scriptId: "12", url, stackTrace: stack, exception } };
    product.observeResult("Runtime.evaluate", {}, result);
    expect(result.exceptionDetails.exception).toEqual(exception);
    expect(result.exceptionDetails).not.toHaveProperty("stackTrace");
  }
});
