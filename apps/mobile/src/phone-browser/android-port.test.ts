import { expect, test, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import { FakePhoneBrowserNative } from "./fake-native.test-support.js";
import { composeAndroidBrowserPort } from "./android-port.js";
import { PhoneBrowserError, type PhoneBrowserNativeEvent } from "./native-port.js";

test("Android tests the views, then reads what the connection proved, by its own epoch", async () => {
  const views = new FakePhoneBrowserNative("android");
  const connection = new FakePhoneBrowserNative("android");
  const probed = vi.spyOn(views, "qualify");
  const read = vi.spyOn(connection, "initialize");
  const viewFence = vi.spyOn(views, "fence");
  const port = composeAndroidBrowserPort(views, connection);
  const epoch = port.fence("initialize");
  expect(viewFence).not.toHaveBeenCalled();
  views.epoch = epoch;
  const identity = { epoch, deploymentId: "enrolled-deployment", runnerId: "runner" };
  await port.initialize(identity);
  expect(probed).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(await port.qualify(identity)).toEqual({ ...connection.qualification, epoch });
  expect(port.currentEpoch?.()).toBe(epoch);
  expect(probed.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]!);
  await port.setForeground({ epoch, active: true });
  await port.setForeground({ epoch, active: false });
  expect(connection.calls.map(({ method }) => method)).toContain("setForeground");
});

test("Android reports an epoch that advanced while it started or was read", async () => {
  const views = new FakePhoneBrowserNative("android");
  const connection = new FakePhoneBrowserNative("android");
  views.epoch = 3;
  connection.epoch = 3;
  const origViewsInit = views.initialize.bind(views);
  vi.spyOn(views, "initialize").mockImplementation(async (input) => {
    const res = await origViewsInit(input);
    views.epoch = 4;
    connection.epoch = 4;
    return res;
  });
  const port = composeAndroidBrowserPort(views, connection);
  const identity = { deploymentId: "enrolled-deployment", runnerId: "runner" };
  expect((await port.initialize({ epoch: 3, ...identity })).epoch).toBe(4);
  const read = connection.initialize.bind(connection);
  vi.spyOn(connection, "initialize").mockImplementation(async (input) => {
    const res = await read(input);
    views.epoch = 5;
    return res;
  });
  expect((await port.qualify({ epoch: 4, ...identity })).epoch).toBe(5);
});

test("Android reads the current lifecycle directly from the native WebView port", async () => {
  const views = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  expect(port.currentLifecycle?.()).toEqual({ phase: "active", seq: 1 });

  await views.transition("interrupted");
  expect(port.currentLifecycle?.()).toEqual({ phase: "interrupted", seq: 2 });
});

test("native popup and viewer input refusals retain their typed reason", async () => {
  const views = new FakePhoneBrowserNative("android");
  const sentence =
    "A page opened this tab and this phone cannot hand it to an agent; open its address in a new tab instead.";
  vi.spyOn(views, "openCdpPipe").mockRejectedValue(
    Object.assign(new Error(sentence), { code: "unsupported-operation" }),
  );
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  await expect(
    port.openCdpPipe({
      epoch: 0,
      sessionId: "session",
      tabId: "popup",
      generation: 1,
      documentId: "document",
      geometryRevision: 1,
      attachmentId: "attachment",
    }),
  ).rejects.toEqual(new PhoneBrowserError("unsupported-operation", sentence));
  vi.spyOn(views, "applyViewerInput").mockRejectedValue(
    Object.assign(new Error("The drawn page geometry changed."), { code: "stale-geometry" }),
  );
  await expect(
    port.applyViewerInput({
      epoch: 0,
      sessionId: "session",
      tabId: "page",
      generation: 1,
      documentId: "document",
      geometryRevision: 1,
      channelId: "channel",
      message: {
        type: "clipboard.paste",
        surfaceId: BrowserSurfaceIdSchema.parse("page"),
        text: "viewer typed",
        contextId: "00000000-0000-4000-8000-000000000001",
      },
    }),
  ).rejects.toEqual(new PhoneBrowserError("stale-geometry", "The drawn page geometry changed."));
});

test("CDP dialogs, answers and cancellation interrupt unfinished relay work in ingress order", async () => {
  const views = new FakePhoneBrowserNative("android");
  const connection = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(views, connection);
  const blocked = Promise.withResolvers<void>();
  const seen: string[] = [];
  const stop = port.onEvent(async (event) => {
    seen.push(event.type);
    if (event.type === "relayCommand" && seen.length === 1) await blocked.promise;
    if (event.type === "connection") blocked.resolve();
  });
  try {
    const command = connection.emit({
      type: "relayCommand",
      message: { type: "browser.client-message", message: { type: "cdp.command" } },
    } as PhoneBrowserNativeEvent);
    await vi.waitFor(() => expect(seen).toEqual(["relayCommand"]));
    await withTimeout(
      Promise.all([
        command,
        views.emit({ type: "dialog" } as PhoneBrowserNativeEvent),
        connection.emit({
          type: "relayCommand",
          message: { type: "browser.client-message", message: { type: "dialog.respond" } },
        } as PhoneBrowserNativeEvent),
        connection.emit({ type: "connection" } as PhoneBrowserNativeEvent),
      ]),
      1000,
      {
        timeoutError: () =>
          new Error("CDP held its dialog or cancellation behind the interrupted command."),
      },
    );
    expect(seen).toEqual(["relayCommand", "dialog", "relayCommand", "connection"]);
  } finally {
    blocked.resolve();
    stop();
  }
});

test.each([
  ["ambiguous-target", "ambiguous", "ambiguous"],
  ["browser-unavailable", "unsupported-operation", "target-suspended"],
  ["cancelled", "forbidden", "not-actionable"],
  ["capture-busy", "not-actionable", "not-actionable"],
  ["capture-failed", "forbidden", "not-actionable"],
  ["cdp-command-failed", "unsupported-operation", "not-actionable"],
  ["debugging-still-accessible", "forbidden", "unsupported-operation"],
  ["dialog-open", "dialog-open", "dialog-open"],
  ["download-failed", "forbidden", "not-actionable"],
  ["epoch-exhausted", "forbidden", "forbidden"],
  ["file-cleanup-failed", "forbidden", "outcome-unknown"],
  ["file-not-ready", "timeout", "not-actionable"],
  ["forbidden", "forbidden", "forbidden"],
  ["foreground-required", "forbidden", "target-suspended"],
  ["host-not-ready", "forbidden", "not-actionable"],
  ["invalid-file", "forbidden", "not-actionable"],
  ["invalid-offset", "forbidden", "not-actionable"],
  ["invalid-url", "forbidden", "not-actionable"],
  ["invalid-viewport", "not-actionable", "not-actionable"],
  ["native-failure", "forbidden", "outcome-unknown"],
  ["navigation-failed", "not-actionable", "not-actionable"],
  ["not-actionable", "not-actionable", "not-actionable"],
  ["not-found", "not-found", "not-found"],
  ["outcome-unknown", "outcome-unknown", "outcome-unknown"],
  ["picker-busy", "forbidden", "not-actionable"],
  ["probe-failed", "forbidden", "unsupported-operation"],
  ["profile-clear-failed", "forbidden", "outcome-unknown"],
  ["profile-erasing", "forbidden", "forbidden"],
  ["profile-erasure-failed", "forbidden", "outcome-unknown"],
  ["profile-manifest-corrupt", "forbidden", "forbidden"],
  ["profile-manifest-full", "forbidden", "too-large"],
  ["profile-manifest-missing", "forbidden", "forbidden"],
  ["profile-manifest-write-failed", "forbidden", "outcome-unknown"],
  ["profile-missing", "forbidden", "forbidden"],
  ["profile-unavailable", "forbidden", "forbidden"],
  ["stale-dialog", "stale-dialog", "stale-dialog"],
  ["stale-document", "stale-document", "stale-document"],
  ["stale-epoch", "forbidden", "target-suspended"],
  ["stale-frame", "stale-document", "stale-document"],
  ["stale-geometry", "stale-geometry", "stale-geometry"],
  ["stale-input", "stale-document", "stale-document"],
  ["stale-presentation", "stale-document", "stale-document"],
  ["tab-exists", "forbidden", "not-actionable"],
  ["target-closed", "target-closed", "target-closed"],
  ["target-not-ready", "timeout", "not-actionable"],
  ["target-suspended", "target-suspended", "target-suspended"],
  ["timeout", "timeout", "timeout"],
  ["too-large", "too-large", "too-large"],
  ["unsupported-operation", "unsupported-operation", "unsupported-operation"],
] as const)(
  "maps Android native reason %s with or without code translation",
  async (reason, translated, code) => {
    const views = new FakePhoneBrowserNative("android");
    const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
    const create = vi.spyOn(views, "createTab");
    for (const nativeCode of new Set([translated, reason])) {
      create.mockRejectedValue({ code: nativeCode, message: reason });
      await expect(port.createTab(undefined as never)).rejects.toMatchObject({
        name: "PhoneBrowserError",
        code,
        message: expect.stringMatching(/\.$/u),
      });
    }
  },
);

test("keeps a safe diagnostic for Android profile and transport errors", async () => {
  const views = new FakePhoneBrowserNative("android");
  const connection = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(views, connection);
  vi.spyOn(views, "ensureProfile").mockRejectedValue({
    code: "forbidden",
    message: "profile-missing",
  });
  await expect(port.ensureProfile(undefined as never)).rejects.toEqual(
    new PhoneBrowserError("forbidden", "The browser profile is missing from this phone."),
  );
  vi.spyOn(connection, "sendRelay").mockRejectedValue({
    code: "retired-stream",
    message: "This phone cannot do that now.",
  });
  await expect(port.sendRelay(undefined as never)).rejects.toEqual(
    new PhoneBrowserError("target-suspended", "The phone's browser stream has changed."),
  );
  vi.spyOn(views, "sendCdp").mockRejectedValue({
    code: "cdp-command-failed",
    message: "Raw error from a page containing private text",
  });
  await expect(port.sendCdp(undefined as never)).rejects.toEqual(
    new PhoneBrowserError("not-actionable", "The browser could not complete the CDP command."),
  );
});

test.each([
  "initialize",
  "setForeground",
  "ensureProfile",
  "listProfiles",
  "eraseProfile",
  "eraseDeployment",
  "createTab",
  "createLocalTab",
  "destroyTab",
  "suspendTab",
  "resumeTab",
  "mountTab",
  "unmountTab",
  "resizeTab",
  "navigate",
  "respondDialog",
  "respondUpload",
  "performAction",
  "applyViewerInput",
  "startMedia",
  "stopMedia",
  "captureOnce",
  "capturePreview",
  "stageChunk",
  "finishSessionFiles",
  "cancelDownload",
  "attachAgent",
  "detachAgent",
  "authorizeCdp",
  "openCdpPipe",
  "sendCdp",
  "closeCdpPipe",
  "releaseCdp",
] as const)("wraps rejection from Android views.%s", async (method) => {
  const views = Object.assign(new FakePhoneBrowserNative("android"), {
    capturePreview: async () => null,
  });
  vi.spyOn(views, method).mockRejectedValue({ code: "forbidden", message: "stale-epoch" });
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  await expect(port[method]!({ epoch: 0, active: true } as never)).rejects.toMatchObject({
    name: "PhoneBrowserError",
    code: "target-suspended",
  });
});

test.each([
  ["qualify", "initialize"],
  ["setForeground", "setForeground"],
  ["verifyAttach", "verifyAttach"],
  ["commitAttach", "commitAttach"],
  ["sendRelay", "sendRelay"],
  ["closeChannel", "closeChannel"],
] as const)("wraps rejection from Android connection during %s", async (method, nativeMethod) => {
  const connection = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(new FakePhoneBrowserNative("android"), connection);
  vi.spyOn(connection, nativeMethod).mockRejectedValue({ code: "not-prepared" });
  await expect(port[method]({ epoch: 0, active: false } as never)).rejects.toMatchObject({
    name: "PhoneBrowserError",
    code: "target-suspended",
  });
});

test.each([
  ["channel-gone", "target-closed"],
  ["erasure-pending", "forbidden"],
  ["erasure-unavailable", "forbidden"],
  ["failed", "outcome-unknown"],
  ["forbidden", "forbidden"],
  ["host-unreachable", "target-suspended"],
  ["identity-unavailable", "forbidden"],
  ["invalid-key", "forbidden"],
  ["invalid-target", "forbidden"],
  ["invalid-ticket", "forbidden"],
  ["invalid-wire", "not-actionable"],
  ["lease-expired", "target-suspended"],
  ["not-prepared", "target-suspended"],
  ["protocol-error", "not-actionable"],
  ["retired-capability", "forbidden"],
  ["retired-capture", "forbidden"],
  ["retired-permit", "forbidden"],
  ["retired-stream", "target-suspended"],
  ["retired-ticket", "forbidden"],
  ["unavailable", "target-suspended"],
  ["unsupported", "unsupported-operation"],
  ["unverified-ticket", "forbidden"],
] as const)("maps Android connection refusal %s", async (nativeCode, code) => {
  const connection = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(new FakePhoneBrowserNative("android"), connection);
  vi.spyOn(connection, "verifyAttach").mockRejectedValue({
    code: nativeCode,
    message: "This phone cannot do that now.",
  });
  await expect(port.verifyAttach(undefined as never)).rejects.toMatchObject({
    name: "PhoneBrowserError",
    code,
    message: expect.not.stringContaining("This phone cannot do that now."),
  });
});

test("a person popup is delivered while an earlier remote send is blocked", async () => {
  const views = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const seen: string[] = [];
  const unsubscribe = port.onEvent(async (event) => {
    seen.push(event.type);
    if (event.type === "tabChanged") await blocked;
  });
  try {
    const earlier = views.emit({ type: "tabChanged" } as PhoneBrowserNativeEvent);
    await vi.waitFor(() => expect(seen).toEqual(["tabChanged"]));
    const follow = views.emit({ type: "popup", isPersonOwned: true } as PhoneBrowserNativeEvent);
    expect(seen).toEqual(["tabChanged", "popup"]);
    finish();
    await Promise.all([earlier, follow]);
  } finally {
    finish();
    unsubscribe();
  }
});

test("lifecycle transitions bypass blocked remote events for instant foreground resume", async () => {
  const views = new FakePhoneBrowserNative("android");
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const seen: string[] = [];
  const unsubscribe = port.onEvent(async (event) => {
    seen.push(event.type);
    if (event.type === "tabChanged") await blocked;
  });
  try {
    const earlier = views.emit({ type: "tabChanged" } as PhoneBrowserNativeEvent);
    await vi.waitFor(() => expect(seen).toEqual(["tabChanged"]));
    const resume = views.emit({
      type: "lifecycle",
      phase: "active",
      seq: 2,
    } as PhoneBrowserNativeEvent);
    await resume;
    expect(seen).toEqual(["tabChanged", "lifecycle"]);
    finish();
    await earlier;
  } finally {
    finish();
    unsubscribe();
  }
});

test("Android forwards capturePreview requests and resolves thumbnail snapshots cleanly", async () => {
  const snapshot = { base64: "dGVzdA==", width: 512, height: 1138 };
  const capturePreview = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(null);
  const views = Object.assign(new FakePhoneBrowserNative("android"), { capturePreview });
  const port = composeAndroidBrowserPort(views, new FakePhoneBrowserNative("android"));
  const input = {
    epoch: 7,
    surfaceId: "bsf_tab_1",
    maxWidth: 512,
    quality: 60,
    expectedGeneration: 2,
    expectedDocumentId: "doc-123",
  };
  await expect(port.capturePreview?.(input)).resolves.toEqual(snapshot);
  await expect(port.capturePreview?.(input)).resolves.toBeNull();
  expect(capturePreview).toHaveBeenNthCalledWith(1, input);
  expect(capturePreview).toHaveBeenNthCalledWith(2, input);
});
