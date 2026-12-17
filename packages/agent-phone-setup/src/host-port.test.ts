/**
 * The setup engine's Host port, over a client that only answers.
 *
 * Failure modes, written before the port:
 * - A screen reaches an older Home's command, or the mint drops the screen it was given.
 * - The Host's different-phone refusal surfaces as a failure with no words, or one that
 *   only looks like it (a 5xx, or another conflict) is taken for it.
 * - A refusal the Host answered is mistaken for a lost answer, so a key that holds
 *   nothing is sent again; or a lost answer is taken for a refusal, letting a key that
 *   may hold an enrollment go.
 * - An attach reuses one key across runs, or sends Mac-only fields.
 */
import { HostClientRequestError } from "@opensteer/client/host";
import {
  DeploymentIdSchema,
  DeviceIdSchema,
  HostInstanceIdSchema,
  RunnerIdSchema,
} from "@opensteer/core";
import type { PhoneScreenEnrollment } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { agentPhoneSetupHost } from "./host-port.js";

const helperId = RunnerIdSchema.parse("rnr_44444444-4444-4444-8444-444444444444");
const appRunnerId = RunnerIdSchema.parse("rnr_77777777-7777-4777-8777-777777777777");
const phoneId = DeviceIdSchema.parse("dev_88888888-8888-4888-8888-888888888888");
const pairing = {
  deploymentId: DeploymentIdSchema.parse("dep_11111111-1111-4111-8111-111111111111"),
  deploymentName: "Mac mini",
  hostInstanceId: HostInstanceIdSchema.parse("hst_33333333-3333-4333-8333-333333333333"),
  hostUrl: "https://opensteer.example.com",
};
const screen: PhoneScreenEnrollment = {
  access: "read-write",
  identityHash: "a".repeat(64),
  proof: {
    issuedAt: "2026-10-11T12:00:00.000Z",
    nonce: "n".repeat(43),
    runnerId: appRunnerId,
    signature: "s".repeat(86),
  },
  target: { deviceId: phoneId, kind: "phone" },
};
const differentPhone = "This is Alex's Pixel 8. Plug in Pixel 7 to set up its screen.";

function refusal(options: { code: string; reason?: string; status: number }) {
  return new HostClientRequestError({ message: differentPhone, ...options });
}

function port(answers: { dispatch?: unknown } = {}) {
  const dispatch = vi.fn(async () => {
    if (answers.dispatch instanceof Error) throw answers.dispatch;
    return answers.dispatch;
  });
  const client = { dispatch, rpc: {} };
  return {
    dispatch,
    host: agentPhoneSetupHost(client as unknown as Parameters<typeof agentPhoneSetupHost>[0]),
  };
}

const minted = {
  enrollmentId: "ren_0",
  expiresAt: "2026-10-11T12:10:00.000Z",
  pairing,
  token: "t".repeat(40),
  type: "runner.enrollment.createPhone",
};

describe("minting a phone enrollment", () => {
  it("sends the screen with the request and answers the enrollment", async () => {
    const { dispatch, host } = port({ dispatch: minted });
    expect(await host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7", screen })).toEqual({
      enrollment: {
        enrollmentId: "ren_0",
        expiresAt: minted.expiresAt,
        pairing,
        token: minted.token,
      },
      kind: "minted",
    });
    expect(dispatch).toHaveBeenCalledWith({
      idempotencyKey: "k:0",
      name: "Pixel 7",
      screen,
      type: "runner.enrollment.createPhone",
    });
  });

  it("sends no screen for an older Home's request", async () => {
    const { dispatch, host } = port({ dispatch: minted });
    await host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7" });
    expect(dispatch).toHaveBeenCalledWith({
      idempotencyKey: "k:0",
      name: "Pixel 7",
      type: "runner.enrollment.createPhone",
    });
  });

  it("answers the Host's different-phone refusal with its words", async () => {
    const { host } = port({
      dispatch: refusal({ code: "conflict", reason: "different-phone", status: 409 }),
    });
    expect(await host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7", screen })).toEqual({
      detail: differentPhone,
      kind: "different-phone",
    });
  });

  it("answers any other refusal as one, with the Host's error", async () => {
    const error = refusal({ code: "not_found", status: 404 });
    const { host } = port({ dispatch: error });
    expect(await host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7", screen })).toEqual({
      error,
      kind: "refused",
    });
  });

  it("answers remote access off as before", async () => {
    const { host } = port({
      dispatch: refusal({
        code: "unavailable",
        reason: "personal-remote-access-off",
        status: 409,
      }),
    });
    expect(await host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7" })).toEqual({
      kind: "remote-access-off",
    });
  });

  it.each([
    ["an answer that never arrived", new TypeError("Failed to fetch")],
    [
      "a failing Host that says different-phone",
      refusal({ code: "internal", reason: "different-phone", status: 503 }),
    ],
  ])("throws %s, whose key may hold an enrollment", async (_case, error) => {
    const { host } = port({ dispatch: error });
    await expect(
      host.mintEnrollment({ idempotencyKey: "k:0", name: "Pixel 7", screen }),
    ).rejects.toBe(error);
  });
});

describe("attaching a helper enrolled before", () => {
  it("sends phone.screen.attach with the screen under a key of its own", async () => {
    const { dispatch, host } = port({
      dispatch: { deviceId: phoneId, type: "phone.screen.attach" },
    });
    expect(await host.attachScreen({ ...screen, runnerId: helperId })).toEqual({
      deviceId: phoneId,
      kind: "attached",
    });
    await host.attachScreen({ ...screen, runnerId: helperId });
    const sent = dispatch.mock.calls.map((call) => (call as unknown[])[0]);
    expect(sent[0]).toEqual({
      ...screen,
      idempotencyKey: expect.stringMatching(new RegExp(`^agent-phone-screen:${helperId}:`, "u")),
      runnerId: helperId,
      type: "phone.screen.attach",
    });
    expect((sent[0] as { idempotencyKey: string }).idempotencyKey).not.toBe(
      (sent[1] as { idempotencyKey: string }).idempotencyKey,
    );
  });

  it("answers the Host's different-phone refusal with its words", async () => {
    const { host } = port({
      dispatch: refusal({ code: "conflict", reason: "different-phone", status: 409 }),
    });
    expect(await host.attachScreen({ ...screen, runnerId: helperId })).toEqual({
      detail: differentPhone,
      kind: "different-phone",
    });
  });

  it.each([
    refusal({ code: "conflict", status: 409 }),
    refusal({ code: "internal", reason: "different-phone", status: 503 }),
  ])("throws any other failure", async (error) => {
    const { host } = port({ dispatch: error });
    await expect(host.attachScreen({ ...screen, runnerId: helperId })).rejects.toBe(error);
  });
});
