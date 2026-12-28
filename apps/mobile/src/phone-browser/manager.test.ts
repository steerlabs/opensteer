import { describe, expect, onTestFinished, test, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  BrowserClientMessageSchema,
  BrowserDialogSchema,
  BrowserRuntimeServerMessageSchema,
  type BrowserClientMessage,
} from "@opensteer/protocol/browser";
import { BrowserRelayToHostMessageSchema } from "@opensteer/protocol/browser-relay";
import {
  RunnerAuxiliaryFrameFenceSchema,
  sameRunnerAuxiliaryFence,
} from "@opensteer/protocol/runner-auxiliary";
import { RunnerBrowserModuleSchema, RunnerDescriptorSchema } from "@opensteer/protocol";
import {
  transitionReplayLedger,
  type ReplayLedgerState,
} from "@opensteer/browser-core/attach-ticket-policy";
import fences from "../../../../packages/browser-core/test-vectors/fences.v1.json";
import { FakeClock, FakePhoneBrowserNative } from "./fake-native.test-support.js";
import { PhoneBrowserError, type PhoneRelayCommand } from "./native-port.js";
import { phoneBrowserDescriptor, phoneBrowserRunnerDescriptor } from "./descriptor.js";
import { setup, uuid } from "./manager.test-support.js";
import { PhoneBrowserManager } from "./manager.js";
import { maxClosedTabsPerSession, maxRetiredConnections } from "./state.js";
import { BrowserSurfaceIdSchema, classifyNavigationError, createId } from "@opensteer/core";
import { LocalTabDescriptorSchema } from "@opensteer/protocol/tabs";

describe("phone browser manager", () => {
  test("a person can present a held profile independently of remote actor or transport", async () => {
    const fixture = await setup("ios", { creationOrigin: "person", actor: "agent" });
    expect(fixture.presentation()).toMatchObject({ mount: false });
    await fixture.present();
    const shown = fixture.presentation();
    expect(shown).toMatchObject({ mount: true });
    // With its channel down the page says and does just what it did.
    await fixture.disconnect();
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
    expect(fixture.presentation()).toBe(shown);
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).toMatchObject({ sessionId: fixture.sessionId });
  });

  test.each(["ios", "android"] as const)(
    "offers finished downloads once on %s",
    async (platform) => {
      const f = await setup(platform);
      await f.present();
      const file = {
        type: "download",
        downloadId: uuid(),
        name: "report.csv",
        received: 24,
      } as const;
      await f.native.emit({ ...f.reference(), ...file, state: "receiving" });
      expect(f.presentation().download).toBeNull();
      await f.native.emit({ ...f.reference(), ...file, state: "complete" });
      if (platform === "ios") {
        expect(f.presentation()).toMatchObject({
          download: { downloadId: file.downloadId, name: file.name },
        });
        const other = uuid();
        await f.native.emit({ ...f.reference(), ...file, downloadId: other, state: "failed" });
        f.manager.dismissDownload(f.surfaceId, file.downloadId);
        expect(f.presentation().download).toMatchObject({ downloadId: other, state: "failed" });
        f.manager.dismissDownload(f.surfaceId, other);
      }
      expect(f.presentation().download).toBeNull();
    },
  );

  test("remounts a visible tab when the same host becomes ready again", async () => {
    const fixture = await setup();
    await fixture.present();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.mounted = false;
    await fixture.present();
    expect(tab).toMatchObject({ mounted: true, loads: 1 });
    expect(fixture.native.calls.filter(({ method }) => method === "mountTab")).toHaveLength(2);
  });

  test("adopts a newer native connection epoch and ignores an older online epoch", async () => {
    const fixture = await setup("android");
    await fixture.present();
    await fixture.disconnect(fixture.native.fence("network-lost"));
    const epoch = fixture.native.fence("connection-online");
    await fixture.connect(epoch);
    await fixture.attach({ reattach: true });
    await fixture.native.emit({
      type: "connection",
      state: "online",
      fence: fixture.fence,
      epoch: epoch - 1,
      leaseDeadline: fixture.clock.now() + 60_000,
    });
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.native.calls).toContainEqual({
      method: "navigate",
      input: expect.objectContaining({ epoch, kind: "reload" }),
    });
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(true);
  });

  test("a person's page opens while the self-test for agents still runs, fails and runs again", async () => {
    const native = new FakePhoneBrowserNative("ios");
    const first = Promise.withResolvers<typeof native.qualification>();
    const qualify = vi.spyOn(native, "qualify").mockReturnValueOnce(first.promise);
    const deploymentId = `dep_${uuid()}`;
    const manager = new PhoneBrowserManager({
      native,
      uuid,
      deploymentId,
      runnerId: fences.fence.runnerId,
    });
    onTestFinished(() => manager.dispose());
    await manager.initialize();
    expect(manager.descriptor).toBeUndefined();
    const { surfaceId } = await manager.openLocalTab({
      identity: { kind: "guest" },
      url: "https://person.test/",
    });
    await manager.presentTab(manager.localPresentation(deploymentId, surfaceId)!, "host");
    expect(manager.getTabPresentation(surfaceId)).toMatchObject({ mount: true });

    // It refuses rather than disturb a person who is typing.
    first.resolve({ ...native.qualification, browser: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.descriptor).toBeUndefined();
    expect(manager.getTabPresentation(surfaceId)).toMatchObject({ mount: true });
    expect(qualify).toHaveBeenCalledOnce();
    await native.transition("interrupted");
    await native.transition("active");
    await new Promise((resolve) => setImmediate(resolve));
    expect(qualify).toHaveBeenCalledTimes(2);
    expect(manager.descriptor).toBeDefined();
  });

  test.each(["native getter", "qualification", "offline event"] as const)(
    "uses the cold-start epoch from the %s before listing profiles",
    async (source) => {
      const clock = new FakeClock();
      const native = new FakePhoneBrowserNative("ios", clock.now);
      if (source !== "native getter") Object.assign(native, { currentEpoch: undefined });
      const initialize = native.initialize.bind(native);
      vi.spyOn(native, "initialize").mockImplementation(async (input) => {
        const qualification = await initialize(input);
        const epoch = ++native.epoch;
        if (source === "offline event")
          await native.emit({
            type: "connection",
            state: "offline",
            epoch,
            reason: "network-lost",
          });
        return { ...qualification, epoch: source === "qualification" ? epoch : epoch - 1 };
      });
      const manager = new PhoneBrowserManager({
        native,
        clock,
        uuid,
        deploymentId: `dep_${uuid()}`,
        runnerId: fences.fence.runnerId,
      });
      try {
        await manager.initialize();
        expect(native.initialize).toHaveBeenCalledOnce();
        expect(native.calls.filter(({ method }) => method === "listProfiles")).toEqual([
          { method: "listProfiles", input: expect.objectContaining({ epoch: native.epoch }) },
        ]);
      } finally {
        await manager.dispose();
      }
    },
  );

  test("advances the epoch on fence-less offline events without retiring a live connection", async () => {
    const fixture = await setup();
    await fixture.present();
    const epoch = ++fixture.native.epoch;
    await fixture.native.emit({
      type: "connection",
      state: "offline",
      epoch,
      reason: "network-lost",
    });
    await fixture.native.emit({
      type: "connection",
      state: "offline",
      epoch: epoch - 1,
      reason: "network-lost",
    });
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.native.calls).toContainEqual({
      method: "navigate",
      input: expect.objectContaining({ epoch, kind: "reload" }),
    });
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(true);
    expect(fixture.presentation()).toMatchObject({ mount: true });
  });

  test("retires live presentation when native offline reports parked: true and drops stale-epoch online events", async () => {
    const fixture = await setup();
    await fixture.present();
    const staleEpoch = fixture.native.epoch;
    const nextEpoch = ++fixture.native.epoch;
    await fixture.disconnect(nextEpoch, { reason: "deployment-removed", parked: true });
    expect(fixture.presentation()).toMatchObject({
      mount: false,
      live: false,
    });

    const outputCount = fixture.native.output.length;
    await fixture.native.emit({
      type: "connection",
      state: "online",
      epoch: staleEpoch,
      fence: { ...fixture.fence, connectionGeneration: fixture.fence.connectionGeneration + 1 },
      leaseDeadline: fixture.clock.now() + 60_000,
    });
    expect(fixture.native.output).toHaveLength(outputCount);
  });

  test("accepts a same-epoch replacement online event queued immediately after an authoritative offline event", async () => {
    const fixture = await setup("ios");
    await fixture.present();
    const reconnectEpoch = fixture.native.fence("network-lost");
    const fenceSpy = vi.spyOn(fixture.native, "fence");
    const offlineEvent = fixture.disconnect(reconnectEpoch);
    const onlineEvent = fixture.connect(reconnectEpoch);
    await Promise.all([offlineEvent, onlineEvent]);
    expect(fenceSpy).not.toHaveBeenCalled();
    await fixture.attach({ reattach: true });
    expect(fixture.presentation()).toMatchObject({ mount: true });
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.native.calls).toContainEqual({
      method: "navigate",
      input: expect.objectContaining({ epoch: reconnectEpoch, kind: "reload" }),
    });
  });

  test.each([
    ["ios", "person"],
    ["android", "person"],
    ["ios", "agent"],
  ] as const)(
    "%s parks and adopts a still-open profile tab for a replacement %s session",
    async (platform, actor) => {
      const fixture = await setup(platform, {
        initialNavigation: { operationKey: "first", url: "https://example.test/form" },
      });
      await fixture.present();
      const tab = fixture.native.tabs.get(fixture.surfaceId)!;
      tab.form = "unfinished";
      const { documentId, generation } = tab.metadata;
      await fixture.disconnect();
      fixture.clock.advance(16_000);
      expect(fixture.presentation().mount).toBe(true);
      expect(tab.mounted).toBe(true);

      await fixture.connect();
      const sessionId = `bsn_${uuid()}`;
      await fixture.attach({
        sessionId,
        actor,
        initialNavigation: { operationKey: "replacement", url: "https://example.test/form" },
      });
      const create = fixture.native.calls.findLast(({ method }) => method === "createTab")!.input;
      expect(create).toMatchObject({
        sessionId,
        adoptLive: true,
        restoreFrom: { sessionId: fixture.sessionId, generation },
      });
      expect(create).not.toHaveProperty("url");
      expect(tab).toMatchObject({
        sessionId,
        state: "retained",
        mounted: false,
        form: "unfinished",
        loads: 1,
        metadata: { documentId },
      });
      const admission = fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId);
      expect(admission).toMatchObject({ sessionId });
      await fixture.manager.presentTab(admission!, "native-host-1");
      expect(tab).toMatchObject({
        form: "unfinished",
        loads: 1,
        mounted: true,
        metadata: { documentId },
      });
    },
  );

  test("captures only a current profile document", async () => {
    const fixture = await setup("ios", {
      initialNavigation: { operationKey: "preview", url: "https://example.com/" },
    });
    await fixture.present();
    const shot = { base64: "AQ==", width: 32, height: 16 };
    const capture = vi.fn(async () => shot);
    Object.assign(fixture.native, { capturePreview: capture });
    const { surfaceId, deploymentId } = fixture;
    const { generation, documentId } = fixture.reference();
    const identity = { surfaceId, deploymentId, generation, documentId };
    expect(await fixture.manager.captureLocalPreview(surfaceId)).toEqual({
      uri: "data:image/jpeg;base64,AQ==",
      bytes: Uint8Array.of(1),
      width: 32,
      height: 16,
      deploymentId,
      generation,
      documentId,
    });
    expect(fixture.manager.isPreviewCurrent(identity)).toBe(true);
    expect(fixture.manager.isPreviewCurrent({ ...identity, deploymentId: "other" })).toBe(false);

    const next = Promise.withResolvers<typeof shot>();
    capture.mockImplementationOnce(() => next.promise);
    const pending = fixture.manager.captureLocalPreview(surfaceId);
    const tab = fixture.native.tabs.get(surfaceId)!;
    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, documentId: "later" };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "documentChanged",
      metadata: tab.metadata,
    });
    next.resolve(shot);
    await expect(pending).resolves.toBeNull();
    expect(fixture.manager.isPreviewCurrent(identity)).toBe(false);

    const guest = await setup("ios", { identity: { kind: "fresh" }, tabRestoreVersion: 1 });
    const local = guest.manager.localPresentation(guest.deploymentId, guest.surfaceId)!;
    expect(local.bindingId).toBeNull();
    await guest.manager.presentTab(local, "guest-host");
    const guestCapture = vi.fn(async () => shot);
    Object.assign(guest.native, { capturePreview: guestCapture });
    await expect(guest.manager.captureLocalPreview(guest.surfaceId)).resolves.toBeNull();
    expect(guestCapture).not.toHaveBeenCalled();
  });

  test("refuses a native preview if the view committed before JS saw the document change", async () => {
    const fixture = await setup("ios", {
      initialNavigation: { operationKey: "preview", url: "https://example.com/" },
    });
    await fixture.present();
    const { surfaceId } = fixture;
    const { generation, documentId } = fixture.reference();
    await expect(fixture.manager.captureLocalPreview(surfaceId)).resolves.toMatchObject({
      generation,
      documentId,
    });
    const tab = fixture.native.tabs.get(surfaceId)!;
    tab.metadata = { ...tab.metadata, url: "https://example.com/other" };
    await expect(fixture.manager.captureLocalPreview(surfaceId)).resolves.toBeNull();
    tab.metadata = {
      ...tab.metadata,
      url: "https://example.com/",
      documentId: "committed-in-native",
      revision: tab.metadata.revision + 1,
    };
    await expect(fixture.manager.captureLocalPreview(surfaceId)).resolves.toBeNull();
    expect(fixture.presentation().documentId).toBe(documentId);
    expect(fixture.native.calls.at(-1)).toMatchObject({
      method: "capturePreview",
      input: {
        surfaceId,
        expectedGeneration: generation,
        expectedDocumentId: documentId,
        expectedUrl: "https://example.com/",
      },
    });
  });

  test("decodes a native JPEG on a phone without atob", async () => {
    const fixture = await setup("android", {
      initialNavigation: { operationKey: "preview", url: "https://example.com/" },
    });
    await fixture.present();
    const capture = vi.spyOn(fixture.native, "capturePreview").mockResolvedValue({
      base64: "/9j/+w==",
      width: 512,
      height: 640,
    });
    vi.stubGlobal("atob", undefined);
    try {
      await expect(fixture.manager.captureLocalPreview(fixture.surfaceId)).resolves.toMatchObject({
        uri: "data:image/jpeg;base64,/9j/+w==",
        bytes: Uint8Array.of(255, 216, 255, 251),
        width: 512,
        height: 640,
      });
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          maxWidth: 512,
          quality: 75,
          expectedUrl: "https://example.com/",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("never captures the blank bootstrap page or a pending navigation", async () => {
    const fixture = await setup();
    await fixture.present();
    const capture = vi.spyOn(fixture.native, "capturePreview");
    await expect(fixture.manager.captureLocalPreview(fixture.surfaceId)).resolves.toBeNull();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.metadata = {
      ...tab.metadata,
      revision: tab.metadata.revision + 1,
      url: "https://example.com/",
      loading: true,
      pendingUrl: "https://example.com/next",
    };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "tabChanged",
      metadata: tab.metadata,
    });
    await expect(fixture.manager.captureLocalPreview(fixture.surfaceId)).resolves.toBeNull();
    expect(capture).not.toHaveBeenCalled();
  });

  test("forwards protected local preview refusals and serves Host Opensteer.tabPreview for live saved tabs only", async () => {
    const fixture = await setup("ios", {
      initialNavigation: { operationKey: "host-preview", url: "https://example.com/article" },
    });
    await fixture.present();
    const { documentId } = fixture.reference();

    // Protected refusal from native capturePreview propagates cleanly to LocalPhoneTab.
    vi.spyOn(fixture.native, "capturePreview").mockResolvedValueOnce({ protected: true });
    await expect(fixture.manager.captureLocalPreview(fixture.surfaceId)).resolves.toMatchObject({
      protected: true,
      deploymentId: fixture.deploymentId,
      documentId,
    });

    // Host-triggered Opensteer.tabPreview returns base64 for a live saved tab.
    const requestPreview = async (
      target: typeof fixture,
      surfaceId: string,
      docId: string,
    ): Promise<unknown> => {
      const requestId = uuid();
      await target.client({
        type: "cdp.command",
        requestId,
        command: {
          method: "Opensteer.tabPreview",
          parameters: { surfaceId, documentId: docId },
        },
      });
      return target
        .server()
        .findLast((msg) => msg.type === "cdp.result" && msg.requestId === requestId);
    };

    expect(await requestPreview(fixture, fixture.surfaceId, documentId)).toMatchObject({
      type: "cdp.result",
      result: { data: "AQ==" },
    });

    // Protected refusal, oversized image (>128 KiB Host wire limit), or stale documentId returns { data: null }.
    vi.spyOn(fixture.native, "capturePreview").mockResolvedValueOnce({ protected: true });
    expect(await requestPreview(fixture, fixture.surfaceId, documentId)).toMatchObject({
      type: "cdp.result",
      result: { data: null },
    });
    vi.spyOn(fixture.native, "capturePreview").mockResolvedValueOnce({
      base64: Buffer.alloc(128 * 1024 + 1, 0xff).toString("base64"),
      width: 512,
      height: 512,
    });
    expect(await requestPreview(fixture, fixture.surfaceId, documentId)).toMatchObject({
      type: "cdp.result",
      result: { data: null },
    });
    expect(await requestPreview(fixture, fixture.surfaceId, "stale-doc")).toMatchObject({
      type: "cdp.result",
      result: { data: null },
    });

    // Guest tabs never return a Host tab preview.
    const guest = await setup("ios", {
      identity: { kind: "fresh" },
      tabRestoreVersion: 1,
      initialNavigation: { operationKey: "guest-preview", url: "https://example.com/guest" },
    });
    const guestLocal = guest.manager.localPresentation(guest.deploymentId, guest.surfaceId)!;
    await guest.manager.presentTab(guestLocal, "guest-host");
    const { documentId: guestDocId } = guest.reference();
    expect(await requestPreview(guest, guest.surfaceId, guestDocId)).toMatchObject({
      type: "cdp.result",
      result: { data: null },
    });
  });

  test.each(["ios", "android"] as const)(
    "%s opens a native profile without an initial URL at about:blank",
    async (platform) => {
      const fixture = await setup(platform, { initialNavigation: { operationKey: "blank-open" } });
      expect(fixture.native.tabs.get(fixture.surfaceId)?.metadata.url).toBe("about:blank");
      expect(fixture.native.output).toContainEqual(
        expect.objectContaining({
          type: "browser.attached",
          initialPage: expect.objectContaining({ navigation: "blank" }),
        }),
      );
    },
  );
  test("a live Host capability renewal preserves channels, local views and agent authority", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const epoch = fixture.native.epoch;
    fixture.native.tabs.get(fixture.surfaceId)!.form = "still here";
    await fixture.renew();
    expect(fixture.native.epoch).toBe(epoch);
    expect(fixture.presentation().state).toBe("live-visible");
    await fixture.action({ type: "page.info" });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.result",
      result: { type: "page.info" },
    });
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
      form: "still here",
      loads: 1,
    });
  });
  test("restarts a saved-tab snapshot without retaining its abandoned adoptions", async () => {
    const fixture = await setup();
    await fixture.open("keep");
    await fixture.open("drop");
    await fixture.native.transition("background");
    await fixture.native.transition("active");
    await fixture.reconnect({ sessionId: `bsn_${uuid()}` });
    const saved = (stream: unknown) => fixture.client({ type: "session.saved", stream });
    await saved({ op: "begin", generation: "abandoned" });
    await saved({ op: "rows", rows: [{ id: fixture.surfaceId }, { id: "drop" }] });
    expect(fixture.native.tabs.has("drop")).toBe(true);
    await saved({ op: "begin", generation: "current" });
    await saved({ op: "rows", rows: [{ id: fixture.surfaceId }, { id: "keep" }] });
    expect(fixture.native.tabs.has("drop")).toBe(true);
    await saved({ op: "end", revision: 0, count: 2, meta: {} });
    expect(fixture.native.tabs.has("drop")).toBe(false);
    expect(fixture.native.tabs.has("keep")).toBe(true);
  });
  test.each(["ios", "android"] as const)(
    "%s adopts the retained surface into a new Host session without reloading",
    async (platform) => {
      const fixture = await setup(platform);
      await fixture.present();
      await fixture.present();
      const original = fixture.native.tabs.get(fixture.surfaceId)!;
      original.form = "verification code";
      await fixture.open("discarded");
      await fixture.native.emit({
        type: "memoryPressure",
        epoch: fixture.reference().epoch,
        level: "critical",
      });
      const discarded = fixture.native.tabs.get("discarded")!;
      discarded.metadata = { ...discarded.metadata, documentId: "" };
      await fixture.native.emit({
        type: "documentChanged",
        ...fixture.reference("discarded"),
        metadata: discarded.metadata,
      });
      await fixture.open("dormant");
      await fixture.open("removed-while-offline");
      fixture.native.tabs.get("dormant")!.form = "second form";
      const generation = original.metadata.generation;
      await fixture.native.transition("background");
      await fixture.native.transition("active");
      const sessionId = `bsn_${uuid()}`;
      await fixture.reconnect({ sessionId });
      await fixture.relay({
        ...fixture.currentEnvelope(),
        type: "browser.client-message",
        message: { type: "session.saved", stream: { op: "begin", generation: "saved" } },
      });
      await fixture.relay({
        ...fixture.currentEnvelope(),
        type: "browser.client-message",
        message: {
          type: "session.saved",
          stream: {
            op: "rows",
            rows: [fixture.surfaceId, "dormant", "discarded"].map((id) => ({ id })),
          },
        },
      });
      expect(fixture.native.tabs.has("removed-while-offline")).toBe(true);
      await fixture.relay({
        ...fixture.currentEnvelope(),
        type: "browser.client-message",
        message: { type: "session.saved", stream: { op: "end", revision: 0, count: 3, meta: {} } },
      });
      expect(fixture.native.tabs.has("removed-while-offline")).toBe(false);
      expect(fixture.manager.getTabPresentation("removed-while-offline")).toBeNull();
      expect(fixture.presentation("discarded").state).toBe("discarded");
      expect(fixture.native.tabs.get("discarded")!.loads).toBe(1);
      expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
        sessionId,
        form: "verification code",
        loads: 1,
      });
      expect(fixture.native.tabs.get(fixture.surfaceId)!.metadata.generation).toBeGreaterThan(
        generation,
      );
      expect(
        fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)?.sessionId,
      ).toBe(sessionId);
      expect(fixture.manager.localPresentation(fixture.deploymentId, "dormant")?.sessionId).toBe(
        sessionId,
      );
      expect(fixture.native.tabs.get("dormant")).toMatchObject({
        sessionId,
        form: "second form",
        loads: 1,
      });
      await fixture.manager.presentTab(
        fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)!,
        "readmitted-host",
      );
      expect(fixture.presentation().state).toBe("live-visible");
      expect(original).toMatchObject({ form: "verification code", loads: 1 });
      expect(fixture.server()).toContainEqual(
        expect.objectContaining({
          type: "browser.snapshot",
          sessionId,
        }),
      );
    },
  );
  test("native resume keeps the mounted tab until replacement session adoption", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.native.transition("background");
    expect(fixture.presentation().state).toBe("live-visible");
    await fixture.native.transition("active");
    const sessionId = `bsn_${uuid()}`;
    await fixture.reconnect({ sessionId });
    expect(fixture.native.tabs.get(fixture.surfaceId)?.sessionId).toBe(sessionId);
    expect(fixture.server()).toContainEqual(
      expect.objectContaining({ type: "browser.snapshot", sessionId }),
    );
  });

  test("native interruption keeps the mounted person tab and a guest while fencing remote work", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const personChannel = fixture.channelId();
    const media = {
      type: "media.start",
      stream: 1,
      surfaceId: fixture.surfaceId,
      maxLongSide: 720,
      maxBitrateBps: 2_500_000,
      maxFps: 30,
    };
    await fixture.client(media);
    await fixture.attach({
      identity: { kind: "fresh" },
      sessionId: `bsn_${uuid()}`,
      initialSurfaceId: "guest",
    });
    const personView = fixture.native.tabs.get(fixture.surfaceId);
    const guestView = fixture.native.tabs.get("guest");
    const epoch = fixture.native.epoch;

    await fixture.native.transition("interrupted");
    expect(fixture.native.epoch).toBeGreaterThan(epoch);
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
    expect(fixture.presentation()).toMatchObject({ mount: true });
    expect(personView).toMatchObject({ state: "live", mounted: true });
    expect(fixture.native.tabs.get("guest")).toBe(guestView);
    expect(fixture.native.actionAttachments.size).toBe(0);
    expect(fixture.native.media.size).toBe(0);
    const before = fixture.native.calls.length;
    await fixture.client(media, personChannel);
    await fixture.client(
      {
        type: "input.key",
        surfaceId: fixture.surfaceId,
        action: "down",
        key: "Enter",
        code: "Enter",
        modifiers: [],
        producerId: uuid(),
        inputGeneration: 1,
        inputSequence: 1,
      },
      personChannel,
    );
    await fixture.action({ type: "page.info" });
    const capture = vi.fn(async () => null);
    Object.assign(fixture.native, { capturePreview: capture });
    await expect(fixture.manager.captureLocalPreview(fixture.surfaceId)).resolves.toBeNull();
    expect(capture).not.toHaveBeenCalled();
    expect(fixture.native.calls).toHaveLength(before);

    const interruptedSeq = fixture.native.currentLifecycle().seq;
    const interruptedEpoch = fixture.native.epoch;
    await fixture.native.emit({ type: "lifecycle", phase: "background", seq: interruptedSeq - 1 });
    await fixture.native.emit({ type: "lifecycle", phase: "background", seq: interruptedSeq });
    expect(fixture.native.epoch).toBe(interruptedEpoch);
    expect(fixture.native.tabs.get("guest")).toBe(guestView);

    await fixture.native.transition("active");
    expect(fixture.presentation().mount).toBe(true);
    expect(fixture.native.tabs.get("guest")).toBe(guestView);
    await fixture.native.transition("background");
    expect(fixture.manager.getTabPresentation("guest")?.isGuest).toBe(true);
    expect(fixture.native.tabs.get("guest")).toBe(guestView);
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
    });
    expect(fixture.native.tabs.get(fixture.surfaceId)).toBe(personView);
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).not.toBeNull();
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test.each(["ios", "android"] as const)(
    "%s same-boot reattach keeps the page and inventories the original mounted tab",
    async (platform) => {
      const initialNavigation = { operationKey: "person-open", url: "https://example.com/" };
      const fixture = await setup(platform, { initialNavigation });
      await fixture.present();
      const original = fixture.native.tabs.get(fixture.surfaceId)!;
      original.form = "unsaved form";
      const generation = original.metadata.generation;
      const before = fixture.native.calls.length;
      await fixture.disconnect();
      expect(fixture.presentation()).toMatchObject({ mount: true });
      await fixture.connect();
      expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
      await fixture.attach({ reattach: true });
      expect(fixture.presentation()).toMatchObject({
        mount: true,
        nativeGeneration: generation,
      });
      const admitted = fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId);
      expect(admitted?.sessionId).toBe(fixture.sessionId);
      await fixture.present();
      expect(fixture.native.tabs.get(fixture.surfaceId)).toBe(original);
      expect(original).toMatchObject({ form: "unsaved form", loads: 1, mounted: true });
      const work = fixture.native.calls.slice(before).map(({ method }) => method);
      for (const method of ["destroyTab", "createTab", "resumeTab", "navigate"])
        expect(work).not.toContain(method);
      expect(work.filter((method) => method === "mountTab")).toHaveLength(1);
      const messages = fixture.native.output.flatMap((entry) =>
        entry.type === "browser.server-message" && entry.channelId === fixture.channelId()
          ? [entry.message.type]
          : [],
      );
      expect(messages[0]).toBe("browser.snapshot");
      expect(messages).toContain("browser.tabs");
      expect(fixture.clock.pendingTimers).toBe(1);
    },
  );

  test("refuses reattach without a local session before allocating a profile or tab", async () => {
    const fixture = await setup("ios", {
      reattach: true,
      initialNavigation: { operationKey: "missing-session", url: "https://example.test/" },
    });
    expect(fixture.native.output.at(-1)).toMatchObject({
      type: "browser.command-error",
      error: { reason: "target-closed" },
    });
    expect(fixture.native.calls.map(({ method }) => method)).not.toContain("ensureProfile");
    expect(fixture.native.calls.map(({ method }) => method)).not.toContain("createTab");
    expect(fixture.native.tabs.size).toBe(0);
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
  });

  test("a person's dialog answer survives the connection changing under it", async () => {
    const fixture = await setup();
    await fixture.present();
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: fixture.surfaceId,
      type: "confirm",
      message: "Leave this page?",
    });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    const respond = fixture.native.respondDialog.bind(fixture.native);
    const asked = vi
      .spyOn(fixture.native, "respondDialog")
      .mockImplementationOnce(async (request) => {
        await fixture.disconnect();
        await respond(request);
      });
    await fixture.manager.respondDialog(fixture.surfaceId, { dialogId: dialog.id, accept: true });
    expect(asked).toHaveBeenCalledTimes(2);
    expect(fixture.native.dialogsAnswered).toEqual([dialog.id]);
    expect(fixture.presentation().dialog).toBeNull();
  });

  test("local navigation and answer-once dialogs submit immediately while offline", async () => {
    const fixture = await setup();
    await fixture.present();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.metadata = {
      ...tab.metadata,
      revision: tab.metadata.revision + 1,
      canGoBack: true,
      canGoForward: true,
    };
    await fixture.native.emit({
      type: "tabChanged",
      ...fixture.reference(),
      metadata: tab.metadata,
    });
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: fixture.surfaceId,
      type: "prompt",
      message: "Local prompt",
    });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    await fixture.disconnect();
    expect(fixture.presentation()).toMatchObject({
      mount: true,
      dialog,
    });
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).toMatchObject({ sessionId: fixture.sessionId });
    expect(fixture.clock.pendingTimers).toBe(0);

    const answer = Promise.withResolvers<void>();
    const nativeRespond = fixture.native.respondDialog.bind(fixture.native);
    vi.spyOn(fixture.native, "respondDialog").mockImplementationOnce(async (request) => {
      await nativeRespond(request);
      await answer.promise;
    });
    const response = fixture.manager.respondDialog(fixture.surfaceId, {
      dialogId: dialog.id,
      accept: true,
      promptText: "typed on device",
    });
    expect(fixture.presentation().dialog).toEqual(dialog);
    expect(fixture.native.dialogsAnswered).toEqual([dialog.id]);
    await expect(
      fixture.manager.respondDialog(fixture.surfaceId, {
        dialogId: dialog.id,
        accept: false,
      }),
    ).rejects.toMatchObject({ code: "stale-dialog" });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    expect(fixture.presentation().dialog).toEqual(dialog);
    answer.resolve();
    await response;
    expect(fixture.presentation().dialog).toBeNull();
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    expect(fixture.presentation().dialog).toBeNull();

    const navigations = fixture.native.calls.length;
    const operations = [
      fixture.manager.go(fixture.surfaceId, "https://example.com/online-or-offline"),
      fixture.manager.goBack(fixture.surfaceId),
      fixture.manager.goForward(fixture.surfaceId),
      fixture.manager.reload(fixture.surfaceId, { ignoreCache: true }),
      fixture.manager.stop(fixture.surfaceId),
      fixture.manager.go(fixture.surfaceId, "about:blank"),
    ];
    expect(fixture.native.calls.slice(navigations)).toMatchObject([
      {
        method: "navigate",
        input: {
          kind: "go",
          url: "https://example.com/online-or-offline",
          navigationId: expect.any(String),
        },
      },
      { method: "navigate", input: { kind: "back" } },
      { method: "navigate", input: { kind: "forward" } },
      { method: "navigate", input: { kind: "reload", ignoreCache: true } },
      { method: "navigate", input: { kind: "stop" } },
      { method: "navigate", input: { kind: "go", url: "about:blank" } },
    ]);
    await Promise.all(operations);
    for (const address of ["javascript:alert(1)", "not a URL", "https://user:secret@example.com"])
      await expect(fixture.manager.go(fixture.surfaceId, address)).rejects.toMatchObject({
        code: "unsupported-operation",
      });

    await fixture.connect();
    await fixture.disconnect();
    fixture.clock.advance(24 * 60 * 60_000);
    await fixture.manager.reload(fixture.surfaceId);
    expect(tab).toMatchObject({ state: "live", mounted: true });
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test("offline admission survives extended interruptions while input waits for active", async () => {
    const fixture = await setup("android");
    await fixture.present();
    await fixture.native.transition("interrupted");
    fixture.clock.advance(24 * 60 * 60_000);
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).not.toBeNull();
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
      state: "live",
      mounted: true,
    });
    await expect(fixture.manager.reload(fixture.surfaceId)).rejects.toMatchObject({
      code: "target-suspended",
    });
    await fixture.native.transition("active");
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test.each([{ creationOrigin: "agent" }, { access: "read" }])(
    "a remote %j channel does not gate local interaction",
    async (claims) => {
      const fixture = await setup("ios", claims);
      expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(true);
      await fixture.disconnect();
      await fixture.present();
      expect(fixture.presentation().mount).toBe(true);
      expect(fixture.clock.pendingTimers).toBe(0);
    },
  );

  test.each(["dispose", "eraseDeployment", "eraseProfile"] as const)(
    "%s lets go of the page at once while offline",
    async (operation) => {
      const fixture = await setup();
      await fixture.present();
      await fixture.disconnect();
      expect(fixture.clock.pendingTimers).toBe(0);
      if (operation === "eraseProfile") await fixture.connect();
      const { channelId: _channelId, ...envelope } = fixture.currentEnvelope();
      const deleting =
        operation === "eraseProfile"
          ? fixture.relay({
              ...envelope,
              type: "browser.profile.delete",
              requestId: uuid(),
              binding: fixture.binding,
              deletionId: uuid(),
            })
          : fixture.manager[operation]();
      expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
      expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
      await expect(fixture.manager.reload(fixture.surfaceId)).rejects.toMatchObject({
        code: "target-suspended",
      });
      await deleting;
      expect(fixture.native.tabs.has(fixture.surfaceId)).toBe(false);
      expect(fixture.clock.pendingTimers).toBe(operation === "eraseProfile" ? 1 : 0);
      if (operation === "eraseProfile") {
        await fixture.attach({ reattach: true });
        expect(fixture.native.output.at(-1)).toMatchObject({
          type: "browser.command-error",
          error: { reason: "target-closed" },
        });
      }
    },
  );

  test("a page ends with its profile, even when the link drops as it does", async () => {
    const fixture = await setup();
    await fixture.present();
    vi.spyOn(fixture.native, "sendRelay").mockRejectedValueOnce(new Error("Link dropped"));
    const { channelId: _channelId, ...envelope } = fixture.currentEnvelope();
    await fixture
      .relay({
        ...envelope,
        type: "browser.profile.delete",
        requestId: uuid(),
        binding: fixture.binding,
        deletionId: uuid(),
      })
      .catch(() => undefined);
    expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
    expect(fixture.native.tabs.has(fixture.surfaceId)).toBe(false);
    expect(fixture.native.calls).toContainEqual({
      method: "finishSessionFiles",
      input: expect.objectContaining({ sessionId: fixture.sessionId }),
    });
  });

  test("sends a completed profile inventory once per native connection, not after each attachment", async () => {
    const fixture = await setup();
    await fixture.attach();
    const inventories = () =>
      fixture.native.calls.filter(
        ({ method, input }) =>
          method === "sendRelay" &&
          (input as { message: { type: string } }).message.type === "browser.profile.inventory",
      );
    expect(inventories()).toHaveLength(1);
    await fixture.reconnect();
    await fixture.attach();
    expect(inventories()).toHaveLength(2);
  });
  test("an old host unmount cannot retain a tab moved to a second host", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.manager.presentTab(
      {
        sessionId: fixture.sessionId,
        surfaceId: fixture.surfaceId,
        runtimeId: "phone-runtime",
        bindingId: fixture.binding.bindingId,
        targetControl: 1,
      },
      "native-host-2",
    );
    await fixture.manager.hideTab(fixture.surfaceId, "native-host-1");
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.native.tabs.get(fixture.surfaceId)?.loads).toBe(1);
    await fixture.manager.hideTab(fixture.surfaceId, "native-host-2");
    expect(fixture.presentation().state).toBe("retained");
  });

  test("the person's Back steps through the page on the screen, and only there", async () => {
    const fixture = await setup();
    await fixture.present();
    const backs = () =>
      fixture.native.calls.filter(
        ({ method, input }) => method === "navigate" && (input as { kind: string }).kind === "back",
      );
    await fixture.manager.goBack(fixture.surfaceId);
    expect(backs()).toHaveLength(0);
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, canGoBack: true };
    await fixture.native.emit({
      type: "tabChanged",
      ...fixture.reference(),
      metadata: tab.metadata,
    });
    await fixture.manager.goBack(fixture.surfaceId);
    expect(backs()).toHaveLength(1);
    await fixture.manager.hideTab(fixture.surfaceId, "native-host-1");
    await fixture.manager.goBack(fixture.surfaceId);
    expect(backs()).toHaveLength(1);
  });

  test("a native dialog interruption includes its answer-once dialog in the typed error", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: fixture.surfaceId,
      type: "confirm",
      message: "Continue?",
    });
    fixture.native.actionGate = async () => {
      await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
      throw new PhoneBrowserError("dialog-open", "The page opened a dialog.");
    };
    await fixture.action({
      type: "dom.act",
      kind: "click",
      locator: { by: "role", value: "button", name: "Go" },
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "dialog-open", dialog },
    });
    fixture.native.actionGate = null;
    await fixture.action({ type: "dialog.respond", dialogId: dialog.id, accept: false });
    expect(fixture.native.dialogsAnswered).toEqual([dialog.id]);
  });

  test("a dialog interruption waits for its separately delivered native event without replay", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: fixture.surfaceId,
      type: "confirm",
      message: "Continue?",
    });
    const entered = Promise.withResolvers<void>();
    fixture.native.actionGate = async () => {
      entered.resolve();
      throw new PhoneBrowserError("dialog-open", "A dialog interrupted this action.");
    };
    const action = fixture.action({
      type: "dom.act",
      kind: "click",
      locator: { by: "css", value: "button" },
    });
    await entered.promise;
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    await action;
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "dialog-open", dialog },
    });
    expect(fixture.native.calls.filter(({ method }) => method === "performAction")).toHaveLength(1);
  });

  test("session actions need no surface or document, including opening the first tab after an empty inventory", async () => {
    const fixture = await setup();
    await fixture.agentAttach();
    await fixture.action({ type: "surface.close" });
    expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    expect(fixture.native.tabs.size).toBe(0);
    await fixture.sessionAction({ type: "session.tabs" });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.result",
      result: { type: "session.tabs", tabs: [] },
    });
    await fixture.sessionAction({ type: "surface.open", url: "https://first.example/" });
    const opened = fixture.server().at(-1);
    expect(opened).toMatchObject({
      type: "agent.result",
      result: {
        type: "surface.open",
        binding: { state: "live", url: "https://first.example/" },
      },
    });
    if (opened?.type !== "agent.result" || opened.result.type !== "surface.open")
      throw new Error("The session did not return its newly opened tab.");
    expect(fixture.native.tabs.has(opened.result.binding.surfaceId)).toBe(true);
    const legacy = {
      surfaceId: "unrelated-surface",
      documentId: "old-document",
      geometryRevision: 999,
    };
    await fixture.sessionAction({ type: "session.tabs" }, legacy);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.result",
      result: { type: "session.tabs", tabs: [opened.result.binding] },
    });
    await fixture.sessionAction({ type: "surface.open" }, legacy);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.result",
      result: { type: "surface.open", binding: { url: "about:blank" } },
    });
    expect(fixture.native.tabs.size).toBe(2);
  });

  test("an agent's actions find no tab the person is on one of Opensteer's own pages with", async () => {
    const fixture = await setup();
    await fixture.agentAttach();
    await fixture.relay({
      ...fixture.currentEnvelope(),
      type: "browser.client-message",
      message: {
        type: "home.addresses",
        homeAddresses: {
          origins: ["https://home.example"],
          loopbackPorts: [4310],
          accountOrigins: ["https://accounts.example"],
        },
      },
    });
    const listed = async () => {
      await fixture.sessionAction({ type: "session.tabs" });
      const answer = fixture.server().at(-1);
      if (answer?.type !== "agent.result" || answer.result.type !== "session.tabs")
        throw new Error("Tabs were not listed");
      return answer.result.tabs.map(({ url }) => url);
    };
    const before = await listed();
    await fixture.sessionAction({ type: "surface.open", url: "https://accounts.example/consent" });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "target-closed" },
    });
    await fixture.sessionAction({ type: "surface.open", url: "https://shop.example/" });
    const opened = fixture.server().at(-1);
    if (opened?.type !== "agent.result" || opened.result.type !== "surface.open")
      throw new Error("The session did not open a tab");
    const { surfaceId } = opened.result.binding;
    expect(await listed()).toHaveLength(before.length + 1);
    const native = fixture.native.tabs.get(surfaceId)!;
    let revision = native.metadata.revision;
    const go = (url: string) =>
      fixture.native.emit({
        ...fixture.reference(surfaceId),
        type: "navigationCommitted",
        navigationId: uuid(),
        metadata: { ...native.metadata, url, revision: ++revision },
      });
    await go("https://accounts.example/consent");
    expect(await listed()).toEqual(before);
    await fixture.sessionAction({ type: "surface.resume" }, { surfaceId });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "target-closed" },
    });
    await go("https://shop.example/");
    expect(await listed()).toHaveLength(before.length + 1);
  });

  test("pages 1,000 typed-action tabs within the byte budget without losing long records", async () => {
    const fixture = await setup();
    await fixture.agentAttach();
    for (let index = 1; index < 1000; index++) {
      await fixture.sessionAction({
        type: "surface.open",
        url: `https://example.test/${"界".repeat(200)}?${index}`,
      });
      expect(fixture.lastServer()).toMatchObject({
        type: "agent.result",
        result: { type: "surface.open" },
      });
    }
    await fixture.sessionAction({
      type: "surface.open",
      url: `https://large.test/${"\u0001".repeat(16_000)}`,
    });
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let oversized = 0;
    do {
      await fixture.sessionAction({ type: "session.tabs", ...(cursor ? { cursor } : {}) });
      const listed = fixture.lastServer();
      expect(listed).toMatchObject({ type: "agent.result", result: { type: "session.tabs" } });
      if (listed?.type !== "agent.result" || listed.result.type !== "session.tabs")
        throw new Error("Tabs were not listed");
      const result = listed.result;
      const bytes = Buffer.byteLength(JSON.stringify(listed));
      expect(bytes).toBeLessThan(432 * 1024);
      if (bytes > 64 * 1024) {
        expect(result.tabs).toHaveLength(1);
        expect(result.tabs[0]?.url).toBe(`https://large.test/${"\u0001".repeat(16_000)}`);
        oversized++;
      }
      ids.push(...result.tabs.map((tab) => tab.surfaceId));
      cursor = result.nextCursor ?? undefined;
      pages++;
      expect(pages).toBeLessThan(100);
    } while (cursor !== undefined);
    expect(new Set(ids).size).toBe(1001);
    expect(ids).toHaveLength(1001);
    expect(pages).toBeGreaterThan(1);
    expect(oversized).toBe(1);
  });

  test.each(["retained", "discarded"] as const)(
    "closing a %s tab checks its document and geometry without resuming or allocating a view",
    async (state) => {
      const fixture = await setup();
      await fixture.agentAttach();
      if (state === "discarded")
        await fixture.native.emit({
          type: "memoryPressure",
          epoch: fixture.native.epoch,
          level: "warning",
        });
      expect(fixture.presentation().state).toBe(state);
      const before = fixture.native.calls.length;
      for (const action of [
        { type: "page.info" },
        { type: "surface.attach" },
        { type: "dom.act", kind: "focus", locator: { by: "css", value: "input" } },
      ]) {
        await fixture.action(action);
        expect(fixture.server().at(-1)).toMatchObject({
          type: "agent.error",
          error: { code: "target-suspended" },
        });
      }
      await fixture.action({ type: "surface.close" }, fixture.surfaceId, {
        documentId: "old-document",
      });
      expect(fixture.server().at(-1)).toMatchObject({
        type: "agent.error",
        error: { code: "stale-document" },
      });
      await fixture.action({ type: "surface.close" }, fixture.surfaceId, { geometryRevision: 999 });
      expect(fixture.server().at(-1)).toMatchObject({
        type: "agent.error",
        error: { code: "stale-geometry" },
      });
      expect(fixture.native.tabs.has(fixture.surfaceId)).toBe(true);
      await fixture.action({ type: "surface.close" });
      expect(fixture.server().findLast((message) => message.type === "agent.result")).toMatchObject(
        {
          result: { type: "surface.close", outcome: "closed" },
        },
      );
      expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
      expect(fixture.native.tabs.has(fixture.surfaceId)).toBe(false);
      expect(
        fixture.native.calls
          .slice(before)
          .filter((call) =>
            ["resumeTab", "createTab", "mountTab", "performAction"].includes(call.method),
          ),
      ).toEqual([]);
    },
  );

  test("focus and focus-to-end reach the native primitive unchanged and report script-made results", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    for (const action of [
      { type: "dom.act", kind: "focus", locator: { by: "label", value: "Search" } },
      {
        type: "dom.act",
        kind: "focus",
        selection: "end",
        locator: { by: "css", value: "#message" },
      },
    ]) {
      await fixture.action(action);
      expect(fixture.server().at(-1)).toMatchObject({
        type: "agent.result",
        result: { type: "dom.act", outcome: "acted", trusted: false },
      });
      expect(
        fixture.native.calls.findLast((call) => call.method === "performAction")?.input,
      ).toMatchObject({
        documentId: fixture.presentation().documentId,
        request: { action },
      });
    }
    expect(fixture.native.submitted).toEqual(["dom.act", "dom.act"]);
  });

  test("the manager rejects malformed actions before native even when the sender skips schema validation", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const base = {
      id: 1,
      sessionId: fixture.sessionId,
      surfaceId: fixture.surfaceId,
      documentId: fixture.presentation().documentId,
    };
    for (const request of [
      {
        ...base,
        action: {
          type: "dom.act",
          kind: "click",
          selection: "end",
          locator: { by: "css", value: "input" },
        },
      },
      {
        ...base,
        action: {
          type: "dom.act",
          kind: "focus",
          value: "replacement",
          locator: { by: "css", value: "input" },
        },
      },
      {
        ...base,
        documentId: undefined,
        action: { type: "dom.act", kind: "focus", locator: { by: "css", value: "input" } },
      },
      { ...base, surfaceId: undefined, action: { type: "page.info" } },
      { ...base, surfaceId: null, action: { type: "session.tabs" } },
      { ...base, action: { type: "pointer.tap", x: 1, y: 1, count: 1 } },
    ]) {
      await expect(
        fixture.native.emit({
          type: "relayCommand",
          message: {
            ...fixture.currentEnvelope(),
            type: "browser.client-message",
            message: {
              type: "agent.action",
              attachmentId: fixture.attachmentId,
              actorToken: fixture.actorToken,
              requestId: uuid(),
              request,
            },
          } as unknown as PhoneRelayCommand,
        }),
      ).rejects.toMatchObject({ name: "ZodError" });
    }
    expect(fixture.native.calls.filter((call) => call.method === "performAction")).toEqual([]);
    expect(fixture.native.submitted).toEqual([]);
  });

  test("parses actual Host/relay messages, admits opaque single-use attach before allocation, and returns exact initialPage", async () => {
    const fixture = await setup("ios", {
      initialNavigation: { operationKey: "first-navigation", url: "https://example.com" },
    });
    expect(fixture.native.output.some((entry) => entry.type === "browser.attached")).toBe(true);
    await fixture.open("another-tab");
    await fixture.present("another-tab");
    await fixture.attach();
    const attached = fixture.native.output.findLast((entry) => entry.type === "browser.attached");
    expect(attached?.type === "browser.attached" && attached.initialPage).toEqual({
      operationKey: "first-navigation",
      surfaceId: fixture.surfaceId,
      navigation: "submitted",
    });
    await fixture.attach({
      initialNavigation: { operationKey: "first-navigation", url: "https://different.example" },
    });
    expect(fixture.native.output.at(-1)).toMatchObject({
      type: "browser.command-error",
      error: { reason: "forbidden" },
    });
    await fixture.relay({ ...fixture.fence, requestId: uuid(), type: "browser.health.request" });
    expect(
      fixture.native.output.findLast((entry) => entry.type === "browser.health"),
    ).toMatchObject({ browserRuntime: { state: "ready" } });
    for (const entry of fixture.native.output)
      expect(BrowserRelayToHostMessageSchema.safeParse(entry).success).toBe(true);
    for (const entry of fixture.server())
      expect(BrowserRuntimeServerMessageSchema.safeParse(entry).success).toBe(true);
    expect(fixture.native.calls.findIndex((entry) => entry.method === "commitAttach")).toBeLessThan(
      fixture.native.calls.findIndex((entry) => entry.method === "createTab"),
    );
  });

  test("a new channel hears its snapshot first, then what native reported while it attached", async () => {
    const fixture = await setup();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    const send = fixture.native.sendRelay.bind(fixture.native);
    let attaching = true;
    fixture.native.sendRelay = async (input) => {
      await send(input);
      if (!attaching || input.message.type !== "browser.attached") return;
      attaching = false;
      await fixture.native.emit({
        ...fixture.reference(),
        type: "navigationCommitted",
        navigationId: uuid(),
        metadata: { ...tab.metadata, title: "Loaded", revision: tab.metadata.revision + 1 },
      });
    };
    await fixture.attach();
    const heard = fixture.native.output.flatMap((entry) =>
      entry.type === "browser.server-message" && entry.channelId === fixture.channelId()
        ? [entry.message]
        : [],
    );
    expect(heard[0]).toMatchObject({ type: "browser.snapshot" });
    expect(heard).toContainEqual(
      expect.objectContaining({
        type: "browser.tabs",
        stream: { op: "rows", rows: [expect.objectContaining({ title: "Loaded" })] },
      }),
    );
    expect(heard.map((message) => message.type)).toEqual([
      "browser.snapshot",
      "browser.tabs",
      "browser.tabs",
      "browser.tabs",
      "navigation.committed",
    ]);
  });

  test("watching suspended tabs never resumes, captures, or enables debugging", async () => {
    const fixture = await setup("android");
    await fixture.client({ type: "stream.subscribe", surfaceId: fixture.surfaceId });
    expect(fixture.presentation().state).toBe("retained");
    expect(fixture.native.calls.map((entry) => entry.method)).not.toContain("captureOnce");
    expect(fixture.native.authorizations.size).toBe(0);
    await fixture.client({
      type: "input.key",
      surfaceId: fixture.surfaceId,
      action: "down",
      key: "Enter",
      code: "Enter",
      modifiers: [],
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "target-suspended" },
    });
  });

  test("keeps at most two live tabs without taking the visible tab; refuses simultaneous covered claimants", async () => {
    const fixture = await setup();
    await fixture.open("agent-tab");
    await fixture.open("other-agent-tab");
    const resumes = fixture.native.calls.filter((call) => call.method === "resumeTab").length;
    await fixture.present();
    expect(fixture.native.calls.filter((call) => call.method === "resumeTab")).toHaveLength(
      resumes,
    );
    await fixture.agentAttach();
    const other = { attachmentId: uuid(), actorToken: uuid() };
    await fixture.agentAttach(other.attachmentId, other.actorToken);
    await Promise.all([
      fixture.action({ type: "surface.resume" }, "agent-tab"),
      fixture.action({ type: "surface.resume" }, "other-agent-tab", {}, other),
    ]);
    expect(fixture.presentation().state).toBe("live-visible");
    expect(
      [
        fixture.presentation("agent-tab").state,
        fixture.presentation("other-agent-tab").state,
      ].sort(),
    ).toEqual(["live-covered", "retained"]);
    expect([...fixture.native.tabs.values()].filter((tab) => tab.state === "live")).toHaveLength(2);
    expect(fixture.server()).toContainEqual(
      expect.objectContaining({
        type: "agent.error",
        error: expect.objectContaining({ code: "target-suspended" }),
      }),
    );
  });

  test("an agent takes up an open tab as the Home asks, and hears whether its page loads again", async () => {
    const fixture = await setup();
    const wake = async () => {
      await fixture.client({
        type: "cdp.command",
        requestId: uuid(),
        // What a bind sends every runtime that lets pages sleep.
        command: {
          method: "Opensteer.resumeTab",
          parameters: { surfaceId: fixture.surfaceId, loaded: true },
        },
      });
      return fixture.server().findLast(({ type }) => type.startsWith("cdp."));
    };
    expect(await wake()).toMatchObject({ type: "cdp.result", result: { reloaded: false } });
    expect(fixture.presentation().state).toBe("live-covered");
    await fixture.native.emit({
      type: "memoryPressure",
      epoch: fixture.native.epoch,
      level: "critical",
    });
    expect(fixture.presentation().state).toBe("discarded");
    expect(await wake()).toMatchObject({ type: "cdp.result", result: { reloaded: true } });
    expect(fixture.presentation().state).toBe("live-covered");
  });

  test("one attachment switches retained tabs without losing forms or reloading", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    fixture.native.tabs.get(fixture.surfaceId)!.form = "unsent form";
    await fixture.action({ type: "surface.resume" }, "second");
    expect(fixture.presentation().state).toBe("retained");
    await fixture.action({ type: "surface.resume" });
    expect(fixture.presentation("second").state).toBe("retained");
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
      form: "unsent form",
      loads: 1,
    });
    expect(fixture.native.tabs.get("second")?.loads).toBe(1);
  });

  test("a native page close frees its place once and ignores stale native generations", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    const event = { ...fixture.reference(), type: "closed" as const };
    await fixture.native.emit({ ...event, generation: event.generation - 1 });
    expect(fixture.presentation().state).toBe("live-covered");
    fixture.native.tabs.delete(fixture.surfaceId);
    await fixture.native.emit(event);
    await fixture.native.emit(event);
    expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    expect(fixture.native.calls.filter(({ method }) => method === "destroyTab")).toHaveLength(0);
    await fixture.action({ type: "session.tabs" }, "second");
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.result",
      result: { tabs: [{ surfaceId: "second" }] },
    });
    await fixture.action({ type: "surface.resume" }, "second");
    expect(fixture.presentation("second").state).toBe("live-covered");
  });

  test("retained allocation needs neither live place and agent switching keeps the original document", async () => {
    const fixture = await setup();
    await fixture.open("visible");
    await fixture.present("visible");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    fixture.native.tabs.get(fixture.surfaceId)!.form = "unsent form";
    const before = fixture.native.calls.length;
    await fixture.open("host-opened");
    expect(fixture.server().at(-1)).not.toMatchObject({ type: "cdp.error" });
    expect(fixture.presentation("host-opened").state).toBe("retained");
    expect(fixture.presentation().state).toBe("live-covered");
    expect(fixture.presentation("visible").state).toBe("live-visible");
    expect(
      fixture.native.calls.slice(before).filter(({ method }) => method === "createTab"),
    ).toMatchObject([{ input: { tabId: "host-opened", state: "retained" } }]);
    expect(fixture.native.calls.slice(before).some(({ method }) => method === "suspendTab")).toBe(
      false,
    );
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: { method: "Opensteer.resumeTab", parameters: { surfaceId: "host-opened" } },
    });
    expect(fixture.server().at(-1)).toMatchObject({ type: "cdp.error" });
    expect(fixture.presentation("host-opened").state).toBe("retained");
    await fixture.present("host-opened");
    expect(fixture.presentation("host-opened").state).toBe("live-visible");
    expect(fixture.presentation().state).toBe("live-covered");
    await fixture.sessionAction({ type: "surface.open", url: "https://second.example/" });
    expect(fixture.presentation().state).toBe("retained");
    const opened = fixture.server().at(-1);
    expect(opened).toMatchObject({
      type: "agent.result",
      result: { type: "surface.open", binding: { state: "live" } },
    });
    await fixture.action({ type: "surface.resume" });
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
      form: "unsent form",
      loads: 1,
    });
  });

  test("people cannot displace a watched tab or an agent, and detach hands a watched tab to people", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.open("visible");
    await fixture.present("visible");
    const resume = (surfaceId: string) =>
      fixture.client({
        type: "cdp.command",
        requestId: uuid(),
        command: { method: "Opensteer.resumeTab", parameters: { surfaceId } },
      });
    await resume(fixture.surfaceId);
    expect(fixture.presentation().state).toBe("live-covered");
    await resume("second");
    expect(fixture.presentation().state).toBe("retained");
    await fixture.client({ type: "stream.subscribe", surfaceId: "second" });
    await resume(fixture.surfaceId);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "cdp.error",
      error: { reason: "target-suspended" },
    });
    await resume("second");
    await resume(fixture.surfaceId);
    expect(fixture.presentation("second").state).toBe("live-covered");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    expect(fixture.presentation("second").state).toBe("retained");
    await resume("second");
    expect(fixture.server().at(-1)).toMatchObject({
      type: "cdp.error",
      error: { reason: "target-suspended" },
    });
    await fixture.client({ type: "stream.subscribe", surfaceId: fixture.surfaceId });
    const resumes = fixture.native.calls.filter((call) => call.method === "resumeTab").length;
    await fixture.action({ type: "surface.resume" });
    expect(fixture.native.calls.filter((call) => call.method === "resumeTab")).toHaveLength(
      resumes,
    );
    await fixture.client({
      type: "agent.detach",
      sessionId: fixture.sessionId,
      attachmentId: fixture.attachmentId,
    });
    expect(fixture.presentation().state).toBe("live-covered");
    await resume("second");
    expect(fixture.presentation().state).toBe("live-covered");
    await fixture.client({ type: "stream.unsubscribe", surfaceId: fixture.surfaceId });
    expect(fixture.presentation().state).toBe("retained");
    expect(fixture.presentation("visible").state).toBe("live-visible");
  });

  test("an agent takes ownership of the same people tab and releases an unwatched tab on detach", async () => {
    const fixture = await setup();
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.resumeTab",
        parameters: { surfaceId: fixture.surfaceId },
      },
    });
    await fixture.agentAttach();
    const resumes = fixture.native.calls.filter((call) => call.method === "resumeTab").length;
    await fixture.action({ type: "surface.resume" });
    expect(fixture.native.calls.filter((call) => call.method === "resumeTab")).toHaveLength(
      resumes,
    );
    const competitor = { attachmentId: uuid(), actorToken: uuid() };
    await fixture.agentAttach(competitor.attachmentId, competitor.actorToken);
    await fixture.action({ type: "surface.attach" }, fixture.surfaceId, {}, competitor);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "target-suspended" },
    });
    expect(fixture.native.calls.filter((call) => call.method === "resumeTab")).toHaveLength(
      resumes,
    );
    await fixture.client({
      type: "agent.detach",
      sessionId: fixture.sessionId,
      attachmentId: fixture.attachmentId,
    });
    expect(fixture.presentation().state).toBe("retained");
  });

  test("an agent attaching to a tab a person woke owns it after that person leaves", async () => {
    const fixture = await setup();
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.resumeTab",
        parameters: { surfaceId: fixture.surfaceId },
      },
    });
    await fixture.client({ type: "stream.subscribe", surfaceId: fixture.surfaceId });
    await fixture.agentAttach();
    await fixture.action({ type: "surface.attach" });
    await fixture.client({ type: "stream.unsubscribe", surfaceId: fixture.surfaceId });
    expect(fixture.presentation().state).toBe("live-covered");
    await fixture.client({
      type: "agent.detach",
      sessionId: fixture.sessionId,
      attachmentId: fixture.attachmentId,
    });
    expect(fixture.presentation().state).toBe("retained");
  });

  test("releasing an old picture cannot retain a newly claimed tab, and every receiver must leave", async () => {
    const fixture = await setup();
    await fixture.open("second");
    const resume = (surfaceId: string) =>
      fixture.client({
        type: "cdp.command",
        requestId: uuid(),
        command: { method: "Opensteer.resumeTab", parameters: { surfaceId } },
      });
    await resume(fixture.surfaceId);
    await fixture.client({ type: "stream.subscribe", surfaceId: fixture.surfaceId });
    await Promise.all([
      resume("second"),
      fixture.client({ type: "stream.unsubscribe", surfaceId: fixture.surfaceId }),
    ]);
    expect(fixture.presentation("second").state).toBe("live-covered");
    await fixture.client({ type: "stream.subscribe", surfaceId: "second" });
    const firstChannel = fixture.channelId();
    await fixture.attach();
    await fixture.client({ type: "stream.subscribe", surfaceId: "second" });
    await fixture.client({ type: "stream.unsubscribe", surfaceId: "second" }, firstChannel);
    expect(fixture.presentation("second").state).toBe("live-covered");
    await fixture.client({ type: "stream.unsubscribe", surfaceId: "second" });
    expect(fixture.presentation("second").state).toBe("retained");
  });

  test("local presentation frees the covered place without letting an agent change the visible tab", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    await fixture.present();
    const other = { attachmentId: uuid(), actorToken: uuid() };
    await fixture.agentAttach(other.attachmentId, other.actorToken);
    await fixture.action({ type: "surface.resume" }, "second", {}, other);
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.presentation("second").state).toBe("live-covered");
    await fixture.client({
      type: "agent.detach",
      sessionId: fixture.sessionId,
      attachmentId: fixture.attachmentId,
    });
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.presentation("second").state).toBe("live-covered");
  });

  test("local opening recognizes retained tabs without claiming the agent's covered place", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.manager.hideTab(fixture.surfaceId);
    await fixture.open("second");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" }, "second");
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).toMatchObject({ sessionId: fixture.sessionId, surfaceId: fixture.surfaceId });
    expect(fixture.manager.localPresentation("another-deployment", fixture.surfaceId)).toBeNull();
    expect(fixture.manager.localPresentation(fixture.deploymentId, "unheld-tab")).toBeNull();
    const release = fixture.manager.markLocalPresentation(fixture.surfaceId);
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: { method: "Opensteer.resumeTab", parameters: { surfaceId: fixture.surfaceId } },
    });
    expect(fixture.server().at(-1)).toMatchObject({ type: "cdp.result", result: {} });
    expect(fixture.presentation().state).toBe("retained");
    expect(fixture.presentation("second").state).toBe("live-covered");
    release();
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: { method: "Opensteer.resumeTab", parameters: { surfaceId: fixture.surfaceId } },
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "cdp.error",
      error: { reason: "target-suspended" },
    });
    await fixture.present();
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.presentation("second").state).toBe("live-covered");
    expect(fixture.native.calls.filter(({ method }) => method === "createTab")).toHaveLength(2);
  });

  test("human Guest stays mounted in background and clears on explicit close", async () => {
    const fixture = await setup("ios", { identity: { kind: "fresh" } });
    await fixture.manager.presentTab(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)!,
      "guest-host",
    );
    await fixture.disconnect();
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
    });
    await fixture.native.transition("interrupted");
    expect(fixture.presentation().mount).toBe(true);
    await fixture.native.transition("background");
    expect(fixture.presentation().mount).toBe(true);
    await fixture.native.transition("active");
    await fixture.manager.reload(fixture.surfaceId);
    await fixture.manager.closeLocalTab(fixture.surfaceId);
    expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
    expect(fixture.native.tabs.size).toBe(0);
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
  });

  test("switching waits for submitted input and fences queued input even after switching back", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.agentAttach();
    await fixture.action({ type: "surface.resume" });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.native.actionGate = async () => {
      entered.resolve();
      await release.promise;
    };
    const first = fixture.action({ type: "text.insert", text: "first" });
    await withTimeout(entered.promise, 1000, {
      timeoutError: () => new Error("First input never reached native"),
    });
    const queued = fixture.action({ type: "text.insert", text: "must not run" });
    const switched = fixture.action({ type: "surface.resume" }, "second");
    await Promise.resolve();
    expect(fixture.presentation("second").state).toBe("retained");
    release.resolve();
    await withTimeout(Promise.all([first, queued, switched]), 1000, {
      timeoutError: () => new Error("Tab switch never settled"),
    });
    await fixture.action({ type: "surface.resume" });
    expect(fixture.native.submitted.filter((type) => type === "text.insert")).toHaveLength(1);
    expect(fixture.presentation().state).toBe("live-covered");
  });

  test("switching retained tabs preserves forms; LRU and memory pressure discard before reload", async () => {
    const fixture = await setup();
    await fixture.present();
    fixture.native.tabs.get(fixture.surfaceId)!.form = "unsent form";
    await fixture.open("second");
    await fixture.present("second");
    await fixture.present();
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
      form: "unsent form",
      loads: 1,
    });
    for (let index = 0; index < 5; index++) await fixture.open(`retained-${index}`);
    expect(
      [...fixture.native.tabs.values()].filter((tab) => tab.state === "retained"),
    ).toHaveLength(4);
    expect(fixture.presentation("second").state).toBe("discarded");
    await fixture.present("second");
    expect(fixture.native.tabs.get("second")?.loads).toBe(2);
    await fixture.native.emit({
      type: "memoryPressure",
      epoch: fixture.native.epoch,
      level: "warning",
    });
    expect(
      [...fixture.native.tabs.values()].filter((tab) => tab.state === "retained"),
    ).toHaveLength(0);
    expect(fixture.presentation("second").state).toBe("live-visible");
    for (let index = 0; index < 4; index++) await fixture.open(`background-${index}`);
    await fixture.native.transition("background");
    await fixture.native.transition("active");
    expect(
      [...fixture.native.tabs.values()].filter((tab) => tab.state === "retained"),
    ).toHaveLength(4);
    expect(fixture.presentation("background-0").state).toBe("retained");
    expect(fixture.presentation("second").mount).toBe(true);
  });

  test("going round five pages through the tab grid reloads none", async () => {
    const fixture = await setup();
    await fixture.present();
    const pages = [fixture.surfaceId, "b", "c", "d", "e"];
    for (const id of pages.slice(1)) {
      await fixture.open(id);
      await fixture.present(id);
    }
    for (const id of [...pages, ...pages]) {
      // The grid stands over the page, which is put away before the next is chosen.
      await fixture.manager.hideTab(id === fixture.surfaceId ? "e" : pages[pages.indexOf(id) - 1]!);
      await fixture.present(id);
    }
    expect(pages.map((id) => fixture.native.tabs.get(id)!.loads)).toEqual([1, 1, 1, 1, 1]);
  });

  test("a crash is only what native reports, and Reload stays available", async () => {
    const fixture = await setup();
    await fixture.present();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.metadata = {
      ...tab.metadata,
      revision: tab.metadata.revision + 1,
      navigationFailed: true,
      navigationError: {
        kind: "crashed",
        code: "WEBCONTENT_TERMINATED",
        failedUrl: tab.metadata.url,
      },
    };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "tabChanged",
      metadata: tab.metadata,
    });
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
      residency: "crashed",
      navigationError: { kind: "crashed" },
    });
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.native.calls.at(-1)).toMatchObject({
      method: "navigate",
      input: { kind: "reload" },
    });
  });

  test("shows a page through a connection lost while it was being shown", async () => {
    const fixture = await setup();
    const mount = fixture.native.mountTab.bind(fixture.native);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(fixture.native, "mountTab").mockImplementationOnce(async (input) => {
      started.resolve();
      await release.promise;
      return mount(input);
    });
    const shown = fixture.present();
    await started.promise;
    await fixture.disconnect();
    release.resolve();
    await shown;
    expect(fixture.presentation()).toMatchObject({ state: "live-visible", mount: true });
  });

  test("shows a page when native knows of a new connection before its event arrives", async () => {
    const fixture = await setup();
    fixture.native.fence("stream-replaced");
    await fixture.present();
    expect(fixture.presentation()).toMatchObject({ state: "live-visible", mount: true });
    // Showing a page never costs the new connection its own fence.
    expect(fixture.native.calls.filter(({ method }) => method === "fence").at(-1)?.input).toBe(
      "stream-replaced",
    );
    fixture.native.fence("stream-replaced");
    await fixture.manager.reload(fixture.surfaceId);
    expect(fixture.native.calls.at(-1)).toMatchObject({
      method: "navigate",
      input: { epoch: fixture.native.epoch, kind: "reload" },
    });
  });

  test("ends quietly when the view left, and says so when the page truly cannot be shown", async () => {
    const fixture = await setup();
    fixture.native.mountError = new PhoneBrowserError(
      "not-actionable",
      "The browser view is not ready to display.",
      "host-not-ready",
    );
    await fixture.present();
    expect(fixture.presentation().mount).toBe(false);
    fixture.native.mountError = new PhoneBrowserError("forbidden", "The storage is missing.");
    await expect(fixture.present()).rejects.toThrow("The storage is missing.");
    fixture.native.mountError = null;
    await fixture.present();
    expect(fixture.presentation().mount).toBe(true);
  });

  test("switches pages however often the connection drops on the way, and never spins", async () => {
    const fixture = await setup();
    await fixture.open("second");
    await fixture.present();
    const mount = fixture.native.mountTab.bind(fixture.native);
    let drops = 3;
    const mounts = vi.spyOn(fixture.native, "mountTab").mockImplementation(async (input) => {
      if (drops > 0) {
        drops--;
        await fixture.disconnect(fixture.native.fence("network-lost"));
      }
      return mount(input);
    });
    const unmounts = vi.spyOn(fixture.native, "unmountTab");
    await fixture.present("second");
    expect(fixture.presentation("second")).toMatchObject({ state: "live-visible", mount: true });
    expect(fixture.presentation()).toMatchObject({ state: "retained", mount: false });
    expect(mounts).toHaveBeenCalledTimes(4);
    // Native puts the last page away as it shows the next: nothing is left to go wrong between.
    expect(unmounts).not.toHaveBeenCalled();
  });

  test("hides a page a fence already put away without cutting the connection", async () => {
    const fixture = await setup();
    await fixture.present();
    vi.spyOn(fixture.native, "unmountTab").mockRejectedValue(
      new PhoneBrowserError("target-suspended", "The browser tab is suspended."),
    );
    const fences = () => fixture.native.calls.filter(({ method }) => method === "fence").length;
    const before = fences();
    await fixture.manager.hideTab(fixture.surfaceId, "native-host-1");
    expect(fixture.presentation()).toMatchObject({ state: "retained", mount: false });
    expect(fences()).toBe(before);
  });

  test("a page left while the connection was changing is not shown again", async () => {
    const fixture = await setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mounts = vi.spyOn(fixture.native, "mountTab").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw new PhoneBrowserError("target-suspended", "Stale native epoch.", "stale-epoch");
    });
    const shown = fixture.present();
    await started.promise;
    const hidden = fixture.manager.hideTab(fixture.surfaceId, "native-host-1");
    await fixture.disconnect();
    release.resolve();
    await Promise.allSettled([shown, hidden]);
    expect(mounts).toHaveBeenCalledOnce();
    expect(fixture.presentation().mount).toBe(false);
  });

  test("fences remote navigation and dialog answers at native submission", async () => {
    const fixture = await setup();
    await fixture.present();
    const input = { channelId: fixture.channelId(), surfaceId: fixture.surfaceId };
    await fixture.client({ type: "navigation.reload", surfaceId: input.surfaceId });
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: input.surfaceId,
      type: "confirm",
      message: "Continue?",
    });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    await fixture.agentAttach();
    await fixture.action({ type: "dialog.respond", dialogId: dialog.id, accept: true });
    expect(fixture.native.calls).toContainEqual({
      method: "navigate",
      input: expect.objectContaining({ channelId: input.channelId }),
    });
    expect(fixture.native.calls).toContainEqual({
      method: "respondDialog",
      input: expect.objectContaining({ channelId: input.channelId }),
    });
    await fixture.manager.reload(input.surfaceId);
    expect(
      fixture.native.calls.findLast(({ method }) => method === "navigate")?.input,
    ).not.toHaveProperty("channelId");
  });

  test("keeps a refused dialog answer retryable and deduplicates answers per document", async () => {
    const fixture = await setup();
    await fixture.present();
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    const dialog = BrowserDialogSchema.parse({
      id: uuid(),
      surfaceId: fixture.surfaceId,
      type: "confirm",
      message: "Continue?",
    });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    const respond = vi
      .spyOn(fixture.native, "respondDialog")
      .mockRejectedValueOnce(
        new PhoneBrowserError("stale-geometry", "The keyboard resized the tab."),
      );
    const answer = () =>
      fixture.manager.respondDialog(fixture.surfaceId, {
        dialogId: dialog.id,
        accept: true,
      });
    await expect(answer()).rejects.toMatchObject({ code: "stale-geometry" });
    expect(fixture.presentation().dialog).toEqual(dialog);
    await answer();
    expect(respond.mock.lastCall?.[0]).not.toHaveProperty("channelId");
    expect(fixture.presentation().dialog).toBeNull();

    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, documentId: "next" };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "documentChanged",
      metadata: tab.metadata,
    });
    await fixture.native.emit({ ...fixture.reference(), type: "dialog", dialog });
    expect(fixture.presentation().dialog).toEqual(dialog);
    await answer();
    expect(fixture.native.dialogsAnswered).toEqual([dialog.id, dialog.id]);
  });

  test("rejects stale documents, geometry, input sequences and native epochs", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    await fixture.action({ type: "text.insert", text: "wrong" }, fixture.surfaceId, {
      documentId: "old-document",
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "stale-document" },
    });
    await fixture.action({ type: "pointer.tap", x: 1, y: 1, count: 1 }, fixture.surfaceId, {
      geometryRevision: 900,
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "stale-geometry" },
    });
    const input: BrowserClientMessage = BrowserClientMessageSchema.parse({
      type: "input.key",
      surfaceId: fixture.surfaceId,
      action: "down",
      key: "Enter",
      code: "Enter",
      modifiers: [],
      producerId: uuid(),
      inputGeneration: 1,
      inputSequence: 2,
    });
    await fixture.client(input);
    await fixture.client(input);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "forbidden" },
    });
    const old = fixture.reference();
    await fixture.native.transition("background");
    await expect(fixture.native.navigate({ ...old, kind: "reload" })).rejects.toMatchObject({
      reason: "stale-epoch",
    });
    expect(fixture.native.submitted).toEqual([]);
  });

  test("close tombstones and inventory fences defeat late native changes and popups", async () => {
    const fixture = await setup();
    await fixture.open("close-me");
    const reference = fixture.reference("close-me");
    const metadata = fixture.native.tabs.get("close-me")!.metadata;
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.closeTab",
        parameters: { surfaceId: "close-me", inventoryRevision: fixture.revision()! - 1 },
      },
    });
    expect(fixture.presentation("close-me").state).not.toBe("closed");
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.closeTab",
        parameters: { surfaceId: "close-me", inventoryRevision: fixture.revision() },
      },
    });
    await fixture.native.emit({
      ...reference,
      type: "tabChanged",
      metadata: { ...metadata, title: "late resurrection", revision: 100 },
    });
    await fixture.native.emit({
      ...reference,
      type: "popup",
      openerId: fixture.surfaceId,
      metadata,
    });
    expect(fixture.manager.getTabPresentation("close-me")).toBeNull();
    expect(fixture.native.tabs.has("close-me")).toBe(false);
  });

  test("Host open is idempotent and context reads remain independent of a blocked action", async () => {
    const fixture = await setup();
    const key = uuid();
    await Promise.all([fixture.open("opened-once", key), fixture.open("opened-once", key)]);
    expect(fixture.native.calls.filter((entry) => entry.method === "createTab")).toHaveLength(2);
    await fixture.present();
    await fixture.agentAttach();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.native.actionGate = () => {
      entered.resolve();
      return withTimeout(release.promise, 1000, {
        timeoutError: () => new Error("The blocked action was not released."),
      });
    };
    const pending = fixture.action({ type: "text.insert", text: "held" });
    await withTimeout(entered.promise, 1000, {
      timeoutError: () => new Error("The native action did not start."),
    });
    await fixture.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.contextCandidate",
        parameters: { surfaceId: fixture.surfaceId },
      },
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "cdp.result",
      result: { documentId: fixture.presentation().documentId },
    });
    release.resolve();
    await pending;
  });

  test("dialogs answer once outside a blocked mutation lane", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.native.actionGate = () => {
      entered.resolve();
      return withTimeout(release.promise, 1000, {
        timeoutError: () => new Error("The dialog-blocked action was not released."),
      });
    };
    const blocked = fixture.action({ type: "text.insert", text: "pending" });
    await withTimeout(entered.promise, 1000, {
      timeoutError: () => new Error("The dialog-blocked native action did not start."),
    });
    const dialogId = uuid();
    await fixture.native.emit({
      ...fixture.reference(),
      type: "dialog",
      dialog: {
        id: dialogId,
        surfaceId: fixture.surfaceId as never,
        type: "confirm",
        message: "Continue?",
      },
    });
    await Promise.all([
      fixture.action({ type: "dialog.respond", dialogId, accept: true }),
      fixture.client({
        type: "dialog.respond",
        surfaceId: fixture.surfaceId,
        dialogId,
        accept: false,
      }),
    ]);
    expect(fixture.native.dialogsAnswered).toEqual([dialogId]);
    expect(fixture.presentation().dialog).toBeNull();
    await fixture.native.emit({
      ...fixture.reference(),
      type: "dialog",
      dialog: {
        id: dialogId,
        surfaceId: fixture.surfaceId as never,
        type: "confirm",
        message: "Late callback",
      },
    });
    expect(fixture.presentation().dialog).toBeNull();
    release.resolve();
    await blocked;
  });

  test("an expired queued mutation never executes after the earlier action finishes", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.native.actionGate = () => {
      entered.resolve();
      return withTimeout(release.promise, 1000, {
        timeoutError: () => new Error("The first mutation was not released."),
      });
    };
    const first = fixture.action({ type: "text.insert", text: "first" });
    await withTimeout(entered.promise, 1000, {
      timeoutError: () => new Error("The first native mutation did not start."),
    });
    const expired = fixture.action({ type: "text.insert", text: "expired" }, fixture.surfaceId, {
      timeoutMs: 1,
    });
    fixture.clock.advance(2);
    await expired;
    expect(fixture.server().at(-1)).toMatchObject({
      type: "agent.error",
      error: { code: "timeout" },
    });
    release.resolve();
    await first;
    expect(fixture.native.tabs.get(fixture.surfaceId)!.form).toBe("first");
    expect(fixture.native.submitted).toEqual(["text.insert"]);
  });

  test("each signed channel keeps its own read authority instead of inheriting another viewer's control", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.attach({ access: "read" });
    await fixture.client({
      type: "input.key",
      surfaceId: fixture.surfaceId,
      action: "down",
      key: "Enter",
      code: "Enter",
      modifiers: [],
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "forbidden" },
    });
  });

  test("follows a subscribed tab for its viewer and sends no picture over the relay", async () => {
    const fixture = await setup();
    const methods = () => fixture.native.calls.map((entry) => entry.method);
    await fixture.client({ type: "stream.subscribe", surfaceId: fixture.surfaceId });
    await fixture.present();
    // Pictures of a phone's tabs travel only over the media link, on the Host's media.start.
    expect(methods()).not.toContain("captureOnce");
    expect(methods()).not.toContain("startMedia");
    expect(fixture.native.transportQueueBytes).toBe(0);
    await fixture.client({ type: "stream.unsubscribe", surfaceId: fixture.surfaceId });
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.server().filter((message) => message.type === "browser.error")).toEqual([]);
  });

  test("the Host's media commands start, re-budget and stop a live tab's native producer, also for a watcher", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.attach({ access: "read" });
    const start = {
      type: "media.start",
      stream: 7,
      surfaceId: fixture.surfaceId,
      maxLongSide: 1280,
      maxBitrateBps: 2_500_000,
      maxFps: 30,
    };
    await fixture.client(start);
    const producer = fixture.native.media.get(7);
    expect(producer).toMatchObject({
      ...fixture.reference(),
      channelId: fixture.channelId(),
      stream: 7,
      maxLongSide: 1280,
      maxFps: 30,
    });
    expect(producer).not.toHaveProperty("minGeneration");
    await fixture.client({ ...start, maxLongSide: 720, minGeneration: 2 });
    expect(fixture.native.media.get(7)).toMatchObject({ maxLongSide: 720, minGeneration: 2 });
    await fixture.client({ type: "media.stop", stream: 7, surfaceId: fixture.surfaceId });
    expect(fixture.native.media.size).toBe(0);
    // A stream whose tab is already gone stops without naming it.
    await fixture.client({ type: "media.stop", stream: 8, surfaceId: `bsf_${uuid()}` });
    expect(fixture.server().filter((message) => message.type === "browser.error")).toEqual([]);
    expect(fixture.native.transportQueueBytes).toBe(0);
  });

  test("a suspended tab gets no producer and a closed channel ends the producers it started", async () => {
    const fixture = await setup();
    const start = {
      type: "media.start",
      stream: 9,
      surfaceId: fixture.surfaceId,
      maxLongSide: 1280,
      maxBitrateBps: 2_500_000,
      maxFps: 30,
    };
    await fixture.client(start);
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "target-suspended" },
    });
    expect(fixture.native.media.size).toBe(0);
    await fixture.present();
    await fixture.client(start);
    expect([...fixture.native.media.keys()]).toEqual([9]);
    const stopped = () =>
      fixture.native.calls
        .filter((entry) => entry.method === "stopMedia")
        .map((entry) => (entry.input as { stream: number }).stream);
    await fixture.relay({ ...fixture.currentEnvelope(), type: "browser.close", requestId: uuid() });
    expect(stopped()).toEqual([9]);
    expect(fixture.native.media.size).toBe(0);
  });

  test("plain clipboard and editing contexts are scoped to the drawn document and requesting channel", async () => {
    const fixture = await setup();
    await fixture.present();
    const contextId = uuid();
    await fixture.native.emit({
      ...fixture.reference(),
      type: "editing",
      channelId: fixture.currentEnvelope().channelId,
      context: { contextId, field: null, caret: null },
    });
    await fixture.client({
      type: "input.text",
      surfaceId: fixture.surfaceId,
      edit: { contextId, text: "plain", before: "", after: "" },
    });
    const operationId = uuid();
    await fixture.client({
      type: "clipboard.paste-data",
      surfaceId: fixture.surfaceId,
      operationId,
      items: [{ type: "text/plain", size: 5 }],
      contextId,
    });
    await fixture.client({
      type: "clipboard.part",
      part: { operationId, index: 0, data: "cGxhaW4=" },
    });
    expect(fixture.server().at(-1)?.type).not.toBe("browser.error");
    await fixture.client({
      type: "clipboard.paste-data",
      surfaceId: fixture.surfaceId,
      operationId: uuid(),
      items: [{ type: "text/html", size: 5 }],
      contextId,
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "unsupported-operation" },
    });
    const metadata = fixture.native.tabs.get(fixture.surfaceId)!.metadata;
    const next = {
      ...metadata,
      documentId: "new-committed-document",
      revision: metadata.revision + 1,
    };
    fixture.native.tabs.get(fixture.surfaceId)!.metadata = next;
    await fixture.native.emit({ ...fixture.reference(), type: "documentChanged", metadata: next });
    await fixture.client({
      type: "input.text",
      surfaceId: fixture.surfaceId,
      edit: { contextId, text: "stale", before: "", after: "" },
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "stale-document" },
    });
    await fixture.client({
      type: "clipboard.part",
      part: { operationId, index: 0, data: "cGxhaW4=" },
    });
    expect(fixture.server().at(-1)).toMatchObject({
      type: "browser.error",
      error: { reason: "stale-document" },
    });
  });

  test("refused or abandoned clipboard pastes do not leak #clipboard past the 32-operation cap", async () => {
    const fixture = await setup();
    await fixture.present();
    const contextId = uuid();
    await fixture.native.emit({
      ...fixture.reference(),
      type: "editing",
      channelId: fixture.currentEnvelope().channelId,
      context: { contextId, field: null, caret: null },
    });
    const originalApply = fixture.native.applyViewerInput.bind(fixture.native);
    let failPaste = true;
    fixture.native.applyViewerInput = async (input) => {
      if (failPaste && input.message.type === "clipboard.paste-data")
        throw new PhoneBrowserError("stale-document", "The field changed.");
      return originalApply(input);
    };
    for (let i = 0; i < 33; i++) {
      const pasteOp = uuid();
      await fixture.client({
        type: "clipboard.paste-data",
        surfaceId: fixture.surfaceId,
        operationId: pasteOp,
        items: [{ type: "text/plain", size: 5 }],
        contextId,
      });
      expect(fixture.server().at(-1)).toMatchObject({
        type: "clipboard.result",
        operationId: pasteOp,
        outcome: "refused",
      });
    }
    // After 33 native refusals, a valid 34th paste must still be admitted (not "too-large").
    failPaste = false;
    const beforeValid = fixture.server().length;
    const operationId = uuid();
    await fixture.client({
      type: "clipboard.paste-data",
      surfaceId: fixture.surfaceId,
      operationId,
      items: [{ type: "text/plain", size: 5 }],
      contextId,
    });
    expect(fixture.server().slice(beforeValid)).toEqual([]);
    // Document change purges any pending clipboard pastes for that tab.
    for (let i = 0; i < 31; i++) {
      await fixture.client({
        type: "clipboard.paste-data",
        surfaceId: fixture.surfaceId,
        operationId: uuid(),
        items: [{ type: "text/plain", size: 5 }],
        contextId,
      });
    }
    const metadata = fixture.native.tabs.get(fixture.surfaceId)!.metadata;
    const next = {
      ...metadata,
      documentId: "purged-document",
      revision: metadata.revision + 1,
    };
    fixture.native.tabs.get(fixture.surfaceId)!.metadata = next;
    await fixture.native.emit({ ...fixture.reference(), type: "documentChanged", metadata: next });
    const nextContextId = uuid();
    await fixture.native.emit({
      ...fixture.reference(),
      type: "editing",
      channelId: fixture.currentEnvelope().channelId,
      context: { contextId: nextContextId, field: null, caret: null },
    });
    const beforeAfterDoc = fixture.server().length;
    await fixture.client({
      type: "clipboard.paste-data",
      surfaceId: fixture.surfaceId,
      operationId: uuid(),
      items: [{ type: "text/plain", size: 5 }],
      contextId: nextContextId,
    });
    expect(fixture.server().slice(beforeAfterDoc)).toEqual([]);
  });

  test("revocation fences before acknowledgement; old grants and old auxiliary streams cannot return", async () => {
    const fixture = await setup("android");
    await fixture.present();
    const { channelId: _channelId, ...envelope } = fixture.currentEnvelope();
    const epoch = fixture.native.epoch;
    await fixture.relay({ ...envelope, type: "capability.revoke", requestId: uuid() });
    expect(fixture.native.epoch).toBeGreaterThan(epoch);
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
    expect(fixture.native.output.at(-1)).toMatchObject({ type: "capability.revoked" });
    await fixture.relay({
      ...fixture.fence,
      type: "capability.grant",
      requestId: uuid(),
      lease: {
        ...envelope.capability,
        expiresAt: new Date(fixture.clock.now() + 60_000).toISOString(),
      },
    });
    expect(fixture.native.output.at(-1)).toMatchObject({
      type: "browser.command-error",
      error: { reason: "forbidden" },
    });
    const retired = { ...fixture.fence };
    await fixture.reconnect();
    const outputCount = fixture.native.output.length;
    await fixture.native.emit({
      type: "connection",
      state: "online",
      fence: retired,
      leaseDeadline: fixture.clock.now() + 60_000,
    });
    expect(fixture.native.output).toHaveLength(outputCount);
    const epochAfterReconnect = fixture.native.epoch;
    await fixture.native.emit({
      type: "connection",
      state: "offline",
      reason: "late-old-disconnect",
      fence: retired,
    });
    expect(fixture.native.epoch).toBe(epochAfterReconnect);
    await fixture.present();
    expect(fixture.presentation().live).toBe(true);
  });

  test("accepts exact about:blank for remote navigation", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.client({
      type: "navigation.go",
      surfaceId: fixture.surfaceId,
      url: "about:blank",
    });
    expect(fixture.native.calls).toContainEqual({
      method: "navigate",
      input: expect.objectContaining({
        kind: "go",
        url: "about:blank",
        channelId: fixture.channelId(),
      }),
    });
  });

  test("refuses omitted abilities and unsafe navigation with the existing typed Host error", async () => {
    const fixture = await setup();
    await fixture.present();
    for (const message of [
      { type: "input.command", surfaceId: fixture.surfaceId, command: "undo", contextId: uuid() },
      {
        type: "clipboard.cut",
        surfaceId: fixture.surfaceId,
        operationId: uuid(),
        contextId: uuid(),
      },
      { type: "state.import", operationId: uuid(), site: "https://example.com", cookies: [] },
      { type: "signin.probe", probeId: uuid(), site: "https://example.com" },
      { type: "navigation.go", surfaceId: fixture.surfaceId, url: "file:///private/file" },
      { type: "navigation.go", surfaceId: fixture.surfaceId, url: "about:blank#fragment" },
    ]) {
      await fixture.client(message);
      expect(fixture.server().at(-1)).toMatchObject({
        type: "browser.error",
        error: { reason: "unsupported-operation", retryable: false },
      });
    }
  });

  test("retains popup metadata without silently selecting it and reports Host navigation attribution unchanged", async () => {
    const fixture = await setup();
    await fixture.present();
    const metadata = fixture.native.tabs.get(fixture.surfaceId)!.metadata;
    fixture.native.tabs.set("popup-tab", {
      sessionId: fixture.sessionId,
      metadata: { ...metadata, generation: 500 },
      presentationGeneration: 0,
      mounted: false,
      state: "live",
      loads: 1,
      form: "",
      putAway: 0,
    });
    const consumerToken = uuid();
    await fixture.native.emit({
      ...fixture.reference(),
      tabId: "popup-tab",
      generation: 500,
      type: "popup",
      openerId: fixture.surfaceId,
      consumerToken,
      metadata: { ...metadata, generation: 500 },
    });
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.presentation("popup-tab").state).toBe("retained");
    expect(fixture.server()).toContainEqual({
      type: "browser.popup.opened",
      surfaceId: "popup-tab",
      consumerToken,
    });
    const navigationId = uuid();
    const updated = {
      ...metadata,
      documentId: "redirect-document",
      revision: metadata.revision + 1,
      url: "https://example.com/redirect",
    };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "navigationCommitted",
      navigationId,
      metadata: updated,
    });
    expect(fixture.server().at(-1)).toEqual({
      type: "navigation.committed",
      navigationId,
      surfaceId: fixture.surfaceId,
      documentId: updated.documentId,
      url: updated.url,
    });
  });

  test("a native mounting failure fences the live pool instead of leaking an untracked live view", async () => {
    const fixture = await setup();
    await fixture.open("next-tab");
    fixture.native.mountError = new PhoneBrowserError(
      "target-closed",
      "The native presentation host closed.",
    );
    await expect(fixture.present()).rejects.toMatchObject({ code: "target-closed" });
    expect([...fixture.native.tabs.values()].filter((tab) => tab.state === "live")).toEqual([]);
    expect(fixture.presentation().state).toBe("retained");
  });

  test("background mid-action fences synchronously, cancels pending work and never replays on reconnect", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.native.actionGate = () => {
      entered.resolve();
      return withTimeout(release.promise, 1000, {
        timeoutError: () => new Error("The backgrounded action was not released."),
      });
    };
    const pending = fixture.action({ type: "text.insert", text: "must not arrive" });
    await withTimeout(entered.promise, 1000, {
      timeoutError: () => new Error("The native action did not start before backgrounding."),
    });
    const oldEpoch = fixture.native.epoch;
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(true);
    const leaving = fixture.native.transition("background");
    expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(false);
    expect(fixture.native.epoch).toBeGreaterThan(oldEpoch);
    expect(fixture.native.pipes.size).toBe(0);
    await leaving;
    await pending;
    release.resolve();
    await fixture.native.transition("active");
    await fixture.reconnect();
    expect(fixture.presentation().state).toBe("live-visible");
    expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({ mounted: true, loads: 1 });
    expect(fixture.native.submitted).toEqual([]);
    expect(fixture.native.replay.entries).toHaveLength(2);
  });

  test("outcome-unknown is returned once and never retried, including a duplicate delivery", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.agentAttach();
    fixture.native.actionError = new PhoneBrowserError(
      "outcome-unknown",
      "Input may have been submitted.",
    );
    const requestId = uuid();
    const message = {
      type: "agent.action",
      attachmentId: fixture.attachmentId,
      actorToken: fixture.actorToken,
      requestId,
      request: {
        id: 1,
        sessionId: fixture.sessionId,
        surfaceId: fixture.surfaceId,
        documentId: fixture.presentation().documentId,
        action: { type: "text.insert", text: "once" },
      },
    };
    await fixture.client(message);
    await fixture.client(message);
    expect(fixture.server().filter((entry) => entry.type === "agent.error")).toEqual([
      expect.objectContaining({
        error: { code: "outcome-unknown", message: "Input may have been submitted." },
      }),
    ]);
    expect(fixture.native.calls.filter((entry) => entry.method === "performAction")).toHaveLength(
      1,
    );
  });

  test("returns honest erasure results and fences before removal, including Android pending-restart", async () => {
    const fixture = await setup("android");
    fixture.native.erasure = "pending-restart";
    const { channelId: _channelId, ...envelope } = fixture.currentEnvelope();
    await fixture.relay({
      ...envelope,
      type: "browser.profile.delete",
      requestId: uuid(),
      binding: fixture.binding,
      deletionId: uuid(),
    });
    expect(
      fixture.native.output.findLast((entry) => entry.type === "browser.profile.delete.result"),
    ).toMatchObject({ state: "pending-restart" });
    const result = await fixture.manager.eraseDeployment();
    expect(result).toEqual([
      expect.objectContaining({ phase: "deleted", erasure: "pending-restart" }),
    ]);
    expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
  });

  test("expires leases immediately and consumes shared replay/fence vectors without relaxing their rules", async () => {
    const fixture = await setup();
    await fixture.present();
    fixture.clock.advance(60_000);
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
    });
    expect(fixture.native.authorizations.size).toBe(0);
    for (const vector of fences.comparisons)
      expect(
        sameRunnerAuxiliaryFence(
          fences.fence as never,
          { ...fences.fence, ...vector.patch } as never,
        ),
      ).toBe(vector.accepted);
    let state: ReplayLedgerState = { ...fences.replay.initial, version: 1 };
    for (const vector of fences.replay.cases) {
      const transition = () =>
        transitionReplayLedger(
          state,
          vector.nonce,
          vector.expiresAt ?? fences.replay.expiresAt,
          vector.now,
          128,
        );
      if (vector.accepted) state = transition();
      else expect(transition).toThrow();
    }
  });
});

test("descriptors declare only the actually qualified platform abilities", () => {
  for (const platform of ["ios", "android"] as const) {
    const native = new FakePhoneBrowserNative(platform);
    const descriptor = phoneBrowserDescriptor(native.qualification)!;
    expect(RunnerBrowserModuleSchema.safeParse(descriptor).success).toBe(true);
    expect(descriptor).toMatchObject({
      wireVersion: 2,
      basicInput: 1,
      surfaceState: 1,
      tabPreview: 1,
      localProfileStorage: { engine: platform === "ios" ? "wkwebview" : "android-webview" },
    });
    for (const omitted of [
      "editing",
      "clipboard",
      "passkeys",
      "stateImport",
      "cardFill",
      "signIn",
      "hostOperations",
      "mobileViewport",
    ])
      expect(descriptor).not.toHaveProperty(omitted);
    expect(descriptor.agentActions).toBe(platform === "ios" ? 1 : undefined);
    expect(descriptor.cdpBoundary).toBe(platform === "android" ? 1 : undefined);
    expect(
      phoneBrowserDescriptor({ ...native.qualification, cdpBoundary: false }),
    ).not.toHaveProperty("cdpBoundary");
    expect(phoneBrowserDescriptor({ ...native.qualification, browser: false })).toBeUndefined();
    const viewingOnly = phoneBrowserDescriptor({
      ...native.qualification,
      agentActions: false,
      fileStaging: true,
    });
    expect(viewingOnly).toMatchObject({ sharedControl: 1, basicInput: 1, fileStaging: true });
    expect(viewingOnly).not.toHaveProperty("agentActions");
    const runner = phoneBrowserRunnerDescriptor(native.qualification, {
      runnerId: fences.fence.runnerId as never,
      bootId: fences.fence.bootId as never,
      name: "Phone",
      runtimeVersion: "1.0.0",
    });
    expect(RunnerDescriptorSchema.safeParse(runner).success).toBe(true);
    expect(runner?.device).toEqual({ form: "phone", platform });
    expect(runner?.modules.integrations).toEqual(
      platform === "ios" ? { platform: "ios", protocolVersion: 2 } : undefined,
    );
  }
});

test("Android routes stable surface targets through the real CDP allowlist, with debugging only while attached", async () => {
  const fixture = await setup("android");
  await fixture.client({
    type: "agent.attach",
    sessionId: fixture.sessionId,
    attachmentId: fixture.attachmentId,
    actorToken: fixture.actorToken,
    backend: "cdp",
  });
  const command = async (
    method: string,
    parameters?: Record<string, unknown>,
    sessionId?: string,
  ) => {
    const requestId = uuid();
    await fixture.client({
      type: "cdp.command",
      actorToken: fixture.actorToken,
      attachmentId: fixture.attachmentId,
      requestId,
      command: {
        method,
        ...(parameters ? { parameters } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    });
    return fixture
      .server()
      .findLast(
        (entry) =>
          (entry.type === "cdp.result" || entry.type === "cdp.error") &&
          entry.requestId === requestId,
      );
  };
  expect(fixture.native.authorizations.size).toBe(0);
  expect(await command("Target.getTargets")).toMatchObject({
    type: "cdp.result",
    result: { targetInfos: [expect.objectContaining({ targetId: fixture.surfaceId })] },
  });
  const attached = await command("Target.attachToTarget", {
    targetId: fixture.surfaceId,
    flatten: true,
  });
  expect(attached?.type).toBe("cdp.result");
  const cdpSessionId =
    attached?.type === "cdp.result" ? (attached.result.sessionId as string) : "missing";
  expect(fixture.native.pipes.size).toBe(1);
  expect(fixture.presentation().state).toBe("live-covered");
  const before = fixture.native.calls.filter((entry) => entry.method === "sendCdp").length;
  expect(
    await command("Browser.setPermission", { permission: { name: "clipboard-read" } }),
  ).toMatchObject({ type: "cdp.error" });
  expect(
    await command("Page.navigate", { url: "file:///private/passwords" }, cdpSessionId),
  ).toMatchObject({ type: "cdp.error" });
  expect(fixture.native.calls.filter((entry) => entry.method === "sendCdp")).toHaveLength(before);
  expect(await command("Page.startScreencast", {}, cdpSessionId)).toMatchObject({
    type: "cdp.error",
    error: { reason: "unsupported-operation" },
  });
  expect(fixture.native.calls.filter((entry) => entry.method === "sendCdp")).toHaveLength(before);
  expect(await command("Page.captureScreenshot", { format: "png" }, cdpSessionId)).toMatchObject({
    type: "cdp.result",
    result: { data: "AQ==" },
  });
  fixture.native.tabs.get(fixture.surfaceId)!.form = "Android form";
  await fixture.open("second");
  expect(
    await command("Target.attachToTarget", { targetId: "second", flatten: true }),
  ).toMatchObject({ type: "cdp.result" });
  expect(fixture.presentation().state).toBe("retained");
  expect(
    await command("Target.attachToTarget", { targetId: fixture.surfaceId, flatten: true }),
  ).toMatchObject({ type: "cdp.result" });
  expect(fixture.presentation("second").state).toBe("retained");
  expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
    form: "Android form",
    loads: 1,
  });
  await fixture.relay({ ...fixture.currentEnvelope(), type: "browser.close", requestId: uuid() });
  expect(fixture.native.authorizations.size).toBe(0);
  expect(fixture.native.pipes.size).toBe(0);
});

test("Android interruption revokes existing CDP capture pipes without parking the person's view", async () => {
  const fixture = await setup("android");
  await fixture.present();
  await fixture.client({
    type: "agent.attach",
    sessionId: fixture.sessionId,
    attachmentId: fixture.attachmentId,
    actorToken: fixture.actorToken,
    backend: "cdp",
  });
  const command = (method: string, parameters: Record<string, unknown>, sessionId?: string) =>
    fixture.client({
      type: "cdp.command",
      actorToken: fixture.actorToken,
      attachmentId: fixture.attachmentId,
      requestId: uuid(),
      command: { method, parameters, ...(sessionId ? { sessionId } : {}) },
    });
  await command("Target.attachToTarget", { targetId: fixture.surfaceId, flatten: true });
  const attached = fixture.server().findLast((message) => message.type === "cdp.result");
  const sessionId = attached?.result.sessionId as string;
  expect(sessionId).toEqual(expect.any(String));
  await command("Page.captureScreenshot", { format: "png" }, sessionId);
  const captures = () => fixture.native.calls.filter(({ method }) => method === "captureOnce");
  expect(captures()).toHaveLength(1);

  await fixture.native.transition("interrupted");
  expect(fixture.native.pipes.size).toBe(0);
  expect(fixture.native.authorizations.size).toBe(0);
  await command("Page.captureScreenshot", { format: "png" }, sessionId);
  expect(captures()).toHaveLength(1);
  expect(fixture.presentation().mount).toBe(true);
});

test.each(["ios", "android"] as const)(
  "%s opens a profile tab with fresh operation authority then an agent tab after initial expiry",
  async (platform) => {
    const fixture = await setup(platform);
    fixture.clock.advance(21_000);
    await fixture.open("later-host-tab");
    expect(fixture.presentation("later-host-tab")).toBeDefined();
    if (platform === "ios") {
      await fixture.agentAttach();
      await fixture.sessionAction({ type: "surface.open", url: "https://agent.example/" });
      expect(fixture.server().at(-1)).toMatchObject({
        type: "agent.result",
        result: { type: "surface.open" },
      });
    } else {
      await fixture.client({
        type: "agent.attach",
        sessionId: fixture.sessionId,
        attachmentId: fixture.attachmentId,
        actorToken: fixture.actorToken,
        backend: "cdp",
      });
      await fixture.client({
        type: "cdp.command",
        requestId: uuid(),
        actorToken: fixture.actorToken,
        attachmentId: fixture.attachmentId,
        command: { method: "Target.createTarget", parameters: { url: "https://agent.example/" } },
      });
      expect(fixture.server().at(-1)).toMatchObject({
        type: "cdp.result",
        result: { targetId: expect.any(String) },
      });
    }
  },
);

test("overlapping same-Run CDP attachments own separate routers and survive each other's detach", async () => {
  const fixture = await setup("android");
  const attach = (attachmentId: string) =>
    fixture.client({
      type: "agent.attach",
      sessionId: fixture.sessionId,
      attachmentId,
      actorToken: fixture.actorToken,
      backend: "cdp",
    });
  const attachToTarget = async (attachmentId: string) => {
    const requestId = uuid();
    await fixture.client({
      type: "cdp.command",
      actorToken: fixture.actorToken,
      attachmentId,
      requestId,
      command: {
        method: "Target.attachToTarget",
        parameters: { targetId: fixture.surfaceId, flatten: true },
      },
    });
    return fixture
      .server()
      .findLast(
        (entry) =>
          (entry.type === "cdp.result" || entry.type === "cdp.error") &&
          entry.requestId === requestId,
      )?.type;
  };
  const first = uuid();
  await attach(first);
  expect(await attachToTarget(first)).toBe("cdp.result");
  const second = uuid();
  await attach(second);
  await fixture.present();
  expect(await attachToTarget(second)).toBe("cdp.result");
  await fixture.client({
    type: "agent.detach",
    sessionId: fixture.sessionId,
    attachmentId: first,
  });
  expect(fixture.native.pipes.size).toBe(1);
  expect(await attachToTarget(second)).toBe("cdp.result");
  await fixture.client({
    type: "agent.detach",
    sessionId: fixture.sessionId,
    attachmentId: second,
  });
  expect(fixture.native.pipes.size).toBe(0);
  const third = uuid();
  await attach(third);
  expect(await attachToTarget(third)).toBe("cdp.result");
});

test("native action captures deliver directly without returning pixels through the port", async () => {
  const fixture = await setup();
  await fixture.present();
  await fixture.agentAttach();
  await fixture.action({ type: "page.capture", format: "png" });
  expect(fixture.server().at(-1)).toMatchObject({
    type: "agent.result",
    result: { type: "page.capture", data: "AQ==" },
  });
  expect(fixture.server().filter((entry) => entry.type === "agent.result")).toHaveLength(1);
});

test("closing the last Host tab emits terminal status and releases its native session", async () => {
  const fixture = await setup();
  const closed = vi.fn(() => fixture.manager.getTabPresentation(fixture.surfaceId));
  const unsubscribe = fixture.manager.subscribeTab(fixture.surfaceId, closed);
  await fixture.client({
    type: "cdp.command",
    requestId: uuid(),
    command: {
      method: "Opensteer.closeTab",
      parameters: {
        surfaceId: fixture.surfaceId,
        inventoryRevision: fixture.revision(),
      },
    },
  });
  expect(fixture.server().filter((entry) => entry.type === "browser.status")).toEqual([
    { type: "browser.status", state: "closing" },
    { type: "browser.status", state: "closed" },
  ]);
  expect(fixture.native.tabs.size).toBe(0);
  expect(fixture.manager.getTabPresentation(fixture.surfaceId)).toBeNull();
  expect(closed).toHaveReturnedWith(null);
  unsubscribe();
});

test("a CDP session never receives another Host session's targets or native metadata events", async () => {
  const fixture = await setup("android");
  const own = fixture.currentEnvelope();
  await fixture.client({
    type: "cdp.command",
    actorToken: fixture.actorToken,
    requestId: uuid(),
    command: { method: "Target.getTargets" },
  });
  await fixture.attach({ sessionId: `bsn_${uuid()}`, initialSurfaceId: "foreign-surface" });
  expect(
    fixture.native.output.filter(
      (entry) =>
        entry.type === "browser.server-message" &&
        entry.channelId === own.channelId &&
        entry.message.type === "cdp.event" &&
        JSON.stringify(entry.message.event).includes("foreign-surface"),
    ),
  ).toEqual([]);
  const requestId = uuid();
  await fixture.relay({
    ...own,
    type: "browser.client-message",
    message: {
      type: "cdp.command",
      actorToken: fixture.actorToken,
      requestId,
      command: {
        method: "Target.attachToTarget",
        parameters: { targetId: "foreign-surface", flatten: true },
      },
    },
  });
  expect(
    fixture
      .server()
      .findLast((entry) => entry.type === "cdp.error" && entry.requestId === requestId),
  ).toMatchObject({ type: "cdp.error" });
  expect(fixture.native.pipes.size).toBe(0);
});

test("Android CDP lists sleeping surfaces and resumes only this attachment's session", async () => {
  const f = await setup("android");
  await f.open("sleeping-agent-tab");
  await f.client({
    type: "agent.attach",
    sessionId: f.sessionId,
    attachmentId: f.attachmentId,
    actorToken: f.actorToken,
    backend: "cdp",
  });
  const command = async (method: string, parameters: Record<string, unknown> = {}) => {
    const requestId = uuid();
    await f.client({
      type: "cdp.command",
      actorToken: f.actorToken,
      attachmentId: f.attachmentId,
      requestId,
      command: { method, parameters },
    });
    return f
      .server()
      .findLast(
        (message) =>
          (message.type === "cdp.result" || message.type === "cdp.error") &&
          message.requestId === requestId,
      );
  };
  expect(await command("Opensteer.listTabs")).toMatchObject({
    type: "cdp.result",
    result: {
      tabs: expect.arrayContaining([
        expect.objectContaining({
          surfaceId: "sleeping-agent-tab",
          state: "suspended",
          targetId: null,
        }),
      ]),
      nextCursor: null,
    },
  });
  expect(await command("Opensteer.resumeTab", { surfaceId: "sleeping-agent-tab" })).toMatchObject({
    type: "cdp.result",
    result: {
      surfaceId: "sleeping-agent-tab",
      targetId: "sleeping-agent-tab",
      documentId: expect.any(String),
      reloaded: false,
    },
  });
  expect(await command("Opensteer.resumeTab", { surfaceId: "another-session-tab" })).toMatchObject({
    type: "cdp.error",
  });
});

test("P5 (S3): phone browser refuses text-naming input.text edits with non-empty before or after", async () => {
  const fixture = await setup();
  await fixture.present();
  const contextId = uuid();
  await fixture.native.emit({
    ...fixture.reference(),
    type: "editing",
    channelId: fixture.currentEnvelope().channelId,
    context: {
      contextId,
      field: { kind: "text", multiline: false, sensitive: false },
      caret: null,
    },
  });
  let applied = 0;
  const originalApply = fixture.native.applyViewerInput.bind(fixture.native);
  fixture.native.applyViewerInput = async (input) => {
    applied += 1;
    return originalApply(input);
  };
  await fixture.client({
    type: "input.text",
    surfaceId: fixture.surfaceId,
    edit: { contextId, before: "teh", after: "", text: "the" },
  });
  expect(fixture.server().at(-1)).toMatchObject({
    type: "browser.error",
    error: { reason: "unsupported-operation" },
  });
  expect(applied).toBe(0);
});

describe.each(["ios", "android"] as const)("device-owned %s tabs", (platform) => {
  test("opens on a cold offline start and keeps a failure delivered before allocation resolves", async () => {
    const clock = new FakeClock();
    const native = new FakePhoneBrowserNative(platform, clock.now);
    const deploymentId = "dep_" + uuid();
    const manager = new PhoneBrowserManager({
      native,
      clock,
      uuid,
      deploymentId,
      runnerId: fences.fence.runnerId,
    });
    try {
      await manager.initialize();
      const url = "https://krillion.com/";
      const allocate = native.createLocalTab.bind(native);
      vi.spyOn(native, "createLocalTab").mockImplementationOnce(async (input) => {
        const initial = await allocate(input);
        const metadata = {
          ...initial,
          revision: initial.revision + 1,
          navigationError: classifyNavigationError({
            platform,
            code: platform === "ios" ? -1003 : -2,
            failedUrl: url,
          }),
        };
        await native.emit({
          type: "navigationFailed",
          epoch: native.epoch,
          sessionId: input.sessionId,
          tabId: input.tabId,
          generation: metadata.generation,
          navigationId: uuid(),
          metadata,
        });
        return initial;
      });
      const page = await manager.openLocalTab({ identity: { kind: "guest" }, url });
      expect(page).toMatchObject({
        url,
        navigationFailed: true,
        security: "error",
        navigationError: { kind: "dns" },
        pendingUrl: null,
        progress: null,
        loading: false,
      });
      await manager.presentTab(manager.localPresentation(deploymentId, page.surfaceId)!, "host");
      expect(manager.getTabPresentation(page.surfaceId)?.mount).toBe(true);
      expect(native.output).toEqual([]);
    } finally {
      await manager.dispose();
    }
  });

  test("lends its profile's page to another device after reading the profile back from storage", async () => {
    const f = await setup(platform);
    // Native lists the same fields in an order of its own, and is read again on every connection.
    f.native.listProfiles = async () => [
      {
        phase: "ready",
        binding: Object.fromEntries(Object.entries(f.binding).reverse()) as typeof f.binding,
      },
    ];
    await f.disconnect();
    await f.connect();
    const { surfaceId } = await f.manager.openLocalTab({
      identity: { kind: "profile", profileId: f.binding.profileId },
    });
    const sessionId = "bsn_" + uuid();
    await f.attach({ sessionId, initialSurfaceId: surfaceId });
    expect(f.manager.localPresentation(f.deploymentId, surfaceId)).toMatchObject({ sessionId });
    expect(f.native.tabs.get(surfaceId)).toMatchObject({ loads: 1 });
  });

  test("keeps a mounted device profile in place on its first verified Host attachment", async () => {
    const f = await setup(platform);
    const { surfaceId } = await f.manager.openLocalTab({
      identity: { kind: "profile", profileId: f.binding.profileId },
    });
    const local = f.manager.localPresentation(f.deploymentId, surfaceId)!;
    await f.manager.presentTab(local, "phone");
    const view = f.native.tabs.get(surfaceId)!;
    view.form = "draft";
    const sessionId = "bsn_" + uuid();
    await f.attach({ sessionId, initialSurfaceId: surfaceId });
    expect(f.manager.localPresentation(f.deploymentId, surfaceId)).toMatchObject({ sessionId });
    expect(view).toMatchObject({ mounted: true, form: "draft", loads: 1 });
    expect(f.manager.listLocalTabs()).toMatchObject([{ surfaceId, mount: true }]);
    expect(f.native.calls.filter((c) => c.method === "createTab").at(-1)?.input).toMatchObject({
      allocationPermit: expect.any(String),
      restoreFrom: { sessionId: local.sessionId },
    });
    await f.disconnect();
    expect(f.manager.getTabPresentation(surfaceId)?.mount).toBe(true);
  });

  test.each([true, false])(
    "an owner viewer borrows the exact phone Guest without reloading (mounted %s)",
    async (mounted) => {
      const f = await setup(platform);
      const identity = { kind: "guest", ownerId: "host-person" } as const;
      const url = "https://guest.test/form";
      const { surfaceId } = await f.manager.openLocalTab({ identity, url });
      const local = f.manager.localPresentation(f.deploymentId, surfaceId)!;
      const context = f.manager.describeLocalTabs()[0]!.guestContextId;
      if (mounted) await f.manager.presentTab(local, "phone");
      const view = f.native.tabs.get(surfaceId)!;
      view.form = "unfinished";
      const generation = view.metadata.generation;
      const sessionId = "bsn_" + uuid();
      const claims = {
        identity: { kind: "fresh" },
        sessionId,
        actor: "person",
        creationOrigin: "person",
        initialSurfaceId: surfaceId,
        initialNavigation: { operationKey: sessionId, url },
      };
      await f.attach(claims);
      expect(f.manager.localPresentation(f.deploymentId, surfaceId)).toMatchObject({ sessionId });
      expect(f.manager.hasLiveSession(sessionId)).toBe(true);
      const create = f.native.calls.findLast(({ method }) => method === "createTab")!.input;
      expect(create).toMatchObject({
        sessionId,
        tabId: surfaceId,
        storeHandle: null,
        adoptLive: true,
        restoreFrom: { sessionId: local.sessionId, generation },
      });
      expect(create).not.toHaveProperty("url");
      expect(f.native.tabs.get(surfaceId)).toBe(view);
      expect(view).toMatchObject({ mounted, loads: 1, form: "unfinished" });
      expect(f.manager.describeLocalTabs()).toMatchObject([
        { tabId: surfaceId, guestContextId: context },
      ]);
      if (!mounted) {
        await f.client({
          type: "cdp.command",
          requestId: uuid(),
          command: { method: "Opensteer.resumeTab", parameters: { surfaceId } },
        });
        expect(f.manager.getTabPresentation(surfaceId)?.state).toBe("live-covered");
      }
      await f.client({ type: "stream.subscribe", surfaceId });
      await f.client({
        type: "media.start",
        surfaceId,
        stream: 7,
        maxLongSide: 720,
        maxFps: 30,
        maxBitrateBps: 2_500_000,
      });
      expect(f.native.media.get(7)).toMatchObject({
        sessionId,
        tabId: surfaceId,
        channelId: f.channelId(),
      });
      const second = await f.manager.openLocalTab({ identity });
      expect(f.manager.localPresentation(f.deploymentId, second.surfaceId)?.sessionId).toBe(
        local.sessionId,
      );
      expect(f.manager.describeLocalTabs().map((tab) => tab.guestContextId)).toEqual([
        context,
        context,
      ]);
      await f.client({
        type: "agent.attach",
        sessionId,
        attachmentId: uuid(),
        actorToken: uuid(),
        backend: platform === "ios" ? "actions" : "cdp",
      });
      expect(f.lastServer()).toMatchObject({
        type: "browser.error",
        error: { reason: "forbidden" },
      });
      expect(f.native.actionAttachments.size).toBe(0);
      await f.attach({ ...claims, reattach: true, actor: "agent" });
      expect(f.native.output.at(-1)).toMatchObject({
        type: "browser.command-error",
        error: { reason: "forbidden" },
      });
      await f.reconnect({ ...claims, reattach: true });
      expect(f.manager.hasLiveSession(sessionId)).toBe(true);
      expect(f.native.tabs.get(surfaceId)).toBe(view);
      expect(view).toMatchObject({ loads: 1, form: "unfinished" });
    },
  );

  test("rejects agent, wrong-owner and unscoped tickets before borrowing a phone Guest", async () => {
    const f = await setup(platform);
    const { surfaceId } = await f.manager.openLocalTab({
      identity: { kind: "guest", ownerId: "host-person" },
    });
    const view = f.native.tabs.get(surfaceId)!;
    const previous = view.sessionId;
    const create = vi.spyOn(f.native, "createTab");
    for (const patch of [
      { creationOrigin: "agent" },
      { actor: "agent" },
      { actor: undefined },
      { subject: "other-person" },
      { access: "read" },
      { tabRestoreVersion: undefined },
    ]) {
      await f.attach({
        identity: { kind: "fresh" },
        sessionId: "bsn_" + uuid(),
        actor: "person",
        initialSurfaceId: surfaceId,
        ...patch,
      });
      expect(f.native.output.at(-1)).toMatchObject({
        type: "browser.command-error",
        error: { reason: "forbidden" },
      });
    }
    expect(create).not.toHaveBeenCalled();
    // A different initial surface starts in its own store and cannot adopt
    // the person's tab through a later Host open command.
    const sessionId = "bsn_" + uuid();
    await f.attach({
      sessionId,
      initialSurfaceId: "different-guest",
      identity: { kind: "fresh" },
      actor: "agent",
      creationOrigin: "agent",
    });
    expect(f.manager.hasLiveSession(sessionId)).toBe(true);
    await f.client({
      type: "cdp.command",
      requestId: uuid(),
      command: {
        method: "Opensteer.openTab",
        parameters: { surfaceId, idempotencyKey: uuid(), url: "https://example.test/" },
      },
    });
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).not.toHaveProperty("restoreFrom");
    expect(f.native.tabs.get(surfaceId)).toBe(view);
    expect(view.sessionId).toBe(previous);
  });

  test("opens and closes a tab while the connection changes or a system sheet is over the app", async () => {
    const f = await setup(platform);
    const create = vi.spyOn(f.native, "createLocalTab");
    f.native.fence("stream-replaced");
    const url = "https://page.example/";
    const { surfaceId } = await f.manager.openLocalTab({ identity: { kind: "guest" }, url });
    expect(create).toHaveBeenCalledTimes(2);
    expect(f.native.requests.filter((request) => request === url)).toHaveLength(1);
    f.native.fence("stream-replaced");
    await f.manager.closeLocalTab(surfaceId);
    expect(f.native.tabs.has(surfaceId)).toBe(false);
    await f.native.transition("interrupted");
    const over = await f.manager.openLocalTab({ identity: { kind: "guest" }, url });
    expect(f.native.tabs.has(over.surfaceId)).toBe(true);
  });

  test("an immediate new Guest after closing the last tab gets a fresh session", async () => {
    const f = await setup(platform);
    const identity = { kind: "guest" } as const;
    const first = await f.manager.openLocalTab({ identity });
    const admission = f.manager.localPresentation(f.deploymentId, first.surfaceId)!;
    const closing = f.manager.closeLocalTab(first.surfaceId);
    const next = await f.manager.openLocalTab({ identity });
    expect(f.manager.localPresentation(f.deploymentId, next.surfaceId)?.sessionId).not.toBe(
      admission.sessionId,
    );
    await closing;
  });

  test("progress stays local, commit syncs once and a later crash keeps the retry destination", async () => {
    const f = await setup(platform);
    const url = "https://page.example/";
    const page = await f.manager.openLocalTab({ identity: { kind: "guest" }, url });
    const tabId = page.surfaceId;
    const admission = f.manager.localPresentation(f.deploymentId, tabId)!;
    const native = f.native.tabs.get(tabId)!;
    const ref = {
      epoch: f.native.epoch,
      sessionId: admission.sessionId,
      tabId,
      generation: page.nativeGeneration,
    };
    const sync = vi.fn();
    f.manager.onLocalSyncNeeded(sync);
    for (const progress of [0.1, 0.5, 0.97]) {
      native.metadata = { ...native.metadata, revision: native.metadata.revision + 1, progress };
      await f.native.emit({ ...ref, type: "tabChanged", metadata: native.metadata });
      expect(f.manager.getTabPresentation(tabId)).toMatchObject({ pendingUrl: url, progress });
    }
    expect(sync).not.toHaveBeenCalled();
    native.metadata = {
      ...native.metadata,
      revision: native.metadata.revision + 1,
      documentId: uuid(),
      loading: false,
      pendingUrl: null,
      progress: null,
    };
    await f.native.emit({
      ...ref,
      type: "navigationCommitted",
      navigationId: uuid(),
      metadata: native.metadata,
    });
    expect(sync).toHaveBeenCalledOnce();
    expect(f.manager.describeLocalTabs()[0]).toMatchObject({
      url,
      progress: null,
      pendingUrl: null,
    });
    const pendingUrl = "https://new.example/";
    native.metadata = {
      ...native.metadata,
      revision: native.metadata.revision + 1,
      loading: true,
      pendingUrl,
      progress: 0.1,
    };
    await f.native.emit({ ...ref, type: "tabChanged", metadata: native.metadata });
    native.metadata = {
      ...native.metadata,
      revision: native.metadata.revision + 1,
      loading: false,
      pendingUrl: null,
      navigationFailed: true,
      navigationError: { kind: "crashed", code: "GONE", failedUrl: pendingUrl },
    };
    await f.native.emit({ ...ref, type: "tabChanged", metadata: native.metadata });
    expect(f.manager.getTabPresentation(tabId)).toMatchObject({
      url: pendingUrl,
      progress: null,
      pendingUrl: null,
      residency: "crashed",
      navigationFailed: true,
      navigationError: { kind: "crashed", failedUrl: pendingUrl },
    });
  });

  test("opens without Host traffic, shares only the named human Guest context and wipes on last close", async () => {
    const f = await setup(platform, { identity: { kind: "fresh" }, creationOrigin: "agent" });
    await f.disconnect();
    const before = f.native.output.length;
    const notify = vi.fn();
    const unsubscribe = f.manager.onLocalSyncNeeded(notify);
    const identity = { kind: "guest", guestContextId: "personal" } as const;
    const [one, two, other] = await Promise.all(
      [identity, identity, { ...identity, guestContextId: "other" }].map((identity) =>
        f.manager.openLocalTab({ identity, url: "https://example.org/" }),
      ),
    );
    const first = one!.surfaceId;
    expect(first).toMatch(/^bsf_/);
    expect(f.manager.listLocalTabs()).toHaveLength(3);
    expect(notify).toHaveBeenCalledTimes(1);
    const admission = f.manager.localPresentation(f.deploymentId, first)!;
    expect(admission.sessionId).not.toBe(f.sessionId);
    expect(f.manager.localPresentation(f.deploymentId, two!.surfaceId)?.sessionId).toBe(
      admission.sessionId,
    );
    expect(f.manager.localPresentation(f.deploymentId, other!.surfaceId)?.sessionId).not.toBe(
      admission.sessionId,
    );
    expect(
      f.manager
        .describeLocalTabs()
        .map((tab) => LocalTabDescriptorSchema.parse(tab).guestContextId),
    ).toEqual(["personal", "personal", "other"]);
    await f.manager.presentTab(admission, "phone");
    const view = f.native.tabs.get(first)!;
    view.form = "draft";
    await f.native.transition("background");
    expect(f.native.tabs.has(f.surfaceId)).toBe(false);
    expect(view.mounted).toBe(true);
    await f.native.transition("active");
    expect(f.manager.localPresentation(f.deploymentId, first)).toEqual(admission);
    expect(view).toMatchObject({ form: "draft", mounted: true, loads: 1 });
    const closing = f.manager.closeLocalTab(first);
    expect(f.manager.getTabPresentation(first)).toBeNull();
    // Whoever sends this phone's tabs takes a close once, and keeps it from then on.
    expect(f.manager.takeLocalClosures()).toEqual([first]);
    expect(f.manager.takeLocalClosures()).toEqual([]);
    await closing;
    const finished = () =>
      f.native.calls.filter(
        (call) =>
          call.method === "finishSessionFiles" &&
          (call.input as { sessionId: string }).sessionId === admission.sessionId,
      );
    expect(finished()).toHaveLength(0);
    await f.manager.applyHostClosedTabs([BrowserSurfaceIdSchema.parse(two!.surfaceId)]);
    expect(finished()).toHaveLength(1);
    expect(f.manager.takeLocalClosures()).toEqual([]);
    await f.manager.closeLocalTab(other!.surfaceId);
    expect(f.manager.describeLocalTabs()).toEqual([]);
    expect(f.manager.takeLocalClosures()).toEqual([other!.surfaceId]);
    unsubscribe();
    const next = await f.manager.openLocalTab({ identity });
    expect(f.manager.localPresentation(f.deploymentId, next.surfaceId)?.sessionId).not.toBe(
      admission.sessionId,
    );
    expect(f.native.output).toHaveLength(before);
    expect(
      f.native.calls
        .filter((call) => call.method === "createLocalTab")
        .every((call) => !Object.hasOwn(call.input as object, "allocationPermit")),
    ).toBe(true);
  });

  test.each([
    ["dns", -1003, -2],
    ["tls", -1200, -11],
    ["offline", -1009, -7],
  ] as const)(
    "%s on first load keeps a mountable tab, synchronizes failure and retries the failed URL",
    async (kind, ios, android) => {
      const f = await setup(platform);
      await f.disconnect();
      const url = "https://krillion.com/";
      const page = await f.manager.openLocalTab({
        identity: { kind: "profile", profileId: f.binding.profileId },
        url,
      });
      expect(page).toMatchObject({
        documentId: "",
        loading: true,
        progress: 0,
        pendingUrl: url,
        isGuest: false,
        profileId: f.binding.profileId,
      });
      const tabId = page.surfaceId;
      const admission = f.manager.localPresentation(f.deploymentId, tabId)!;
      const native = f.native.tabs.get(tabId)!;
      const ref = {
        epoch: f.native.epoch,
        sessionId: admission.sessionId,
        tabId,
        generation: page.nativeGeneration,
      };
      const error = classifyNavigationError({
        platform,
        code: platform === "ios" ? ios : android,
        description: kind,
        failedUrl: url,
      });
      const listener = vi.fn();
      f.manager.onLocalSyncNeeded(listener);
      native.metadata = {
        ...native.metadata,
        url: "about:blank",
        revision: 2,
        navigationError: error,
      };
      await f.native.emit({
        ...ref,
        type: "navigationFailed",
        navigationId: uuid(),
        metadata: native.metadata,
      });
      expect(listener).toHaveBeenCalledOnce();
      await f.manager.presentTab(admission, "phone");
      expect(f.manager.getTabPresentation(tabId)).toMatchObject({
        url,
        security: "error",
        navigationFailed: true,
        navigationError: { kind, failedUrl: url },
        loading: false,
        progress: null,
        pendingUrl: null,
        mount: true,
      });
      expect(
        LocalTabDescriptorSchema.parse(f.manager.describeLocalTabs()[0]).navigationError,
      ).toEqual(error);
      await f.manager.reload(tabId);
      expect(f.native.requests).toEqual([url, url]);
      expect(f.native.tabs.get(tabId)).toBe(native);
    },
  );
  test("offline local opens cannot provision a profile from caller-supplied bindings", async () => {
    const f = await setup(platform);
    await f.disconnect();
    const binding = { ...f.binding, profileId: createId("browserProfile"), bindingId: uuid() };
    const create = vi.spyOn(f.native, "createLocalTab");
    await expect(
      f.manager.openLocalTab({
        identity: { kind: "profile", profileId: binding.profileId, binding },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(create).not.toHaveBeenCalled();
  });

  test("a host close during native allocation wins and a revoked binding cannot be reopened", async () => {
    const f = await setup(platform);
    const id = BrowserSurfaceIdSchema.parse("bsf_" + uuid());
    const identity = {
      kind: "profile",
      profileId: f.binding.profileId,
      binding: f.binding,
    } as const;
    const opening = f.manager.openLocalTab({ identity, tabId: id });
    await f.manager.applyHostClosedTabs([id]);
    await expect(opening).rejects.toMatchObject({ code: "target-closed" });
    expect(f.native.tabs.has(id)).toBe(false);
    const page = await f.manager.openLocalTab({ identity });
    const { channelId: _, ...envelope } = f.currentEnvelope();
    await f.relay({
      ...envelope,
      type: "browser.profile.delete",
      requestId: uuid(),
      binding: f.binding,
      deletionId: uuid(),
    });
    expect(f.manager.localPresentation(f.deploymentId, page.surfaceId)).toBeNull();
    await expect(f.manager.openLocalTab({ identity })).rejects.toMatchObject({ code: "forbidden" });
  });
  test("does not attribute failures, cancellations or old callbacks to a newer committed page", async () => {
    const f = await setup(platform);
    await f.present();
    const ref = f.reference();
    const original = f.native.tabs.get(f.surfaceId)!.metadata;
    const failed = {
      ...original,
      revision: 2,
      navigationError: classifyNavigationError({
        failedUrl: "https://bad.invalid/",
        code: -1003,
        platform: "ios",
      }),
    };
    const id = uuid();
    await f.native.emit({
      ...ref,
      type: "navigationCommitted",
      metadata: failed,
      navigationId: id,
    });
    expect(f.presentation().navigationFailed).toBe(true);
    expect(f.server().some((message) => message.type === "navigation.committed")).toBe(false);
    const newer = { ...original, documentId: uuid(), revision: 3, url: "https://good.example/" };
    await f.native.emit({
      ...ref,
      type: "navigationCommitted",
      metadata: newer,
      navigationId: uuid(),
    });
    await f.native.emit({ ...ref, type: "navigationFailed", metadata: failed, navigationId: id });
    await f.native.emit({
      ...ref,
      type: "navigationFailed",
      metadata: {
        ...failed,
        revision: 4,
        navigationError: { ...failed.navigationError, code: "-999" },
      },
      navigationId: uuid(),
    });
    expect(f.presentation()).toMatchObject({
      url: newer.url,
      documentId: newer.documentId,
      navigationFailed: false,
      navigationError: null,
      security: "https",
    });
    expect(f.server().filter((message) => message.type === "navigation.committed")).toHaveLength(1);
  });
  test("jumps to absolute history positions from both local and remote controls", async () => {
    const f = await setup(platform);
    await f.present();
    const history = {
      index: 29,
      entries: [28, 29, 30].map((index) => ({
        index,
        title: String(index),
        url: "https://example.org/" + index,
      })),
    };
    const metadata = {
      ...f.native.tabs.get(f.surfaceId)!.metadata,
      history,
      revision: 2,
      canGoBack: true,
      canGoForward: true,
    };
    await f.native.emit({ ...f.reference(), type: "tabChanged", metadata });
    expect(f.presentation().history).toEqual(history);
    await f.manager.goToHistory(f.surfaceId, 28);
    await f.client({ type: "navigation.goToHistory", surfaceId: f.surfaceId, index: 30 });
    expect(f.native.calls.filter((c) => c.method === "navigate").map((c) => c.input)).toMatchObject(
      [
        { kind: "goToHistory", historyIndex: 28 },
        { kind: "goToHistory", historyIndex: 30, channelId: f.channelId() },
      ],
    );
    await expect(f.manager.goToHistory(f.surfaceId, -1)).rejects.toMatchObject({
      code: "not-actionable",
    });
  });
  test("follows person popups immediately while a remote viewer holds the other live slot", async () => {
    const f = await setup(platform);
    await f.client({
      type: "cdp.command",
      requestId: uuid(),
      command: { method: "Opensteer.resumeTab", parameters: { surfaceId: f.surfaceId } },
    });
    expect(f.presentation().state).toBe("live-covered");
    const page = await f.manager.openLocalTab({ identity: { kind: "guest" } });
    const openerId = page.surfaceId;
    const admission = f.manager.localPresentation(f.deploymentId, openerId)!;
    await f.manager.presentTab(admission, "phone");
    const follow = vi.fn();
    f.manager.onLocalPopupOpened(follow);
    for (const generation of [500, 501, 502]) {
      const tabId = "bsf_" + uuid();
      const opener = f.native.tabs.get(openerId)!;
      const metadata = {
        ...opener.metadata,
        generation,
        residency: "retained" as const,
        pendingUrl: "https://popup.example/" + generation,
      };
      f.native.tabs.set(tabId, { ...opener, metadata, mounted: false, state: "retained" });
      const pending = f.native.emit({
        type: "popup",
        openerId,
        openerTabId: openerId,
        tabId,
        metadata,
        isPersonOwned: generation !== 502,
        epoch: f.native.epoch,
        generation,
        sessionId: admission.sessionId,
      });
      if (generation !== 502)
        expect(follow).toHaveBeenLastCalledWith({
          openerTabId: openerId,
          tabId,
          url: metadata.pendingUrl,
        });
      await pending;
      expect(f.manager.getTabPresentation(tabId)).toMatchObject({ mount: false, isGuest: true });
      expect(f.manager.describeLocalTabs().find((tab) => tab.tabId === tabId)?.openerTabId).toBe(
        openerId,
      );
    }
    expect(follow).toHaveBeenCalledTimes(2);
    expect(f.presentation().state).toBe("live-covered");
    expect(f.manager.getTabPresentation(openerId)?.mount).toBe(true);
  });

  test("preserves history when native omits unchanged history on tabChanged and clears on explicit null", async () => {
    const f = await setup(platform);
    await f.disconnect();
    const { surfaceId: tabId } = await f.manager.openLocalTab({
      identity: { kind: "guest" },
      url: "https://example.test/",
    });
    const native = f.native.tabs.get(tabId)!;
    const ref = {
      epoch: f.native.epoch,
      sessionId: native.sessionId,
      tabId,
      generation: native.metadata.generation,
    };
    const history = {
      index: 1,
      entries: [
        { index: 0, url: "https://start.test/", title: "Start" },
        { index: 1, url: "https://example.test/", title: "Example" },
      ],
    };
    native.metadata = {
      ...native.metadata,
      revision: native.metadata.revision + 1,
      loading: true,
      progress: 0.2,
      history,
    };
    await f.native.emit({
      ...ref,
      type: "navigationCommitted",
      navigationId: uuid(),
      metadata: native.metadata,
    });
    expect(f.manager.getTabPresentation(tabId)?.history).toEqual(history);

    // Native omits `history` on progress-only tabChanged ticks: manager preserves existing history
    // and never triggers local Host sync.
    const sync = vi.fn();
    const stopSync = f.manager.onLocalSyncNeeded(sync);
    const { history: _omitted, ...withoutHistory } = native.metadata;
    await f.native.emit({
      ...ref,
      type: "tabChanged",
      metadata: { ...withoutHistory, revision: native.metadata.revision + 1, progress: 0.65 },
    });
    expect(f.manager.getTabPresentation(tabId)?.history).toEqual(history);
    expect(f.manager.getTabPresentation(tabId)?.progress).toBe(0.65);
    expect(sync).not.toHaveBeenCalled();

    // Explicit `history: null` clears history cleanly.
    await f.native.emit({
      ...ref,
      type: "tabChanged",
      metadata: {
        ...native.metadata,
        revision: native.metadata.revision + 2,
        history: null,
      },
    });
    expect(f.manager.getTabPresentation(tabId)?.history).toBeNull();
    stopSync();
  });

  test("prunes #tabTurns on close/eviction and caps session.closed and #retiredConnections in long sessions", async () => {
    const f = await setup(platform);
    await f.disconnect();

    // 1. #tabTurns pruning on close and on memory-pressure eviction (discard).
    const profileIdentity = { kind: "profile" as const, profileId: f.binding.profileId };
    const anchor = await f.manager.openLocalTab({
      identity: profileIdentity,
      url: "https://anchor.test/",
    });
    const toClose = await f.manager.openLocalTab({
      identity: profileIdentity,
      url: "https://close-me.test/",
    });
    const closeAdmission = f.manager.localPresentation(f.deploymentId, toClose.surfaceId)!;
    await f.manager.presentTab(closeAdmission, "host-1");
    await f.manager.hideTab(toClose.surfaceId);
    expect(f.manager.getResourceStats().tabTurns).toBe(1);
    await f.manager.closeLocalTab(toClose.surfaceId);
    expect(f.manager.getResourceStats().tabTurns).toBe(0);

    const toEvict = await f.manager.openLocalTab({
      identity: profileIdentity,
      url: "https://evict-me.test/",
    });
    const evictAdmission = f.manager.localPresentation(f.deploymentId, toEvict.surfaceId)!;
    await f.manager.presentTab(evictAdmission, "host-1");
    await f.manager.hideTab(toEvict.surfaceId);
    expect(f.manager.getResourceStats().tabTurns).toBe(1);
    await f.native.emit({ type: "memoryPressure", epoch: f.native.epoch, level: "warning" });
    expect(f.manager.getTabPresentation(toEvict.surfaceId)?.state).toBe("discarded");
    expect(f.manager.getResourceStats().tabTurns).toBe(0);
    await f.manager.closeLocalTab(toEvict.surfaceId);

    // 2. session.closed stays FIFO-bounded while keeping anchor tab open in a multi-day profile session.
    const closedIds: ReturnType<typeof BrowserSurfaceIdSchema.parse>[] = [];
    for (let index = 0; index < maxClosedTabsPerSession + 8; index += 1) {
      const opened = await f.manager.openLocalTab({
        identity: profileIdentity,
        url: `https://page-${index}.test/`,
      });
      const id = BrowserSurfaceIdSchema.parse(opened.surfaceId);
      closedIds.push(id);
      await f.manager.closeLocalTab(id);
    }
    expect(f.manager.getTabPresentation(anchor.surfaceId)).not.toBeNull();
    expect(f.manager.getResourceStats().maxSessionClosed).toBe(maxClosedTabsPerSession);
    expect(f.manager.getResourceStats().tabTurns).toBe(0);

    // Most recently closed ID is still protected against reuse / duplicate events.
    const recentClosedId = closedIds.at(-1)!;
    await expect(
      f.manager.openLocalTab({
        tabId: recentClosedId,
        identity: profileIdentity,
        url: "https://recent.test/",
      }),
    ).rejects.toMatchObject({ code: "target-closed" });

    // Oldest closed ID was FIFO-evicted from session.closed.
    const oldestClosedId = closedIds[0]!;
    const reopened = await f.manager.openLocalTab({
      tabId: oldestClosedId,
      identity: profileIdentity,
      url: "https://reopened.test/",
    });
    expect(reopened.surfaceId).toBe(oldestClosedId);
    await f.manager.closeLocalTab(oldestClosedId);

    // 3. #retiredConnections stays FIFO-bounded across repeated reconnects while still blocking recent replays.
    const fencesUsed: (typeof f.fence)[] = [];
    for (let index = 0; index < maxRetiredConnections + 6; index += 1) {
      const nextFence = RunnerAuxiliaryFrameFenceSchema.parse({
        ...f.fence,
        connectionId: `rcn_${uuid()}`,
        connectionGeneration: index + 2,
      });
      fencesUsed.push(nextFence);
      await f.native.emit({
        type: "connection",
        state: "online",
        epoch: f.native.epoch,
        fence: nextFence,
        leaseDeadline: f.clock.now() + 60_000,
      });
      await f.native.emit({
        type: "connection",
        state: "offline",
        epoch: f.native.epoch,
        reason: "disconnect",
        parked: false,
      });
    }
    expect(f.manager.getResourceStats().retiredConnections).toBe(maxRetiredConnections);

    // Replaying a recently retired connection fence is still blocked.
    const relaysBefore = f.native.output.length;
    await f.native.emit({
      type: "connection",
      state: "online",
      epoch: f.native.epoch,
      fence: fencesUsed.at(-1)!,
      leaseDeadline: f.clock.now() + 60_000,
    });
    expect(f.native.output.length).toBe(relaysBefore);

    // The oldest retired fence was FIFO-evicted past maxRetiredConnections.
    await f.native.emit({
      type: "connection",
      state: "online",
      epoch: f.native.epoch,
      fence: fencesUsed[0]!,
      leaseDeadline: f.clock.now() + 60_000,
    });
    expect(f.native.output.length).toBeGreaterThan(relaysBefore);
  });

  test("accepts old-epoch tab metadata updates across an app switch while still dropping old-epoch popups", async () => {
    const f = await setup(platform);
    await f.present();
    const before = f.reference();
    const committed = f.native.tabs.get(f.surfaceId)!.metadata;

    // Provisional navigation starts before handing off to an external app.
    await f.native.emit({
      ...before,
      type: "tabChanged",
      metadata: {
        ...committed,
        revision: committed.revision + 1,
        loading: true,
        pendingUrl: "https://m.facebook.com/",
      },
    });
    expect(f.presentation()).toMatchObject({
      loading: true,
      pendingUrl: "https://m.facebook.com/",
      navigationFailed: false,
      navigationError: null,
    });

    // External app opens -> lifecycle transition advances the epoch before the terminal tabChanged drains.
    await f.native.transition("interrupted");
    await f.native.transition("background");
    expect(f.native.epoch).toBeGreaterThan(before.epoch);

    // Terminal tabChanged from the pre-switch epoch clears loading and restores the committed URL.
    const settledRevision = committed.revision + 2;
    await f.native.emit({
      ...before,
      type: "tabChanged",
      metadata: {
        ...committed,
        revision: settledRevision,
        loading: false,
        pendingUrl: null,
        navigationFailed: false,
        navigationError: null,
      },
    });
    await f.native.transition("active");
    expect(f.presentation()).toMatchObject({
      url: committed.url,
      loading: false,
      pendingUrl: null,
      navigationFailed: false,
      navigationError: null,
    });

    // Equal-revision old-epoch metadata must NOT overwrite current metadata.
    await f.native.emit({
      ...before,
      type: "tabChanged",
      metadata: {
        ...committed,
        revision: settledRevision,
        url: "https://stale-equal-revision.example/",
        loading: true,
      },
    });
    expect(f.presentation()).toMatchObject({
      url: committed.url,
      loading: false,
    });

    // Future-epoch metadata must be rejected.
    await f.native.emit({
      ...before,
      epoch: f.native.epoch + 1,
      type: "tabChanged",
      metadata: {
        ...committed,
        revision: settledRevision + 1,
        url: "https://future-epoch.example/",
      },
    });
    expect(f.presentation().url).toBe(committed.url);

    // Old-epoch navigationCommitted must NOT broadcast navigation.committed on a newer connection.
    const commitsBefore = f
      .server()
      .filter((message) => message.type === "navigation.committed").length;
    await f.native.emit({
      ...before,
      type: "navigationCommitted",
      navigationId: uuid(),
      metadata: {
        ...committed,
        documentId: uuid(),
        revision: settledRevision + 2,
        url: "https://delayed-commit.example/",
        loading: false,
        pendingUrl: null,
      },
    });
    expect(f.server().filter((message) => message.type === "navigation.committed")).toHaveLength(
      commitsBefore,
    );

    // An old-epoch popup event must still be rejected by the epoch fence.
    const popupId = BrowserSurfaceIdSchema.parse(`bsf_${uuid()}`);
    await f.native.emit({
      ...before,
      tabId: popupId,
      openerId: f.surfaceId,
      type: "popup",
      isPersonOwned: true,
      metadata: {
        ...committed,
        revision: 1,
        url: "https://m.facebook.com/",
        residency: "retained",
      },
    });
    expect(f.manager.getTabPresentation(popupId)).toBeNull();
  });

  test("reopening and closing a local tab while a sibling stays open in the same profile succeeds", async () => {
    const f = await setup();
    await f.disconnect();
    const first = BrowserSurfaceIdSchema.parse(`bsf_${uuid()}`);
    const sibling = BrowserSurfaceIdSchema.parse(`bsf_${uuid()}`);
    const identity = { kind: "profile" as const, profileId: f.binding.profileId };
    await f.manager.openLocalTab({ tabId: first, identity, url: "https://a.example/" });
    await f.manager.openLocalTab({ tabId: sibling, identity, url: "https://b.example/" });
    await f.manager.closeLocalTab(first);
    expect(f.manager.getTabPresentation(first)).toBeNull();
    expect(f.manager.getTabPresentation(sibling)).not.toBeNull();

    // Reopening the same tabId in the still-alive profile session clears its prior closed mark.
    await f.manager.openLocalTab({
      tabId: first,
      identity,
      url: "https://a.example/reopened",
      generation: 3,
    });
    expect(f.manager.getTabPresentation(first)?.url).toBe("https://a.example/reopened");
    await f.manager.closeLocalTab(first);
    expect(f.manager.getTabPresentation(first)).toBeNull();
    expect(f.native.tabs.has(first)).toBe(false);
    expect(f.native.tabs.has(sibling)).toBe(true);
  });

  test("knows the generation of a tab from the first moment of its page to the last", async () => {
    const f = await setup();
    await f.disconnect();
    const tabId = BrowserSurfaceIdSchema.parse(`bsf_${uuid()}`);
    const told = vi.fn();
    f.manager.onLocalSyncNeeded(told);
    const open = () =>
      f.manager.openLocalTab({
        tabId,
        identity: { kind: "profile", profileId: f.binding.profileId },
        url: "https://a.example/",
        generation: 3,
      });
    vi.spyOn(f.native, "createLocalTab").mockRejectedValueOnce(new Error("busy"));
    const failing = open();
    expect(f.manager.tabGeneration(tabId)).toBe(3);
    await expect(failing).rejects.toThrow("busy");
    expect(f.manager.tabGeneration(tabId)).toBeUndefined();
    // Whoever reports this phone's tabs hears of a page that did not come, too.
    await vi.waitFor(() => expect(told).toHaveBeenCalled());
    await open();
    expect(f.manager.describeLocalTabs()).toMatchObject([{ tabId, generation: 3 }]);
    await f.manager.closeLocalTab(tabId);
    expect(f.manager.tabGeneration(tabId)).toBeUndefined();
  });
});
