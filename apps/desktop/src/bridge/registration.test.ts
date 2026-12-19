import {
  createIntegrationId,
  buildIntegrationAuthorizationAppReturn,
} from "@opensteer/integration-core";
import { DesktopIntegrationAuthorizations } from "../app/integration-authorizations.js";
import type { IpcMainInvokeEvent } from "electron";
import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  desktopHomeUiOrigin,
  type DeploymentAccessSnapshot,
  type DesktopPasswordsStatus,
  type DesktopPointState,
} from "@opensteer/protocol/desktop";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { DesktopHostTransport } from "../connections/host-transport.js";
import { AdHocSignedHelperError } from "../signed-helpers/signed-helper.js";
import { desktopBridgeChannels } from "./desktop-bridge-channels.js";
import { registerDesktopBridge } from "./registration.js";
import { DesktopWebLinks } from "../app/web-links.js";

it.each(["personal", "self-hosted"] as const)(
  "delivers web links by the supervised Host's policy: %s",
  (kind) => {
    const deploymentId = createId("deployment");
    const event = ipcEvent("app://opensteer/");
    const links = new DesktopWebLinks(() => undefined);
    const access = {
      ...accessOperationMocks(),
      snapshot: () =>
        ({
          ...snapshot(),
          selectedDeploymentId: deploymentId,
          deployments: [{ id: deploymentId, status: "connected", kind }],
        }) as unknown as DeploymentAccessSnapshot,
      subscribe: () => () => undefined,
    };
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      access,
      isWorkspaceContents: (sender) => sender === event.sender,
      webLinks: links,
    });
    try {
      handlers.invoke(desktopBridgeChannels.webLinkDelivery, event, {
        bridgeToken: "b".repeat(43),
        input: {
          deploymentId,
          userId: createId("user"),
          generation: crypto.randomUUID(),
          ready: true,
        },
      });
      links.accept("https://example.com/from-host");
      expect(event.sender.send).toHaveBeenCalledTimes(kind === "personal" ? 1 : 0);
    } finally {
      handlers.unregister();
      links.dispose();
    }
  },
);

/** The setup guide's surface, which these tests do not exercise. */
const computerAppSetupUnused = {
  begin: async () => undefined,
  close: async () => undefined,
  dragItem: () => null,
  open: async () => ({ opened: false }),
  showAgain: async () => undefined,
  status: async () => ({ setup: null }),
};

const pointState: DesktopPointState = {
  available: true,
  enabled: true,
  activeShortcut: "Alt+Space",
  shortcut: "Alt+Space",
  conflict: false,
};

describe("desktop bridge", () => {
  it("authorizes device intents and rejects foreign renderer origins", async () => {
    const runner = runnerController();
    const handlers = registerWith(passwordsPort(), {}, undefined, { runner });
    const event = ipcEvent("app://opensteer/");
    const deploymentId = createId("deployment");
    try {
      await expect(
        handlers.invoke(desktopBridgeChannels.leaveDeployment, ipcEvent("https://attacker.test/"), {
          bridgeToken: "b".repeat(43),
          input: { deploymentId },
        }),
      ).rejects.toThrow();
      expect(runner.leaveDeployment).not.toHaveBeenCalled();
      await handlers.invoke(desktopBridgeChannels.leaveDeployment, event, {
        bridgeToken: "b".repeat(43),
        input: { deploymentId },
      });
      expect(runner.leaveDeployment).toHaveBeenCalledWith({ deploymentId });
    } finally {
      handlers.unregister();
    }
  });

  it("exposes one deployment-access snapshot stream and bounded intents", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>();
    const accessOperations = accessOperationMocks();
    const requestPermissions = vi.fn(
      async () => ({ accessibility: "denied", screenRecording: "denied" }) as const,
    );
    const accessListeners = new Set<(snapshot: DeploymentAccessSnapshot) => void>();
    const runner = runnerController();
    const access = {
      ...accessOperations,
      snapshot: vi.fn(snapshot),
      subscribe: vi.fn((listener: (value: DeploymentAccessSnapshot) => void) => {
        accessListeners.add(listener);
        return () => accessListeners.delete(listener);
      }),
    };
    const event = ipcEvent("app://opensteer/workspaces");
    const integrationAuthorizations = new DesktopIntegrationAuthorizations(
      {
        application: "desktop",
        clientId: "opensteer-desktop",
        accountCallback: "com.opensteer.opensteer:/oauth/account-callback",
        hostCallback: "com.opensteer.opensteer:/oauth/host-callback",
      },
      () => {},
    );
    const reverifyHome = vi.fn(async () => ({ currentApiVersion: 80, capabilities: [] }));
    const unregister = registerDesktopBridge({
      reverifyHome,
      integrationAuthorizations,
      isWorkspaceContents: (sender) => sender === event.sender,
      updates: {
        state: () => ({
          status: "idle",
          channel: "stable",
          latestVersion: null,
          currentVersion: "0.1.396",
          availableVersion: null,
          downloadPercent: null,
          failed: null,
        }),
        subscribe: () => () => undefined,
        setChannel: async (channel) => ({
          status: "unavailable",
          channel,
          latestVersion: null,
          currentVersion: "0.1.396",
          availableVersion: null,
          downloadPercent: null,
          failed: null,
        }),
        update: async () => ({
          status: "idle",
          channel: "stable",
          latestVersion: null,
          currentVersion: "0.1.396",
          availableVersion: null,
          downloadPercent: null,
          failed: null,
        }),
      },
      pointSettings: {
        state: () => pointState,
        subscribe: () => () => undefined,
        setEnabled: () => pointState,
        setShortcut: () => pointState,
      },
      telemetry: {
        state: () => ({
          available: true,
          enabled: true,
          envDisabledBy: null,
          preferenceEnabled: true,
          noticeAcknowledged: true,
        }),
        subscribe: () => () => undefined,
        setEnabled: async (enabled) => ({
          available: true,
          enabled,
          envDisabledBy: null,
          preferenceEnabled: enabled,
          noticeAcknowledged: true,
        }),
        acknowledgeNotice: async () => ({
          available: true,
          enabled: true,
          envDisabledBy: null,
          preferenceEnabled: true,
          noticeAcknowledged: true,
        }),
        record: () => undefined,
      },
      deploymentUpdates: () => {
        throw new Error("not part of this test");
      },
      downloads: {
        snapshot: () => ({ downloads: [] }),
        subscribe: () => () => undefined,
        open: async () => ({ status: "missing" }),
        show: () => ({ status: "missing" }),
        cancel: () => ({ status: "missing" }),
      },
      localVisibility: { getSnapshot: () => true, subscribe: () => () => undefined },
      access,
      agentPhone: agentPhone(),
      computerApps: {
        dragIcon: async () => {
          throw new Error("not part of this test");
        },
        setup: computerAppSetupUnused,
      },
      computerUse: {
        onActivationError: () => undefined,

        closePermissionsPanel: async () => undefined,
        openPermissionsPanel: async () => undefined,
        verifyBundledHelper: async () => undefined,
        openSystemSettings: async () => undefined,
        permissions: async () => ({ accessibility: "denied", screenRecording: "denied" }) as const,
        requestPermissions,
      },
      bridgeToken: "b".repeat(43),
      fullDiskAccess: fullDiskAccess(),
      hostTransport: hostTransport(),
      ipcMain: {
        handle: (channel, handler) => handlers.set(channel, handler),
        removeHandler: (channel) => handlers.delete(channel),
      },
      passwords: passwordsPort().port,

      notifications: { openSettings: vi.fn(async () => undefined) },
      tailscale: tailscalePort(),
      portal: {
        openAuthorization: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        pickFolder: vi.fn(async () => null),
      },
      runner,
    });
    const envelope = { bridgeToken: "b".repeat(43) };

    const started = {
      deploymentId: createId("deployment"),
      userId: createId("user"),
      attemptId: createIntegrationId("oauthAttempt"),
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    await integrationAuthorizations.register(started);
    const callback = {
      deploymentId: started.deploymentId,
      attemptId: started.attemptId,
      returnProof: "r".repeat(43),
    };
    const url = buildIntegrationAuthorizationAppReturn("desktop", callback);
    integrationAuthorizations.accept(url);
    const subscribe = handlers.get(desktopBridgeChannels.integrationAuthorizationSubscription)!;
    subscribe(event, {
      ...envelope,
      input: {
        deploymentId: started.deploymentId,
        userId: started.userId,
        generation: crypto.randomUUID(),
        ready: true,
      },
    });
    await integrationAuthorizations.settled();
    expect(event.sender.send).toHaveBeenCalledWith(
      desktopBridgeChannels.integrationAuthorizationReturn,
      callback,
    );
    const fire = (name: string) => {
      const once = event.sender.once as unknown as Mock<
        (eventName: string, listener: () => void) => void
      >;
      for (const [eventName, listener] of once.mock.calls) if (eventName === name) listener();
    };
    const nextReturn = async () => {
      const attempt = { ...started, attemptId: createIntegrationId("oauthAttempt") };
      await integrationAuthorizations.register(attempt);
      const next = {
        deploymentId: attempt.deploymentId,
        attemptId: attempt.attemptId,
        returnProof: "s".repeat(43),
      };
      integrationAuthorizations.accept(buildIntegrationAuthorizationAppReturn("desktop", next));
      await integrationAuthorizations.settled();
      return [desktopBridgeChannels.integrationAuthorizationReturn, next] as const;
    };
    // Electron reports a route change as a load; only a new document ends the subscription.
    fire("did-start-loading");
    expect(event.sender.send).toHaveBeenCalledWith(...(await nextReturn()));
    fire("did-navigate");
    expect(event.sender.send).not.toHaveBeenCalledWith(...(await nextReturn()));
    await handlers.get(desktopBridgeChannels.finishIntegrationAuthorization)!(event, {
      ...envelope,
      input: { deploymentId: started.deploymentId, attemptId: started.attemptId },
    });
    expect(integrationAuthorizations.accept(url)).toBe(false);

    const setChannel = handlers.get(desktopBridgeChannels.setUpdateChannel)!;
    await expect(setChannel(event, { ...envelope, input: "beta" })).resolves.toMatchObject({
      channel: "beta",
    });
    await expect(setChannel(event, { ...envelope, input: "insider" })).rejects.toThrow();
    await expect(
      setChannel(ipcEvent("https://example.com"), { ...envelope, input: "stable" }),
    ).rejects.toThrow();

    const requestPermission = handlers.get(desktopBridgeChannels.requestComputerUsePermissions);
    await expect(
      requestPermission?.(event, { ...envelope, input: { pane: "screen-recording" } }),
    ).resolves.toEqual({ accessibility: "denied", screenRecording: "denied" });
    expect(requestPermissions).toHaveBeenCalledExactlyOnceWith("screen-recording");
    for (const input of [{}, { pane: "all" }, { pane: "screen-recording", url: "file:///" }]) {
      await expect(requestPermission?.(event, { ...envelope, input })).rejects.toThrow();
    }
    expect(requestPermissions).toHaveBeenCalledOnce();

    expect(
      handlers.get(desktopBridgeChannels.getDeploymentAccessSnapshot)?.(event, envelope),
    ).toEqual(snapshot());
    await handlers.get(desktopBridgeChannels.signIn)?.(event, envelope);
    await handlers.get(desktopBridgeChannels.signIn)?.(event, {
      ...envelope,
      input: { provider: "apple" },
    });
    await expect(
      handlers.get(desktopBridgeChannels.signIn)?.(event, {
        ...envelope,
        input: { provider: "github" },
      }),
    ).rejects.toThrow();
    expect(accessOperations.signIn.mock.calls).toEqual([[undefined], ["apple"]]);
    await handlers.get(desktopBridgeChannels.reopenSignIn)?.(event, envelope);
    expect(accessOperations.reopenSignIn).toHaveBeenCalledOnce();
    await expect(
      handlers.get(desktopBridgeChannels.signInLink)?.(event, envelope),
    ).resolves.toEqual({ url: "https://account.opensteer.test/oauth/authorize" });
    accessOperations.signIn.mockClear();
    await handlers.get(desktopBridgeChannels.createPersonalDeployment)?.(event, envelope);
    expect(accessOperations.createPersonalDeployment).toHaveBeenCalledOnce();
    // What the "Add a Home by address" form sends is what the bridge accepts.
    for (const origin of ["https://home.example.com", "https://team.example.com"])
      await handlers.get(desktopBridgeChannels.connectPrivate)?.(event, {
        ...envelope,
        input: { kind: "address", origin },
      });
    expect(accessOperations.connectPrivate.mock.calls).toEqual([
      [{ kind: "address", origin: "https://home.example.com" }],
      [{ kind: "address", origin: "https://team.example.com" }],
    ]);

    const deploymentId = createId("deployment");
    const reverify = handlers.get(desktopBridgeChannels.reverifyHome)!;
    const request = { ...envelope, input: { deploymentId } };
    expect(await reverify(event, request)).toBe("unreachable");
    expect(reverifyHome).not.toHaveBeenCalled();
    access.snapshot.mockReturnValueOnce({ ...snapshot(), selectedDeploymentId: deploymentId });
    expect(await reverify(event, request)).toEqual({ currentApiVersion: 80, capabilities: [] });
    expect(reverifyHome).toHaveBeenCalledExactlyOnceWith(deploymentId);
    await handlers.get(desktopBridgeChannels.getLocalExecutionStatus)?.(event, {
      ...envelope,
      input: { deploymentId },
    });
    runner.notify();
    await vi.waitFor(() =>
      expect(event.sender.send).toHaveBeenCalledWith(
        desktopBridgeChannels.localExecutionStatusChanged,
        expect.objectContaining({
          deploymentId,
          runner: expect.objectContaining({ state: "disabled" }),
        }),
      ),
    );

    for (const listener of accessListeners) listener(snapshot(2));
    expect(event.sender.send).toHaveBeenCalledWith(
      desktopBridgeChannels.deploymentAccessSnapshotChanged,
      snapshot(2),
    );
    expect(Object.keys(desktopBridgeChannels)).not.toEqual(
      expect.arrayContaining([
        "beginAccountSignIn",
        "beginHostSignIn",
        "getDeploymentSelection",
        "getNativeAuthState",
        "startPersonalDeployment",
      ]),
    );
    expect(
      Object.values(desktopBridgeChannels).filter((channel) => channel.includes(".access.")),
    ).toHaveLength(19);
    const notificationChannels = new Set<string>([
      desktopBridgeChannels.integrationAuthorizationReturn,
      desktopBridgeChannels.mcpAuthorization,
      desktopBridgeChannels.dictationEvent,
      desktopBridgeChannels.downloadsChanged,
      desktopBridgeChannels.updateChanged,
      desktopBridgeChannels.telemetryChanged,
      desktopBridgeChannels.workspaceTabCommand,
      desktopBridgeChannels.appLink,
      desktopBridgeChannels.pointPicked,
      desktopBridgeChannels.pointSettingsChanged,
      desktopBridgeChannels.deploymentAccessSnapshotChanged,
      desktopBridgeChannels.hostWebSocketEvent,
      desktopBridgeChannels.hostMediaPort,
      desktopBridgeChannels.localExecutionStatusChanged,
      desktopBridgeChannels.passwordsStatusChanged,
      desktopBridgeChannels.notificationActivated,
      desktopBridgeChannels.usbDeviceChoice,
      desktopBridgeChannels.agentPhoneAdbAuthorize,
      desktopBridgeChannels.localVisibilityChanged,
      desktopBridgeChannels.windowFullScreenChanged,
      desktopBridgeChannels.browserPresentationEvent,
      desktopBridgeChannels.glassScene,
      // The autofill popup's own page speaks these on its view, never the app's bridge.
      desktopBridgeChannels.autofillScene,
      desktopBridgeChannels.autofillMeasured,
      desktopBridgeChannels.autofillChoose,
      desktopBridgeChannels.iphoneSetupChanged,
      desktopBridgeChannels.deviceAsksChanged,
    ]);
    expect(new Set(handlers.keys())).toEqual(
      new Set(
        Object.values(desktopBridgeChannels).filter(
          (channel) => !notificationChannels.has(channel),
        ),
      ),
    );

    unregister();
    expect(handlers).toHaveLength(0);
  });

  it("rejects callers outside the bundled main frame", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>();
    const unregister = registerDesktopBridge({
      downloads: {
        snapshot: () => ({ downloads: [] }),
        subscribe: () => () => undefined,
        open: async () => ({ status: "missing" }),
        show: () => ({ status: "missing" }),
        cancel: () => ({ status: "missing" }),
      },
      localVisibility: { getSnapshot: () => true, subscribe: () => () => undefined },
      agentPhone: agentPhone(),
      computerApps: {
        dragIcon: async () => {
          throw new Error("not part of this test");
        },
        setup: computerAppSetupUnused,
      },
      computerUse: {
        onActivationError: () => undefined,

        closePermissionsPanel: async () => undefined,
        openPermissionsPanel: async () => undefined,
        verifyBundledHelper: async () => undefined,
        openSystemSettings: async () => undefined,
        permissions: async () => ({ accessibility: "denied", screenRecording: "denied" }) as const,
        requestPermissions: async () =>
          ({ accessibility: "granted", screenRecording: "granted" }) as const,
      },
      access: {
        ...accessOperationMocks(),
        snapshot,
        subscribe: vi.fn(() => () => undefined),
      },
      bridgeToken: "b".repeat(43),
      fullDiskAccess: fullDiskAccess(),
      hostTransport: hostTransport(),
      ipcMain: {
        handle: (channel, handler) => handlers.set(channel, handler),
        removeHandler: (channel) => handlers.delete(channel),
      },
      passwords: passwordsPort().port,

      notifications: { openSettings: vi.fn(async () => undefined) },
      tailscale: tailscalePort(),
      portal: {
        openAuthorization: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        pickFolder: vi.fn(async () => null),
      },
      runner: runnerController(),
    });
    expect(() =>
      handlers.get(desktopBridgeChannels.getDeploymentAccessSnapshot)?.(
        ipcEvent("https://attacker.invalid"),
        { bridgeToken: "b".repeat(43) },
      ),
    ).toThrow("bundled Opensteer application");
    unregister();
  });

  it("lists installed apps locally during Mac setup with the requested page and icons", async () => {
    const setupApps = vi.fn(async () => ({ apps: [], total: 0 }));
    const handlers = registerWith(passwordsPort(), { setupApps });
    const input = { query: "Figma", offset: 50, limit: 50, icons: true };
    try {
      await expect(
        handlers.invoke(
          desktopBridgeChannels.listSetupApps,
          ipcEvent("app://opensteer/get-started"),
          { bridgeToken: "b".repeat(43), input },
        ),
      ).resolves.toEqual({ apps: [], total: 0 });
      expect(setupApps).toHaveBeenCalledExactlyOnceWith(input);
    } finally {
      handlers.unregister();
    }
  });
  it("answers the permissions panel with why a build cannot use computer use", async () => {
    const event = ipcEvent("app://opensteer/settings/computers");
    const envelope = { bridgeToken: "b".repeat(43) };
    const opened: string[] = [];
    const openPermissionsPanel = async () => {
      opened.push("opened");
    };
    const refused = registerWith(passwordsPort(), {
      openPermissionsPanel,
      verifyBundledHelper: async () => {
        throw new AdHocSignedHelperError("Opensteer Computer Use");
      },
    });
    await expect(
      refused.invoke(desktopBridgeChannels.openComputerUsePermissionsPanel, event, envelope),
    ).resolves.toEqual({ opened: false, reason: "unsigned-build" });
    expect(opened).toEqual([]);
    refused.unregister();

    const failing = registerWith(passwordsPort(), {
      openPermissionsPanel,
      verifyBundledHelper: async () => {
        throw new Error("codesign could not read the helper.");
      },
    });
    await expect(
      failing.invoke(desktopBridgeChannels.openComputerUsePermissionsPanel, event, envelope),
    ).rejects.toThrow("codesign could not read the helper.");
    failing.unregister();

    const signed = registerWith(passwordsPort(), { openPermissionsPanel });
    await expect(
      signed.invoke(desktopBridgeChannels.openComputerUsePermissionsPanel, event, envelope),
    ).resolves.toEqual({ opened: true });
    expect(opened).toEqual(["opened"]);
    signed.unregister();
  });

  it("serves Opensteer Passwords to the bundled app and pushes its status", async () => {
    const handlers = registerWith(passwordsPort());
    const { calls, notify } = handlers.passwords;
    const event = ipcEvent("app://opensteer/settings/passwords");
    const envelope = { bridgeToken: "b".repeat(43) };

    await expect(
      handlers.invoke(desktopBridgeChannels.getPasswordsStatus, event, envelope),
    ).resolves.toEqual({ ok: true, value: readyStatus });
    // A page outside the bundled app reads nothing.
    await expect(
      handlers.invoke(desktopBridgeChannels.getPasswordsStatus, ipcEvent("https://evil.test"), {
        ...envelope,
      }),
    ).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("bundled Opensteer application"),
    });

    await handlers.invoke(desktopBridgeChannels.openPasswords, event, envelope);
    expect(calls).toEqual(["status", "open"]);

    // The renderer that asked for the status hears every later change.
    const changed: DesktopPasswordsStatus = {
      availability: "unavailable",
      message: "Opensteer Passwords is not running on this Mac.",
    };
    notify(changed);
    expect(event.sender.send).toHaveBeenCalledWith(
      desktopBridgeChannels.passwordsStatusChanged,
      changed,
    );
    // A destroyed renderer is skipped, and a malformed status reaches nobody.
    (event.sender as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    notify({ availability: "available", broker: readyStatus.broker, development: false });
    expect(event.sender.send).toHaveBeenCalledOnce();
    handlers.unregister();
  });

  it("keeps a renderer's unreadable realtime frames in the desktop log, as bounded metadata", async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const handlers = registerWith(passwordsPort(), {}, log);
    const event = ipcEvent("app://opensteer/workspaces");
    const report = (input: unknown) =>
      handlers.invoke(desktopBridgeChannels.reportRealtimeDiagnostic, event, {
        bridgeToken: "b".repeat(43),
        input,
      });
    const record = {
      apiEpoch: 4,
      bytes: 128,
      category: "schema",
      envelopeType: "host.snapshot",
      event: "host.realtime.frame-rejected",
      issuePaths: ["snapshot.threads.[].status", "snapshot.threads.[].modelSelection.options.*"],
    };
    try {
      report(record);
      expect(log).toHaveBeenCalledExactlyOnceWith("host.realtime.frame-rejected", {
        apiEpoch: 4,
        bytes: 128,
        category: "schema",
        envelopeType: "host.snapshot",
        issuePaths: "snapshot.threads.[].status;snapshot.threads.[].modelSelection.options.*",
        suppressed: 0,
      });
      const secret = "https://private.test/page?token=os_secret_PRIVATE";
      for (const smuggled of [
        { ...record, frame: "os_secret_PRIVATE-FRAME" },
        { ...record, envelopeType: secret },
        { ...record, issuePaths: [secret] },
        { ...record, issuePaths: [`snapshot.threads.[].${secret}`] },
      ])
        expect(() => report(smuggled)).toThrow();
      expect(log).toHaveBeenCalledOnce();

      log.mockClear();
      for (let reported = 0; reported < 130; reported += 1) report(record);
      expect(log).toHaveBeenCalledTimes(119);
      vi.advanceTimersByTime(10_000);
      log.mockClear();
      report(record);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "host.realtime.frame-rejected",
        expect.objectContaining({ suppressed: 11 }),
      );
    } finally {
      handlers.unregister();
    }
  });

  it("logs where a renderer failed, and refuses the error's own words", () => {
    const log = vi.fn();
    const handlers = registerWith(passwordsPort(), {}, log);
    const report = (input: unknown) =>
      handlers.invoke(
        desktopBridgeChannels.reportRendererFailure,
        ipcEvent("app://opensteer/workspaces"),
        { bridgeToken: "b".repeat(43), input },
      );
    const record = {
      componentFrames: ["at VoiceAsk (app://opensteer/assets/app.js:1:2)"],
      errorFrames: ["at Island (app://opensteer/assets/app.js:3:4)", "at render (app.js:5:6)"],
      errorName: "TypeError",
    };
    try {
      report(record);
      expect(log).toHaveBeenCalledExactlyOnceWith("desktop.renderer.failed", {
        componentFrames: "at VoiceAsk (app://opensteer/assets/app.js:1:2)",
        errorFrames: "at Island (app://opensteer/assets/app.js:3:4);at render (app.js:5:6)",
        errorName: "TypeError",
        suppressed: 0,
      });
      for (const smuggled of [
        { ...record, message: "os_secret_PRIVATE" },
        { ...record, errorName: "os_secret PRIVATE" },
      ])
        expect(() => report(smuggled)).toThrow();
      expect(log).toHaveBeenCalledOnce();
    } finally {
      handlers.unregister();
    }
  });

  it("refuses a malformed Passwords status rather than forwarding it", async () => {
    const malformed = passwordsPort({
      availability: "available",
      broker: { agentSignIns: "maybe", vault: "ready" },
      development: false,
    } as unknown as DesktopPasswordsStatus);
    const handlers = registerWith(malformed);

    await expect(
      handlers.invoke(
        desktopBridgeChannels.getPasswordsStatus,
        ipcEvent("app://opensteer/settings/passwords"),
        { bridgeToken: "b".repeat(43) },
      ),
    ).resolves.toEqual({
      ok: false,
      message: "Opensteer could not read that Passwords request or answer.",
    });
    handlers.unregister();
  });

  it("validates Point settings and broadcasts changes only to authorized subscribers", () => {
    const origin = desktopHomeUiOrigin(createId("deployment"));
    const listeners = new Set<(state: DesktopPointState) => void>();
    const disabled = { ...pointState, enabled: false, activeShortcut: "" as const };
    const setEnabled = vi.fn(() => disabled);
    const setShortcut = vi.fn(() => pointState);
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      homeUi: { admits: (candidate) => candidate === origin, booted: vi.fn() },
      pointSettings: {
        state: () => pointState,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        setEnabled,
        setShortcut,
      },
    });
    const event = ipcEvent("app://opensteer/settings/general");
    const custom = ipcEvent(origin + "/settings/general");
    const envelope = { bridgeToken: "b".repeat(43) };
    const { getPointSettings, setPointEnabled, setPointShortcut, pointSettingsChanged } =
      desktopBridgeChannels;
    try {
      expect(() =>
        handlers.invoke(getPointSettings, ipcEvent("https://other.test"), envelope),
      ).toThrow();
      expect(handlers.invoke(getPointSettings, event, envelope)).toEqual(pointState);
      expect(handlers.invoke(getPointSettings, custom, envelope)).toEqual(pointState);
      expect(() =>
        handlers.invoke(setPointEnabled, event, { ...envelope, input: "false" }),
      ).toThrow();
      expect(() =>
        handlers.invoke(setPointShortcut, event, { ...envelope, input: "Alt+Q" }),
      ).toThrow();
      expect(setEnabled).not.toHaveBeenCalled();
      expect(setShortcut).not.toHaveBeenCalled();
      handlers.invoke(setPointShortcut, event, { ...envelope, input: "Alt+Space" });
      expect(setShortcut).toHaveBeenCalledWith("Alt+Space");
      const next = handlers.invoke(setPointEnabled, custom, { ...envelope, input: false });
      expect(setEnabled).toHaveBeenCalledWith(false);
      expect(next).toMatchObject({ enabled: false });
      for (const listener of listeners) listener(disabled);
      expect(event.sender.send).toHaveBeenCalledWith(pointSettingsChanged, next);
      expect(custom.sender.send).toHaveBeenCalledWith(pointSettingsChanged, next);
      Object.assign(event.sender.mainFrame, { url: "https://other.test" });
      for (const listener of listeners) listener(pointState);
      expect(event.sender.send).toHaveBeenCalledOnce();
    } finally {
      handlers.unregister();
    }
    expect(listeners.size).toBe(0);
  });

  it("bridges telemetry preferences, notice acknowledgement, broadcasts changes, enforces strict renderer payloads, and reports error boundaries", async () => {
    const listeners = new Set<
      (state: {
        available: boolean;
        enabled: boolean;
        envDisabledBy: null;
        preferenceEnabled: boolean;
        noticeAcknowledged: boolean;
      }) => void
    >();
    let currentState = {
      available: true,
      enabled: true,
      envDisabledBy: null,
      preferenceEnabled: true,
      noticeAcknowledged: false,
    };
    const record = vi.fn();
    const telemetry = {
      state: () => currentState,
      subscribe: (listener: (state: typeof currentState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setEnabled: vi.fn(async (enabled: boolean) => {
        currentState = {
          ...currentState,
          enabled,
          preferenceEnabled: enabled,
          noticeAcknowledged: true,
        };
        for (const listener of listeners) listener(currentState);
        return currentState;
      }),
      acknowledgeNotice: vi.fn(async () => {
        currentState = { ...currentState, noticeAcknowledged: true };
        for (const listener of listeners) listener(currentState);
        return currentState;
      }),
      record,
    };
    const handlers = registerWith(passwordsPort(), {}, undefined, { telemetry });
    const event = ipcEvent("app://opensteer/settings/general");
    const token = "b".repeat(43);

    try {
      expect(
        handlers.invoke(desktopBridgeChannels.getTelemetry, event, { bridgeToken: token }),
      ).toEqual(currentState);

      await expect(
        handlers.invoke(desktopBridgeChannels.acknowledgeTelemetryNotice, event, {
          bridgeToken: token,
        }),
      ).resolves.toEqual({
        available: true,
        enabled: true,
        envDisabledBy: null,
        preferenceEnabled: true,
        noticeAcknowledged: true,
      });

      await expect(
        handlers.invoke(desktopBridgeChannels.setTelemetryEnabled, event, {
          bridgeToken: token,
          input: false,
        }),
      ).resolves.toEqual({
        available: true,
        enabled: false,
        envDisabledBy: null,
        preferenceEnabled: false,
        noticeAcknowledged: true,
      });
      expect(event.sender.send).toHaveBeenCalledWith(desktopBridgeChannels.telemetryChanged, {
        available: true,
        enabled: false,
        envDisabledBy: null,
        preferenceEnabled: false,
        noticeAcknowledged: true,
      });

      handlers.invoke(desktopBridgeChannels.recordTelemetry, event, {
        bridgeToken: token,
        input: { name: "onboarding_step", properties: { step: "ai", action: "viewed" } },
      });
      expect(record).toHaveBeenCalledWith({
        name: "onboarding_step",
        properties: { step: "ai", action: "viewed" },
      });

      expect(() =>
        handlers.invoke(desktopBridgeChannels.recordTelemetry, event, {
          bridgeToken: token,
          input: {
            name: "onboarding_step",
            properties: { step: "ai", action: "viewed", extra: "forbidden" },
          },
        }),
      ).toThrow();

      handlers.invoke(desktopBridgeChannels.reportRendererFailure, event, {
        bridgeToken: token,
        input: {
          componentFrames: ["at Setup (app://opensteer/assets/app.js:1:2)"],
          errorFrames: ["at render (app.js:3:4)"],
          errorName: "TypeError",
        },
      });
      expect(record).toHaveBeenCalledWith({
        name: "runtime_error",
        properties: { component: "renderer", code: "error_boundary" },
      });
    } finally {
      handlers.unregister();
    }
  });
});

const readyStatus = {
  availability: "available",
  broker: { agentSignIns: "on", personFill: "off", personSave: "off", vault: "ready" },
  development: false,
} as const satisfies DesktopPasswordsStatus;

function passwordsPort(status: DesktopPasswordsStatus = readyStatus) {
  const calls: string[] = [];
  const listeners = new Set<(status: DesktopPasswordsStatus) => void>();
  return {
    calls,
    notify: (next: DesktopPasswordsStatus) => {
      for (const listener of listeners) listener(next);
    },
    port: {
      open: async () => {
        calls.push("open");
      },
      signIns: {
        get: () => ({ stage: "gone" as const }),
        approve: async () => ({ ok: true as const }),
        subscribe: () => () => undefined,
      },
      status: async () => {
        calls.push("status");
        return status;
      },
      subscribe: (listener: (status: DesktopPasswordsStatus) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

function registerWith(
  passwords: ReturnType<typeof passwordsPort>,
  computerUse: Partial<Parameters<typeof registerDesktopBridge>[0]["computerUse"]> = {},
  log?: Parameters<typeof registerDesktopBridge>[0]["log"],
  overrides: Partial<Parameters<typeof registerDesktopBridge>[0]> = {},
) {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>();
  const unregister = registerDesktopBridge({
    ...(log ? { log } : {}),
    downloads: {
      snapshot: () => ({ downloads: [] }),
      subscribe: () => () => undefined,
      open: async () => ({ status: "missing" }),
      show: () => ({ status: "missing" }),
      cancel: () => ({ status: "missing" }),
    },
    localVisibility: { getSnapshot: () => true, subscribe: () => () => undefined },
    access: { ...accessOperationMocks(), snapshot, subscribe: vi.fn(() => () => undefined) },
    agentPhone: agentPhone(),
    bridgeToken: "b".repeat(43),
    computerApps: {
      dragIcon: async () => {
        throw new Error("not part of this test");
      },
      setup: computerAppSetupUnused,
    },
    computerUse: {
      onActivationError: () => undefined,

      closePermissionsPanel: async () => undefined,
      openPermissionsPanel: async () => undefined,
      openSystemSettings: async () => undefined,
      permissions: async () => ({ accessibility: "denied", screenRecording: "denied" }) as const,
      requestPermissions: async () =>
        ({ accessibility: "granted", screenRecording: "granted" }) as const,
      verifyBundledHelper: async () => undefined,
      ...computerUse,
    },
    fullDiskAccess: fullDiskAccess(),
    hostTransport: hostTransport(),
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: (channel) => handlers.delete(channel),
    },
    passwords: passwords.port,

    notifications: { openSettings: vi.fn(async () => undefined) },
    tailscale: tailscalePort(),
    portal: {
      openAuthorization: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
      pickFolder: vi.fn(async () => null),
    },
    runner: runnerController(),
    ...overrides,
  });
  return {
    invoke: (channel: string, event: IpcMainInvokeEvent, envelope: unknown) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler(event, envelope);
    },
    passwords,
    unregister,
  };
}

function accessOperationMocks() {
  const operation = () => vi.fn(async () => undefined);
  return {
    addDirect: operation(),
    addThisMac: vi.fn(async () => ({ opened: true })),
    cancel: operation(),
    checkDeployments: operation(),
    connectPrivate: operation(),
    createPersonalDeployment: operation(),
    deploymentPolicy: vi.fn(() => undefined),
    linkPersonal: operation(),
    reauthorize: operation(),
    refreshDirectory: operation(),
    reopenSignIn: operation(),
    retry: operation(),
    select: operation(),
    signIn: operation(),
    signInLink: vi.fn((): string | null => "https://account.opensteer.test/oauth/authorize"),
    signOut: operation(),
    unlinkPersonal: operation(),
  };
}

function snapshot(revision = 1) {
  return DeploymentAccessSnapshotSchema.parse({
    account: { available: true, status: "signed-out" },
    deployments: [],
    directoryFailure: null,
    personalAccountLink: {
      account: null,
      deploymentId: null,
      displayName: null,
      status: "unavailable",
      unlinkStep: null,
    },
    personalSetup: null,
    revision,
    selectedDeploymentId: null,
    unavailable: [],
  });
}

function tailscalePort() {
  return {
    share: vi.fn(async () => ({ ok: true as const, origin: "https://studio.tailnet.ts.net" })),
    status: vi.fn(async () => ({ state: "not-installed" as const })),
  };
}

function runnerController() {
  const listeners = new Set<() => void>();
  const status = (deploymentId: ReturnType<typeof createId<"deployment">>) => ({
    available: true,
    computerName: "Studio Mac",
    deploymentId,
    platform: "macos" as const,
    runner: {
      detail: "This Mac isn’t one of this Opensteer’s devices.",
      enrolled: false,
      environmentId: null,
      runnerId: null,
      state: "disabled" as const,
    },
    schemaVersion: 5 as const,
  });
  return {
    prepareDeviceSetup: vi.fn(async () => ({
      runnerId: createId("runner"),
      publicKeyPem: "preview-key",
    })),
    accountSignOutPreview: vi.fn(async () => []),
    setUpDevice: vi.fn(async (input) => status(input.deploymentId)),
    presenceSigner: vi.fn(async () => null),
    leaveDeployment: vi.fn(async () => undefined),
    retryDeviceConnection: vi.fn(async () => undefined),
    recheckEngines: vi.fn(),
    notify: () => {
      for (const listener of listeners) listener();
    },
    status: vi.fn(async (deploymentId) => status(deploymentId)),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
}

function hostTransport(deploymentId = createId("deployment")) {
  return {
    cancelRequest: vi.fn(),
    closeSocketsForOwner: vi.fn(),
    closeWebSocket: vi.fn(),
    current: vi.fn(
      async () =>
        ({ resolved: { deploymentId } }) as unknown as Awaited<
          ReturnType<DesktopHostTransport["current"]>
        >,
    ),
    integrationAuthorizationOrigin: vi.fn(async () => "https://host.example.test"),
    openMediaPort: vi.fn(async () => undefined),
    openWebSocket: vi.fn(),
    sendWebSocket: vi.fn(),
  };
}

function agentPhone() {
  return { chooseUsbDevice: vi.fn(), readArtifact: vi.fn(async () => null) };
}

function fullDiskAccess() {
  return {
    check: vi.fn(async () => false),
    closePanel: vi.fn(async () => undefined),
    request: vi.fn(async () => undefined),
  };
}

function ipcEvent(url: string): IpcMainInvokeEvent {
  const mainFrame = { url };
  return {
    sender: {
      id: 7,
      isDestroyed: () => false,
      mainFrame,
      once: vi.fn(),
      removeListener: vi.fn(),
      send: vi.fn(),
    },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

describe("a Home's own UI", () => {
  const envelope = { bridgeToken: "b".repeat(43) };
  const homeId = createId("deployment");
  const otherId = createId("deployment");
  const homeOrigin = desktopHomeUiOrigin(homeId);
  const settle = async (call: () => unknown): Promise<unknown> => {
    try {
      return await call();
    } catch (error) {
      return error;
    }
  };
  const servedHome = (origin: string | null = homeOrigin) => ({
    admits: vi.fn((candidate: string) => candidate === origin),
    booted: vi.fn(),
  });
  const row = (id: string, name: string) => ({
    activeOrigin: `https://${name}.example.test`,
    canonicalOrigin: `https://${name}.example.test`,
    id,
    kind: "personal",
    lastUsedAt: null,
    name,
    onThisComputer: false,
    access: "native",
    routes: [{ kind: "canonical", origin: `https://${name}.example.test`, selected: true }],
    availableActions: [],
    failure: null,
    source: "account",
    status: "connected",
    statusInfo: { reason: null, status: "ready" },
  });
  const accountSnapshot = (revision = 1) =>
    DeploymentAccessSnapshotSchema.parse({
      account: {
        available: true,
        status: "signed-in",
        email: "person@example.test",
        issuer: "https://accounts.example.test",
        subject: "person",
      },
      deployments: [row(homeId, "home"), row(otherId, "other")],
      directoryFailure: null,
      personalAccountLink: {
        account: { issuer: "https://accounts.example.test", subject: "person" },
        deploymentId: otherId,
        displayName: "Studio",
        status: "linked",
        unlinkStep: null,
      },
      personalSetup: null,
      revision,
      selectedDeploymentId: homeId,
      unavailable: [
        {
          deploymentId: createId("deployment"),
          name: "Off",
          reason: "host-unavailable",
        },
      ],
    });

  it("binds Point to the workspace and the Home that published its UI", async () => {
    const home = ipcEvent(homeOrigin + "/");
    const pointSubscription = vi.fn();
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      homeUi: servedHome(),
      isWorkspaceContents: (sender) => sender === home.sender,
      pointSubscription,
    });
    const input = { action: "listen", deploymentId: homeId, generation: crypto.randomUUID() };
    const listen = (event: IpcMainInvokeEvent, deploymentId = homeId) =>
      handlers.invoke(desktopBridgeChannels.pointSubscription, event, {
        ...envelope,
        input: { ...input, deploymentId },
      });
    try {
      expect(await settle(() => listen(ipcEvent(homeOrigin + "/")))).toBeInstanceOf(Error);
      expect(await settle(() => listen(home, otherId))).toBeInstanceOf(Error);
      await listen(home);
      expect(pointSubscription).toHaveBeenCalledExactlyOnceWith(home.sender, input);
    } finally {
      handlers.unregister();
    }
  });

  it("can use the desktop bridge for ordinary device settings", async () => {
    const access = { ...accessOperationMocks(), snapshot, subscribe: vi.fn(() => () => undefined) };
    const homeUi = servedHome();
    const relaunchApp = vi.fn();
    const update = {
      status: "available",
      channel: "stable",
      latestVersion: "0.1.397",
      currentVersion: "0.1.396",
      availableVersion: "0.1.397",
      downloadPercent: null,
      failed: null,
    } as const;
    const updates = {
      state: () => update,
      subscribe: () => () => undefined,
      setChannel: vi.fn(async () => update),
      update: vi.fn(async () => update),
    };
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      access,
      homeUi,
      relaunchApp,
      updates,
    });
    const home = ipcEvent(`${homeOrigin}/settings/general`);
    try {
      // This app's account, its own updates, Passwords, macOS grants, device asks, relaunching.
      await handlers.invoke(desktopBridgeChannels.signIn, home, envelope);
      expect(access.signIn).toHaveBeenCalledOnce();
      expect(await handlers.invoke(desktopBridgeChannels.getUpdate, home, envelope)).toEqual(
        update,
      );
      expect(
        await handlers.invoke(desktopBridgeChannels.runUpdate, home, {
          ...envelope,
          input: "install",
        }),
      ).toEqual(update);
      expect(updates.update).toHaveBeenCalledExactlyOnceWith("install");
      await handlers.invoke(desktopBridgeChannels.setUpdateChannel, home, {
        ...envelope,
        input: "beta",
      });
      expect(updates.setChannel).toHaveBeenCalledExactlyOnceWith("beta");
      expect(
        await handlers.invoke(desktopBridgeChannels.getPasswordsStatus, home, envelope),
      ).toEqual({ ok: true, value: readyStatus });
      expect(
        await handlers.invoke(desktopBridgeChannels.getComputerUsePermissions, home, envelope),
      ).toEqual({ accessibility: "denied", screenRecording: "denied" });
      expect(await handlers.invoke(desktopBridgeChannels.getDeviceAsks, home, envelope)).toEqual({
        asks: [],
      });
      await handlers.invoke(desktopBridgeChannels.relaunchApp, home, envelope);
      expect(relaunchApp).toHaveBeenCalledOnce();
      // Every one of those calls showed the build started.
      expect(homeUi.booted).toHaveBeenCalledWith(homeOrigin);
    } finally {
      handlers.unregister();
    }
  });

  it("only allows the built-in settings to change the login policy", async () => {
    const setLockedUse = vi.fn(async () => ({ state: "disabled" as const, detail: null }));
    const handlers = registerWith(passwordsPort(), { setLockedUse }, undefined, {
      homeUi: servedHome(),
    });
    const home = ipcEvent(`${homeOrigin}/settings/general`);
    const stock = ipcEvent("app://opensteer/settings/general");
    try {
      expect(
        await handlers.invoke(desktopBridgeChannels.getComputerUseLockedUse, home, envelope),
      ).toMatchObject({ state: "unavailable" });
      for (const enabled of [true, false]) {
        const request = { ...envelope, input: { enabled } };
        await expect(
          handlers.invoke(desktopBridgeChannels.setComputerUseLockedUse, home, request),
        ).rejects.toThrow("built-in Opensteer settings");
      }
      expect(setLockedUse).not.toHaveBeenCalled();
      await handlers.invoke(desktopBridgeChannels.setComputerUseLockedUse, stock, {
        ...envelope,
        input: { enabled: false },
      });
      expect(setLockedUse).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      handlers.unregister();
    }
  });

  it("preserves channel parity outside the local login policy", async () => {
    const answers = async (url: string) => {
      const handlers = registerWith(passwordsPort(), {}, undefined, { homeUi: servedHome() });
      const event = ipcEvent(url);
      const said = new Map<string, unknown>();
      try {
        for (const [name, channel] of Object.entries(desktopBridgeChannels)) {
          if (
            channel === desktopBridgeChannels.getComputerUseLockedUse ||
            channel === desktopBridgeChannels.setComputerUseLockedUse
          )
            continue;
          const outcome = await settle(() => handlers.invoke(channel, event, envelope));
          said.set(name, outcome instanceof Error ? outcome.message : outcome);
        }
      } finally {
        handlers.unregister();
      }
      return said;
    };
    const [asHome, asStock] = await Promise.all([
      answers(`${homeOrigin}/settings/general`),
      answers("app://opensteer/settings/general"),
    ]);
    expect(asHome.size).toBeGreaterThan(150);
    for (const [name, said] of asHome) expect(said, name).toEqual(asStock.get(name));
  });

  it("still needs the capability, the main frame, an app origin and the Home's UI the window shows", async () => {
    const handlers = registerWith(passwordsPort(), {}, undefined, { homeUi: servedHome() });
    try {
      for (const [event, input] of [
        [ipcEvent(`${homeOrigin}/`), { bridgeToken: "x".repeat(43) }],
        [ipcEvent(`${homeOrigin}.evil/`), envelope],
        [ipcEvent("app://home-ui/"), envelope],
        [ipcEvent(`https://${homeOrigin.slice("app://".length)}/`), envelope],
        [ipcEvent(`${homeOrigin}:1/`), envelope],
        // Another Home's UI, or one the window no longer shows, holds nothing.
        [ipcEvent(`${desktopHomeUiOrigin(otherId)}/`), envelope],
      ] as const)
        expect(
          await settle(() =>
            handlers.invoke(desktopBridgeChannels.getDeploymentAccessSnapshot, event, input),
          ),
          event.senderFrame?.url,
        ).toBeInstanceOf(Error);
      const framed = ipcEvent(`${homeOrigin}/`);
      Object.assign(framed, { senderFrame: { url: `${homeOrigin}/` } });
      expect(
        await settle(() =>
          handlers.invoke(desktopBridgeChannels.getDeploymentAccessSnapshot, framed, envelope),
        ),
      ).toBeInstanceOf(Error);
    } finally {
      handlers.unregister();
    }
    const unserved = registerWith(passwordsPort(), {}, undefined, { homeUi: servedHome(null) });
    const none = registerWith(passwordsPort());
    try {
      for (const handlers of [unserved, none])
        expect(
          await settle(() =>
            handlers.invoke(
              desktopBridgeChannels.getDeploymentAccessSnapshot,
              ipcEvent(`${homeOrigin}/`),
              envelope,
            ),
          ),
        ).toBeInstanceOf(Error);
    } finally {
      unserved.unregister();
      none.unregister();
    }
  });

  it("reads this app's places whole, as Opensteer's own UI does", async () => {
    const full = accountSnapshot();
    const listeners = new Set<(next: typeof full) => void>();
    const access = {
      ...accessOperationMocks(),
      snapshot: () => full,
      subscribe: vi.fn((listener: (next: typeof full) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    };
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      access,
      homeUi: servedHome(),
    });
    const home = ipcEvent(`${homeOrigin}/`);
    const stock = ipcEvent("app://opensteer/");
    try {
      // The account, every place and this computer's setup: what a place switcher draws.
      for (const event of [home, stock])
        expect(
          await handlers.invoke(desktopBridgeChannels.getDeploymentAccessSnapshot, event, envelope),
        ).toEqual(full);
      const next = accountSnapshot(2);
      for (const listener of listeners) listener(next);
      for (const event of [home, stock])
        expect(event.sender.send).toHaveBeenCalledExactlyOnceWith(
          desktopBridgeChannels.deploymentAccessSnapshotChanged,
          next,
        );
    } finally {
      handlers.unregister();
    }
  });

  it("names only its own Home in what it asks", async () => {
    const runner = runnerController();
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      runner,
      homeUi: servedHome(),
    });
    const home = ipcEvent(`${homeOrigin}/`);
    try {
      await handlers.invoke(desktopBridgeChannels.getLocalExecutionStatus, home, {
        ...envelope,
        input: { deploymentId: homeId },
      });
      for (const input of [
        { deploymentId: otherId },
        { target: { deploymentId: otherId } },
        { expectedDeploymentId: otherId },
      ])
        expect(
          await settle(() =>
            handlers.invoke(desktopBridgeChannels.getLocalExecutionStatus, home, {
              ...envelope,
              input,
            }),
          ),
        ).toBeInstanceOf(Error);

      // It joins and removes this computer as a device of its own Home, and of no other.
      const membership = [
        ["setUpDevice", runner.setUpDevice, { runnerName: "Studio Mac" }],
        ["prepareDeviceSetup", runner.prepareDeviceSetup, { runnerName: "Studio Mac" }],
        ["leaveDeployment", runner.leaveDeployment, {}],
        ["retryDeviceConnection", runner.retryDeviceConnection, {}],
      ] as const;
      for (const [name, operation, rest] of membership) {
        expect(
          await settle(() =>
            handlers.invoke(desktopBridgeChannels[name], home, {
              ...envelope,
              input: { ...rest, deploymentId: otherId },
            }),
          ),
          name,
        ).toBeInstanceOf(Error);
        expect(operation, name).not.toHaveBeenCalled();
        await handlers.invoke(desktopBridgeChannels[name], home, {
          ...envelope,
          input: { ...rest, deploymentId: homeId },
        });
        expect(operation, name).toHaveBeenCalledExactlyOnceWith({ ...rest, deploymentId: homeId });
      }
      // Opensteer's own UI names whichever of the person's Homes it is asked about.
      await handlers.invoke(desktopBridgeChannels.leaveDeployment, ipcEvent("app://opensteer/"), {
        ...envelope,
        input: { deploymentId: otherId },
      });
      expect(runner.leaveDeployment).toHaveBeenLastCalledWith({ deploymentId: otherId });
    } finally {
      handlers.unregister();
    }
  });

  it("pushes to the document that asked, and not to the one that replaces it", async () => {
    const full = accountSnapshot();
    const listeners = new Set<(next: typeof full) => void>();
    const passwords = passwordsPort();
    const handlers = registerWith(passwords, {}, undefined, {
      access: {
        ...accessOperationMocks(),
        snapshot: () => full,
        subscribe: vi.fn((listener: (next: typeof full) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
      },
      homeUi: servedHome(),
    });
    const stock = ipcEvent("app://opensteer/settings/passwords");
    const fire = (name: string) => {
      const once = stock.sender.once as unknown as Mock<
        (eventName: string, listener: () => void) => void
      >;
      for (const [eventName, listener] of once.mock.calls) if (eventName === name) listener();
    };
    try {
      await handlers.invoke(desktopBridgeChannels.getDeploymentAccessSnapshot, stock, envelope);
      await handlers.invoke(desktopBridgeChannels.getPasswordsStatus, stock, envelope);
      const push = () => {
        for (const listener of listeners) listener(accountSnapshot(2));
        passwords.notify(readyStatus);
      };
      push();
      expect(stock.sender.send).toHaveBeenCalledTimes(2);
      // The window shows a Home's own UI now: the stock document's subscriptions end with it.
      (stock.sender.mainFrame as { url: string }).url = `${homeOrigin}/`;
      fire("did-navigate");
      push();
      expect(stock.sender.send).toHaveBeenCalledTimes(2);
    } finally {
      handlers.unregister();
    }
  });

  it("opens a selected interface only for the workspace and its own Home", async () => {
    const stock = ipcEvent("app://opensteer/settings/general");
    const home = ipcEvent(homeOrigin + "/");
    const openHomeUi = vi.fn(async () => "opened" as const);
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      homeUi: servedHome(),
      isWorkspaceContents: (sender) => sender === stock.sender || sender === home.sender,
      interfaceWindow: { openHomeUi, standardUiReason: () => "unsaved" },
    });
    const input = { deploymentId: homeId, buildId: `uib_${crypto.randomUUID()}` };
    const open = (event: IpcMainInvokeEvent, target = input) =>
      handlers.invoke(desktopBridgeChannels.openHomeUi, event, { ...envelope, input: target });
    try {
      expect(
        await handlers.invoke(desktopBridgeChannels.standardUiReason, stock, {
          ...envelope,
          input,
        }),
      ).toBe("unsaved");
      expect(await open(stock)).toBe("opened");
      expect(openHomeUi).toHaveBeenCalledWith(input);
      await expect(open(ipcEvent("app://opensteer/"))).rejects.toThrow();
      await expect(open(home, { ...input, deploymentId: otherId })).rejects.toThrow();
      await expect(open(stock, { ...input, buildId: "unknown" })).rejects.toThrow();
      expect(openHomeUi).toHaveBeenCalledOnce();
    } finally {
      handlers.unregister();
    }
  });

  it("opens Opensteer's own UI at a same-origin path only", async () => {
    const openStandardUi = vi.fn(async () => undefined);
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      openStandardUi,
      homeUi: servedHome(),
    });
    const home = ipcEvent(`${homeOrigin}/settings`);
    try {
      await handlers.invoke(desktopBridgeChannels.openStandardUi, home, {
        ...envelope,
        input: { path: "/settings/passwords?from=home#top" },
      });
      await handlers.invoke(desktopBridgeChannels.openStandardUi, home, {
        ...envelope,
        input: {},
      });
      expect(openStandardUi.mock.calls).toEqual([
        ["/settings/passwords?from=home#top"],
        [undefined],
      ]);
      for (const path of ["//evil.test/x", "https://evil.test/", "/\\evil", "settings", "/a b"])
        expect(
          await settle(() =>
            handlers.invoke(desktopBridgeChannels.openStandardUi, home, {
              ...envelope,
              input: { path },
            }),
          ),
          path,
        ).toBeInstanceOf(Error);
      expect(openStandardUi).toHaveBeenCalledTimes(2);
    } finally {
      handlers.unregister();
    }
  });

  it("counts any admitted bridge call as booted and drops subscriptions and sockets on render-process-gone", async () => {
    const homeUi = servedHome();
    const transport = hostTransport(homeId);
    transport.openWebSocket.mockResolvedValue({
      connectionId: `desktop_host_socket_${crypto.randomUUID()}`,
    });
    const visibilityListeners = new Set<(visible: boolean) => void>();
    const handlers = registerWith(passwordsPort(), {}, undefined, {
      homeUi,
      hostTransport: transport,
      localVisibility: {
        getSnapshot: () => true,
        subscribe: (listener) => {
          visibilityListeners.add(listener);
          return () => visibilityListeners.delete(listener);
        },
      },
    });
    const home = ipcEvent(`${homeOrigin}/`);
    try {
      // A bridge call other than getDeploymentAccessSnapshot still counts as booted, and forwards documentToken.
      expect(await handlers.invoke(desktopBridgeChannels.getLocalVisibility, home, envelope)).toBe(
        true,
      );
      expect(homeUi.booted).toHaveBeenCalledExactlyOnceWith(homeOrigin);
      homeUi.booted.mockClear();
      expect(
        await handlers.invoke(desktopBridgeChannels.getLocalVisibility, home, {
          ...envelope,
          documentToken: "doc-token-1",
        }),
      ).toBe(true);
      expect(homeUi.booted).toHaveBeenCalledExactlyOnceWith(homeOrigin, "doc-token-1");

      // A detached main frame is refused even if it still matches sender.mainFrame.
      const detached = ipcEvent(`${homeOrigin}/`);
      (detached.senderFrame as { detached?: boolean }).detached = true;
      expect(
        await settle(() =>
          handlers.invoke(desktopBridgeChannels.getLocalVisibility, detached, envelope),
        ),
      ).toBeInstanceOf(Error);

      await handlers.invoke(desktopBridgeChannels.openHostWebSocket, home, {
        ...envelope,
        input: { expectedDeploymentId: homeId, path: "/v1/realtime" },
      });
      // Naming another Home on openHostWebSocket is refused explicitly without namesOnly.
      expect(
        await settle(() =>
          handlers.invoke(desktopBridgeChannels.openHostWebSocket, home, {
            ...envelope,
            input: { expectedDeploymentId: otherId, path: "/v1/realtime" },
          }),
        ),
      ).toBeInstanceOf(Error);

      // render-process-gone ends subscriptions and closes Host sockets for that document.
      const once = home.sender.once as unknown as Mock<(name: string, fn: () => void) => void>;
      for (const [name, fn] of once.mock.calls) if (name === "render-process-gone") fn();
      expect(transport.closeSocketsForOwner).toHaveBeenCalledWith(home.sender.id);
      for (const listener of visibilityListeners) listener(false);
      expect(home.sender.send).not.toHaveBeenCalled();
    } finally {
      handlers.unregister();
    }
  });

  it("pushes this app's status to it while it is the window's UI, never once revoked, and scopes downloads per Home", async () => {
    let admitted: string | null = homeOrigin;
    const homeUi = {
      admits: vi.fn((origin: string) => origin === admitted),
      booted: vi.fn(),
    };
    const telemetryState = {
      available: true,
      enabled: false,
      envDisabledBy: null,
      noticeAcknowledged: true,
      preferenceEnabled: false,
    };
    const downloadListeners = new Set<(snapshot: { downloads: unknown[] }) => void>();
    const telemetryListeners = new Set<(state: typeof telemetryState) => void>();
    const visibilityListeners = new Set<(visible: boolean) => void>();
    const deviceAskListeners = new Set<(asks: readonly never[]) => void>();
    const updateState = {
      status: "available",
      channel: "stable",
      latestVersion: "0.1.397",
      currentVersion: "0.1.396",
      availableVersion: "0.1.397",
      downloadPercent: null,
      failed: null,
    } as const;
    const updateListeners = new Set<(state: typeof updateState) => void>();
    const passwords = passwordsPort();
    const downloads = {
      snapshot: vi.fn((deploymentId?: string) => ({
        downloads:
          deploymentId === homeId
            ? [
                {
                  id: "00000000-0000-4000-8000-00000000000a",
                  filename: "home.txt",
                  site: "home.test",
                  state: "completed" as const,
                  receivedBytes: 10,
                  totalBytes: 10,
                },
              ]
            : [
                {
                  id: "00000000-0000-4000-8000-00000000000a",
                  filename: "home.txt",
                  site: "home.test",
                  state: "completed" as const,
                  receivedBytes: 10,
                  totalBytes: 10,
                },
                {
                  id: "00000000-0000-4000-8000-00000000000b",
                  filename: "other.txt",
                  site: "other.test",
                  state: "completed" as const,
                  receivedBytes: 20,
                  totalBytes: 20,
                },
              ],
      })),
      subscribe: vi.fn((fn: (snapshot: { downloads: unknown[] }) => void) => {
        downloadListeners.add(fn);
        return () => downloadListeners.delete(fn);
      }),
      open: vi.fn(async () => ({ status: "done" as const })),
      show: vi.fn(() => ({ status: "done" as const })),
      cancel: vi.fn(() => ({ status: "done" as const })),
    };
    const handlers = registerWith(passwords, {}, undefined, {
      homeUi,
      downloads,
      telemetry: {
        state: () => telemetryState,
        subscribe: (fn) => {
          telemetryListeners.add(fn);
          return () => telemetryListeners.delete(fn);
        },
        setEnabled: async () => telemetryState,
        acknowledgeNotice: async () => telemetryState,
        record: () => undefined,
      },
      localVisibility: {
        getSnapshot: () => true,
        subscribe: (fn) => {
          visibilityListeners.add(fn);
          return () => visibilityListeners.delete(fn);
        },
      },
      deviceAsks: {
        activeAsks: () => [],
        subscribe: (fn) => {
          deviceAskListeners.add(fn);
          return () => deviceAskListeners.delete(fn);
        },
        openSystemSettings: async () => false,
        dismiss: () => undefined,
      },
      updates: {
        state: () => updateState,
        subscribe: (fn) => {
          updateListeners.add(fn);
          return () => updateListeners.delete(fn);
        },
        setChannel: async () => updateState,
        update: async () => updateState,
      },
    });
    const home = ipcEvent(`${homeOrigin}/`);
    try {
      // Downloads calls from Home UI pass homeId; stock passes undefined.
      const homeDl = await handlers.invoke(desktopBridgeChannels.getDownloads, home, envelope);
      expect(homeDl).toMatchObject({ downloads: [{ filename: "home.txt" }] });
      expect(downloads.snapshot).toHaveBeenLastCalledWith(homeId);
      await handlers.invoke(desktopBridgeChannels.openDownload, home, {
        ...envelope,
        input: { id: "00000000-0000-4000-8000-00000000000a" },
      });
      expect(downloads.open).toHaveBeenCalledWith("00000000-0000-4000-8000-00000000000a", homeId);

      for (const name of [
        "getTelemetry",
        "getLocalVisibility",
        "getPasswordsStatus",
        "getDeviceAsks",
        "getUpdate",
      ] as const)
        await handlers.invoke(desktopBridgeChannels[name], home, envelope);

      // Push while admitted delivers Home-scoped downloads snapshot.
      for (const fn of downloadListeners) fn(downloads.snapshot());
      expect(home.sender.send).toHaveBeenCalledWith(desktopBridgeChannels.downloadsChanged, {
        downloads: [expect.objectContaining({ filename: "home.txt" })],
      });

      // What the update button, Passwords and device asks draw from reaches it as it changes.
      const pushAppStatus = () => {
        passwords.notify(readyStatus);
        for (const fn of deviceAskListeners) fn([]);
        for (const fn of updateListeners) fn(updateState);
      };
      pushAppStatus();
      for (const [channel, value] of [
        [desktopBridgeChannels.passwordsStatusChanged, readyStatus],
        [desktopBridgeChannels.deviceAsksChanged, { asks: [] }],
        [desktopBridgeChannels.updateChanged, updateState],
      ] as const)
        expect(home.sender.send).toHaveBeenCalledWith(channel, value);

      // Revoking the Home UI stops ALL pushes even before did-navigate fires.
      (home.sender.send as unknown as Mock).mockClear();
      admitted = null;
      for (const fn of downloadListeners) fn(downloads.snapshot());
      for (const fn of telemetryListeners) fn(telemetryState);
      for (const fn of visibilityListeners) fn(false);
      pushAppStatus();
      expect(home.sender.send).not.toHaveBeenCalled();
    } finally {
      handlers.unregister();
    }
  });
});

it("scopes frame video to the authorized window and validates the lease and playback flag", async () => {
  const setBrowserScreenAwake = vi.fn();
  const bridge = registerWith(passwordsPort(), {}, undefined, {
    browserPresentation: {} as NonNullable<
      Parameters<typeof registerDesktopBridge>[0]["browserPresentation"]
    >,
    setBrowserScreenAwake,
  });
  const id = crypto.randomUUID();
  const call = async (input: unknown, url = "app://opensteer/") =>
    bridge.invoke(desktopBridgeChannels.browserFrameScreenAwake, ipcEvent(url), {
      bridgeToken: "b".repeat(43),
      input,
    });
  try {
    await expect(call({ id, on: true }, "https://frame.example")).rejects.toThrow();
    await expect(call({ id: "other", on: true })).rejects.toThrow();
    await expect(call({ id, on: "false" })).rejects.toThrow();
    expect(setBrowserScreenAwake).not.toHaveBeenCalled();
    await call({ id, on: true });
    await call({ id, on: false });
    expect(setBrowserScreenAwake.mock.calls).toEqual([
      [7, id, true],
      [7, id, false],
    ]);
  } finally {
    bridge.unregister();
  }
});
