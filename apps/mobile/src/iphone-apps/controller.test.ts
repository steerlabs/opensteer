import { HostClientRequestError, type HostClient } from "@opensteer/client/host";
import type { HostApiCommandInput, MachineSummary } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IphonePendingLeave } from "../platform/iphone-apps.js";
import {
  IphoneAppsController,
  type DeliverLeave,
  type IphoneAppsTiming,
  type LeaveDelivery,
  type NativePhoneEnrollment,
} from "./controller.js";
import { createFakeIphoneApps } from "./fake-bridge.js";
import { addIphoneFailureText, iphoneNotTold, iphoneStatusLine } from "./model.js";

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const otherDeploymentId = "dep_0192f4a1-4444-4000-8000-000000000004";
const fast: IphoneAppsTiming = { enrollWaitMs: 50, revokeMs: 50 };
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
    const adding = controller.add({
      deploymentId,
      hostClient: host.client,
      name: "Phone",
    });
    await vi.waitFor(() => expect(host.sent).toHaveLength(1), { timeout: 1_000 });
    expect(host.sent[0]).toMatchObject({
      preparedIdentity: { runnerId: fake.device.runnerId(), publicKeyPem: "fake-public-key" },
    });
    const issuedRunnerId = fake.device.runnerId();
    const stopped = controller.owner.stop();
    expect(stopped?.runnerId).toBe(issuedRunnerId);
    await expect(controller.owner.tellHost(stopped!)).resolves.toBe("removed");
    expect(delivered[0]).toMatchObject({
      deploymentId,
      preparedIdentity: { runnerId: issuedRunnerId },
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
    await fake.bridge.beginIssuance({ pairing, devicesV1: true, name: "Phone" });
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
    await expect(
      controller.add({
        deploymentId,
        hostClient: host.client,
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
    const opened = open({ enrollNative });
    const host = fakeHost();
    await expect(
      opened.controller.add({
        deploymentId,
        hostClient: host.client,
        name: "Android phone",
      }),
    ).resolves.toMatchObject({ kind: "added" });
    expect(host.commands).toEqual([]);
    expect(opened.fake.device.calls).toEqual(["prepare"]);
    // Cancelled from its Home's page: its signed leave removes it there.
    await opened.controller.remove();
    expect(opened.fake.device.calls).toContain("leave");
    expect(opened.fake.bridge.getSnapshot().pendingLeaves).toEqual([]);
    expect(host.commands).toEqual([]);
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

  it("J4: never mints while another Deployment holds this iPhone, or once it is added", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId: otherDeploymentId, name: "Alex's iPhone" });
    const host = fakeHost();

    const elsewhere = await controller.add({
      deploymentId,
      hostClient: host.client,
      name: "Alex's iPhone",
    });
    expect(elsewhere).toEqual({ failure: { kind: "enrolled-elsewhere" }, kind: "failed" });

    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const already = await controller.add({
      deploymentId,
      hostClient: host.client,
      name: "Alex's iPhone",
    });
    expect(already).toMatchObject({ kind: "added" });
    expect(host.commands).toEqual([]);
    expect(fake.device.calls.filter((call) => call !== "getSnapshot")).toEqual([]);
  });

  it("asks for a newer web view at once, and mints nothing for a phone that could not connect", async () => {
    const { controller, fake } = open();
    fake.device.outdateWebView();
    const host = fakeHost();
    const outcome = await controller.add({ deploymentId, hostClient: host.client, name: "Pixel" });
    expect(outcome).toEqual({ failure: { kind: "webview-outdated" }, kind: "failed" });
    if (outcome.kind !== "failed") throw new Error("Expected a failure");
    expect(addIphoneFailureText(outcome.failure, "Opensteer", "phone")).toBe(
      "Update Android System WebView and Chrome in the Play Store, then try again.",
    );
    expect(host.commands).toEqual([]);
    expect(fake.device.calls).toEqual(["prepare"]);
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

describe("the iPhone's owner", () => {
  it("is not stopped or moved by switching the open Deployment", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    controller.attachHost({ deploymentId: otherDeploymentId, hostClient: fakeHost().client });
    controller.attachHost(null);
    controller.attachHost({ deploymentId, hostClient: fakeHost().client });
    await settle();
    expect(fake.device.calls).not.toContain("leave");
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
});

describe("what iOS lets this phone share", () => {
  it("asks iOS one thing at a time, and reads what it then allows", async () => {
    const { controller, fake } = open();
    const photos = deferred<"limited">();
    fake.device.answerPermissionWith("photos", photos.promise);
    const first = controller.requestPermission("photos");
    const second = controller.requestPermission("calendar");
    await settle();
    // iOS queues no prompt of its own: Calendar's waits for the answer about Photos.
    expect(fake.device.calls).toEqual(["requestPermission:photos"]);
    photos.resolve("limited");
    await Promise.all([first, second]);
    expect(fake.device.calls).toEqual(["requestPermission:photos", "requestPermission:calendar"]);
    expect(controller.getState().snapshot.permissions).toMatchObject({
      photos: "limited",
      calendars: "granted",
      contacts: "requestable",
    });
    await controller.chooseShared("photos");
    await controller.chooseShared("contacts");
    expect(fake.device.calls.slice(-2)).toEqual(["choosePhotos", "chooseContacts"]);
  });

  it("hears a change made in iPhone Settings", () => {
    const { controller, fake } = open();
    const heard = vi.fn();
    controller.subscribe(heard);
    fake.device.setPermission("contacts", "denied");
    expect(heard).toHaveBeenCalled();
    expect(controller.getState().snapshot.permissions.contacts).toBe("denied");
  });
});

describe("leaving", () => {
  it("stops at once, and says so when the Home can't be told in time", async () => {
    vi.useFakeTimers();
    const { controller, fake } = open({ deliverLeave: () => new Promise<never>(() => undefined) });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const runnerId = fake.device.runnerId();
    const stopped = controller.owner.stop();
    expect(stopped).toEqual({
      deploymentId,
      deploymentName: "Mac mini",
      name: "Alex's iPhone",
      runnerId,
      sessionBound: false,
    });
    expect(controller.owner.enrolledDeploymentId()).toBeNull();
    const telling = controller.owner.tellHost(stopped!);
    await vi.advanceTimersByTimeAsync(fast.revokeMs + 1);
    await expect(telling).resolves.toBe("unconfirmed");
    const { notice } = controller.getState();
    expect(notice).toEqual({
      deploymentId,
      deploymentName: "Mac mini",
      name: "Alex's iPhone",
    });
    expect(iphoneNotTold(notice!, "Studio")).toEqual({
      title: "Sign-out waiting for Studio",
      detail:
        "Alex's iPhone stopped sharing. Open this app again when Studio is online to finish signing out.",
    });
  });

  it("tells the Home by the signed leave alone, once", async () => {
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
    controller.attachHost({ deploymentId, hostClient: host.client });
    const stopped = controller.owner.stop();
    // The sign-out's own ask and the retry a new attachment starts share one delivery.
    controller.attachHost(null);
    await expect(controller.owner.tellHost(stopped!)).resolves.toBe("removed");
    await expect(controller.owner.tellHost(stopped!)).resolves.toBe("removed");
    expect(delivered).toEqual([
      expect.objectContaining({ deploymentId, runnerId, hostUrl: "https://mac-mini.example.test" }),
    ]);
    expect(host.commands).toEqual([]);
    expect(fake.bridge.getSnapshot().pendingLeaves).toEqual([]);
    expect(controller.getState().notice).toBeNull();
  });

  it("has nothing to tell a Home that never heard of this phone", async () => {
    const deliverLeave = vi.fn(async (): Promise<LeaveDelivery> => "removed");
    const { controller } = open({ deliverLeave });
    const host = fakeHost({ dispatch: () => new Promise(() => undefined) });
    // Stopped before anything was minted: only the add was under way.
    void controller.add({ deploymentId, hostClient: host.client, name: "iPhone" });
    const stopped = controller.owner.stop();
    expect(stopped?.runnerId).toBeNull();
    await expect(controller.owner.tellHost(stopped!)).resolves.toBe("removed");
    expect(deliverLeave).not.toHaveBeenCalled();
  });

  it("says whether its Home keeps the phone for screen control, once that Home's list says", () => {
    const { controller, fake } = open();
    expect(controller.owner.leaving?.()).toBeNull();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    expect(controller.owner.leaving?.()).toEqual({ deploymentId });
    const listed = (roles: readonly string[], attached = true) =>
      fakeHost({
        machines: [
          {
            id: fake.device.runnerId(),
            drivers: roles.map((role) => ({ role, attached: role === "self" || attached })),
          },
        ] as unknown as readonly MachineSummary[],
      }).client;
    controller.attachHost({ deploymentId, hostClient: listed(["self", "screen"]) });
    expect(controller.owner.leaving?.()).toEqual({ deploymentId, screen: true });
    controller.attachHost({ deploymentId, hostClient: listed(["self", "screen"], false) });
    expect(controller.owner.leaving?.()).toEqual({ deploymentId, screen: false });
    controller.attachHost({ deploymentId, hostClient: listed(["self"]) });
    expect(controller.owner.leaving?.()).toEqual({ deploymentId, screen: false });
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
    await controller.add({
      deploymentId,
      hostClient: host.client,
      name: "Phone",
    });
    const stopped = controller.owner.stop();
    await expect(controller.owner.tellHost(stopped!)).resolves.toBe("unconfirmed");
    const moved = fakeHost({ target: { ...pairing, hostUrl: "https://moved.example" } });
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

  it("keeps an undelivered leave and delivers it after a restart", async () => {
    const answers: LeaveDelivery[] = ["unreachable", "removed"];
    const deliverLeave = vi.fn(async () => answers.shift()!);
    const first = open({ deliverLeave });
    first.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const stopped = first.controller.owner.stop();
    expect(await first.controller.owner.tellHost(stopped!)).toBe("unconfirmed");
    expect(first.controller.getState().notice).not.toBeNull();
    const kept = first.fake.bridge.getSnapshot().pendingLeaves?.[0];
    expect(kept?.deploymentId).toBe(deploymentId);
    first.controller.dispose();

    // A new process over the same native store.
    const restarted = again(first.fake.bridge, deliverLeave);
    await restarted.load();
    await vi.waitFor(() => expect(first.fake.bridge.getSnapshot().pendingLeaves).toEqual([]), {
      timeout: 1_000,
    });
    expect(deliverLeave).toHaveBeenLastCalledWith(kept);
  });

  it("still says a sign-out waits after a restart, until its Home has it", async () => {
    let answer: LeaveDelivery = "unreachable";
    const deliverLeave = async () => answer;
    const first = open({ deliverLeave });
    first.fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const stopped = first.controller.owner.stop();
    await first.controller.owner.tellHost(stopped!);
    first.controller.dispose();

    const restarted = again(first.fake.bridge, deliverLeave);
    await restarted.load();
    await vi.waitFor(() =>
      expect(restarted.getState().notice).toMatchObject({ deploymentId, deploymentName: null }),
    );
    // Dismissed, it stays away while the app is open, though the leave is tried again.
    restarted.dismissNotice();
    expect(await restarted.retryLeave()).toBe("unreachable");
    expect(restarted.getState().notice).toBeNull();
    restarted.dispose();

    const later = again(first.fake.bridge, deliverLeave);
    expect(await later.retryLeave()).toBe("unreachable");
    expect(later.getState().notice).toMatchObject({ deploymentId });
    answer = "removed";
    expect(await later.retryLeave()).toBe("removed");
    expect(later.getState().notice).toBeNull();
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
    expect(await controller.owner.tellHost(stopped!)).toBe("unconfirmed");
    const host = fakeHost({
      dispatch: (command) => {
        expect(fake.bridge.getSnapshot().pendingLeaves).toEqual([]);
        return mint(command);
      },
    });
    const input = {
      deploymentId,
      hostClient: host.client,
      name: "iPhone",
    };

    await expect(controller.add(input)).resolves.toEqual({
      failure: { kind: "host-unreachable" },
      kind: "failed",
    });
    expect(host.commands).toEqual([]);
    expect(fake.bridge.getSnapshot().pendingLeaves?.[0]?.runnerId).toBe(oldRunner);
    reachable = true;
    await expect(controller.add(input)).resolves.toMatchObject({ kind: "added" });
    expect(fake.bridge.getSnapshot().enrollment?.runnerId).not.toBe(oldRunner);
    expect(host.commands).toEqual(["runner.enrollment.createPhone"]);
  });

  it("reads its Home's removal from the native record, across a restart, until Set up again", async () => {
    const { controller, fake } = open();
    const removed: string[] = [];
    controller.owner.onRemoved((id) => {
      // Its screens know already, so none of them says this phone was signed out.
      expect(controller.getState().removedFrom?.deploymentId).toBe(id);
      removed.push(id);
    });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    fake.device.removedByHost();
    expect(removed).toEqual([deploymentId]);
    const removedFrom = { deploymentId, deploymentName: "Mac mini", name: "Alex's iPhone" };
    expect(controller.getState().removedFrom).toEqual(removedFrom);
    controller.dispose();

    const restarted = again(fake.bridge);
    expect(restarted.getState().removedFrom).toEqual(removedFrom);
    expect(restarted.owner.removedDeploymentId?.()).toBe(deploymentId);
    await restarted.clearRemoved();
    expect(restarted.getState().removedFrom).toBeNull();
  });
});

describe("this phone's own session", () => {
  it("retains binding across views and binds a replacement session independently", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost();
    let sessionId = "ses_first";
    Object.assign(host.client, {
      getSnapshot: () => ({
        machines: [],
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
    const host = sessionHost();
    Object.assign(host.client, {
      getSnapshot: () => ({
        machines: [],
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

    // Only that it doesn't answer is known: never that its computer sleeps.
    fake.device.raise("host-unreachable");
    expect(iphoneStatusLine(controller.getState().snapshot, "Opensteer on Studio").text).toBe(
      "Can’t reach Opensteer on Studio",
    );
    fake.device.raise("sign-in-required");
    expect(iphoneStatusLine(controller.getState().snapshot, "Opensteer", "phone")).toEqual({
      text: "Sign in again to keep using this phone with Opensteer.",
      tone: "amber",
    });
    await vi.waitFor(() => expect(host.bound).toHaveLength(2), { timeout: 1000 });
    expect(controller.owner.sessionBound(deploymentId)).toBe(true);
  });

  it("stops looking up a session linked to another phone until the session changes", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost();
    let sessionId = "ses_old";
    const read = vi.fn(async () => ({
      ok: true,
      data: {
        sessions: [
          { id: sessionId, current: true, deviceId: sessionId === "ses_old" ? "other" : null },
        ],
      },
    }));
    Object.assign(host.client.rpc, { "sessions.list": read });
    Object.assign(host.client, {
      getSnapshot: () => ({ machines: [], session: "authenticated", sessionId }),
    });
    controller.attachHost({ deploymentId, hostClient: host.client });
    await settle();
    fake.device.reconnect();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(controller.owner.sessionBound(deploymentId)).toBe(false);
    sessionId = "ses_new";
    fake.device.reconnect();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.bound).toHaveLength(1);
  });

  it("binds once signed in, and retries a failed sessions read", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Phone" });
    const host = sessionHost();
    const listeners = new Set<() => void>();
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
        session: authenticated ? "authenticated" : "checking",
      }),
      subscribe: (f: () => void) => {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    });
    Object.assign(host.client.rpc, { "sessions.list": read });
    controller.attachHost({ deploymentId, hostClient: host.client });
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

  it("binds the session open here once per attachment", async () => {
    const { controller, fake } = open();
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const runnerId = fake.device.runnerId();
    const host = sessionHost();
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

function sessionHost() {
  const base = fakeHost();
  const bound: unknown[] = [];
  const client = Object.assign(Object.create(base.client) as HostClient, {
    getSnapshot: () => ({
      machines: [],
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

function open(
  options: {
    readonly autoConnect?: boolean;
    readonly enrollNative?: NativePhoneEnrollment;
    readonly deliverLeave?: DeliverLeave;
  } = {},
) {
  const fake = createFakeIphoneApps({
    autoConnect: options.autoConnect ?? false,
    deviceName: "Alex's iPhone",
  });
  const controller = new IphoneAppsController({
    bridge: fake.bridge,
    deliverLeave: options.deliverLeave ?? (async () => "removed"),
    timing: fast,
    ...(options.enrollNative === undefined ? {} : { enrollNative: options.enrollNative }),
  });
  controllers.push(controller);
  return { controller, fake };
}

/** A new process over the same native store. */
function again(
  bridge: ReturnType<typeof createFakeIphoneApps>["bridge"],
  deliverLeave: DeliverLeave = async () => "removed",
) {
  const controller = new IphoneAppsController({ bridge, deliverLeave, timing: fast });
  controllers.push(controller);
  return controller;
}

type Sent = HostApiCommandInput & { readonly [key: string]: unknown };

function fakeHost(
  options: {
    readonly dispatch?: (command: Sent) => unknown;
    readonly machines?: readonly MachineSummary[];
    readonly target?: typeof pairing;
  } = {},
) {
  const sent: Sent[] = [];
  const commands: string[] = [];
  const client = {
    getSnapshot: () => ({ machines: options.machines ?? [] }),
    subscribe: () => () => undefined,
    dispatch: async (command: Sent) => {
      sent.push(command);
      commands.push(command.type);
      return (await options.dispatch?.(command)) ?? { type: command.type };
    },
    rpc: {
      "agentPhone.target.get": async () => ({ data: options.target ?? pairing, ok: true }),
    },
  } as unknown as HostClient;
  return { client, commands, sent };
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
