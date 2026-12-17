import { HostClientRequestError, type HostClient } from "@opensteer/client/host";
import type { HostApiCommandInput } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  IphoneAppId,
  IphoneAppsApproval,
  IphoneApprovalOutcome,
  IphonePendingLeave,
  IphonePermission,
} from "../platform/iphone-apps.js";
import {
  IphoneAppsController,
  type DeliverLeave,
  type IphoneAppsTiming,
  type LeaveDelivery,
  type NativePhoneEnrollment,
} from "./controller.js";
import type { RemovedFile, RemovedFrom } from "./removed-file.js";
import type { ShownApproval, ShownApprovalsFile } from "./shown-approvals-file.js";
import { createFakeIphoneApps, type FakeIphoneApps } from "./fake-bridge.js";
import { addIphoneFailureText, iphoneNotTold, iphoneStatusLine } from "./model.js";

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const otherDeploymentId = "dep_0192f4a1-4444-4000-8000-000000000004";
const fast: IphoneAppsTiming = { approvalWaitMs: 50, enrollWaitMs: 50, revokeMs: 50 };
// These cases need pending approvals, even after the calendar date the test was written.
const approvalExpiresAt = new Date(Date.now() + 600_000).toISOString();
const pairing = {
  deploymentId,
  deploymentName: "Mac mini",
  hostInstanceId: "hst_0192f4a1-0000-4000-8000-000000000002",
  hostUrl: "https://mac-mini.example.test",
};

const controllers: IphoneAppsController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.useRealTimers();
});

describe("adding this iPhone", () => {
  it.each(["remote-access-off", "host-mismatch"] as const)(
    "preserves native phone enrollment's %s refusal without exposing the token",
    async (code) => {
      const opened = open({
        enrollNative: async () => {
          throw Object.assign(new Error("This phone cannot do that now."), { code });
        },
      });
      const host = fakeHost();
      await expect(
        opened.controller.add({
          deploymentId,
          hostClient: host.client,
          iphoneAppsAvailable: true,
          name: "Android phone",
        }),
      ).resolves.toEqual({ kind: "failed", failure: { kind: code } });
      expect(opened.fake.device.calls).not.toContain("enroll");
    },
  );
  it("pins the prepared key before issuance and keeps its leave when stop wins the response", async () => {
    const issuance = deferred<ReturnType<typeof mint>>();
    const delivered: IphonePendingLeave[] = [];
    const { controller, fake } = open({
      deliverLeave: async (leave) => {
        delivered.push(leave);
        return "removed";
      },
    });
    const host = fakeHost({ dispatch: () => issuance.promise });
    Object.assign(host.client, { getSnapshot: () => ({ machines: [], devicesAvailable: true }) });
    const adding = controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Phone",
    });
    await vi.waitFor(() => expect(host.sent).toHaveLength(1), { timeout: 1_000 });
    expect(host.sent[0]).toMatchObject({
      preparedIdentity: { runnerId: fake.device.runnerId(), publicKeyPem: "fake-public-key" },
    });
    const issuedRunnerId = fake.device.runnerId();
    const stopped = controller.owner.stop();
    expect(stopped?.left).toBe(true);
    await expect(controller.owner.tellHost(stopped!, null)).resolves.toBe("removed");
    expect(delivered[0]).toMatchObject({
      deploymentId,
      devicesV1: true,
      runnerId: issuedRunnerId,
    });
    issuance.resolve(mint(host.sent[0]!));
    await expect(adding).resolves.toEqual({ kind: "superseded" });
    expect(fake.bridge.getSnapshot().enrollment).toBeNull();
  });

  it("retires uncertain cold-start issuance before minting a replacement", async () => {
    const order: string[] = [];
    const { controller, fake } = open({
      autoConnect: true,
      deliverLeave: async () => {
        order.push("retired");
        return "removed";
      },
    });
    const prepared = await fake.bridge.prepare({ deploymentId });
    await fake.bridge.beginIssuance!({ pairing, devicesV1: true, name: "Phone" });
    const read = fake.bridge.getSnapshot;
    let uncertain = true;
    fake.bridge.getSnapshot = () =>
      uncertain
        ? {
            ...read(),
            enrollment: {
              ...pairing,
              runnerId: prepared.runnerId,
              name: "Phone",
              state: "pending",
              enrollmentId: null,
            },
          }
        : read();
    const leave = fake.bridge.leave;
    fake.bridge.leave = () => {
      uncertain = false;
      return leave();
    };
    const host = fakeHost({
      dispatch: (command) => {
        order.push("minted");
        return mint(command);
      },
    });
    Object.assign(host.client, { getSnapshot: () => ({ machines: [], devicesAvailable: true }) });
    await expect(
      controller.add({
        deploymentId,
        hostClient: host.client,
        iphoneAppsAvailable: true,
        name: "Phone",
      }),
    ).resolves.toMatchObject({ kind: "added" });
    expect(order).toEqual(["retired", "minted"]);
    expect(fake.bridge.getSnapshot().enrollment?.runnerId).not.toBe(prepared.runnerId);
  });

  it("adds through the native phone issuer without receiving or dispatching an enrollment token", async () => {
    const enrollNative: NativePhoneEnrollment = async ({ deploymentId, name }) => {
      opened.fake.device.enrolledTo({ deploymentId, name });
      return { enrollmentId: "ren_native" };
    };
    const opened = open({ enrollNative, devicesV1: false });
    const host = fakeHost();
    await expect(
      opened.controller.add({
        deploymentId,
        hostClient: host.client,
        iphoneAppsAvailable: true,
        name: "Android phone",
      }),
    ).resolves.toMatchObject({ kind: "added" });
    expect(host.commands).toEqual([]);
    expect(opened.fake.device.calls).toEqual(["prepare"]);
    // Cancelled from its Home's page, as that Home is open: one that doesn't keep phones.
    opened.controller.attachHost({ deploymentId, hostClient: host.client });
    await opened.controller.remove({ hostClient: host.client });
    expect(opened.fake.device.calls).toContain("disconnect");
    expect(host.commands).toEqual(["machine.revoke"]);
  });
  it("never adds through a Home's attachment once it ended, until that same one is open again", async () => {
    const { controller, fake } = open({ autoConnect: true });
    const host = fakeHost({
      dispatch: (command) =>
        command.type === "runner.enrollment.createPhone" ? mint(command) : undefined,
    });
    const input = {
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    };
    controller.attachHost({ deploymentId, hostClient: host.client });
    // A sign-out detached it while the setup that holds it was saving.
    controller.attachHost(null);
    await expect(controller.add(input)).resolves.toEqual({
      kind: "failed",
      failure: { kind: "failed" },
    });
    expect(fake.device.calls).not.toContain("prepare");
    expect(host.commands).toEqual([]);
    // A sign-out that failed gives the same attachment back: it adds as before.
    controller.attachHost({ deploymentId, hostClient: host.client });
    await expect(controller.add(input)).resolves.toMatchObject({ kind: "added" });
  });

  it("J3: never mints for a Host that does not offer iPhone apps", async () => {
    const { controller, fake } = open();
    const host = fakeHost();

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: false,
      name: "Alex's iPhone",
    });

    expect(outcome).toEqual({ failure: { kind: "host-update" }, kind: "failed" });
    expect(host.commands).toEqual([]);
    expect(fake.device.calls).toEqual([]);
  });

  it("J4: never mints while another Deployment holds this iPhone, or once it is added", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId: otherDeploymentId, name: "Alex's iPhone" });
    const host = fakeHost();

    const elsewhere = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });
    expect(elsewhere).toEqual({ failure: { kind: "enrolled-elsewhere" }, kind: "failed" });

    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const already = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });
    expect(already).toMatchObject({ kind: "added" });
    expect(host.commands).toEqual([]);
    expect(fake.device.calls.filter((call) => call !== "getSnapshot")).toEqual([]);
  });

  it("J5: retries a lost mint answer once with the same key, then enrolls the Host's target", async () => {
    const { controller, fake } = open({ autoConnect: true });
    let lost = true;
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "runner.enrollment.createPhone") return undefined;
        if (lost) {
          lost = false;
          throw new Error("The connection was lost.");
        }
        return mint(command);
      },
    });

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });

    expect(outcome).toMatchObject({ kind: "added" });
    const mints = host.sent.filter(({ type }) => type === "runner.enrollment.createPhone");
    expect(mints).toHaveLength(2);
    expect(mints[0]).toMatchObject({ name: "Alex's iPhone", profile: "iphone" });
    expect(mints[1]?.idempotencyKey).toBe(mints[0]?.idempotencyKey);
    expect(mints[0]?.idempotencyKey).toBe(fake.device.mintKey());
    expect(fake.device.calls).toEqual(["prepare", "enroll"]);
  });

  it("recovers an unminted identity held by another Deployment without disturbing an enrollment", async () => {
    const { controller, fake } = open({ autoConnect: true });
    await fake.bridge.prepare({ deploymentId: otherDeploymentId });
    expect(fake.bridge.getSnapshot().enrollment).toBeNull();
    const host = fakeHost({ dispatch: mint });
    expect(
      await controller.add({
        deploymentId,
        hostClient: host.client,
        iphoneAppsAvailable: true,
        name: "Alex's iPhone",
      }),
    ).toMatchObject({ kind: "added" });
    expect(fake.device.calls).toEqual(["prepare", "prepare", "enroll"]);
    expect(host.commands).toEqual(["runner.enrollment.createPhone"]);
  });

  it("J5: retires an expired enrollment, rotates the issuance key and tries at most three times", async () => {
    const { controller, fake } = open();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type === "runner.enrollment.createPhone") return mint(command);
        if (command.type === "runner.enrollment.retire") {
          return { state: "expired", type: "runner.enrollment.retire" };
        }
        return undefined;
      },
    });
    // Every enrollment the iPhone tries runs out before it is redeemed.
    fake.device.onEnroll(() => fake.device.raise("enrollment-expired"));

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });

    expect(outcome).toEqual({ failure: { kind: "too-long" }, kind: "failed" });
    const mints = host.sent.filter(({ type }) => type === "runner.enrollment.createPhone");
    expect(mints).toHaveLength(3);
    expect(new Set(mints.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    expect(host.commands.filter((type) => type === "runner.enrollment.retire")).toHaveLength(3);
    expect(fake.device.calls).toEqual([
      "prepare",
      "enroll",
      "discardPendingEnrollment",
      "enroll",
      "discardPendingEnrollment",
      "enroll",
      "discardPendingEnrollment",
    ]);
  });

  it("keeps the pending identity when a refused enrollment already created a Runner", async () => {
    const { controller, fake } = open();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type === "runner.enrollment.createPhone") return mint(command);
        if (command.type === "runner.enrollment.retire")
          return { state: "consumed", type: "runner.enrollment.retire" };
        return undefined;
      },
    });
    fake.device.onEnroll(() => fake.device.raise("enrollment-refused"));
    const input = {
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "iPhone",
    };

    await expect(controller.add(input)).resolves.toMatchObject({ kind: "failed" });
    const held = fake.bridge.getSnapshot().enrollment;
    expect(held).toMatchObject({ state: "pending", runnerId: fake.device.runnerId() });
    await expect(controller.add(input)).resolves.toMatchObject({ kind: "failed" });
    expect(fake.bridge.getSnapshot().enrollment).toEqual(held);
    expect(host.commands.filter((type) => type === "runner.enrollment.createPhone")).toHaveLength(
      1,
    );
    expect(fake.device.calls).not.toContain("discardPendingEnrollment");
  });

  it("J5: keeps a refused enrollment's identity when the Host says it is still usable", async () => {
    const { controller, fake } = open();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type === "runner.enrollment.createPhone") return mint(command);
        throw new HostClientRequestError({
          code: "conflict",
          message: "That enrollment is still waiting for its computer.",
          status: 409,
        });
      },
    });
    fake.device.onEnroll(() => fake.device.raise("enrollment-refused"));

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });

    // The refusal is carried as its code; the Host's own words never reach the screen.
    expect(outcome).toEqual({
      failure: { kind: "host-refused", reason: "conflict" },
      kind: "failed",
    });
    if (outcome.kind !== "failed") throw new Error("Expected a failed add");
    expect(addIphoneFailureText(outcome.failure, "Opensteer")).not.toContain("still waiting");
    expect(fake.device.calls).not.toContain("discardPendingEnrollment");
  });

  it("J5: refuses a pairing target for another Deployment before enrolling", async () => {
    const { controller, fake } = open();
    const host = fakeHost({
      dispatch: (command) =>
        command.type === "runner.enrollment.createPhone"
          ? { ...mint(command), pairing: { ...pairing, deploymentId: otherDeploymentId } }
          : undefined,
    });

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });

    expect(outcome).toEqual({ failure: { kind: "host-mismatch" }, kind: "failed" });
    expect(fake.device.calls).toEqual(["prepare"]);
  });

  it("names a Personal Deployment with remote access off instead of retrying", async () => {
    const { controller } = open();
    const host = fakeHost({
      dispatch: () => {
        throw new HostClientRequestError({
          code: "conflict",
          message: "Turn on remote access first.",
          reason: "personal-remote-access-off",
          status: 409,
        });
      },
    });

    const outcome = await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });

    expect(outcome).toEqual({ failure: { kind: "remote-access-off" }, kind: "failed" });
    expect(host.commands).toEqual(["runner.enrollment.createPhone"]);
  });

  it("drops a late add outcome once the iPhone was stopped", async () => {
    const { controller, fake } = open();
    const gate = deferred<void>();
    const host = fakeHost({
      dispatch: async (command) => {
        if (command.type !== "runner.enrollment.createPhone") return undefined;
        await gate.promise;
        return mint(command);
      },
    });

    const adding = controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Alex's iPhone",
    });
    await vi.waitFor(() => expect(host.commands).toEqual(["runner.enrollment.createPhone"]));
    expect(controller.owner.enrolledDeploymentId()).toBe(deploymentId);
    controller.owner.stop();
    gate.resolve();

    expect(await adding).toEqual({ kind: "superseded" });
    expect(fake.device.calls).not.toContain("enroll");
    expect(controller.getState().adding).toBeNull();
  });
});

describe("approvals on this iPhone", () => {
  it("J6: never signs an approval the iPhone does not currently list", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.listApprovals([approval("req-listed", "apple-calendar", "read")]);

    const unlisted = await controller.answer({ decision: "allow", setupRequestId: "req-gone" });

    expect(unlisted.kind).toBe("unavailable");
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });

  it("J6: never signs when the listed request differs from what was tapped", async () => {
    const { controller, fake } = open({ autoConnect: true });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        // The Host's request for this scope already exists at wider access.
        fake.device.listApprovals([approval("req-1", "apple-calendar", "read-write")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    fake.device.setPermission("apple-calendar", "granted");

    expect(
      await controller.allow({ access: "read", app: "apple-calendar", hostClient: host.client }),
    ).toMatchObject({ kind: "not-allowed" });
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });

  it("J8: asks iOS only after the tap, and signs only after iOS answered", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "apple-calendar", "read")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    fake.device.connect();
    // Nothing on screen asked: no prompt from attaching, connecting or listing.
    fake.device.listApprovals([approval("req-0", "apple-reminders", "read")]);
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^requestPermission/u));

    const answer = deferred<"denied">();
    fake.device.answerPermissionWith("apple-calendar", answer.promise);
    const allowing = controller.allow({
      access: "read",
      app: "apple-calendar",
      hostClient: host.client,
    });
    await vi.waitFor(() => expect(fake.device.calls).toContain("requestPermission:apple-calendar"));
    // Going online registered the approval key; nothing about this app was sent.
    expect(host.commands).not.toContain("integration.computer.setup.request");
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));

    // iOS said no: nothing is requested or signed, and the outcome says iOS stopped it.
    answer.resolve("denied");
    expect(await allowing).toEqual({ kind: "blocked", permission: "denied" });
    expect(host.commands).not.toContain("integration.computer.setup.request");
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
    expect(controller.getState().changes).toEqual({});
  });

  it("J8: a task's ask prompts iOS only when Allow is tapped", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    fake.device.listApprovals([approval("req-1", "apple-contacts", "read")]);
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^requestPermission/u));

    const declined = await controller.answer({ decision: "deny", setupRequestId: "req-1" });
    expect(declined).toEqual({ kind: "declined" });
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^requestPermission/u));

    fake.device.listApprovals([approval("req-2", "apple-contacts", "read")]);
    await controller.answer({ decision: "allow", setupRequestId: "req-2" });
    expect(fake.device.calls.slice(-2)).toEqual([
      "requestPermission:apple-contacts",
      "respondApproval:req-2:allow:apple-contacts:read",
    ]);
  });

  it("C4: a task's ask is not signed after iOS denies it, and keeps waiting", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    fake.device.listApprovals([approval("req-1", "apple-reminders", "read")]);
    fake.device.answerPermissionWith("apple-reminders", "denied");

    const outcome = await controller.answer({ decision: "allow", setupRequestId: "req-1" });

    expect(outcome).toEqual({ kind: "blocked", permission: "denied" });
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
    // Not declined: it can still be allowed after Settings changes, or declined.
    expect(
      controller.getState().snapshot.approvals.map(({ setupRequestId }) => setupRequestId),
    ).toEqual(["req-1"]);
  });

  it("never shows on its own a request this iPhone is itself turning on", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const host = fakeHost();
    controller.attachHost({ deploymentId, hostClient: host.client });
    await controller.load();
    const asked = deferred<IphonePermission>();
    fake.device.answerPermissionWith("apple-calendar", asked.promise);
    const turning = controller.allow({
      access: "read",
      app: "apple-calendar",
      hostClient: host.client,
    });
    await vi.waitFor(() =>
      expect(controller.getState().changes["apple-calendar"]?.phase).toBe("asking-iphone"),
    );
    fake.device.listApprovals([
      approval("req-own", "apple-calendar", "read"),
      approval("req-task", "apple-reminders", "read"),
    ]);
    // Only the request a task made for another app interrupts.
    await vi.waitFor(() => expect(controller.getState().prompt?.setupRequestId).toBe("req-task"));
    controller.markShown("req-task");
    expect(controller.getState().prompt).toBeNull();
    asked.resolve("denied");
    await turning;
  });

  it("auto-shows each request once, oldest first, even after a restart", async () => {
    const shown = memoryShownFile();
    const first = open({ shown });
    first.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    first.controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    await first.controller.load();
    first.fake.device.listApprovals([
      approval("req-new", "apple-calendar", "read", "2026-10-26T12:05:00.000Z"),
      approval("req-old", "apple-reminders", "read", "2026-10-26T12:00:00.000Z"),
    ]);

    await vi.waitFor(() =>
      expect(first.controller.getState().prompt?.setupRequestId).toBe("req-old"),
    );
    first.controller.markShown("req-old");
    expect(first.controller.getState().prompt?.setupRequestId).toBe("req-new");
    first.controller.markShown("req-new");
    expect(first.controller.getState().prompt).toBeNull();
    await vi.waitFor(() => expect(shown.ids()).toEqual(["req-new", "req-old"]));
    expect(shown.entries().map(({ expiresAt }) => expiresAt)).toEqual([
      approvalExpiresAt,
      approvalExpiresAt,
    ]);

    const relaunched = open({ shown });
    relaunched.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    relaunched.fake.device.listApprovals([
      approval("req-old", "apple-reminders", "read", "2026-10-26T12:00:00.000Z"),
    ]);
    relaunched.controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    await relaunched.controller.load();
    await vi.waitFor(() =>
      expect(relaunched.controller.getState().snapshot.approvals).toHaveLength(1),
    );
    expect(relaunched.controller.getState().prompt).toBeNull();
    // It stays answerable on the Computer page.
    expect(relaunched.controller.getState().snapshot.approvals).toHaveLength(1);
  });
});

describe("turning an app on from this iPhone", () => {
  it("C2: never prompts, requests or signs while iOS already refuses the app", async () => {
    for (const permission of ["denied", "restricted"] as const) {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      fake.device.setPermission("apple-calendar", permission);
      const host = fakeHost();
      controller.attachHost({ deploymentId, hostClient: host.client });

      const outcome = await controller.allow({
        access: "read",
        app: "apple-calendar",
        hostClient: host.client,
      });

      expect(outcome).toEqual({ kind: "blocked", permission });
      expect(host.commands).not.toContain("integration.computer.setup.request");
      expect(fake.device.calls).toEqual([]);
    }
  });

  it("C1: Calendar's add-only access is not enough to read, so it stops there", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-calendar", "write-only");
    fake.device.answerPermissionWith("apple-calendar", "write-only");
    const host = fakeHost();
    controller.attachHost({ deploymentId, hostClient: host.client });

    const outcome = await controller.allow({
      access: "read-write",
      app: "apple-calendar",
      hostClient: host.client,
    });

    expect(outcome).toEqual({ kind: "blocked", permission: "write-only" });
    expect(fake.device.calls).toEqual(["requestPermission:apple-calendar"]);
    expect(host.commands).not.toContain("integration.computer.setup.request");
  });

  it("C3: limited Contacts is enough, and goes on to approve", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-contacts", "limited");
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "apple-contacts", "read")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    const outcome = await controller.allow({
      access: "read",
      app: "apple-contacts",
      hostClient: host.client,
    });

    expect(outcome).toEqual({ kind: "allowed" });
    expect(fake.device.calls).toEqual(["respondApproval:req-1:allow:apple-contacts:read"]);
  });

  it("C5: a lost request answer is read back, and the same request is approved once", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-reminders", "granted");
    const runnerId = fake.device.runnerId();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        // The Host committed it, and its answer was lost on the way back.
        fake.device.listApprovals([approval("req-landed", "apple-reminders", "read")]);
        throw new Error("The connection was lost.");
      },
      record: () => ({
        connections: [],
        requests: [hostRequest("req-landed", runnerId, "apple-reminders", "read")],
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    const outcome = await controller.allow({
      access: "read",
      app: "apple-reminders",
      hostClient: host.client,
    });

    expect(outcome).toEqual({ kind: "allowed" });
    expect(
      host.commands.filter((type) => type === "integration.computer.setup.request"),
    ).toHaveLength(1);
    expect(host.reads).toEqual(
      expect.arrayContaining(["integration.computer.setup.list", "integrations.get"]),
    );
    expect(fake.device.calls).toEqual(["respondApproval:req-landed:allow:apple-reminders:read"]);
  });

  it("C12: a lost reply stays busy until read-back and approval both settle", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-reminders", "granted");
    const runnerId = fake.device.runnerId();
    const record = deferred<HostRecord>();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-read-back", "apple-reminders", "read")]);
        throw new Error("The reply was lost.");
      },
      record: () => record.promise,
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    const input = { access: "read", app: "apple-reminders", hostClient: host.client } as const;
    const allowing = controller.allow(input);
    await settle();
    expect(controller.getState().changes["apple-reminders"]?.phase).toBe("checking");
    expect(await controller.allow(input)).toEqual({ kind: "busy" });

    record.resolve({
      connections: [],
      requests: [hostRequest("req-read-back", runnerId, "apple-reminders", "read")],
    });
    expect(await allowing).toEqual({ kind: "allowed" });
    expect(controller.getState().changes).toEqual({});
    expect(
      host.commands.filter((type) => type === "integration.computer.setup.request"),
    ).toHaveLength(1);
    expect(fake.device.calls).toEqual(["respondApproval:req-read-back:allow:apple-reminders:read"]);
  });

  it("C13: reattaching reads a superseded change without sending or signing again", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-calendar", "granted");
    const sent = deferred<unknown>();
    const host = fakeHost({
      dispatch: (command) =>
        command.type === "integration.computer.setup.request" ? sent.promise : undefined,
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    const allowing = controller.allow({
      access: "read",
      app: "apple-calendar",
      hostClient: host.client,
    });
    await settle();
    expect(controller.getState().changes["apple-calendar"]?.phase).toBe("sending");

    controller.attachHost({ deploymentId: otherDeploymentId, hostClient: fakeHost().client });
    expect(controller.getState().changes["apple-calendar"]?.phase).toBe("unknown");
    controller.attachHost({ deploymentId, hostClient: host.client });
    await settle();
    expect(controller.getState().changes).toEqual({});
    sent.resolve({ request: { id: "req-late" }, type: "integration.computer.setup.request" });
    expect(await allowing).toEqual({ kind: "superseded" });
    expect(controller.getState().changes).toEqual({});
    expect(host.reads).toEqual(
      expect.arrayContaining(["integration.computer.setup.list", "integrations.get"]),
    );
    expect(
      host.commands.filter((type) => type === "integration.computer.setup.request"),
    ).toHaveLength(1);
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });

  it("C6: when nothing can be read back it stays unknown, and checking never asks again", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-reminders", "granted");
    let reachable = false;
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type === "integration.computer.setup.request") {
          throw new Error("The connection was lost.");
        }
        return undefined;
      },
      record: () => {
        if (!reachable) throw new Error("Still unreachable.");
        return { connections: [], requests: [] };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    const outcome = await controller.allow({
      access: "read",
      app: "apple-reminders",
      hostClient: host.client,
    });

    expect(outcome).toEqual({ kind: "unknown" });
    expect(controller.getState().changes["apple-reminders"]).toMatchObject({
      access: "read",
      phase: "unknown",
    });

    reachable = true;
    const checked = await controller.check({ app: "apple-reminders", hostClient: host.client });
    // Absence proves only that it is no longer waiting, not that it never landed.
    expect(checked).toEqual({
      kind: "not-allowed",
      message: "That request is no longer waiting. Review the current access before trying again.",
    });
    expect(controller.getState().changes).toEqual({});
    expect(
      host.commands.filter((type) => type === "integration.computer.setup.request"),
    ).toHaveLength(1);
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });

  it("C11: reconnecting reads an unknown change back once, and never signs or asks again", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-reminders", "granted");
    const runnerId = fake.device.runnerId();
    let reachable = false;
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type === "integration.computer.setup.request") {
          throw new Error("The connection was lost.");
        }
        return undefined;
      },
      record: () => {
        if (!reachable) throw new Error("Still unreachable.");
        return {
          connections: [],
          requests: [hostRequest("req-1", runnerId, "apple-reminders", "read")],
        };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    expect(
      await controller.allow({ access: "read", app: "apple-reminders", hostClient: host.client }),
    ).toEqual({ kind: "unknown" });
    const readsBefore = host.reads.length;

    reachable = true;
    fake.device.raise("host-unreachable");
    fake.device.reconnect();
    // The request is waiting at the Host: it is left for the person to approve here.
    await vi.waitFor(() => expect(controller.getState().changes).toEqual({}));
    expect(host.reads.length).toBeGreaterThan(readsBefore);
    fake.device.reconnect();
    await settle();
    expect(
      host.commands.filter((type) => type === "integration.computer.setup.request"),
    ).toHaveLength(1);
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });

  it("C7: a signed answer whose reply was lost is allowed when the Host holds the access", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-calendar", "granted");
    const runnerId = fake.device.runnerId();
    let committed = false;
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "apple-calendar", "read-write")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
      record: () => ({
        connections: committed ? [hostConnection(runnerId, "apple-calendar", "read-write")] : [],
        requests: committed ? [] : [hostRequest("req-1", runnerId, "apple-calendar", "read-write")],
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    vi.spyOn(fake.bridge, "respondApproval").mockImplementation(async () => {
      committed = true;
      return { kind: "unavailable", message: "Opensteer did not answer in time." };
    });

    const outcome = await controller.allow({
      access: "read-write",
      app: "apple-calendar",
      hostClient: host.client,
    });

    expect(outcome).toEqual({ kind: "allowed" });
    expect(fake.bridge.respondApproval).toHaveBeenCalledOnce();
  });

  it("C8: an answer that never landed leaves the current access and says it was not allowed", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-calendar", "granted");
    const runnerId = fake.device.runnerId();
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "apple-calendar", "read-write")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
      // The request expired at the Host; the read grant from before is untouched.
      record: () => ({
        connections: [hostConnection(runnerId, "apple-calendar", "read")],
        requests: [],
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    vi.spyOn(fake.bridge, "respondApproval").mockResolvedValue({
      kind: "unavailable",
      message: "This iPhone is no longer connected.",
    });

    const outcome = await controller.allow({
      access: "read-write",
      app: "apple-calendar",
      hostClient: host.client,
    });

    expect(outcome).toMatchObject({ kind: "waiting" });
    expect(fake.bridge.respondApproval).not.toHaveBeenCalled();
    expect(controller.getState().changes).toEqual({});
  });

  it("C10: an upgrade in flight is a change beside the current access, never instead of it", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("apple-calendar", "granted");
    const sent = deferred<unknown>();
    const host = fakeHost({
      dispatch: (command) =>
        command.type === "integration.computer.setup.request" ? sent.promise : undefined,
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    const allowing = controller.allow({
      access: "read-write",
      app: "apple-calendar",
      hostClient: host.client,
    });
    await vi.waitFor(() =>
      expect(controller.getState().changes["apple-calendar"]).toMatchObject({
        access: "read-write",
        phase: "sending",
      }),
    );

    // C9: stopping the iPhone mid-change clears it, and the late answer changes nothing.
    controller.owner.stop();
    expect(controller.getState().changes).toEqual({});
    sent.resolve({ request: { id: "req-late" }, type: "integration.computer.setup.request" });
    expect(await allowing).toEqual({ kind: "superseded" });
    expect(controller.getState().changes).toEqual({});
    expect(fake.device.calls).not.toContainEqual(expect.stringMatching(/^respondApproval/u));
  });
});

describe("the apps chosen with Add", () => {
  it("turns on one app at a time, and stopping the iPhone ends the run before the next", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const calendarAnswer = deferred<"granted">();
    fake.device.answerPermissionWith("apple-calendar", calendarAnswer.promise);
    const host = fakeHost();
    controller.attachHost({ deploymentId, hostClient: host.client });

    const sharing = controller.share({
      apps: [
        { access: "read-write", app: "apple-calendar" },
        { access: "read", app: "apple-contacts" },
      ],
      hostClient: host.client,
    });
    await vi.waitFor(() => expect(fake.device.calls).toEqual(["requestPermission:apple-calendar"]));
    // Contacts waits its turn: iOS is never asked about two apps at once.
    expect(controller.getState().queued).toEqual(["apple-contacts"]);
    expect(controller.getState().changes["apple-calendar"]?.phase).toBe("asking-iphone");
    // Nor can a tap on another app start a second prompt meanwhile.
    await expect(
      controller.allow({ access: "read", app: "iphone-photos", hostClient: host.client }),
    ).resolves.toEqual({ kind: "busy" });
    expect(fake.device.calls).toEqual(["requestPermission:apple-calendar"]);

    controller.owner.stop();
    calendarAnswer.resolve("granted");
    await sharing;

    expect(controller.getState().queued).toEqual([]);
    expect(controller.getState().failures).toEqual({});
    expect(fake.device.calls).toEqual(["requestPermission:apple-calendar", "leave", "disconnect"]);
    expect(host.commands).not.toContain("integration.computer.setup.request");
  });

  it("lets a task's Allow ask iOS only once Add's prompt is answered", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const calendarAnswer = deferred<"granted">();
    fake.device.answerPermissionWith("apple-calendar", calendarAnswer.promise);
    const host = fakeHost();
    controller.attachHost({ deploymentId, hostClient: host.client });
    await controller.load();
    fake.device.listApprovals([approval("req-photos", "iphone-photos", "read")]);

    const sharing = controller.share({
      apps: [{ access: "read-write", app: "apple-calendar" }],
      hostClient: host.client,
    });
    await vi.waitFor(() => expect(fake.device.calls).toEqual(["requestPermission:apple-calendar"]));
    const answering = controller.answer({ decision: "allow", setupRequestId: "req-photos" });
    await settle();
    // The task's prompt waits its turn rather than opening over Calendar's.
    expect(fake.device.calls).toEqual(["requestPermission:apple-calendar"]);

    calendarAnswer.resolve("granted");
    await answering;
    await sharing;
    expect(fake.device.calls.slice(0, 2)).toEqual([
      "requestPermission:apple-calendar",
      "requestPermission:iphone-photos",
    ]);
  });

  it("keeps why an app didn't turn on for its row, and goes on to the next", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.answerPermissionWith("apple-calendar", "denied");
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "apple-contacts", "read")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    await controller.share({
      apps: [
        { access: "read-write", app: "apple-calendar" },
        { access: "read", app: "apple-contacts" },
      ],
      hostClient: host.client,
    });

    expect(controller.getState().failures).toEqual({
      "apple-calendar": { kind: "blocked", permission: "denied" },
    });
    expect(fake.device.calls).toEqual([
      "requestPermission:apple-calendar",
      "requestPermission:apple-contacts",
      "respondApproval:req-1:allow:apple-contacts:read",
    ]);
    // The next change for that app starts clean.
    fake.device.setPermission("apple-calendar", "granted");
    const next = controller.allow({
      access: "read",
      app: "apple-calendar",
      hostClient: host.client,
    });
    expect(controller.getState().failures).toEqual({});
    await next;
  });
});

describe("apps the Host or this iPhone build may not offer", () => {
  it("a pending request after a Host rollback does not prompt for an absent app", async () => {
    for (const app of ["iphone-location", "iphone-photos"] as const) {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const host = fakeHost({ catalog: baseIphoneApps });
      controller.attachHost({ deploymentId, hostClient: host.client });
      fake.device.listApprovals([approval("req-rollback", app, "read")]);

      expect(
        await controller.answer({ decision: "allow", setupRequestId: "req-rollback" }),
      ).toEqual({ by: "host", kind: "not-offered" });
      expect(fake.device.calls).toEqual([]);
      expect(controller.getState().snapshot.approvals).toHaveLength(1);
      expect(await controller.answer({ decision: "deny", setupRequestId: "req-rollback" })).toEqual(
        { kind: "declined" },
      );
    }
  });

  it("keeps listed task approvals usable across Deployments or an unreadable catalog", async () => {
    for (const elsewhere of [false, true]) {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const host = fakeHost({ catalog: elsewhere ? baseIphoneApps : "unreachable" });
      controller.attachHost({
        deploymentId: elsewhere ? "dep-elsewhere" : deploymentId,
        hostClient: host.client,
      });
      fake.device.listApprovals([approval("req-listed", "iphone-photos", "read")]);
      if (elsewhere) {
        await expect(
          controller.answer({ decision: "allow", setupRequestId: "req-listed" }),
        ).resolves.toMatchObject({ kind: "unavailable" });
        expect(fake.device.calls).toEqual([]);
        continue;
      }
      expect(await controller.answer({ decision: "allow", setupRequestId: "req-listed" })).toEqual({
        kind: "allowed",
      });
      expect(fake.device.calls).toEqual([
        "requestPermission:iphone-photos",
        "respondApproval:req-listed:allow:iphone-photos:read",
      ]);
      expect(host.reads.filter((read) => read === "integration.platform.get")).toHaveLength(
        elsewhere ? 0 : 1,
      );
    }
  });

  it("B5: an older Host's catalog stops Location and Photos before iOS or the Host is asked", async () => {
    for (const app of ["iphone-location", "iphone-photos"] as const) {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const host = fakeHost({ catalog: baseIphoneApps });
      controller.attachHost({ deploymentId, hostClient: host.client });

      const outcome = await controller.allow({ access: "read", app, hostClient: host.client });

      expect(outcome).toEqual({ by: "host", kind: "not-offered" });
      expect(fake.device.calls).toEqual([]);
      // Registering the approval key on attach is the only command.
      expect(host.commands).toEqual([]);
      expect(controller.getState().changes).toEqual({});
    }
  });

  it("B5: a catalog that can't be read asks nothing, rather than counting as listed", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const host = fakeHost({ catalog: "unreachable" });
    controller.attachHost({ deploymentId, hostClient: host.client });

    const outcome = await controller.allow({
      access: "read",
      app: "iphone-photos",
      hostClient: host.client,
    });

    expect(outcome).toMatchObject({ kind: "not-allowed" });
    expect(fake.device.calls).toEqual([]);
    // Registering the approval key on attach is the only command.
    expect(host.commands).toEqual([]);
  });

  it("an older build is never prompted, asked or signed for an app it doesn't report", async () => {
    const { controller, fake } = open({ offers: baseIphoneApps });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const host = fakeHost();
    controller.attachHost({ deploymentId, hostClient: host.client });

    expect(
      await controller.allow({ access: "read", app: "iphone-location", hostClient: host.client }),
    ).toEqual({ by: "iphone", kind: "not-offered" });
    expect(await controller.requestPermission("iphone-location")).toBeNull();
    expect(await controller.choosePhotos()).toBeNull();
    // Even a listed request is not answered by a build without the app.
    fake.device.listApprovals([approval("req-old", "iphone-photos", "read")]);
    expect(await controller.answer({ decision: "allow", setupRequestId: "req-old" })).toEqual({
      by: "iphone",
      kind: "not-offered",
    });

    expect(fake.device.calls).toEqual([]);
    // Registering the approval key on attach is the only command.
    expect(host.commands).toEqual([]);
  });

  it("limited is not Location permission; an approximate Location is usable", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("iphone-location", "limited");
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-loc", "iphone-location", "read")]);
        return { request: { id: "req-loc" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    const input = { access: "read", app: "iphone-location", hostClient: host.client } as const;

    expect(await controller.allow(input)).toEqual({ kind: "blocked", permission: "limited" });
    // Registering the approval key on attach is the only command.
    expect(host.commands).toEqual([]);

    fake.device.setPermission("iphone-location", "granted");
    fake.device.setLocationAccuracy("approximate");
    expect(await controller.allow(input)).toEqual({ kind: "allowed" });
    expect(fake.device.calls).toEqual(["respondApproval:req-loc:allow:iphone-location:read"]);
  });

  it("limited Photos is usable; Choose photos runs only then, and closing it is no refusal", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("iphone-photos", "limited");
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-photos", "iphone-photos", "read")]);
        return { request: { id: "req-photos" }, type: "integration.computer.setup.request" };
      },
    });
    controller.attachHost({ deploymentId, hostClient: host.client });

    expect(
      await controller.allow({ access: "read", app: "iphone-photos", hostClient: host.client }),
    ).toEqual({ kind: "allowed" });
    // The picker closed with nothing new chosen: still limited, never denied.
    expect(await controller.choosePhotos()).toBe("limited");

    fake.device.setPermission("iphone-photos", "granted");
    expect(await controller.choosePhotos()).toBe("granted");
    expect(fake.device.calls).toEqual([
      "respondApproval:req-photos:allow:iphone-photos:read",
      "choosePhotos",
    ]);
  });

  it("a task's Location request after a temporary permission ended asks iOS again, only on Allow", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("iphone-location", "granted");
    // Allow Once ended: iOS reads as never asked again.
    fake.device.setPermission("iphone-location", "not-determined");
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    fake.device.listApprovals([
      approval("req-a", "iphone-location", "read"),
      approval("req-b", "iphone-location", "read", "2026-10-26T12:01:00.000Z"),
    ]);
    fake.device.answerPermissionWith("iphone-location", "denied");

    expect(await controller.answer({ decision: "allow", setupRequestId: "req-a" })).toEqual({
      kind: "blocked",
      permission: "denied",
    });
    expect(fake.device.calls).toEqual(["requestPermission:iphone-location"]);
    expect(controller.getState().snapshot.approvals).toHaveLength(2);

    fake.device.setPermission("iphone-location", "not-determined");
    expect(await controller.answer({ decision: "allow", setupRequestId: "req-b" })).toEqual({
      kind: "allowed",
    });
    expect(fake.device.calls.slice(1)).toEqual([
      "requestPermission:iphone-location",
      "respondApproval:req-b:allow:iphone-location:read",
    ]);
  });

  it("a signed Photos answer whose reply was lost is read back once, not signed again", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.setPermission("iphone-photos", "granted");
    const runnerId = fake.device.runnerId();
    let committed = false;
    const host = fakeHost({
      dispatch: (command) => {
        if (command.type !== "integration.computer.setup.request") return undefined;
        fake.device.listApprovals([approval("req-1", "iphone-photos", "read")]);
        return { request: { id: "req-1" }, type: "integration.computer.setup.request" };
      },
      record: () => ({
        connections: committed ? [hostConnection(runnerId, "iphone-photos", "read")] : [],
        requests: committed ? [] : [hostRequest("req-1", runnerId, "iphone-photos", "read")],
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    vi.spyOn(fake.bridge, "respondApproval").mockImplementation(async () => {
      committed = true;
      return { kind: "unavailable", message: "Opensteer did not answer in time." };
    });

    expect(
      await controller.allow({ access: "read", app: "iphone-photos", hostClient: host.client }),
    ).toEqual({ kind: "allowed" });
    expect(fake.bridge.respondApproval).toHaveBeenCalledOnce();
    expect(host.reads).toEqual(
      expect.arrayContaining(["integration.computer.setup.list", "integrations.get"]),
    );
  });
});

describe("the iPhone's owner", () => {
  it("is not stopped or moved by switching the open Deployment", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    controller.attachHost({ deploymentId: otherDeploymentId, hostClient: fakeHost().client });
    controller.attachHost(null);
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    await settle();
    expect(fake.device.calls).not.toContain("disconnect");
    expect(controller.owner.enrolledDeploymentId()).toBe(deploymentId);
  });

  it("moves the iPhone to the Deployment's current address on attach, and only there", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({
      deploymentId,
      name: "Alex's iPhone",
      hostUrl: "https://old.example.test",
    });
    const host = fakeHost({ target: pairing });

    controller.attachHost({ deploymentId, hostClient: host.client });

    await vi.waitFor(() => expect(fake.device.calls).toContain("retarget"));
    expect(fake.device.lastRetarget()).toEqual(pairing);
  });

  it.each(["retired", "consumed", "expired"] as const)(
    "retires a pending enrollment (%s) without sending it as a Runner ID",
    async (state) => {
      const { controller, fake } = open({ devicesV1: false });
      const host = fakeHost({
        dispatch: (command) => {
          if (command.type === "runner.enrollment.createPhone") return mint(command);
          if (command.type === "runner.enrollment.retire") return { type: command.type, state };
          if (command.type === "machine.revoke") {
            if (!String(command.machineId).startsWith("rnr_"))
              throw new Error("The real Host requires a Runner ID");
            return { type: command.type };
          }
          return undefined;
        },
      });
      fake.device.onEnroll(() => fake.device.raise("host-unreachable"));
      await controller.add({
        deploymentId,
        hostClient: host.client,
        iphoneAppsAvailable: true,
        name: "Alex's iPhone",
      });
      const pending = fake.bridge.getSnapshot().enrollment;
      expect(pending?.state).toBe("pending");
      // Cancelled from its Home's page, as that Home is open: one that doesn't keep phones.
      controller.attachHost({ deploymentId, hostClient: host.client });
      await controller.remove({ hostClient: host.client });
      expect(host.sent).toContainEqual(
        expect.objectContaining({
          type: "runner.enrollment.retire",
          enrollmentId: pending?.enrollmentId,
        }),
      );
      if (state === "consumed") {
        expect(host.sent.at(-1)).toMatchObject({
          type: "machine.revoke",
          machineId: pending?.runnerId,
        });
      } else expect(host.commands).not.toContain("machine.revoke");
      expect(controller.getState().notice).toBeNull();
      expect(fake.bridge.getSnapshot().enrollment).toBeNull();
    },
  );

  it.each([
    { state: "retired", home: "isn't read", removed: true },
    { state: "consumed", home: "isn't read", removed: false },
    { state: "consumed", home: "doesn't keep phones", removed: true },
  ] as const)(
    "recovers and retires an issuance that never enrolled, removing a phone only by its Home's word ($state, $home)",
    async ({ state, home, removed }) => {
      const { controller, fake } = open();
      // Kept by an older build for a Home that can't take a signed leave: never enrolled there.
      const leave: IphonePendingLeave = {
        deploymentId,
        runnerId: "rnr_legacy",
        hostUrl: "https://legacy.example",
        issuedAt: new Date().toISOString(),
        signature: "S".repeat(86),
        devicesV1: false,
        enrolled: false,
        enrollmentId: null,
        mintKey: "legacy:mint-key",
        name: "Legacy phone",
      };
      let pending = true;
      const read = fake.bridge.getSnapshot.bind(fake.bridge);
      fake.bridge.getSnapshot = () => ({ ...read(), pendingLeaves: pending ? [leave] : [] });
      fake.bridge.completeLeave = async () => {
        pending = false;
      };
      const host = fakeHost({
        dispatch: (command) => {
          if (command.type === "runner.enrollment.createPhone") return mint(command);
          if (command.type === "runner.enrollment.retire") return { type: command.type, state };
          if (command.type === "machine.revoke") return { type: command.type };
          return undefined;
        },
      });
      if (home === "isn't read")
        Object.assign(host.client, { getSnapshot: () => ({ machines: [] }) });
      controller.attachHost({ deploymentId, hostClient: host.client });
      await expect(controller.retryLeave()).resolves.toBe(removed ? "removed" : "unreachable");
      // Recovering and retiring the issuance removes no phone: it goes whatever the Home's word.
      expect(host.sent.filter(({ type }) => type === "runner.enrollment.createPhone")).toEqual([
        expect.objectContaining({ idempotencyKey: "legacy:mint-key" }),
      ]);
      expect(host.commands).toContain("runner.enrollment.retire");
      // Once it was consumed it is an enrolled phone: removed only where the Home doesn't keep it.
      expect(host.commands.includes("machine.revoke")).toBe(state === "consumed" && removed);
      expect(pending).toBe(!removed);
    },
  );

  it("stops synchronously and tells the Host, bounded, without ever undoing the stop", async () => {
    vi.useFakeTimers();
    const { controller, fake } = open({ devicesV1: false });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const runnerId = fake.device.runnerId();
    // Its Home is open here, and doesn't keep phones when their app leaves.
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });

    const stopped = controller.owner.stop();
    expect(stopped).toEqual({
      keepsPhone: false,
      deploymentId,
      deploymentName: "Mac mini",
      enrollmentId: null,
      left: true,
      machineId: runnerId,
      name: "Alex's iPhone",
      sessionBound: false,
    });
    // The signed leave is durable before the native stop erases its key.
    expect(fake.device.calls.slice(-2)).toEqual(["leave", "disconnect"]);
    expect(controller.owner.enrolledDeploymentId()).toBeNull();

    // With no self-leave route, as an older Host has none, the old revoke goes out.
    const never = vi.fn(() => new Promise<never>(() => undefined));
    const telling = controller.owner.tellHost(stopped!, never as unknown as HostClient["dispatch"]);
    await vi.advanceTimersByTimeAsync(fast.revokeMs + 1);
    await telling;
    expect(never).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: runnerId, type: "machine.revoke" }),
    );
    expect(controller.getState().notice).toEqual({
      deploymentId,
      deploymentName: "Mac mini",
      kind: "not-told",
      // An older Home, which doesn't keep phones: finishing the removal there is safe.
      leave: "removes",
      name: "Alex's iPhone",
    });
    expect(controller.owner.enrolledDeploymentId()).toBeNull();
  });
});

describe("leaving and binding", () => {
  it.each([
    { attached: true, delivery: "removed" },
    { attached: false, delivery: "removed" },
    { attached: true, delivery: "missing" },
    { attached: false, delivery: "missing" },
  ] as const)(
    "removes an upgraded identity with unknown support ($attached, $delivery)",
    async ({ attached, delivery }) => {
      const delivered = vi.fn(async (): Promise<LeaveDelivery> => delivery);
      const { controller, fake } = open({ deliverLeave: delivered });
      fake.device.enrolledTo({ deploymentId, name: "Phone" });
      const host = fakeHost();
      if (attached) controller.attachHost({ deploymentId, hostClient: host.client });
      asUpgradedIdentity(fake);
      const stopped = controller.owner.stop();
      // A Home never read here can't say it doesn't keep the phone: only the signed leave goes,
      // for it to apply its own rule, and nothing is removed on a guess.
      const guessed = !attached && delivery === "missing";
      await expect(controller.owner.tellHost(stopped!, host.client.dispatch)).resolves.toBe(
        guessed ? "unconfirmed" : "removed",
      );
      expect(delivered).toHaveBeenCalledOnce();
      expect(host.commands).toEqual(delivery === "removed" || guessed ? [] : ["machine.revoke"]);
      if (guessed) {
        expect(fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
        // Once that Home is open here and says it doesn't keep phones, the leave goes as before.
        controller.attachHost({ deploymentId, hostClient: host.client });
        await vi.waitFor(() => expect(host.commands).toEqual(["machine.revoke"]));
      }
      await vi.waitFor(() => expect(fake.bridge.getSnapshot().pendingLeaves).toEqual([]));
    },
  );

  /*
   * A Home that serves unified phones keeps a phone whose screen control stays on when its app
   * signs out; its `machine.revoke` removes the phone, screen control and all, so this phone's
   * own leave never sends it there.
   */
  describe("on a Home that keeps a phone's screen control", () => {
    /** A unified Home with this phone's session `sessionId` bound to it once attached. */
    function keepingHost() {
      const base = fakeHost();
      const client = Object.assign(Object.create(base.client) as HostClient, {
        getSnapshot: () => ({
          machines: [],
          devicesAvailable: true,
          unifiedPhonesAvailable: true,
          session: "authenticated",
          sessionId: "ses_current",
        }),
        subscribe: () => () => undefined,
        rpc: {
          ...base.client.rpc,
          "sessions.list": async () => ({
            ok: true,
            data: { sessions: [{ id: "ses_current", current: true, deviceId: null }] },
          }),
        },
        bindDeviceSession: async () => undefined,
      });
      return { client, commands: base.commands };
    }
    /** A stop whose signed leave could not be kept, as on a build without one. */
    function withoutSignedLeave(fake: FakeIphoneApps): void {
      const leave = fake.bridge.leave;
      fake.bridge.leave = () => {
        const { leave: _kept, ...ids } = leave();
        return ids;
      };
    }

    it("signs the app out by ending its bound session, never by removing the phone", async () => {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Pixel 7" });
      const host = keepingHost();
      controller.attachHost({ deploymentId, hostClient: host.client });
      await vi.waitFor(() => expect(controller.owner.sessionBound(deploymentId)).toBe(true), {
        timeout: 1_000,
      });
      withoutSignedLeave(fake);
      const stopped = controller.owner.stop()!;
      expect(stopped).toMatchObject({
        left: false,
        keepsPhone: true,
        boundSessionId: "ses_current",
      });
      await expect(controller.owner.tellHost(stopped, host.client.dispatch)).resolves.toBe(
        "removed",
      );
      expect(host.commands).toEqual(["session.revoke"]);
    });

    it("tells the person when no bound session can sign the app out, and removes nothing", async () => {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Pixel 7" });
      const host = keepingHost();
      Object.assign(host.client.rpc, {
        "sessions.list": async () => ({ ok: false, error: { code: "unavailable" } }),
      });
      controller.attachHost({ deploymentId, hostClient: host.client });
      withoutSignedLeave(fake);
      const stopped = controller.owner.stop()!;
      expect(stopped.boundSessionId).toBeUndefined();
      await expect(controller.owner.tellHost(stopped, host.client.dispatch)).resolves.toBe(
        "unconfirmed",
      );
      expect(host.commands).toEqual([]);
      const notice = controller.getState().notice!;
      expect(notice).toMatchObject({ kind: "not-told", leave: "not-sent" });
      // Nothing waits to go, and nothing tells the person to remove it.
      expect(iphoneNotTold(notice, "Studio")).toEqual({
        title: "Sign-out didn't reach Studio",
        detail: "Pixel 7 stopped sharing here, but Studio couldn't be told.",
      });
    });

    it("removes a phone the Home lists without screen control, as any Home would", async () => {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      const host = keepingHost();
      const snapshot = host.client.getSnapshot();
      Object.assign(host.client, {
        getSnapshot: () => ({
          ...snapshot,
          machines: [
            { id: runnerId, selfRunnerId: runnerId, drivers: [{ role: "self", runnerId }] },
          ],
        }),
      });
      Object.assign(host.client.rpc, {
        "sessions.list": async () => ({ ok: false, error: { code: "unavailable" } }),
      });
      controller.attachHost({ deploymentId, hostClient: host.client });
      withoutSignedLeave(fake);
      const stopped = controller.owner.stop()!;
      expect(stopped.keepsPhone).toBe(false);
      await controller.owner.tellHost(stopped, host.client.dispatch);
      expect(host.commands).toEqual(["machine.revoke"]);
    });

    it("reads what its leave takes, as the stop decides, without stopping", () => {
      const { controller, fake } = open();
      expect(controller.owner.leaving?.()).toBeNull();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      // Never attached to that Home: what it keeps isn't known here.
      expect(controller.owner.leaving?.()).toEqual({ deploymentId, runnerId });
      const host = keepingHost();
      const snapshot = host.client.getSnapshot();
      let machines: unknown[] = [];
      Object.assign(host.client, { getSnapshot: () => ({ ...snapshot, machines }) });
      controller.attachHost({ deploymentId, hostClient: host.client });
      // Its list doesn't have this phone yet: never removed from here.
      expect(controller.owner.leaving?.()).toEqual({ deploymentId, runnerId, keepsPhone: true });
      machines = [{ id: runnerId, selfRunnerId: runnerId, drivers: [{ role: "self", runnerId }] }];
      expect(controller.owner.leaving?.()).toEqual({
        deploymentId,
        runnerId,
        keepsPhone: false,
        screen: false,
      });
      machines = [
        {
          id: runnerId,
          selfRunnerId: runnerId,
          drivers: [{ role: "self", runnerId }, { role: "screen" }],
        },
      ];
      expect(controller.owner.leaving?.()).toEqual({
        deploymentId,
        runnerId,
        keepsPhone: true,
        screen: true,
      });
      expect(controller.owner.enrolledDeploymentId()).toBe(deploymentId);
      expect(controller.owner.stop()).toMatchObject({ keepsPhone: true });
    });

    it("keeps an iPhone whose screen control is set up while its Mac is away, and says so", () => {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      const host = keepingHost();
      const snapshot = host.client.getSnapshot();
      // Set up through a Mac that is detached right now.
      const away = {
        id: runnerId,
        selfRunnerId: runnerId,
        drivers: [
          { role: "self", runnerId, attached: true },
          { role: "screen", runnerId: "rnr_mac", attached: false },
        ],
        phoneDisplay: {
          setup: { location: "driver-mac" },
          drivers: [{ attached: false, runnerId: "rnr_mac" }],
        },
      };
      Object.assign(host.client, { getSnapshot: () => ({ ...snapshot, machines: [away] }) });
      controller.attachHost({ deploymentId, hostClient: host.client });
      expect(controller.owner.leaving?.()).toMatchObject({
        deploymentId,
        keepsPhone: true,
        screen: true,
      });
      expect(controller.owner.stop()).toMatchObject({ keepsPhone: true });
    });

    it.each(["kept for its older self", "not kept, as on an older build"] as const)(
      "keeps what the words promised once the Home detaches, with a signed leave %s",
      async (signedLeave) => {
        const delivered = vi.fn(async (): Promise<LeaveDelivery> => "missing");
        const { controller, fake } = open(
          signedLeave === "kept for its older self"
            ? { devicesV1: false, deliverLeave: delivered }
            : {},
        );
        fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        const runnerId = fake.device.runnerId();
        const host = keepingHost();
        const snapshot = host.client.getSnapshot();
        const machines = [
          {
            id: runnerId,
            selfRunnerId: runnerId,
            drivers: [{ role: "self", runnerId }, { role: "screen" }],
          },
        ];
        Object.assign(host.client, { getSnapshot: () => ({ ...snapshot, machines }) });
        controller.attachHost({ deploymentId, hostClient: host.client });
        await vi.waitFor(() => expect(controller.owner.sessionBound(deploymentId)).toBe(true), {
          timeout: 1_000,
        });
        if (signedLeave !== "kept for its older self") withoutSignedLeave(fake);
        // The words: it stays with screen control. The stop takes the same decision, then the
        // sign-out detaches the Home before telling it.
        expect(controller.owner.leaving?.()).toMatchObject({
          deploymentId,
          keepsPhone: true,
          screen: true,
        });
        const stopped = controller.owner.stop()!;
        expect(stopped.keepsPhone).toBe(true);
        controller.attachHost(null);
        await controller.owner.tellHost(stopped, host.client.dispatch);
        expect(host.commands).not.toContain("machine.revoke");
        if (signedLeave === "kept for its older self") expect(delivered).toHaveBeenCalled();
        else expect(host.commands).toEqual(["session.revoke"]);
      },
    );

    it.each(["this phone", "another phone"] as const)(
      "stops as decided before its Home detached, only for the phone it was decided for: %s",
      (whose) => {
        const { controller, fake } = open();
        fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        const runnerId = fake.device.runnerId();
        const host = keepingHost();
        const snapshot = host.client.getSnapshot();
        // This Home last said it lists this phone without screen control.
        const machines = [
          { id: runnerId, selfRunnerId: runnerId, drivers: [{ role: "self", runnerId }] },
        ];
        Object.assign(host.client, { getSnapshot: () => ({ ...snapshot, machines }) });
        controller.attachHost({ deploymentId, hostClient: host.client });
        // A change of account detaches the Home before the stop; the decision taken before it
        // said kept.
        controller.attachHost(null);
        const decided = { deploymentId, runnerId, keepsPhone: true, screen: true };
        const stopped = controller.owner.stop(
          whose === "this phone" ? decided : { ...decided, runnerId: "rnr_other" },
        )!;
        // Another phone's decision isn't this one's: this one goes as its Home last said.
        expect(stopped.keepsPhone).toBe(whose === "this phone");
      },
    );

    it.each(["nothing", "kept"] as const)(
      "never removes this phone through a Home attached before its capabilities are read, having said %s",
      async (said) => {
        // Kept for its older self as a leave for a Home without devices: a guess would remove it.
        const delivered = vi.fn(async (): Promise<LeaveDelivery> => "missing");
        const { controller, fake } = open({ devicesV1: false, deliverLeave: delivered });
        fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        const runnerId = fake.device.runnerId();
        const machines = [
          {
            id: runnerId,
            selfRunnerId: runnerId,
            drivers: [{ role: "self", runnerId }, { role: "screen" }],
          },
        ];
        if (said === "kept") {
          const before = keepingHost();
          const snapshot = before.client.getSnapshot();
          Object.assign(before.client, { getSnapshot: () => ({ ...snapshot, machines }) });
          controller.attachHost({ deploymentId, hostClient: before.client });
        }
        // The same Home attached again, its capabilities not read yet.
        const host = fakeHost();
        Object.assign(host.client, { getSnapshot: () => ({ machines }) });
        controller.attachHost({ deploymentId, hostClient: host.client });
        expect(controller.owner.leaving?.()).toEqual(
          said === "kept"
            ? { deploymentId, runnerId, keepsPhone: true, screen: true }
            : { deploymentId, runnerId },
        );
        const stopped = controller.owner.stop()!;
        expect(stopped.keepsPhone).toBe(said === "kept" ? true : undefined);
        await expect(controller.owner.tellHost(stopped, host.client.dispatch)).resolves.toBe(
          "unconfirmed",
        );
        // Only the signed leave, for that Home to apply its own rule.
        expect(delivered).toHaveBeenCalled();
        expect(host.commands).toEqual([]);
        expect(fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
      },
    );

    it("decides by a Home's word once its capabilities arrive, and remembers it", () => {
      const { controller, fake } = open();
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      const machines = [
        { id: runnerId, selfRunnerId: runnerId, drivers: [{ role: "self", runnerId }] },
      ];
      let unified: boolean | undefined;
      const listeners = new Set<() => void>();
      const host = fakeHost();
      Object.assign(host.client, {
        getSnapshot: () => ({
          machines,
          ...(unified === undefined ? {} : { unifiedPhonesAvailable: unified }),
        }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });
      controller.attachHost({ deploymentId, hostClient: host.client });
      expect(controller.owner.leaving?.()).toEqual({ deploymentId, runnerId });
      // It serves unified phones, and lists this one without screen control: it goes.
      unified = true;
      for (const listener of listeners) listener();
      const removed = { deploymentId, runnerId, keepsPhone: false, screen: false };
      expect(controller.owner.leaving?.()).toEqual(removed);
      // Detached, that word stands.
      controller.attachHost(null);
      expect(controller.owner.leaving?.()).toEqual(removed);
      expect(controller.owner.stop()).toMatchObject({ keepsPhone: false });
    });

    it.each([
      { home: "keeps it", leave: "waiting" },
      { home: "isn't read", leave: "waiting" },
      { home: "doesn't keep it", leave: "removes" },
    ] as const)(
      "tells the person what a leave its Home hasn't heard does there, as the leave decides: $home",
      async ({ home, leave }) => {
        let reachable = false;
        const delivered = vi.fn(async (): Promise<LeaveDelivery> =>
          reachable ? "removed" : "unreachable",
        );
        const { controller, fake } = open({ deliverLeave: delivered });
        fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        const runnerId = fake.device.runnerId();
        const host = home === "keeps it" ? keepingHost() : fakeHost();
        if (home === "keeps it") {
          const snapshot = host.client.getSnapshot();
          const machines = [
            {
              id: runnerId,
              selfRunnerId: runnerId,
              drivers: [{ role: "self", runnerId }, { role: "screen" }],
            },
          ];
          Object.assign(host.client, { getSnapshot: () => ({ ...snapshot, machines }) });
        }
        if (home !== "isn't read") controller.attachHost({ deploymentId, hostClient: host.client });
        const stopped = controller.owner.stop()!;
        await expect(controller.owner.tellHost(stopped, null)).resolves.toBe("unconfirmed");
        const notice = controller.getState().notice!;
        expect(notice.leave).toBe(leave);
        expect(iphoneNotTold(notice, "Studio")).toEqual(
          leave === "removes"
            ? {
                title: "Finish removing Alex's iPhone",
                detail:
                  "Alex's iPhone stopped sharing, but Opensteer on Studio couldn't be told. Remove it from Devices on another device.",
              }
            : {
                title: "Sign-out waiting for Studio",
                detail:
                  "Alex's iPhone stopped sharing. Open this app again when Studio is online to finish signing out.",
              },
        );
        expect(host.commands).not.toContain("machine.revoke");
        // Once that Home can be reached, the leave goes, and what waited for it is done.
        reachable = true;
        await expect(controller.retryLeave()).resolves.toBe("removed");
        expect(controller.getState().notice).toEqual(leave === "waiting" ? null : notice);
      },
    );

    it.each(["keeps it", "doesn't keep it"] as const)(
      "counts a signed leave the detach's retry delivered as told, sending nothing more: its Home %s",
      async (home) => {
        const delivered = vi.fn(async (): Promise<LeaveDelivery> => "removed");
        const { controller, fake } = open({ deliverLeave: delivered });
        fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        const host = home === "keeps it" ? keepingHost() : fakeHost();
        controller.attachHost({ deploymentId, hostClient: host.client });
        const stopped = controller.owner.stop()!;
        // The sign-out detaches the Home, whose retry delivers the leave before it is told.
        controller.attachHost(null);
        await vi.waitFor(() => expect(fake.bridge.getSnapshot().pendingLeaves).toEqual([]));
        await expect(controller.owner.tellHost(stopped, host.client.dispatch)).resolves.toBe(
          "removed",
        );
        expect(delivered).toHaveBeenCalledOnce();
        expect(host.commands).toEqual([]);
        expect(controller.getState().notice).toBeNull();
      },
    );

    it("never sends the same signed leave twice when its Home's word arrives while it is out", async () => {
      // That Home never answers: the attempt runs out its time, and may still be out after.
      const delivered = vi.fn(() => new Promise<LeaveDelivery>(() => undefined));
      const { controller, fake } = open({ deliverLeave: delivered });
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      controller.owner.stop();
      // Its Home attached before its capabilities are read: the signed leave goes, undecided.
      let unified: boolean | undefined;
      const listeners = new Set<() => void>();
      const machines = [
        {
          id: runnerId,
          selfRunnerId: runnerId,
          drivers: [{ role: "self", runnerId }, { role: "screen" }],
        },
      ];
      const host = fakeHost();
      Object.assign(host.client, {
        getSnapshot: () => ({
          machines,
          ...(unified === undefined ? {} : { unifiedPhonesAvailable: unified }),
        }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });
      controller.attachHost({ deploymentId, hostClient: host.client });
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
      // It keeps this phone, with screen control: the signed leave alone, as already went.
      unified = true;
      for (const listener of listeners) listener();
      await expect(controller.retryLeave()).resolves.toBe("unreachable");
      expect(delivered).toHaveBeenCalledOnce();
      expect(host.commands).toEqual([]);
      // The next ordinary retry sends it again.
      await controller.retryLeave();
      expect(delivered).toHaveBeenCalledTimes(2);
      expect(host.commands).toEqual([]);
    });

    it.each(["after", "while"] as const)(
      "sends a leave again once its Home's word arrives %s the undecided one went out",
      async (when) => {
        // Kept by its older self for a Home that can't take a signed leave, after a restart.
        const answer = deferred<LeaveDelivery>();
        const delivered = vi.fn(() => answer.promise);
        const first = open({ devicesV1: false });
        first.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
        first.controller.owner.stop();
        first.controller.dispose();
        const restarted = new IphoneAppsController({
          bridge: first.fake.bridge,
          deliverLeave: delivered,
          shownApprovals: memoryShownFile(),
          timing: fast,
        });
        controllers.push(restarted);
        // That Home attached, its capabilities not read yet: only the signed leave goes.
        let unified: boolean | undefined;
        const listeners = new Set<() => void>();
        const host = fakeHost();
        Object.assign(host.client, {
          getSnapshot: () => ({
            machines: [],
            ...(unified === undefined ? {} : { unifiedPhonesAvailable: unified }),
          }),
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        });
        restarted.attachHost({ deploymentId, hostClient: host.client });
        await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
        const arrive = () => {
          // From before unified phones: it doesn't keep phones, and removes this one by command.
          unified = false;
          for (const listener of listeners) listener();
        };
        if (when === "while") arrive();
        answer.resolve("missing");
        if (when === "after") {
          // The undecided one came back unanswered before the word arrived.
          await expect(restarted.retryLeave()).resolves.toBe("missing");
          arrive();
        }
        await vi.waitFor(() => expect(first.fake.bridge.getSnapshot().pendingLeaves).toEqual([]));
        expect(host.commands).toEqual(["machine.revoke"]);
        expect(delivered).toHaveBeenCalledOnce();
      },
    );

    it("removes through what the sign-out lends to the leave its detach already sent", async () => {
      const answer = deferred<LeaveDelivery>();
      const delivered = vi.fn(() => answer.promise);
      const { controller, fake } = open({ deliverLeave: delivered });
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      asUpgradedIdentity(fake);
      // A Home from before unified phones: it doesn't keep this phone.
      const host = fakeHost();
      controller.attachHost({ deploymentId, hostClient: host.client });
      const stopped = controller.owner.stop()!;
      expect(stopped.keepsPhone).toBe(false);
      // The sign-out detaches that Home: the retry that starts has nothing to remove it with.
      controller.attachHost(null);
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
      const told = controller.owner.tellHost(stopped, host.client.dispatch);
      // That Home can't take a signed leave: the removal goes through the sign-out's dispatcher.
      answer.resolve("missing");
      await expect(told).resolves.toBe("removed");
      expect(delivered).toHaveBeenCalledOnce();
      expect(host.commands).toEqual(["machine.revoke"]);
      expect(fake.bridge.getSnapshot().pendingLeaves).toEqual([]);
      expect(controller.getState().notice).toBeNull();
    });

    it("never removes a phone its Home keeps by the time the removal would go", async () => {
      const answer = deferred<LeaveDelivery>();
      const delivered = vi.fn(() => answer.promise);
      const { controller, fake } = open({ deliverLeave: delivered });
      fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
      const runnerId = fake.device.runnerId();
      asUpgradedIdentity(fake);
      // Read as from before unified phones: the signed leave goes, then removal by command.
      const older = fakeHost();
      controller.attachHost({ deploymentId, hostClient: older.client });
      const stopped = controller.owner.stop()!;
      expect(stopped.keepsPhone).toBe(false);
      const told = controller.owner.tellHost(stopped, older.client.dispatch);
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
      // Before the signed leave is answered, that Home comes back updated, keeping this phone with
      // screen control.
      const updated = keepingHost();
      const snapshot = updated.client.getSnapshot();
      const machines = [
        {
          id: runnerId,
          selfRunnerId: runnerId,
          drivers: [{ role: "self", runnerId }, { role: "screen" }],
        },
      ];
      Object.assign(updated.client, { getSnapshot: () => ({ ...snapshot, machines }) });
      controller.attachHost({ deploymentId, hostClient: updated.client });
      answer.resolve("missing");
      await expect(told).resolves.toBe("unconfirmed");
      expect(older.commands).toEqual([]);
      expect(updated.commands).toEqual([]);
      expect(fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
      // The person hears the sign-out waits for that Home, not to remove the phone there.
      expect(controller.getState().notice?.leave).toBe("waiting");
    });

    it("delivers a leave kept for its older self by signature, never by removal", async () => {
      const delivered = vi.fn(async (): Promise<LeaveDelivery> => "missing");
      const { controller, fake } = open({ devicesV1: false, deliverLeave: delivered });
      fake.device.enrolledTo({ deploymentId, name: "Pixel 7" });
      const host = keepingHost();
      controller.attachHost({ deploymentId, hostClient: host.client });
      const stopped = controller.owner.stop()!;
      expect(stopped.left).toBe(true);
      await expect(controller.owner.tellHost(stopped, host.client.dispatch)).resolves.toBe(
        "unconfirmed",
      );
      expect(delivered).toHaveBeenCalled();
      expect(host.commands).not.toContain("machine.revoke");
      expect(fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
    });
  });

  it("delivers a retained leave through a moved route only for the same pinned Host", async () => {
    const delivered: string[] = [];
    const { controller, fake } = open({
      autoConnect: true,
      deliverLeave: async (leave) => {
        delivered.push(leave.hostUrl);
        return leave.hostUrl === "https://moved.example" ? "removed" : "refused";
      },
    });
    const host = fakeHost({ dispatch: mint });
    Object.assign(host.client, { getSnapshot: () => ({ machines: [], devicesAvailable: true }) });
    await controller.add({
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "Phone",
    });
    const stopped = controller.owner.stop();
    await expect(controller.owner.tellHost(stopped!, null)).resolves.toBe("unconfirmed");
    const moved = fakeHost({ target: { ...pairing, hostUrl: "https://moved.example" } });
    Object.assign(moved.client, { getSnapshot: () => ({ machines: [], devicesAvailable: true }) });
    controller.attachHost({ deploymentId, hostClient: moved.client });
    await vi.waitFor(
      () =>
        expect(
          fake.bridge.getSnapshot().pendingLeaves,
          "moved Host never confirmed removal",
        ).toEqual([]),
      { timeout: 1_000 },
    );
    expect(delivered).toEqual([pairing.hostUrl, pairing.hostUrl, "https://moved.example"]);
  });

  it("keeps a legacy leave through failed authenticated removal and a restart", async () => {
    const first = open({ devicesV1: false, deliverLeave: async () => "missing" });
    first.fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const stopped = first.controller.owner.stop();
    const offline = fakeHost({
      dispatch: () => {
        throw new Error("offline");
      },
    });
    await expect(first.controller.owner.tellHost(stopped!, offline.client.dispatch)).resolves.toBe(
      "unconfirmed",
    );
    expect(first.fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
    first.controller.dispose();
    const restarted = new IphoneAppsController({
      bridge: first.fake.bridge,
      shownApprovals: memoryShownFile(),
      timing: fast,
    });
    controllers.push(restarted);
    const host = fakeHost();
    restarted.attachHost({ deploymentId, hostClient: host.client });
    await vi.waitFor(
      () =>
        expect(
          first.fake.bridge.getSnapshot().pendingLeaves,
          "legacy removal was never confirmed",
        ).toEqual([]),
      { timeout: 1_000 },
    );
    expect(host.commands).toEqual(["machine.revoke"]);
  });

  it("keeps a modern leave on 404 or refusal until removal is confirmed", async () => {
    for (const outcome of ["missing", "refused"] as const) {
      const { controller, fake } = open({ deliverLeave: async () => outcome });
      fake.device.enrolledTo({ deploymentId, name: "Phone" });
      const stopped = controller.owner.stop();
      await expect(controller.owner.tellHost(stopped!, null)).resolves.toBe("unconfirmed");
      expect(fake.bridge.getSnapshot().pendingLeave).not.toBeNull();
    }
  });

  it("reads durable native removal after an empty snapshot and across restart", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    fake.bridge.disconnect();
    const empty = fake.bridge.getSnapshot();
    const durable = {
      ...empty,
      issue: "removed" as const,
      removedFrom: { deploymentId, deploymentName: "Home" },
    };
    fake.bridge.getSnapshot = () => durable;
    const restarted = new IphoneAppsController({
      bridge: fake.bridge,
      shownApprovals: memoryShownFile(),
    });
    controllers.push(restarted);
    await restarted.load();
    expect(restarted.getState().removedFrom).toEqual(durable.removedFrom);
    expect(controller.getState().snapshot.enrollment).toBeNull();
  });

  it("retains binding across views and binds a replacement session independently", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost({ devices: true });
    let sessionId = "ses_first";
    Object.assign(host.client, {
      getSnapshot: () => ({
        machines: [],
        devicesAvailable: true,
        session: "authenticated",
        sessionId,
      }),
    });
    Object.assign(host.client.rpc, {
      "sessions.list": async () => ({
        ok: true,
        data: { sessions: [{ id: sessionId, current: true, deviceId: null }] },
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    await vi.waitFor(
      () =>
        expect(
          controller.owner.sessionBound(deploymentId),
          "The first session was never bound",
        ).toBe(true),
      { timeout: 1000 },
    );
    controller.attachHost({ deploymentId: otherDeploymentId, hostClient: fakeHost().client });
    expect(controller.owner.sessionBound(deploymentId)).toBe(true);
    sessionId = "ses_second";
    controller.attachHost({ deploymentId, hostClient: host.client });
    expect(controller.owner.sessionBound(deploymentId)).toBe(false);
    await vi.waitFor(
      () =>
        expect(
          controller.owner.sessionBound(deploymentId),
          "The replacement session was never bound",
        ).toBe(true),
      { timeout: 1000 },
    );
    expect(host.bound).toHaveLength(2);
    expect(fake.device.calls.filter((call) => call.startsWith("signSessionBinding:"))).toEqual([
      "signSessionBinding:ses_first",
      "signSessionBinding:ses_second",
    ]);
  });

  it("binds its session again when a restore asks this phone to sign in again", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost({ devices: true });
    Object.assign(host.client, {
      getSnapshot: () => ({
        machines: [],
        devicesAvailable: true,
        session: "authenticated",
        sessionId: "ses_current",
      }),
    });
    Object.assign(host.client.rpc, {
      "sessions.list": async () => ({
        ok: true,
        data: { sessions: [{ id: "ses_current", current: true, deviceId: null }] },
      }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    await vi.waitFor(() => expect(host.bound).toHaveLength(1), { timeout: 1000 });

    fake.device.raise("sign-in-required");
    expect(iphoneStatusLine(controller.getState().snapshot, "Opensteer", true, "phone")).toEqual({
      text: "Sign in again to keep using this phone with Opensteer.",
      tone: "amber",
    });
    await vi.waitFor(() => expect(host.bound).toHaveLength(2), { timeout: 1000 });
    expect(controller.owner.sessionBound(deploymentId)).toBe(true);
  });

  it("binds when capabilities arrive, and retries a failed sessions read", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost({ devices: false });
    const listeners = new Set<() => void>();
    let devices = false;
    let authenticated = false;
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({
        ok: true,
        data: { sessions: [{ id: "ses_current", current: true, deviceId: null }] },
      });
    Object.assign(host.client, {
      getSnapshot: () => ({
        machines: [],
        devicesAvailable: devices,
        session: authenticated ? "authenticated" : "checking",
      }),
      subscribe: (f: () => void) => {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    });
    Object.assign(host.client.rpc, { "sessions.list": read });
    controller.attachHost({ deploymentId, hostClient: host.client });
    devices = true;
    for (const f of listeners) f();
    await settle();
    expect(read).not.toHaveBeenCalled();
    authenticated = true;
    for (const f of listeners) f();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    for (const f of listeners) f();
    await vi.waitFor(() => expect(controller.owner.sessionBound(deploymentId)).toBe(true), {
      timeout: 1_000,
    });
    expect(host.bound).toHaveLength(1);
  });

  it("leaves with the signed proof alone, never a second authenticated revoke", async () => {
    const delivered: IphonePendingLeave[] = [];
    const { controller, fake } = open({
      deliverLeave: async (leave) => {
        delivered.push(leave);
        return "removed";
      },
    });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const runnerId = fake.device.runnerId();
    const host = fakeHost();
    const stopped = controller.owner.stop();
    expect(await controller.owner.tellHost(stopped!, host.client.dispatch)).toBe("removed");
    expect(delivered).toEqual([
      expect.objectContaining({ deploymentId, runnerId, hostUrl: "https://mac-mini.example.test" }),
    ]);
    expect(host.commands).toEqual([]);
    expect(fake.bridge.getSnapshot().pendingLeave).toBeNull();
    expect(controller.getState().notice).toBeNull();
  });

  it("keeps an undelivered leave and delivers it after a restart", async () => {
    const answers: LeaveDelivery[] = ["unreachable", "removed"];
    const deliverLeave = vi.fn(async () => answers.shift()!);
    const first = open({ deliverLeave });
    first.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const stopped = first.controller.owner.stop();
    expect(await first.controller.owner.tellHost(stopped!, null)).toBe("unconfirmed");
    expect(first.controller.getState().notice?.kind).toBe("not-told");
    const kept = first.fake.bridge.getSnapshot().pendingLeave;
    expect(kept?.deploymentId).toBe(deploymentId);
    first.controller.dispose();

    // A new process over the same native store.
    const restarted = new IphoneAppsController({
      bridge: first.fake.bridge,
      deliverLeave,
      shownApprovals: memoryShownFile(),
      timing: fast,
    });
    controllers.push(restarted);
    await restarted.load();
    await vi.waitFor(() => expect(first.fake.bridge.getSnapshot().pendingLeave).toBeNull(), {
      timeout: 1_000,
    });
    expect(deliverLeave).toHaveBeenLastCalledWith(kept);
  });

  it("waits for an offline sign-out to remove the old device before adding a replacement", async () => {
    let reachable = false;
    const { controller, fake } = open({
      autoConnect: true,
      deliverLeave: async () => (reachable ? "removed" : "unreachable"),
    });
    fake.device.enrolledTo({ deploymentId, name: "iPhone" });
    const oldRunner = fake.device.runnerId();
    const stopped = controller.owner.stop();
    expect(await controller.owner.tellHost(stopped!, null)).toBe("unconfirmed");
    const host = fakeHost({
      dispatch: (command) => {
        expect(fake.bridge.getSnapshot().pendingLeave).toBeNull();
        return mint(command);
      },
    });
    const input = {
      deploymentId,
      hostClient: host.client,
      iphoneAppsAvailable: true,
      name: "iPhone",
    };

    await expect(controller.add(input)).resolves.toEqual({
      failure: { kind: "host-unreachable" },
      kind: "failed",
    });
    expect(host.commands).toEqual([]);
    expect(fake.bridge.getSnapshot().pendingLeave?.runnerId).toBe(oldRunner);
    reachable = true;
    await expect(controller.add(input)).resolves.toMatchObject({ kind: "added" });
    expect(fake.bridge.getSnapshot().enrollment?.runnerId).not.toBe(oldRunner);
    expect(host.commands).toEqual(["runner.enrollment.createPhone"]);
  });

  it("remembers a removal across restarts until Set up again", async () => {
    const removedFile = memoryRemovedFile();
    const { controller, fake } = open({ removedFile });
    const removed: string[] = [];
    controller.owner.onRemoved((id) => removed.push(id));
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.removedByHost();
    expect(removed).toEqual([deploymentId]);
    // The phone's name as it was added titles the removed screen.
    expect(controller.getState().removedFrom).toEqual({
      deploymentId,
      deploymentName: "Mac mini",
      name: "Alex's iPhone",
    });
    await vi.waitFor(() => expect(removedFile.stored).not.toBeNull(), { timeout: 1_000 });

    const restarted = open({ removedFile });
    await restarted.controller.load();
    expect(restarted.controller.getState().removedFrom).toMatchObject({
      deploymentId,
      name: "Alex's iPhone",
    });
    await restarted.controller.clearRemoved();
    expect(restarted.controller.getState().removedFrom).toBeNull();
    expect(removedFile.stored).toBeNull();
  });

  it("binds the session open here once per attachment, and only on a devices-v1 Host", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const runnerId = fake.device.runnerId();
    const old = sessionHost({ devices: false });
    controller.attachHost({ deploymentId, hostClient: old.client });
    await settle();
    expect(old.bound).toEqual([]);
    expect(controller.owner.sessionBound(deploymentId)).toBe(false);

    const host = sessionHost({ devices: true });
    controller.attachHost({ deploymentId, hostClient: host.client });
    await vi.waitFor(() => expect(controller.owner.sessionBound(deploymentId)).toBe(true), {
      timeout: 1_000,
    });
    expect(host.bound).toEqual([
      { machineId: runnerId, proof: { issuedAt: expect.any(String), signature: "B".repeat(86) } },
    ]);
    expect(fake.device.calls).toContain("signSessionBinding:ses_current");
    // A later snapshot on the same attachment binds nothing again.
    fake.device.reconnect();
    await settle();
    expect(host.bound).toHaveLength(1);
    expect(controller.owner.stop()?.sessionBound).toBe(true);
  });
});

function sessionHost(options: { readonly devices: boolean }) {
  const base = fakeHost();
  const bound: unknown[] = [];
  const client = Object.assign(Object.create(base.client) as HostClient, {
    getSnapshot: () => ({
      machines: [],
      devicesAvailable: options.devices,
      session: "authenticated",
    }),
    subscribe: () => () => undefined,
    rpc: {
      ...base.client.rpc,
      "sessions.list": async () => ({
        ok: true,
        data: { sessions: [{ id: "ses_current", current: true, deviceId: null }] },
      }),
    },
    bindDeviceSession: async (input: unknown) => {
      bound.push(input);
    },
  });
  return { bound, client };
}

function memoryRemovedFile(): RemovedFile & { stored: RemovedFrom | null } {
  const file = {
    stored: null as RemovedFrom | null,
    read: async () => file.stored,
    write: async (value: RemovedFrom | null) => {
      file.stored = value;
    },
  };
  return file;
}

type TestApprovalInput = {
  setupRequestId: string;
  decision: "allow" | "deny";
  expected: { definitionId: IphoneAppId; access: "read" | "read-write" };
};
let activeDevice: {
  listed: readonly IphoneAppsApproval[];
  listeners: Set<() => void>;
  runnerId: () => string;
  respond: (input: TestApprovalInput) => Promise<IphoneApprovalOutcome>;
};

function open(
  options: {
    readonly devicesV1?: boolean;
    readonly autoConnect?: boolean;
    readonly offers?: readonly IphoneAppId[];
    readonly shown?: MemoryShownFile;
    readonly enrollNative?: NativePhoneEnrollment;
    readonly deliverLeave?: DeliverLeave;
    readonly removedFile?: RemovedFile;
  } = {},
) {
  const fake = createFakeIphoneApps({
    autoConnect: options.autoConnect ?? false,
    ...(options.devicesV1 === undefined ? {} : { devicesV1: options.devicesV1 }),
    deviceName: "Alex's iPhone",
    ...(options.offers === undefined ? {} : { offers: options.offers }),
  });
  const state = {
    listed: [] as readonly IphoneAppsApproval[],
    listeners: new Set<() => void>(),
    runnerId: fake.device.runnerId,
    respond: async (_input: TestApprovalInput): Promise<IphoneApprovalOutcome> => ({
      kind: "allowed",
    }),
  };
  const respondApproval = async (input: TestApprovalInput): Promise<IphoneApprovalOutcome> => {
    (fake.device.calls as string[]).push(
      `respondApproval:${input.setupRequestId}:${input.decision}:${input.expected.definitionId}:${input.expected.access}`,
    );
    state.listed = state.listed.filter((item) => item.setupRequestId !== input.setupRequestId);
    for (const listener of state.listeners) listener();
    return { kind: input.decision === "allow" ? "allowed" : "declined" };
  };
  const bridge = Object.assign(fake.bridge, { respondApproval });
  const device = Object.assign(fake.device, {
    listApprovals: (items: readonly IphoneAppsApproval[]) => {
      state.listed = items;
      for (const listener of state.listeners) listener();
    },
  });
  state.respond = (input) => bridge.respondApproval(input);
  activeDevice = state;
  const controller = new IphoneAppsController({
    bridge: fake.bridge,
    shownApprovals: options.shown ?? memoryShownFile(),
    timing: fast,
    ...(options.enrollNative === undefined ? {} : { enrollNative: options.enrollNative }),
    ...(options.deliverLeave === undefined ? {} : { deliverLeave: options.deliverLeave }),
    ...(options.removedFile === undefined ? {} : { removedFile: options.removedFile }),
  });
  controllers.push(controller);
  return { controller, fake: { bridge, device } };
}

type Sent = HostApiCommandInput & { readonly [key: string]: unknown };

interface HostRecord {
  readonly connections: readonly unknown[];
  readonly requests: readonly unknown[];
}

const allIphoneApps: readonly IphoneAppId[] = [
  "apple-calendar",
  "apple-contacts",
  "apple-reminders",
  "iphone-location",
  "iphone-photos",
];
const baseIphoneApps = allIphoneApps.slice(0, 3);

function fakeHost(
  options: {
    /** The iPhone definitions the Host's catalog lists, or that it can't be read. */
    readonly catalog?: readonly IphoneAppId[] | "unreachable";
    readonly dispatch?: (command: Sent) => unknown;
    /** The Host's own record, read back after an answer was lost; throws when unreachable. */
    readonly record?: () => HostRecord | Promise<HostRecord>;
    readonly target?: typeof pairing;
  } = {},
) {
  const sent: Sent[] = [];
  const commands: string[] = [];
  const reads: string[] = [];
  const device = activeDevice;
  const listedRecords = () =>
    device?.listed.map((item) => ({
      ...item,
      ...hostRequest(item.setupRequestId, device.runnerId(), item.definitionId, item.access),
    })) ?? [];
  const record = options.record ?? (() => ({ connections: [], requests: listedRecords() }));
  let machines: readonly unknown[] = [];

  const client = {
    // Read, and from before unified phones: it doesn't keep a phone when its app leaves.
    getSnapshot: () => ({ machines, unifiedPhonesAvailable: false }),
    subscribe: (listener: () => void) => {
      const update = () => {
        machines = [];
        listener();
      };
      device?.listeners.add(update);
      return () => device?.listeners.delete(update);
    },
    dispatch: async (command: Sent) => {
      sent.push(command);
      commands.push(command.type);
      if (command.type === "integration.computer.setup.respond") {
        const request = [...(await record()).requests, ...listedRecords()].find(
          (row) => (row as { id: string }).id === command.setupRequestId,
        ) as { definitionId: IphoneAppId; access: "read" | "read-write" } | undefined;
        if (!request) throw new Error("No longer waiting");
        const outcome = await device.respond({
          setupRequestId: command.setupRequestId,
          decision: command.decision,
          expected: request,
        });
        if (outcome.kind === "unavailable" || outcome.kind === "refused")
          throw new Error(outcome.message);
        return { type: command.type };
      }
      const answer = await options.dispatch?.(command);
      return answer ?? { type: command.type };
    },
    rpc: {
      "integration.computer.setup.review": async ({
        setupRequestId,
      }: {
        setupRequestId: string;
      }) => {
        const request = [...(await record()).requests, ...listedRecords()].find(
          (row) => (row as { id: string }).id === setupRequestId,
        );
        if (!request) throw new Error("No longer waiting");
        return { ok: true, data: { request, app: null } };
      },
      "agentPhone.target.get": async () => {
        reads.push("agentPhone.target.get");
        return { data: options.target ?? pairing, ok: true };
      },
      "integration.platform.get": async () => {
        reads.push("integration.platform.get");
        const catalog = options.catalog ?? allIphoneApps;
        if (catalog === "unreachable") throw new Error("The Host could not be reached.");
        return {
          data: {
            catalog: catalog.map((id) => ({
              definition: { computerApp: { platforms: ["ios"] }, id },
            })),
          },
          ok: true,
        };
      },
      "integration.computer.setup.list": async () => {
        reads.push("integration.computer.setup.list");
        return { data: { requests: (await record()).requests }, ok: true };
      },
      "integrations.get": async () => {
        reads.push("integrations.get");
        return { data: { connections: (await record()).connections }, ok: true };
      },
    },
  } as unknown as HostClient;
  return { client, commands, reads, sent };
}

function mint(command: Sent) {
  return {
    enrollmentId: `ren_${String(command.idempotencyKey).slice(-12)}`,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    pairing,
    token: `enrollment-token-${"t".repeat(40)}`,
    type: "runner.enrollment.createPhone",
  };
}

/** The Host's own pending request, as `integration.computer.setup.list` reads it. */
function hostRequest(
  id: string,
  runnerId: string,
  definitionId: IphoneAppId,
  access: "read" | "read-write",
) {
  return { access, app: null, definitionId, id, kind: "app", runnerId };
}

/** The Host's connection for one of this iPhone's apps, as `integrations.get` reads it. */
function hostConnection(
  runnerId: string,
  definitionId: IphoneAppId,
  access: "read" | "read-write",
) {
  return {
    computer: { access, runnerId },
    definitionId,
    id: `con_${definitionId}`,
    status: "active",
  };
}

function approval(
  setupRequestId: string,
  definitionId: IphoneAppId,
  access: "read" | "read-write",
  createdAt = "2026-10-26T12:00:00.000Z",
) {
  return {
    access,
    createdAt,
    definitionId,
    expiresAt: approvalExpiresAt,
    reason: null,
    setupRequestId,
    threadTitle: null,
  };
}

interface MemoryShownFile extends ShownApprovalsFile {
  entries(): readonly ShownApproval[];
  ids(): readonly string[];
}

function memoryShownFile(): MemoryShownFile {
  let stored: readonly ShownApproval[] = [];
  return {
    entries: () => stored,
    ids: () => stored.map(({ id }) => id),
    read: async () => stored,
    write: async (entries) => {
      stored = [...entries].sort((left, right) => left.id.localeCompare(right.id));
    },
  };
}

/** An identity from before leaves said whether their Home takes one signed. */
function asUpgradedIdentity(fake: FakeIphoneApps): void {
  const read = fake.bridge.getSnapshot.bind(fake.bridge);
  fake.bridge.getSnapshot = () => {
    const snapshot = read();
    const pending = (snapshot.pendingLeaves ?? []).map(
      ({ devicesV1: _support, ...record }) => record,
    );
    return { ...snapshot, pendingLeave: pending[0] ?? null, pendingLeaves: pending };
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
}

export type { FakeIphoneApps };
