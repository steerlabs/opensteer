import { createId, presenceInputDigest } from "@opensteer/core";
import type { IpcMainInvokeEvent } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenceWindow, presenceWindowIdleMs } from "../../app/presence-window.js";
import type { DesktopBridgeContext } from "../context.js";
import { handleProvePresence } from "./presence.js";

const deploymentId = createId("deployment");
const input = {
  deploymentId,
  sessionId: "ses_1",
  command: "machine.revoke",
  inputDigest: "d".repeat(43),
  reason: "remove Tim's iMac",
};
const proof = { issuedAt: "2026-12-07T10:00:00.000Z", signature: "s".repeat(86) };

function setup(
  options: {
    readonly answer?: "confirmed" | "cancelled" | "unavailable" | "signed-in-again";
    readonly canSign?: boolean;
    readonly window?: PresenceWindow;
  } = {},
) {
  const steps: string[] = [];
  const sign = vi.fn((_signed: { readonly command: string; readonly inputDigest: string }) => {
    steps.push("sign");
    return proof;
  });
  const presenceSigner = vi.fn(async () => {
    steps.push("signer");
    return options.canSign === false ? null : sign;
  });
  const presencePrompt = vi.fn(async (_ask: { readonly reason: string }) => {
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
      ...(options.window ? { presenceWindow: options.window } : {}),
    },
  } as unknown as DesktopBridgeContext;
  return {
    steps,
    sign,
    presencePrompt,
    presenceSigner,
    prove: (asked: Readonly<Record<string, unknown>> = input) =>
      handleProvePresence(context)(event, { bridgeToken: "fixture", input: asked }),
  };
}

it("signs only after Touch ID, for the window's own session and exactly this command", async () => {
  const { prove, steps, sign, presencePrompt, presenceSigner } = setup();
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

it("answers a key that fails to sign after Touch ID as unavailable, never a throw", async () => {
  const failing = setup();
  failing.sign.mockImplementationOnce(() => {
    throw new Error("The key could not be read.");
  });
  expect(await failing.prove()).toEqual({ status: "unavailable" });
});

describe("given the whole command", () => {
  const phone = createId("device");
  const otherPhone = createId("device");
  const screen = (deviceId: string, access: "read" | "read-write" = "read-write") => ({
    type: "integration.computer.setup.set",
    idempotencyKey: createId("request"),
    input: { kind: "app", access, app: null, definitionId: "android-phone", deviceId },
  });
  const asking = (
    command: Readonly<Record<string, unknown>> & { readonly type: string },
    extra: Readonly<Record<string, unknown>> = {},
    session: Readonly<Record<string, unknown>> = {},
  ) => ({
    ...input,
    ...session,
    command: command.type,
    inputDigest: presenceInputDigest(command),
    reason: "anything the window says",
    subject: { type: command.type, input: command, names: { [phone]: "Alex's Pixel" }, ...extra },
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("words the prompt itself, from the command and the names the window shows", async () => {
    const { prove, presencePrompt, sign } = setup();
    const change = screen(phone);
    expect(await prove(asking(change))).toEqual({ status: "proven", proof });
    expect(presencePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "let agents use Alex's Pixel's screen" }),
    );
    expect(sign).toHaveBeenCalledWith({
      command: "integration.computer.setup.set",
      inputDigest: presenceInputDigest(change),
    });
    // A name the window did not give is not made up.
    await prove(asking(screen(otherPhone)));
    expect(presencePrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "let agents use a phone's screen" }),
    );
  });

  it("refuses, asking nothing and signing nothing, when the window names another command", async () => {
    const { prove, presencePrompt, sign } = setup();
    const change = screen(phone);
    // The digest of a change other than the one it sends.
    expect(
      await prove({ ...asking(change), inputDigest: presenceInputDigest(screen(otherPhone)) }),
    ).toEqual({ status: "unavailable" });
    // Another command's type.
    expect(await prove({ ...asking(change), command: "machine.revoke" })).toEqual({
      status: "unavailable",
    });
    expect(presencePrompt).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it("lets one Touch ID cover the next changes to the same phone, each signed on its own", async () => {
    const window = new PresenceWindow();
    const { prove, presencePrompt, sign } = setup({ window });
    const first = screen(phone, "read");
    const next = screen(phone, "read-write");
    expect(await prove(asking(first))).toEqual({ status: "proven", proof });
    expect(await prove(asking(next))).toEqual({ status: "proven", proof });
    expect(presencePrompt).toHaveBeenCalledOnce();
    expect(sign.mock.calls.map(([signed]) => signed)).toEqual([
      { command: first.type, inputDigest: presenceInputDigest(first) },
      { command: next.type, inputDigest: presenceInputDigest(next) },
    ]);
  });

  it("asks again for another phone, another Opensteer or another session", async () => {
    for (const [label, other] of [
      ["phone", asking(screen(otherPhone))],
      ["Opensteer", asking(screen(phone), {}, { deploymentId: createId("deployment") })],
      ["session", asking(screen(phone), {}, { sessionId: "ses_2" })],
    ] as const) {
      const window = new PresenceWindow();
      const { prove, presencePrompt } = setup({ window });
      await prove(asking(screen(phone)));
      await prove(other);
      expect(presencePrompt, label).toHaveBeenCalledTimes(2);
    }
  });

  it("always asks to remove the phone, or to approve an agent's proposal for it", async () => {
    const window = new PresenceWindow();
    const { prove, presencePrompt } = setup({ window });
    await prove(asking(screen(phone)));
    const revoke = { type: "machine.revoke", idempotencyKey: "k", machineId: phone };
    expect(await prove(asking(revoke))).toEqual({ status: "proven", proof });
    expect(presencePrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "remove Alex's Pixel" }),
    );
    await prove(asking(screen(phone), { approving: true }));
    expect(presencePrompt).toHaveBeenCalledTimes(3);
    // Neither moved the window: the phone's next change is still covered.
    await prove(asking(screen(phone, "read")));
    expect(presencePrompt).toHaveBeenCalledTimes(3);
  });

  it("asks again once the window lapses", async () => {
    vi.useFakeTimers();
    const window = new PresenceWindow();
    const { prove, presencePrompt } = setup({ window });
    await prove(asking(screen(phone)));
    vi.advanceTimersByTime(presenceWindowIdleMs);
    await prove(asking(screen(phone, "read")));
    expect(presencePrompt).toHaveBeenCalledTimes(2);
  });

  it("opens no window on a cancel, a sign-in again, or a session no key signs for", async () => {
    for (const options of [
      { answer: "cancelled" },
      { answer: "signed-in-again" },
      { canSign: false },
    ] as const) {
      const window = new PresenceWindow();
      const first = setup({ ...options, window });
      await first.prove(asking(screen(phone)));
      const again = setup({ window });
      await again.prove(asking(screen(phone, "read")));
      expect(again.presencePrompt, JSON.stringify(options)).toHaveBeenCalledOnce();
    }
  });

  it("never covers a window that sends only the command's name and digest", async () => {
    const window = new PresenceWindow();
    const { prove, presencePrompt, sign } = setup({ window });
    const { subject: _subject, ...older } = asking(screen(phone));
    expect(await prove(older)).toEqual({ status: "proven", proof });
    expect(await prove(older)).toEqual({ status: "proven", proof });
    expect(presencePrompt).toHaveBeenCalledTimes(2);
    // Its words are its own, and it opened nothing a newer window could use.
    expect(presencePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "anything the window says" }),
    );
    await prove(asking(screen(phone)));
    expect(presencePrompt).toHaveBeenCalledTimes(3);
    expect(sign).toHaveBeenCalledTimes(3);
  });
});
