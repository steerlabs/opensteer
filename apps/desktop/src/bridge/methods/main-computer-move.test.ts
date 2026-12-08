import { createId } from "@opensteer/core";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridgeContext } from "../context.js";
import {
  handleCancelRestoreWait,
  handleDismissMainComputerNotice,
  handleRestoreHere,
  handleStartNewHere,
} from "./main-computer-move.js";

const bridgeToken = "b".repeat(43);

describe("moving Opensteer to this Mac over the bridge", () => {
  it("answers the application window's Restore, Start new, and notice calls", async () => {
    const moves = service();
    const context = bridgeContext(moves, true);
    const deploymentId = createId("deployment");

    await expect(
      handleRestoreHere(context)(event(), { bridgeToken, input: { deploymentId } }),
    ).resolves.toEqual({ outcome: "started" });
    expect(moves.restoreHere).toHaveBeenCalledWith(deploymentId);

    moves.startNewHere.mockResolvedValueOnce({
      outcome: "lease-active",
      leaseEndsAt: "2026-12-07T15:42:00.000Z",
    });
    await expect(
      handleStartNewHere(context)(event(), { bridgeToken, input: { deploymentId } }),
    ).resolves.toEqual({ outcome: "lease-active", leaseEndsAt: "2026-12-07T15:42:00.000Z" });

    await handleCancelRestoreWait(context)(event(), { bridgeToken });
    await handleDismissMainComputerNotice(context)(event(), { bridgeToken });
    expect(moves.cancelRestoreWait).toHaveBeenCalledOnce();
    expect(moves.dismissNotice).toHaveBeenCalledOnce();
  });

  it("refuses any window but the application's before asking for Touch ID", async () => {
    const moves = service();
    const deploymentId = createId("deployment");
    await expect(
      handleRestoreHere(bridgeContext(moves, false))(event(), {
        bridgeToken,
        input: { deploymentId },
      }),
    ).rejects.toThrow(/application window/);
    await expect(
      handleRestoreHere(bridgeContext(moves, true))(event("https://attacker.invalid"), {
        bridgeToken,
        input: { deploymentId },
      }),
    ).rejects.toThrow();
    expect(moves.restoreHere).not.toHaveBeenCalled();
  });
});

function service() {
  return {
    restoreHere: vi.fn(async (): Promise<"started" | "cancelled"> => "started"),
    startNewHere: vi.fn(
      async (): Promise<
        { outcome: "started" | "cancelled" } | { outcome: "lease-active"; leaseEndsAt: string }
      > => ({ outcome: "started" }),
    ),
    cancelRestoreWait: vi.fn(),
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
