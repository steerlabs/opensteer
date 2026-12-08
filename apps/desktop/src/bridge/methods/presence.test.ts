import { createId } from "@opensteer/core";
import type { IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import type { DesktopBridgeContext } from "../context.js";
import { handleProvePresence } from "./presence.js";

const input = {
  deploymentId: createId("deployment"),
  sessionId: "ses_1",
  command: "machine.revoke",
  inputDigest: "d".repeat(43),
  reason: "remove Tim's iMac",
};
const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "s".repeat(86) };

function setup(options: {
  readonly answer?: "confirmed" | "cancelled" | "unavailable" | "signed-in-again";
  readonly canSign?: boolean;
}) {
  const steps: string[] = [];
  const sign = vi.fn(() => {
    steps.push("sign");
    return proof;
  });
  const presenceSigner = vi.fn(async () => {
    steps.push("signer");
    return options.canSign === false ? null : sign;
  });
  const presencePrompt = vi.fn(async () => {
    steps.push("prompt");
    return options.answer ?? "confirmed";
  });
  const mainFrame = { url: "app://opensteer/" };
  const sender = { mainFrame };
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const context = {
    options: {
      bridgeToken: "fixture",
      presencePrompt,
      runner: { presenceSigner },
      isWorkspaceContents: (candidate: unknown) => candidate === sender,
    },
  } as unknown as DesktopBridgeContext;
  return {
    steps,
    sign,
    presencePrompt,
    presenceSigner,
    prove: () => handleProvePresence(context)(event, { bridgeToken: "fixture", input }),
  };
}

it("signs only after Touch ID, for the window's own session and exactly this command", async () => {
  const { prove, steps, sign, presencePrompt, presenceSigner } = setup({});
  expect(await prove()).toEqual({ status: "proven", proof });
  expect(steps).toEqual(["signer", "prompt", "sign"]);
  expect(presenceSigner).toHaveBeenCalledWith(input.deploymentId, input.sessionId);
  expect(presencePrompt).toHaveBeenCalledWith({
    reason: "remove Tim's iMac",
    deploymentId: input.deploymentId,
    sessionId: input.sessionId,
    canSign: true,
  });
  expect(sign).toHaveBeenCalledWith({ command: input.command, inputDigest: input.inputDigest });
});

it("signs nothing when the person cancels, signs in again instead, or no key can sign", async () => {
  const cancelled = setup({ answer: "cancelled" });
  expect(await cancelled.prove()).toEqual({ status: "cancelled" });
  expect(cancelled.sign).not.toHaveBeenCalled();
  const neither = setup({ answer: "unavailable" });
  expect(await neither.prove()).toEqual({ status: "unavailable" });
  expect(neither.sign).not.toHaveBeenCalled();
  // A Mac without Touch ID: the person signed in again; the Home marked the session, not a key.
  const signedInAgain = setup({ answer: "signed-in-again" });
  expect(await signedInAgain.prove()).toEqual({ status: "signed-in-again" });
  expect(signedInAgain.sign).not.toHaveBeenCalled();
  // A window session no device key signs for is told so; Touch ID alone proves nothing.
  const notADevice = setup({ canSign: false });
  expect(await notADevice.prove()).toEqual({ status: "unavailable" });
  expect(notADevice.presencePrompt).toHaveBeenCalledWith(
    expect.objectContaining({ canSign: false }),
  );
});
