import { expect, test, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { FakePhoneBrowserNative } from "./fake-native.test-support.js";
import { composeIphoneBrowserPort } from "./iphone-port.js";
import { PhoneBrowserError, type PhoneBrowserNativeEvent } from "./native-port.js";
import type { IphoneBrowserConnectionPort } from "../iphone-apps/browser-transport.js";

function fixture() {
  const views = Object.assign(new FakePhoneBrowserNative("ios"), {
    capturePreview: async () => null,
  });
  const transport = new FakePhoneBrowserNative("ios");
  const connection: IphoneBrowserConnectionPort = {
    configure: async () => undefined,
    fence: (reason) => transport.fence(reason),
    setForeground: (input) => transport.setForeground(input),
    verifyAttach: (input) => transport.verifyAttach(input),
    commitAttach: (input) => transport.commitAttach(input),
    sendRelay: (input) => transport.sendRelay(input),
    closeChannel: (input) => transport.closeChannel(input),
    attachAgent: (input) => transport.attachAgent(input),
    detachAgent: (input) => transport.detachAgent(input),
    onEvent: (listener) => transport.onEvent(listener),
    onErasure: () => () => undefined,
    retryErasure: async () => undefined,
  };
  return { views, transport, connection, port: composeIphoneBrowserPort(views, connection) };
}

test("returns the native epoch after the iPhone connection is configured", async () => {
  const { views, connection, port } = fixture();
  vi.spyOn(views, "qualify").mockResolvedValue({ ...views.qualification, epoch: 0 });
  vi.spyOn(connection, "configure").mockImplementation(async () => {
    views.epoch = 3;
  });
  await expect(
    port.qualify({ epoch: 0, deploymentId: "deployment", runnerId: "runner" }),
  ).resolves.toMatchObject({ epoch: 3 });
  expect(port.currentEpoch?.()).toBe(3);
});

test("a dialog and its answer pass an unfinished action on the composed event stream", async () => {
  const { views, transport, port } = fixture();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const seen: string[] = [];
  const unsubscribe = port.onEvent(async (event) => {
    seen.push(event.type);
    if (event.type === "relayCommand") await blocked;
    else finish();
  });
  try {
    const action = transport.emit({
      type: "relayCommand",
      message: {
        type: "browser.client-message",
        message: { type: "agent.action", request: { action: { type: "dom.act" } } },
      },
    } as PhoneBrowserNativeEvent);
    await vi.waitFor(() => expect(seen).toEqual(["relayCommand"]));
    const dialog = views.emit({ type: "dialog" } as PhoneBrowserNativeEvent);
    await withTimeout(Promise.all([action, dialog]), 1000, {
      timeoutError: () => new Error("A dialog was held behind the action it must interrupt."),
    });
    expect(seen).toEqual(["relayCommand", "dialog"]);
  } finally {
    finish();
    unsubscribe();
  }
});

test.each([
  ["stale-epoch", "target-suspended", "The phone's browser connection has changed."],
  ["stale-chooser", "stale-document", "The file chooser is no longer open."],
  ["helper-not-ready", "not-actionable", "The browser page is not ready for this action."],
  ["invalid-argument", "not-actionable", "The phone's browser received an invalid argument."],
  [
    "profile-storage-missing",
    "forbidden",
    "The browser profile's storage is missing from this phone.",
  ],
  [
    "profile-binding-mismatch",
    "forbidden",
    "The browser profile does not belong to this phone's browser storage.",
  ],
  ["profile-deleted", "forbidden", "The browser profile was deleted."],
  ["target-suspended", "target-suspended", "The browser tab is suspended."],
  ["target-closed", "target-closed", "The browser tab is closed."],
  [
    "not-actionable",
    "not-actionable",
    "The browser cannot perform this action in its current state.",
  ],
  ["stale-document", "stale-document", "The browser page has changed."],
  ["stale-geometry", "stale-geometry", "The drawn page geometry changed."],
  ["stale-dialog", "stale-dialog", "The dialog is no longer open."],
  [
    "unsupported-operation",
    "unsupported-operation",
    "This phone's browser does not support this operation.",
  ],
  ["timeout", "timeout", "The phone's browser did not respond in time."],
  ["too-large", "too-large", "The browser operation exceeded its size limit."],
  ["dialog-open", "dialog-open", "A dialog is open on this page."],
  ["outcome-unknown", "outcome-unknown", "The phone's browser could not confirm the outcome."],
  ["forbidden", "forbidden", "The phone's browser refused access to this operation."],
  ["unavailable", "target-suspended", "The phone's browser connection is unavailable."],
  ["already-used", "forbidden", "The browser ticket was already used."],
  ["full", "too-large", "The phone's browser has reached its connection limit."],
  ["invalid-frame", "not-actionable", "The phone received an invalid browser frame."],
  ["unsupported", "unsupported-operation", "This phone's browser does not support this operation."],
  ["busy", "target-suspended", "The phone's browser is busy."],
] as const)("maps native iPhone refusal %s", async (nativeCode, code, message) => {
  const { views, port } = fixture();
  vi.spyOn(views, "ensureProfile").mockRejectedValue({ code: nativeCode, message: nativeCode });
  await expect(port.ensureProfile(undefined as never)).rejects.toEqual(
    new PhoneBrowserError(code, message),
  );
});

test.each([
  "initialize",
  "qualify",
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
] as const)("wraps rejection from iPhone views.%s", async (method) => {
  const { views, connection } = fixture();
  const failure = Object.assign(new Error("stale-epoch"), { code: "stale-epoch" });
  vi.spyOn(views, method).mockRejectedValue(failure);
  const port = composeIphoneBrowserPort(views, connection);
  await expect(port[method]!({ epoch: 0, active: true } as never)).rejects.toMatchObject({
    name: "PhoneBrowserError",
    code: "target-suspended",
  });
});

test.each([
  ["qualify", "configure"],
  ["setForeground", "setForeground"],
  ["verifyAttach", "verifyAttach"],
  ["commitAttach", "commitAttach"],
  ["sendRelay", "sendRelay"],
  ["closeChannel", "closeChannel"],
  ["attachAgent", "attachAgent"],
  ["detachAgent", "detachAgent"],
] as const)("wraps rejection from iPhone connection during %s", async (method, nativeMethod) => {
  const { connection, port } = fixture();
  vi.spyOn(connection, nativeMethod).mockRejectedValue({ code: "busy" });
  await expect(
    port[method]({
      epoch: 0,
      active: false,
      deploymentId: "deployment",
      runnerId: "runner",
    } as never),
  ).rejects.toMatchObject({ name: "PhoneBrowserError", code: "target-suspended" });
});

test("keeps the native lifecycle read synchronous and paired with its receiver", () => {
  const views = Object.assign(new FakePhoneBrowserNative("ios"), {
    currentLifecycle(this: FakePhoneBrowserNative) {
      return { phase: "active" as const, seq: this.epoch };
    },
  });
  views.epoch = 3;
  const { connection } = fixture();
  expect(composeIphoneBrowserPort(views, connection).currentLifecycle?.()).toEqual({
    phase: "active",
    seq: 3,
  });
});

test("a person popup is delivered while an earlier remote send is blocked", async () => {
  const { views, port } = fixture();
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
  const { views, port } = fixture();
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
