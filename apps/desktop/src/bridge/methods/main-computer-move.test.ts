import { AccountRequestError } from "@opensteer/client/connections";
import { desktopRefusalWords, settleDesktopAccessAnswer } from "@opensteer/protocol/desktop";
import { createId } from "@opensteer/core";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridgeContext } from "../context.js";
import { handleDismissMainComputerNotice, handleStartNewHere } from "./main-computer-move.js";

const bridgeToken = "b".repeat(43);

describe("moving Opensteer to this Mac over the bridge", () => {
  it("answers the application window's Start new and notice calls", async () => {
    const moves = service();
    const context = bridgeContext(moves, true);
    const deploymentId = createId("deployment");

    await expect(
      handleStartNewHere(context)(event(), { bridgeToken, input: { deploymentId } }),
    ).resolves.toEqual({ outcome: "started" });
    expect(moves.startNewHere).toHaveBeenLastCalledWith(deploymentId, undefined);
    await handleStartNewHere(context)(event(), {
      bridgeToken,
      input: { deploymentId, fromKept: true },
    });
    expect(moves.startNewHere).toHaveBeenLastCalledWith(deploymentId, true);

    moves.startNewHere.mockResolvedValueOnce({
      outcome: "lease-active",
      leaseEndsAt: "2026-12-07T15:42:00.000Z",
    });
    await expect(
      handleStartNewHere(context)(event(), { bridgeToken, input: { deploymentId } }),
    ).resolves.toEqual({ outcome: "lease-active", leaseEndsAt: "2026-12-07T15:42:00.000Z" });

    await handleDismissMainComputerNotice(context)(event(), { bridgeToken });
    expect(moves.dismissNotice).toHaveBeenCalledOnce();
  });

  it("carries the Account’s Start new refusal to the window and leaves faults unconfirmed", async () => {
    const moves = service();
    const start = () =>
      handleStartNewHere(bridgeContext(moves, true))(event(), {
        bridgeToken,
        input: { deploymentId: createId("deployment") },
      });
    const message =
      "Starting a new Opensteer isn't available while yours is on this Cloud Computer.";
    moves.startNewHere.mockRejectedValueOnce(
      new AccountRequestError({
        code: "conflict",
        status: 409,
        reason: "main-computer-target-unavailable",
        message,
      }),
    );
    const answer = await start();
    expect(answer).toEqual({ refused: message });
    let refusal: unknown;
    try {
      settleDesktopAccessAnswer(answer);
    } catch (error) {
      refusal = error;
    }
    expect(desktopRefusalWords(refusal)).toBe(message);
    for (const error of [
      new Error("Could not read the local record"),
      new AccountRequestError({ code: null, status: 409, message: "Unexpected response" }),
      new AccountRequestError({ code: "conflict", status: 503, message: "Service unavailable" }),
      new AccountRequestError({ code: null, status: 503, message: "Service unavailable" }),
    ]) {
      moves.startNewHere.mockRejectedValueOnce(error);
      await expect(start()).rejects.toBe(error);
    }
  });

  it("refuses Start new outside the application window", async () => {
    const moves = service();
    const deploymentId = createId("deployment");
    await expect(
      handleStartNewHere(bridgeContext(moves, false))(event(), {
        bridgeToken,
        input: { deploymentId },
      }),
    ).rejects.toThrow(/application window/);
    await expect(
      handleStartNewHere(bridgeContext(moves, true))(event("https://attacker.invalid"), {
        bridgeToken,
        input: { deploymentId },
      }),
    ).rejects.toThrow();
    expect(moves.startNewHere).not.toHaveBeenCalled();
  });
});

function service() {
  return {
    startNewHere: vi.fn(
      async (): Promise<
        { outcome: "started" | "cancelled" } | { outcome: "lease-active"; leaseEndsAt: string }
      > => ({ outcome: "started" }),
    ),
    retryMoveHere: vi.fn(async () => undefined),
    cancelMoveHere: vi.fn(async () => undefined),
    dismissNotice: vi.fn(),
  };
}

function bridgeContext(
  mainComputerMoves: ReturnType<typeof service>,
  workspace: boolean,
): DesktopBridgeContext {
  return {
    downloadsSenders: new Set(),
    accessSenders: new Set(),
    localExecutionSenders: new Map(),
    options: { bridgeToken, isWorkspaceContents: () => workspace, mainComputerMoves },
    personalRemoteSenders: new Set(),
    trackedHostSenders: new Set(),
  } as unknown as DesktopBridgeContext;
}

function event(url = "app://opensteer/"): IpcMainInvokeEvent {
  const mainFrame = { url };
  return {
    sender: { id: 7, isDestroyed: () => false, mainFrame, once: vi.fn(), send: vi.fn() },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}
