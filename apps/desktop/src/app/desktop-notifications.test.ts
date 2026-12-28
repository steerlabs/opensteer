import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { createId } from "@opensteer/core";
import {
  DesktopCloseHostWebSocketInputSchema,
  DesktopHostWebSocketCommandSchema,
  type DesktopHostWebSocketEvent,
  type DesktopNotificationTarget,
} from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import {
  DesktopNotificationPreferences,
  DesktopNotificationPresenter,
  DesktopNotificationService,
  desktopNotificationSocketOwnerId,
  type DesktopNotificationTransport,
  type DesktopOsNotification,
} from "./desktop-notifications.js";

class FakeOsNotification extends EventEmitter implements DesktopOsNotification {
  readonly title: string;
  readonly body: string;
  shown = false;
  closed = false;

  constructor(input: { readonly title: string; readonly body: string }) {
    super();
    this.title = input.title;
    this.body = input.body;
  }

  show(): void {
    this.shown = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  click(): void {
    this.emit("click");
  }
}

function makeTarget(overrides: Partial<DesktopNotificationTarget> = {}): DesktopNotificationTarget {
  return {
    body: "Ready for your review",
    deploymentId: createId("deployment"),
    messageId: null,
    notificationId: createId("notification"),
    requestId: null,
    threadId: createId("thread"),
    title: "Build finished",
    ...overrides,
  };
}

describe("DesktopNotificationPresenter", () => {
  it("deduplicates by (deploymentId, notificationId) and replaces per (deploymentId, threadId)", () => {
    const created: FakeOsNotification[] = [];
    const activated: DesktopNotificationTarget[] = [];
    const presenter = new DesktopNotificationPresenter({
      createNotification: (input) => {
        const next = new FakeOsNotification(input);
        created.push(next);
        return next;
      },
      isSupported: () => true,
      onActivate: (target) => {
        activated.push(target);
      },
    });

    const deploymentId = createId("deployment");
    const threadId = createId("thread");
    const first = makeTarget({ deploymentId, threadId, title: "First" });
    const second = makeTarget({ deploymentId, threadId, title: "Second" });

    expect(presenter.show(first)).toBe("shown");
    // Same (deploymentId, notificationId) is deduped.
    expect(presenter.show(first)).toBe("shown");
    expect(created).toHaveLength(1);
    expect(created[0]!.shown).toBe(true);
    expect(created[0]!.closed).toBe(false);

    // Newer alert for the same conversation replaces the previous one.
    expect(presenter.show(second)).toBe("shown");
    expect(created).toHaveLength(2);
    expect(created[0]!.closed).toBe(true);
    expect(created[1]!.closed).toBe(false);

    created[1]!.click();
    expect(activated).toEqual([second]);
  });
});

describe("DesktopNotificationService", () => {
  it("opens lightweight /v1/realtime streams when the window is closed, drops the selected Home while open, and stops on session expiry", async () => {
    const homeA = createId("deployment");
    const homeB = createId("deployment");
    let selected: typeof homeA | typeof homeB | null = homeA;
    let signedOutA = false;

    const sockets = new Map<
      string,
      {
        readonly deploymentId: string;
        readonly onEvent: (event: DesktopHostWebSocketEvent) => void;
        readonly sent: string[];
        closed: boolean;
      }
    >();

    const transport: DesktopNotificationTransport = {
      openWebSocket: vi.fn(async (ownerId, input, onEvent, options) => {
        expect(ownerId).toBe(desktopNotificationSocketOwnerId);
        expect(input.path).toBe("/v1/realtime");
        expect(options?.allowBackground).toBe(true);
        const connectionId = `desktop_host_socket_${crypto.randomUUID()}`;
        sockets.set(connectionId, {
          deploymentId: input.expectedDeploymentId,
          onEvent,
          sent: [],
          closed: false,
        });
        return { connectionId };
      }),
      sendWebSocket: vi.fn((ownerId, input) => {
        expect(ownerId).toBe(desktopNotificationSocketOwnerId);
        const parsed = DesktopHostWebSocketCommandSchema.parse(input);
        expect(parsed.type).toBe("text");
        if (parsed.type === "text") {
          sockets.get(parsed.connectionId)?.sent.push(parsed.data);
        }
      }),
      closeWebSocket: vi.fn((ownerId, input) => {
        expect(ownerId).toBe(desktopNotificationSocketOwnerId);
        const parsed = DesktopCloseHostWebSocketInputSchema.parse(input);
        const socket = sockets.get(parsed.connectionId);
        if (socket) socket.closed = true;
      }),
    };

    const shown: DesktopNotificationTarget[] = [];
    const scheduled: Array<{ readonly run: () => void; readonly delayMs: number }> = [];
    const reverifyHome = vi.fn(async () => ({
      currentApiVersion: hostApiVersion + 1,
      capabilities: [],
    }));
    const service = new DesktopNotificationService({
      reverifyHome,
      deployments: () => [
        { deploymentId: homeA, signedOut: signedOutA, currentApiVersion: hostApiVersion - 1 },
        { deploymentId: homeB, signedOut: false },
      ],
      selectedDeploymentId: () => selected,
      presenter: {
        show: (target) => {
          shown.push(target);
          return "shown";
        },
      },
      schedule: (run, delayMs) => {
        const entry = { run, delayMs };
        scheduled.push(entry);
        return () => {
          const index = scheduled.indexOf(entry);
          if (index >= 0) scheduled.splice(index, 1);
        };
      },
      transport,
    });

    // Window is closed at launch: both Homes get lightweight streams.
    service.sync();
    await Promise.resolve();
    expect(sockets.size).toBe(2);

    const [sockAId, sockA] = [...sockets.entries()].find(([, s]) => s.deploymentId === homeA)!;
    sockA.onEvent({ connectionId: sockAId, type: "open" });
    expect(sockA.sent).toHaveLength(1);
    expect(JSON.parse(sockA.sent[0]!)).toMatchObject({
      type: "client.attach",
      apiVersion: hostApiVersion - 1,
      interests: [],
      installed: {},
      notificationsOnly: true,
    });

    const notificationId = createId("notification");
    const threadId = createId("thread");
    sockA.onEvent({
      connectionId: sockAId,
      data: JSON.stringify({
        type: "host.notification",
        notification: {
          body: "Finished the build",
          id: notificationId,
          kind: "reply-published",
          messageId: null,
          occurredAt: "2026-11-29T12:00:00.000Z",
          requestId: null,
          runId: null,
          threadId,
          title: "Done",
        },
      }),
      type: "text",
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      body: "Finished the build",
      deploymentId: homeA,
      notificationId,
      threadId,
      title: "Done",
    });

    // A device-connected notification for another device is shown with kind + deviceId.
    const otherDeviceId = `dev_${"11111111-1111-4111-8111-111111111111"}`;
    const deviceNotificationId = createId("notification");
    sockA.onEvent({
      connectionId: sockAId,
      data: JSON.stringify({
        type: "host.notification",
        notification: {
          body: "Tim's iMac connected",
          deviceId: otherDeviceId,
          id: deviceNotificationId,
          kind: "device-connected",
          messageId: null,
          occurredAt: "2026-11-29T12:01:00.000Z",
          requestId: null,
          runId: null,
          threadId: null,
          title: "Opensteer",
        },
      }),
      type: "text",
    });
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatchObject({
      body: "Tim's iMac connected",
      deploymentId: homeA,
      deviceId: otherDeviceId,
      kind: "device-connected",
      notificationId: deviceNotificationId,
      threadId: null,
      title: "Opensteer",
    });

    const agentConnectionId = createId("agentConnection");
    sockA.onEvent({
      connectionId: sockAId,
      type: "text",
      data: JSON.stringify({
        type: "host.notification",
        notification: {
          id: createId("notification"),
          title: "Opensteer",
          body: "“Helper” can now use “Personal”",
          agentConnectionId,
          kind: "agent-access",
          occurredAt: new Date().toISOString(),
          requestId: null,
          messageId: null,
          runId: null,
          threadId: null,
        },
      }),
    });
    expect(shown.at(-1)).toMatchObject({ agentConnectionId, kind: "agent-access", threadId: null });

    // Opening the window drops the selected Home's background socket while keeping background Home B.
    service.setWindowOpen(true);
    expect(sockA.closed).toBe(true);
    const sockB = [...sockets.values()].find((s) => s.deploymentId === homeB)!;
    expect(sockB.closed).toBe(false);

    // Closing the window immediately restores Home A's background notification stream.
    service.setWindowOpen(false);
    await Promise.resolve();
    const [sockA2Id, sockA2] = [...sockets.entries()]
      .filter(([, s]) => s.deploymentId === homeA)
      .at(-1)!;
    expect(sockA2.closed).toBe(false);

    // Older Host rejecting `notificationsOnly` with 1008 before any frame falls back once to standard attach.
    sockA2.onEvent({ connectionId: sockA2Id, type: "open" });
    sockA2.onEvent({
      code: 1008,
      connectionId: sockA2Id,
      reason: "Invalid realtime message",
      type: "close",
    });
    await Promise.resolve();
    const [sockA3Id, sockA3] = [...sockets.entries()]
      .filter(([, s]) => s.deploymentId === homeA)
      .at(-1)!;
    sockA3.onEvent({ connectionId: sockA3Id, type: "open" });
    expect(JSON.parse(sockA3.sent[0]!)).not.toHaveProperty("notificationsOnly");

    // A refused attach gets exactly one retry after fresh verification.
    sockA3.onEvent({ code: 4011, connectionId: sockA3Id, reason: "unsupported", type: "close" });
    await vi.waitFor(() => expect(sockets.size).toBe(5));
    const [retryId, retry] = [...sockets.entries()].at(-1)!;
    retry.onEvent({ type: "open", connectionId: retryId });
    expect(JSON.parse(retry.sent[0]!)).toMatchObject({ apiVersion: hostApiVersion });
    retry.onEvent({ type: "close", connectionId: retryId, code: 4011, reason: "unsupported" });
    expect(reverifyHome).toHaveBeenCalledExactlyOnceWith(homeA);
    expect(scheduled).toHaveLength(0);

    // Transient disconnect on Home B schedules bounded backoff reconnect.
    const [sockBId] = [...sockets.entries()].find(([, s]) => s.deploymentId === homeB)!;
    sockB.onEvent({ code: 1006, connectionId: sockBId, reason: "", type: "close" });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.delayMs).toBe(2_000);

    signedOutA = true;
    selected = homeB;
    service.dispose();
    expect(scheduled).toHaveLength(0);
  });

  it("persists per-Home mute preferences across restarts and respects them on sync", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opensteer-notif-prefs-"));
    try {
      const filePath = path.join(dir, "notification-preferences.json");
      const home = createId("deployment");
      const prefs = new DesktopNotificationPreferences(filePath);
      await prefs.load();
      expect(prefs.isEnabled(home)).toBe(true);

      await prefs.setEnabled(home, false);
      expect(prefs.isEnabled(home)).toBe(false);

      const reloaded = new DesktopNotificationPreferences(filePath);
      await reloaded.load();
      expect(reloaded.isEnabled(home)).toBe(false);

      await reloaded.setEnabled(home, true);
      expect(reloaded.isEnabled(home)).toBe(true);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
