import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { createId, TabIdSchema, WindowIdSchema, type TabId } from "@opensteer/core";
import { TabStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import {
  macOwnerViewVersion,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runnerIntegrationsProtocolVersion,
  type HostIntegrationsComputerUse,
} from "@opensteer/protocol";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import { startBrowserRuntime } from "../browser/browser-runtime.test-support.js";
import { phoneScreen } from "../devices/computer-use-journey.test-support.js";
import { chooseAccess } from "../mcp/device-things.test-support.js";
import { openAuxiliaryStream } from "./computer-apps.test-support.js";
import {
  additionalOwnerSession,
  closed,
  connectCallerMachine,
  connectPrimary,
  dispatchCallerRun,
  enrollmentToken,
  startMachineAccessWireHost,
  type CallerMachine,
  type CallerRun,
  type MachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";
import { ResourceRevisions } from "./personal-resource-revisions.js";

const browserKinds = ["browser-placement", "browser-availability"] as const;
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const windowId = WindowIdSchema.parse(`win_${randomUUID()}`);

/*
 * What every open app is told when a Run ends. Each kind announced makes each app read that list
 * again, so a Run that held no browser announces only the tabs; and since a window or a phone lets
 * go of its Run without a word about tabs, that notice is what takes "used by" off them.
 */
describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)("a finished Run's notices", () => {
  let host: MachineAccessWireHost;
  let caller: CallerMachine;
  const closers: (() => unknown)[] = [];

  beforeEach(async () => {
    const database = await cloneTestDatabase("host");
    closers.unshift(() => database.drop());
    host = await startMachineAccessWireHost(database.url, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    caller = await connectCallerMachine(host, {
      name: "Hosting computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());
  }, 120_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of closers.splice(0)) await close();
  }, 60_000);

  const startRun = () =>
    dispatchCallerRun(host, caller, { key: "finished", title: "Finished Run" });

  /** Ends the Run, and answers the kinds announced by the detach of its browser sessions alone. */
  async function announcedByEnd(run: CallerRun) {
    const { browser } = host.runtime;
    const { bump } = ResourceRevisions.prototype;
    const detach = browser.detachAgentSessionsForBinding.bind(browser);
    const inDetach = new AsyncLocalStorage<true>();
    const announced: PersonalResourceKind[] = [];
    const detaching = vi
      .spyOn(browser, "detachAgentSessionsForBinding")
      .mockImplementation((bindingId) => inDetach.run(true, () => detach(bindingId)));
    vi.spyOn(ResourceRevisions.prototype, "bump").mockImplementation(function (
      this: ResourceRevisions,
      ...kinds
    ) {
      if (inDetach.getStore()) announced.push(...kinds);
      bump.apply(this, kinds);
    });
    await run.complete();
    await vi.waitFor(() => expect(detaching).toHaveBeenCalledExactlyOnceWith(`run:${run.runId}`), {
      timeout: 10_000,
    });
    await detaching.mock.results[0]!.value;
    return announced;
  }

  /** Another device of the owner, showing nothing but the tabs. */
  async function tabsOnlyApp() {
    const { cookie, origin } = await additionalOwnerSession(host);
    const headers = { cookie, origin };
    const read: PersonalResourceKind[] = [];
    const client = new HttpHostClient({
      baseUrl: host.origin,
      fetch: (url, init) => {
        const input = new URL(String(url)).searchParams.get("input");
        const kind = input && (JSON.parse(input) as { kind?: PersonalResourceKind }).kind;
        if (kind) read.push(kind);
        return fetch(url, {
          ...init,
          headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
        });
      },
      webSocketFactory: (url) => new WebSocket(url, { headers }) as unknown as WebSocketClient,
    });
    const stop = client.watchPersonalResource("tab", () => undefined);
    closers.unshift(() => {
      stop();
      client.dispose();
    });
    await client.load();
    return {
      read,
      users: (tabId: TabId) =>
        [...client.getSnapshot().tabs.rows.values()].find((tab) => tab.tabId === tabId)?.usedBy,
    };
  }

  async function markGoesAway(run: CallerRun, tabId: TabId) {
    const app = await tabsOnlyApp();
    host.runtime.tabs.changed(host.ownerId);
    await vi.waitFor(
      () => expect(app.users(tabId)).toEqual([expect.objectContaining({ taskId: run.threadId })]),
      { timeout: 15_000 },
    );
    const announced = await announcedByEnd(run);
    await vi.waitFor(() => expect(app.users(tabId)).toEqual([]), { timeout: 15_000 });
    for (const kind of browserKinds) expect(app.read).not.toContain(kind);
    return announced;
  }

  async function phoneToken(name: string) {
    const answer = await host.api["commands.dispatch"]({
      type: "runner.enrollment.createPhone",
      idempotencyKey: "operated-phone",
      name,
    });
    if (!answer.ok || answer.data.type !== "runner.enrollment.createPhone")
      throw new Error("The phone was not enrolled.");
    return answer.data.token;
  }

  /** A Mac with one window of Notes, or an Android phone, that a Run of this Home operates. */
  async function operated(kind: "window" | "phone", run: CallerRun): Promise<TabId> {
    const runnerId = createId("runner");
    const name = kind === "window" ? "Studio Mac" : "Pixel 8";
    const primary = await connectPrimary(
      host.hostPort,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        ...(kind === "phone" ? { device: { form: "phone", platform: "android" } } : {}),
        modules: {
          integrations: {
            platform: kind === "window" ? "darwin" : "android",
            // An Android phone's app has its own protocol version.
            protocolVersion: kind === "window" ? runnerIntegrationsProtocolVersion : 4,
            ...(kind === "window"
              ? { computerUseVersion: 2, ownerViewVersion: macOwnerViewVersion }
              : {}),
          },
        },
        name,
        runnerId,
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
      {
        token:
          kind === "window"
            ? await enrollmentToken(host, {
                allowedModules: ["integrations"],
                idempotencyKey: "operated-window",
                name,
              })
            : await phoneToken(name),
      },
    );
    closers.unshift(async () => {
      primary.socket.close();
      await closed(primary.socket);
    });
    const { socket, fence } = await openAuxiliaryStream(host.hostPort, primary, "integrations");
    closers.unshift(async () => {
      socket.close();
      await closed(socket);
    });
    const send = (frame: object) =>
      socket.send(JSON.stringify({ ...fence, module: "integrations", ...frame }));
    const window = {
      ref: "notes-window",
      windowId,
      title: "Groceries",
      focused: true,
      main: true,
      minimized: false,
      onScreen: true,
      modal: false,
      current: true,
      frame: { x: 0, y: 0, width: 800, height: 600 },
    };
    socket.on("message", (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as { type: string; requestId: string };
      if (frame.type === "host.integrations.window-resolve")
        send({
          type: "runner.integrations.window-resolved",
          requestId: frame.requestId,
          result: {
            kind: "ok",
            value: { windowId, app: notes, title: window.title, unavailableReason: null },
          },
        });
      if (frame.type !== "host.integrations.computer-use") return;
      const { operation } = frame as unknown as HostIntegrationsComputerUse;
      send({
        type: "runner.integrations.computer-use-result",
        requestId: frame.requestId,
        result: {
          kind: "ok",
          value:
            operation === "bind"
              ? { window }
              : operation === "observe"
                ? { observation: phoneScreen("phone-observation", false, 1) }
                : {},
        },
      });
    });
    send({
      type: "runner.integrations.status",
      apps: [
        {
          definitionId: kind === "window" ? "macos-app" : "android-phone",
          operations: ["observe", "act"].map((operation) => ({
            operation,
            state: "ready",
            detail: null,
            remedy: null,
          })),
        },
      ],
      captureSupported: true,
      ...(kind === "window"
        ? { ownerViewVersion: macOwnerViewVersion }
        : { displayAvailable: true }),
    });
    const deviceId = (await host.store.listDeviceDrivers({})).find(
      (driver) => driver.runnerId === runnerId,
    )!.deviceId;
    await vi.waitFor(() => expect(host.runtime.computerApps.attached(deviceId)).toBe(true));
    // A phone starts switched off; the Mac's enrollment above switched it on.
    if (kind === "phone")
      await chooseAccess(host.store.database, host.ownerId, {
        kind: "device",
        deviceId,
        access: "ask",
      });
    await chooseAccess(
      host.store.database,
      host.ownerId,
      kind === "window"
        ? { kind: "app", deviceId, app: notes, rule: "allow" }
        : { kind: "screen", deviceId, rule: "allow" },
    );
    const tabId = TabIdSchema.parse(`tab_${randomUUID()}`);
    const target = { computerId: deviceId, ownerId: host.ownerId, openedBy: "person" as const };
    const tabs = new TabStore(host.store.database);
    if (kind === "window")
      await tabs.open(
        { ...target, id: tabId, kind, title: window.title, windowId, windowApp: notes },
        "operated-window",
        { kind, computerId: deviceId, windowId },
      );
    else
      await tabs.open({ ...target, id: tabId, kind, title: name }, "operated-phone", {
        kind,
        computerId: deviceId,
      });

    const { computerApps, computerUse } = host.runtime;
    const claims = JSON.parse(
      Buffer.from(run.toolsToken.split(".")[1]!, "base64url").toString(),
    ) as RunToolScope;
    const lease = await computerUse.prepare(
      { deviceId, deviceName: name, ownerUserId: host.ownerId },
      claims,
    );
    const sent = await computerApps.withDeviceAdmission(deviceId, () =>
      kind === "window"
        ? computerUse.sendWindowOperation(
            lease,
            { kind: "app", app: notes, access: "read-write" },
            "bind",
            { windowId: null },
          )
        : computerUse.sendObserve(
            lease,
            { kind: "display", definitionId: "android-phone", access: "read-write" },
            false,
          ),
    );
    const { error } = await sent.settle();
    if (error) throw error;
    return tabId;
  }

  it("announces only the tabs for a Run that never held a browser", async () => {
    const run = await startRun();
    expect(await announcedByEnd(run)).toEqual(["tab"]);
  }, 60_000);

  it("announces the browser lists too for a Run that held a browser, and its mark goes away", async () => {
    const computer = await startBrowserRuntime(
      host.hostPort,
      await enrollmentToken(host, {
        allowedModules: ["browser"],
        idempotencyKey: "held-browser",
        name: "Browser computer",
      }),
      { agentReady: true, personalTabs: true, targetedStreaming: true, uniqueTabs: true },
    );
    closers.unshift(() => computer.close());
    const { browser, tabs } = host.runtime;
    await vi.waitFor(() => expect(browser.available).toBe(true), { timeout: 10_000 });
    const profile = await host.store.createBrowserProfile({
      name: "Personal",
      ownerId: host.ownerId,
      homeRunnerId: computer.runnerId,
      idempotencyKey: "held-profile",
    });
    const { tab } = await tabs.open(
      { kind: "person", ownerId: host.ownerId },
      { kind: "page", profileId: profile.id, url: "https://held.example/" },
      "held-tab",
    );
    const run = await startRun();
    await tabs.bindBrowserScript(
      {
        kind: "browser-binding",
        authority: { agentBindingId: `run:${run.runId}`, ownerId: host.ownerId },
        owner: { kind: "task", threadId: run.threadId },
      },
      tab.tabId,
    );
    // A held tab's release is a notice of its own, so "tab" comes twice here.
    expect(new Set(await markGoesAway(run, tab.tabId))).toEqual(new Set([...browserKinds, "tab"]));
  }, 60_000);

  it.each(["window", "phone"] as const)(
    "takes the mark off a %s its Run used without a word about browsers",
    async (kind) => {
      const run = await startRun();
      const tabId = await operated(kind, run);
      expect(await markGoesAway(run, tabId)).toEqual(["tab"]);
    },
    60_000,
  );
});
