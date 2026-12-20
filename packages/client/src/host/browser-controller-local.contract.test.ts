import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserSurfaceIdSchema, createId, TabTargetSchema, TabSchema } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { workspaceBrowsers } from "./browser-controller.js";
import { trackSnapshot } from "./host-snapshot-store.js";
import type { BrowserCommand, HostClient } from "./client.js";

const surfaceId = BrowserSurfaceIdSchema.parse("page-a");
const sessionId = "session-a";
const url = "https://example.org/form";
const navigation = { type: "navigation.go", surfaceId, url, typed: true } as const;

// Controller actions in this suite may only reach the existing tab, viewer
// and device APIs. Catch both a direct open and a request through the Home,
// even if a caller catches the failure and tries a fallback.
const unexpectedRequest = vi.fn((): never => {
  throw new Error("Unexpected browser request");
});

function setup() {
  const client = new MockHostClient({ latencyMs: 0 });
  const snapshot = client.getSnapshot();
  const runnerId = createId("runner");
  const profileId = createId("browserProfile");
  const target = TabTargetSchema.parse({ kind: "page", url, profileId });
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    connection: "offline",
    browserProfiles: [{ id: profileId, name: "Work", homeRunnerId: runnerId }],
  });
  const open = vi.spyOn(client, "openTab");
  const send = vi.spyOn(client, "sendBrowserCommand").mockImplementation(() => {});
  Object.defineProperty(client, "rpc", { get: unexpectedRequest });
  vi.spyOn(client, "dispatch").mockImplementation(unexpectedRequest);
  const workspace = workspaceBrowsers(client);
  return { workspace, client, runnerId, profileId, target, send, open };
}

beforeEach(() => {
  unexpectedRequest.mockClear();
  vi.stubGlobal("fetch", unexpectedRequest);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(unexpectedRequest).not.toHaveBeenCalled();
});

it("opens the matching native page offline without requesting an address or opening a second tab", () => {
  const { workspace, client, target, runnerId, profileId, open, send } = setup();
  const page = workspace.forTarget(target);
  const launch = vi.fn(() => surfaceId);
  const here = {
    runnerId,
    computerId: "this-mac",
    platform: "desktop" as const,
    localProfileIds: new Set([profileId]),
  };
  expect(page.openLocal(target, { ...here, runnerId: "another" }, launch)).toBeNull();
  expect(page.openLocal(target, { ...here, localProfileIds: new Set() }, launch)).toBeNull();
  expect(page.openLocal(target, here, launch)).toBe(surfaceId);
  expect(launch).toHaveBeenCalledOnce();
  expect(page.capabilities).toMatchObject({ guest: true, extraProfiles: true, extensions: true });
  expect(workspaceBrowsers(client)).toBe(workspace);

  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("does not start a desktop engine sign-in or assume an unplaced Guest belongs to the phone", () => {
  const { workspace, client, target, runnerId, profileId } = setup();
  const snapshot = client.getSnapshot();
  // Engine sign-in profiles are partitioned out of `browserProfiles` into `engineSignInProfiles`.
  vi.mocked(client.getSnapshot).mockReturnValue({
    ...snapshot,
    browserProfiles: [],
    engineSignInProfiles: snapshot.browserProfiles,
  });
  const launch = vi.fn();
  const here = {
    runnerId,
    computerId: "this-device",
    localProfileIds: new Set([profileId]),
  };
  expect(
    workspace.forTarget(target).openLocal(target, { ...here, platform: "desktop" }, launch),
  ).toBeNull();
  const guest = TabTargetSchema.parse({ kind: "page", guest: true, url });
  expect(
    workspace.forTarget(guest).openLocal(guest, { ...here, platform: "phone" }, launch),
  ).toBeNull();
  expect(launch).not.toHaveBeenCalled();
});

it("does not send a rejected native navigation over the stream a second time", async () => {
  const { workspace, send } = setup();
  const failure = new Error("native page closed");
  const native = { surfaceId, dispatch: vi.fn().mockRejectedValue(failure), onError: vi.fn() };
  expect(workspace.forTab(surfaceId).sendBrowserCommand(sessionId, navigation, native)).toBe(true);
  await Promise.resolve();
  expect(native.onError).toHaveBeenCalledExactlyOnceWith(failure);
  expect(send).not.toHaveBeenCalled();
});

it("only short-circuits navigation for the exact presented desktop page", () => {
  const { workspace, send } = setup();
  const page = workspace.forTab(surfaceId);
  const dispatch = vi.fn(async () => {});
  const native = { surfaceId, dispatch, onError: vi.fn() };
  for (const command of [
    navigation,
    { type: "navigation.back", surfaceId },
    { type: "navigation.forward", surfaceId },
    { type: "navigation.goToHistory", surfaceId, index: 2 },
    { type: "navigation.reload", surfaceId, ignoreCache: true },
    { type: "navigation.stop", surfaceId },
  ] satisfies BrowserCommand[]) {
    expect(page.sendBrowserCommand(sessionId, command, native)).toBe(true);
  }
  expect(dispatch.mock.calls).toEqual([
    [{ type: "navigation.go", url }],
    [{ type: "navigation.back" }],
    [{ type: "navigation.forward" }],
    [{ type: "navigation.goToHistory", index: 2 }],
    [{ type: "navigation.reload", ignoreCache: true }],
    [{ type: "navigation.stop" }],
  ]);
  expect(send).not.toHaveBeenCalled();
  const other = { ...navigation, surfaceId: BrowserSurfaceIdSchema.parse("page-b") };
  page.sendBrowserCommand(sessionId, other, native);
  expect(send).toHaveBeenCalledExactlyOnceWith(sessionId, other);
});

it("keeps a phone's Guest open and a refused device action on the phone, even without a session", () => {
  const { workspace, runnerId, send, open } = setup();
  const guest = TabTargetSchema.parse({ kind: "page", guest: true, computerId: runnerId, url });
  const controller = workspace.forTarget(guest);
  const launch = vi.fn(() => ({ tabId: surfaceId, opened: Promise.resolve() }));
  expect(
    controller.openLocal(
      guest,
      { runnerId, computerId: "device", platform: "phone", localProfileIds: new Set() },
      launch,
    )?.tabId,
  ).toBe(surfaceId);
  const phone = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  expect(controller.sendBrowserCommand(undefined, navigation, phone)).toBe(true);
  expect(controller.sendBrowserCommand(sessionId, { type: "navigation.reload" }, phone)).toBe(
    false,
  );
  expect(phone.mock.calls).toEqual([[navigation], [{ type: "navigation.reload" }]]);
  expect(send).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("preserves selected vs passive holds, stream payloads, release order and synchronous refusal", () => {
  const { workspace, client, send } = setup();
  const release = vi.fn();
  const unwatch = vi.fn();
  const selected = vi.spyOn(client, "retainBrowserViewer").mockReturnValue(release);
  const watch = vi.spyOn(client, "retainBrowserWatch").mockReturnValue(unwatch);
  const controller = workspace.forTab(surfaceId);
  const stopWatch = controller.retainBrowserWatch(sessionId, surfaceId);
  const stopView = controller.retainBrowserViewer(sessionId, surfaceId, { selected: true });
  expect(watch).toHaveBeenCalledExactlyOnceWith(sessionId, surfaceId);
  expect(selected).toHaveBeenCalledExactlyOnceWith(sessionId, surfaceId, { selected: true });
  expect(controller.sendBrowserCommand(sessionId, navigation)).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(sessionId, navigation);
  send.mockImplementationOnce(() => {
    throw new Error("feed closed");
  });
  expect(() => controller.sendBrowserCommand(sessionId, navigation)).toThrow("feed closed");
  stopView();
  stopWatch();
  expect(release).toHaveBeenCalledBefore(unwatch);
});

it("shares a workspace subscription and reads the current surface without retaining a viewer", () => {
  const { client, workspace } = setup();
  const read = vi.spyOn(client, "browserViewerSurface").mockReturnValue(undefined);
  const retain = vi.spyOn(client, "retainBrowserViewer");
  const subscribe = vi.spyOn(client, "subscribe");
  const page = workspace.forTab(surfaceId);
  expect(page.getSnapshot(sessionId, surfaceId)).toBeUndefined();
  expect(read).toHaveBeenCalledExactlyOnceWith(sessionId, surfaceId);
  const first = page.subscribe(vi.fn());
  const second = page.subscribe(vi.fn());
  expect(subscribe).toHaveBeenCalledOnce();
  first();
  second();
  expect(retain).not.toHaveBeenCalled();
});

it("sends one Home command per strip operation with the original arguments", async () => {
  const { workspace, client, open, target } = setup();
  const activate = vi.spyOn(client, "activateTab");
  const close = vi.spyOn(client, "closeTabs");
  const reopen = vi.spyOn(client, "reopenTab");
  const organize = vi.spyOn(client, "organizeTabs");
  const refusal = new Error("offline");
  for (const method of [activate, close, reopen, organize, open]) method.mockRejectedValue(refusal);
  const controller = workspace.forTab(surfaceId);
  const move = { tabIds: [surfaceId], group: null };
  await expect(workspace.forTarget(target).openTab(target, { typed: true })).rejects.toBe(refusal);
  await expect(controller.activateTab(surfaceId, { wake: true })).rejects.toBe(refusal);
  await expect(workspace.organizeTabs(move)).rejects.toBe(refusal);
  await expect(workspace.closeTabs([surfaceId])).rejects.toBe(refusal);
  await expect(workspace.reopenTab()).rejects.toBe(refusal);
  expect(open).toHaveBeenCalledExactlyOnceWith(target, { typed: true });
  expect(activate).toHaveBeenCalledExactlyOnceWith(surfaceId, { wake: true });
  expect(organize).toHaveBeenCalledExactlyOnceWith(move);
  expect(close).toHaveBeenCalledExactlyOnceWith([surfaceId]);
  expect(reopen).toHaveBeenCalledExactlyOnceWith();
});

it("uses each page's current computer without acquiring any resource leases", () => {
  const { workspace, client, target, runnerId } = setup();
  const other = createId("runner");
  const snapshot = client.getSnapshot();
  const row = TabSchema.parse({
    tabId: surfaceId,
    kind: "page",
    title: "Form",
    groupId: null,
    state: "open",
    openedBy: "person",
    usedBy: [],
    url,
    profile: null,
    computer: { computerId: runnerId, name: "Studio Mac" },
    createdAt: "2026-11-15T12:00:00.000Z",
    updatedAt: "2026-11-15T12:00:00.000Z",
  });
  const get = vi.spyOn(snapshot.tabs, "get").mockReturnValue(row);
  const read = vi.fn();
  const source: HostClient = client;
  vi.mocked(source.getSnapshot).mockReturnValue(
    trackSnapshot(
      {
        ...snapshot,
        browserPlacements: [runnerId, other].map((id) => ({
          runnerId: id,
          label: id,
          kind: "runner",
          environmentIds: [],
          runtimeId: null,
          available: true,
        })),
      },
      new WeakMap(),
      read,
    ),
  );
  const page = workspace.forTarget(target);
  expect(workspace.forTab(surfaceId)).toBe(page);
  get.mockReturnValue(
    TabSchema.parse({ ...row, computer: { computerId: other, name: "Office Mac" } }),
  );
  expect(workspace.forTab(surfaceId)).not.toBe(page);
  expect(workspace.forTab(surfaceId)).toBe(
    workspace.forTarget(
      TabTargetSchema.parse({ kind: "page", guest: true, computerId: other, url }),
    ),
  );
  expect(read).not.toHaveBeenCalled();
});
