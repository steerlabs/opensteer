import { describe, expect, test, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  BrowserClientMessageSchema,
  BrowserDialogSchema,
  BrowserRuntimeServerMessageSchema,
  type BrowserClientMessage,
} from "@opensteer/protocol/browser";
import { BrowserRelayToHostMessageSchema } from "@opensteer/protocol/browser-relay";
import { sameRunnerAuxiliaryFence } from "@opensteer/protocol/runner-auxiliary";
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
import { OFFLINE_STANDING_TTL_MS, PhoneBrowserManager } from "./manager.js";

describe("phone browser manager", () => {
  test("uses the actor claim to decide whether a person may mount or keep a tab offline", async () => {
    const fixture = await setup("ios", { creationOrigin: "person", actor: "agent" });
    expect(fixture.presentation()).toMatchObject({ mount: false, offlineStanding: "online" });
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    await expect(fixture.present()).rejects.toMatchObject({ code: "forbidden" });
    await fixture.disconnect();
    expect(fixture.presentation()).toMatchObject({
      mount: false,
      offlineStanding: "online",
    });
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
  });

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
    expect(fixture.presentation().offlineStanding).toBe("online");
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
    expect(fixture.presentation()).toMatchObject({
      mount: true,
      offlineStanding: "online",
      offlineStandingUntil: null,
    });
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
      offlineStanding: "online",
      offlineStandingUntil: null,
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
    expect(fixture.presentation()).toMatchObject({
      mount: true,
      offlineStanding: "online",
    });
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
      expect(fixture.presentation().offlineStanding).toBe("offline-covered");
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
      if (actor === "agent") {
        expect(admission).toBeNull();
        return;
      }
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
    const fixture = await setup();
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
    const fixture = await setup();
    await fixture.present();
    const { surfaceId } = fixture;
    const { generation, documentId } = fixture.reference();
    await expect(fixture.manager.captureLocalPreview(surfaceId)).resolves.toMatchObject({
      generation,
      documentId,
    });
    const tab = fixture.native.tabs.get(surfaceId)!;
    tab.metadata = {
      ...tab.metadata,
      documentId: "committed-in-native",
      revision: tab.metadata.revision + 1,
    };
    await expect(fixture.manager.captureLocalPreview(surfaceId)).resolves.toBeNull();
    expect(fixture.presentation().documentId).toBe(documentId);
    expect(fixture.native.calls.at(-1)).toMatchObject({
      method: "capturePreview",
      input: { surfaceId, expectedGeneration: generation, expectedDocumentId: documentId },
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
  test("native resume accepts the new connection and restores a retained tab", async () => {
    const fixture = await setup();
    await fixture.present();
    await fixture.native.transition("background");
    expect(fixture.presentation().state).toBe("retained");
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
    expect(fixture.presentation()).toMatchObject({
      mount: true,
      offlineStanding: "offline-covered",
    });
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
    expect(fixture.manager.getTabPresentation("guest")).toBeNull();
    expect(fixture.native.tabs.has("guest")).toBe(false);
    expect(fixture.presentation()).toMatchObject({
      state: "retained",
      mount: false,
      offlineStanding: "offline-expired",
      offlineStandingUntil: null,
    });
    expect(fixture.native.tabs.get(fixture.surfaceId)).toBe(personView);
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test.each(["ios", "android"] as const)(
    "%s same-boot reattach restores online standing and inventories the original mounted tab",
    async (platform) => {
      const initialNavigation = { operationKey: "person-open", url: "https://example.com/" };
      const fixture = await setup(platform, { initialNavigation });
      await fixture.present();
      const original = fixture.native.tabs.get(fixture.surfaceId)!;
      original.form = "unsaved form";
      const generation = original.metadata.generation;
      const before = fixture.native.calls.length;
      await fixture.disconnect();
      expect(fixture.presentation()).toMatchObject({
        mount: true,
        offlineStanding: "offline-covered",
      });
      await fixture.connect();
      expect(fixture.presentation().offlineStanding).toBe("offline-covered");
      await fixture.attach({ reattach: true });
      expect(fixture.presentation()).toMatchObject({
        mount: true,
        offlineStanding: "online",
        offlineStandingUntil: null,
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

  test("local navigation and answer-once dialogs submit immediately during bounded offline cover", async () => {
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
    const deadline = fixture.clock.now() + OFFLINE_STANDING_TTL_MS;
    expect(fixture.presentation()).toMatchObject({
      mount: true,
      dialog,
      offlineStanding: "offline-covered",
      offlineStandingUntil: deadline,
    });
    expect(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId),
    ).toMatchObject({ sessionId: fixture.sessionId });
    expect(fixture.clock.pendingTimers).toBe(1);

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
    expect(fixture.presentation().offlineStandingUntil).toBe(deadline);
    fixture.clock.advance(OFFLINE_STANDING_TTL_MS - 1);
    await fixture.manager.reload(fixture.surfaceId);
    fixture.clock.advance(1);
    expect(fixture.presentation()).toMatchObject({
      mount: false,
      offlineStanding: "offline-expired",
      offlineStandingUntil: null,
    });
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    await expect(fixture.manager.stop(fixture.surfaceId)).rejects.toMatchObject({
      code: "target-suspended",
    });
    await vi.waitFor(() => expect(fixture.presentation().state).toBe("retained"));
    expect(fixture.presentation().offlineStanding).toBe("offline-expired");
    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    expect(tab).toMatchObject({ state: "retained", mounted: false });
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test("offline cover expires and parks the native tab during an interruption", async () => {
    const fixture = await setup("android");
    await fixture.present();
    await fixture.native.transition("interrupted");
    fixture.clock.advance(OFFLINE_STANDING_TTL_MS);

    expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
    await vi.waitFor(() =>
      expect(fixture.native.tabs.get(fixture.surfaceId)).toMatchObject({
        state: "retained",
        mounted: false,
      }),
    );
    expect(fixture.clock.pendingTimers).toBe(0);
  });

  test.each([{ creationOrigin: "agent" }, { access: "read" }])(
    "does not derive local standing from %j",
    async (claims) => {
      const fixture = await setup("ios", claims);
      expect(fixture.manager.hasLiveSession(fixture.sessionId)).toBe(true);
      expect(fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)).toBeNull();
      expect(fixture.presentation().offlineStanding).toBe("online");
      await expect(fixture.present()).rejects.toMatchObject({ code: "forbidden" });
      await fixture.disconnect();
      expect(fixture.clock.pendingTimers).toBe(0);
    },
  );

  test.each(["dispose", "eraseDeployment", "eraseProfile"] as const)(
    "%s synchronously revokes local standing and cancels offline cover",
    async (operation) => {
      const fixture = await setup();
      await fixture.present();
      await fixture.disconnect();
      expect(fixture.clock.pendingTimers).toBe(1);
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
      const presentation = fixture.manager.getTabPresentation(fixture.surfaceId);
      if (operation === "eraseProfile")
        expect(presentation).toMatchObject({
          mount: false,
          offlineStanding: "offline-expired",
          offlineStandingUntil: null,
        });
      else expect(presentation).toBeNull();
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

  test("a Guest has no retained lineage after native backgrounding", async () => {
    const fixture = await setup("ios", { identity: { kind: "fresh" } });
    await fixture.manager.presentTab(
      fixture.manager.localPresentation(fixture.deploymentId, fixture.surfaceId)!,
      "guest-host",
    );
    await fixture.disconnect();
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
      offlineStanding: "offline-covered",
    });
    await fixture.native.transition("interrupted");
    expect(fixture.presentation().mount).toBe(true);
    await fixture.native.transition("background");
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
    expect(fixture.presentation("background-0").state).toBe("discarded");
  });

  test("renderer loss suspends only exact native generations; resume receives a fresh document", async () => {
    const fixture = await setup();
    await fixture.present();
    const before = fixture.presentation().documentId;
    fixture.native.tabs.get(fixture.surfaceId)!.state = "discarded";
    await fixture.native.emit({
      type: "rendererGone",
      epoch: fixture.native.epoch,
      tabs: [fixture.reference()],
    });
    expect(fixture.presentation().state).toBe("discarded");
    await fixture.present();
    expect(fixture.presentation().documentId).not.toBe(before);
  });

  test("keeps the iOS tab visible under offline cover while its renderer reloads", async () => {
    const fixture = await setup("ios");
    await fixture.present();
    await fixture.disconnect();
    const before = fixture.presentation();
    await fixture.native.emit({
      type: "rendererGone",
      epoch: fixture.native.epoch,
      tabs: [fixture.reference()],
      reloading: true,
    });
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
      loading: true,
      documentId: before.documentId,
      offlineStanding: "offline-covered",
      offlineStandingUntil: before.offlineStandingUntil,
    });
    const tab = fixture.native.tabs.get(fixture.surfaceId)!;
    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, documentId: "reloaded" };
    await fixture.native.emit({
      ...fixture.reference(),
      type: "documentChanged",
      metadata: tab.metadata,
    });
    expect(fixture.presentation()).toMatchObject({
      state: "live-visible",
      mount: true,
      loading: false,
      documentId: "reloaded",
      offlineStanding: "offline-covered",
    });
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
      code: "forbidden",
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
    expect(fixture.presentation().state).toBe("retained");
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
    expect(fixture.presentation().state).toBe("retained");
    await fixture.present();
    expect(fixture.presentation().state).toBe("live-visible");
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
      offlineStanding: "offline-covered",
      offlineStandingUntil: fixture.clock.now() + OFFLINE_STANDING_TTL_MS,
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
