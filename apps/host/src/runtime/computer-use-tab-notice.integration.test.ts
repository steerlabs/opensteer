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
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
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
  type MachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";
import { ResourceRevisions } from "./personal-resource-revisions.js";

const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const windowId = WindowIdSchema.parse(`win_${randomUUID()}`);

describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)("computer-use tab notices", () => {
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

  async function tabsOnlyApp() {
    const { cookie, origin } = await additionalOwnerSession(host);
    const headers = { cookie, origin };
    const client = new HttpHostClient({
      baseUrl: host.origin,
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
        }),
      webSocketFactory: (url) => new WebSocket(url, { headers }) as unknown as WebSocketClient,
    });
    const stop = client.watchPersonalResource("tab", () => undefined);
    closers.unshift(() => {
      stop();
      client.dispose();
    });
    await client.load();
    return {
      tab: (tabId: TabId) =>
        [...client.getSnapshot().tabs.rows.values()].find((tab) => tab.tabId === tabId),
    };
  }

  async function phoneToken(name: string) {
    const answer = await host.api["commands.dispatch"]({
      type: "runner.enrollment.createPhone",
      idempotencyKey: "tab-notice-phone",
      name,
    });
    if (!answer.ok || answer.data.type !== "runner.enrollment.createPhone")
      throw new Error("The phone was not enrolled.");
    return answer.data.token;
  }

  async function openTargetTab(kind: "window" | "phone") {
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
                idempotencyKey: "tab-notice-window",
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
                : operation === "act"
                  ? {
                      error: null,
                      observation: phoneScreen("phone-observation-2", false, 1),
                      performed: ["Waited 10 ms"],
                    }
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
        "tab-notice-window-open",
        { kind, computerId: deviceId, windowId },
      );
    else
      await tabs.open({ ...target, id: tabId, kind, title: name }, "tab-notice-phone-open", {
        kind,
        computerId: deviceId,
      });
    host.runtime.tabs.changed(host.ownerId);
    return { deviceId, name, tabId };
  }

  it.each(["window", "phone"] as const)(
    "updates a connected app when a Run takes up an asleep %s tab",
    async (kind) => {
      const { deviceId, name, tabId } = await openTargetTab(kind);
      const app = await tabsOnlyApp();
      await vi.waitFor(
        () => expect(app.tab(tabId)).toMatchObject({ tabId, state: "asleep", usedBy: [] }),
        { timeout: 15_000 },
      );

      const run = await dispatchCallerRun(host, caller, {
        key: `tab-notice-${kind}`,
        title: `Take up ${kind}`,
      });
      const claims = JSON.parse(
        Buffer.from(run.toolsToken.split(".")[1]!, "base64url").toString(),
      ) as RunToolScope;
      const { computerApps, computerUse } = host.runtime;
      const takeLease = () =>
        computerUse.prepare({ deviceId, deviceName: name, ownerUserId: host.ownerId }, claims);
      const withLease = async <T>(
        action: (lease: Awaited<ReturnType<typeof takeLease>>) => Promise<T>,
      ) => {
        const lease = await takeLease();
        try {
          return await action(lease);
        } finally {
          computerUse.release(lease);
        }
      };

      const sent = await withLease((lease) =>
        computerApps.withDeviceAdmission(deviceId, () =>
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
        ),
      );
      const { error } = await sent.settle();
      if (error) throw error;

      await vi.waitFor(
        () =>
          expect(app.tab(tabId)).toMatchObject({
            tabId,
            state: "open",
            usedBy: [expect.objectContaining({ taskId: run.threadId })],
          }),
        { timeout: 15_000 },
      );

      if (kind === "phone") {
        const bumped: PersonalResourceKind[] = [];
        const { bump } = ResourceRevisions.prototype;
        vi.spyOn(ResourceRevisions.prototype, "bump").mockImplementation(function (
          this: ResourceRevisions,
          ...kinds
        ) {
          bumped.push(...kinds);
          bump.apply(this, kinds);
        });
        const acted = await withLease((lease) =>
          computerApps.withDeviceAdmission(deviceId, () =>
            computerUse.sendAct(
              lease,
              { kind: "display", definitionId: "android-phone", access: "read-write" },
              { actions: [{ type: "wait", ms: 10 }], observationId: "phone-observation" },
              false,
            ),
          ),
        );
        const actResult = await acted.settle();
        if (actResult.error) throw actResult.error;
        expect(bumped).toEqual(["machine"]);
      }
    },
    60_000,
  );
});
