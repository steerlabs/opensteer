import { withTimeout } from "@opensteer/shared/withTimeout";
import { createId } from "@opensteer/core";
import { PersonalDataReset } from "../../supervisor/personal-data-reset.js";
import { nativePrivateFilesForTest } from "../../test-support/native-private-files.js";
import { desktopPersonalDataReset, type EraseTarget } from "../../app/personal-data-reset.js";
import type { DesktopBridgeContext } from "../context.js";
import type { IpcMainInvokeEvent } from "electron";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { handleOldPersonalData, handleStartFresh } from "./personal-data-reset.js";

it("exposes the exact temp-directory reset plan and fences simultaneous bridge resets until restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "desktop-reset-bridge-"));
  try {
    const reset = new PersonalDataReset({
      dataDirectory: root,
      privateFiles: await nativePrivateFilesForTest(root),
      cryptography: {
        isAsyncEncryptionAvailable: async () => true,
        getSelectedStorageBackend: () => "keychain",
        encryptStringAsync: async (value) => Buffer.from(value),
        decryptStringAsync: async (value) => ({ result: value.toString(), shouldReEncrypt: false }),
      },
    });
    const oldData = await reset.plan(createId("deployment"));
    const steps: string[] = [];
    let release!: () => void;
    const quiet = withTimeout(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
      1_000,
      { timeoutError: () => new Error("Reset bridge never released its writer fence.") },
    );
    const startFresh = vi.fn(async () => {
      steps.push("supervisor-reset");
      await reset.execute(oldData);
      return {} as never;
    });
    const personalDataReset = desktopPersonalDataReset({
      personal: {
        dropErasePlan: () => undefined,
        oldData,
        planErase: async () => oldData!,
        startFresh,
      },
      quiesce: async () => {
        steps.push("quiesce");
        await quiet;
      },
      clearSession: async (id) => {
        expect(id).toBe(oldData.deploymentId);
        steps.push("clear-session");
      },
      restart: () => {
        steps.push("restart");
      },
    });
    const mainFrame = { url: "app://opensteer/" };
    const sender = { mainFrame };
    const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
    const context = {
      options: {
        bridgeToken: "fixture",
        personalDataReset,
        isWorkspaceContents: (candidate: unknown) => candidate === sender,
      },
    } as unknown as DesktopBridgeContext;
    expect(await handleOldPersonalData(context)(event, { bridgeToken: "fixture" })).toEqual(
      oldData,
    );
    const first = handleStartFresh(context)(event, { bridgeToken: "fixture" });
    const second = handleStartFresh(context)(event, { bridgeToken: "fixture" });
    expect(steps).toEqual(["quiesce"]);
    release();
    await Promise.all([first, second]);
    expect(startFresh).toHaveBeenCalledExactlyOnceWith();
    expect(steps).toEqual(["quiesce", "supervisor-reset", "clear-session", "restart"]);
    expect(await reset.pending()).toBeNull();
    await expect(handleStartFresh(context)(event, { bridgeToken: "wrong" })).rejects.toThrow(
      "capability",
    );
    const panelFrame = { url: "app://opensteer/settings" };
    await expect(
      handleStartFresh(context)(
        {
          sender: { mainFrame: panelFrame },
          senderFrame: panelFrame,
        } as unknown as IpcMainInvokeEvent,
        { bridgeToken: "fixture" },
      ),
    ).rejects.toThrow("application window");
    expect(startFresh).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

const ada = { issuer: "https://accounts.opensteer.test", subject: "acct_ada" };
const bea = { issuer: "https://accounts.opensteer.test", subject: "acct_bea" };

it("erases another account's Opensteer only after the person at this Mac confirms it", async () => {
  const deploymentId = createId("deployment");
  const plan = { deploymentId, entries: [] } as never;
  let oldData: unknown = null;
  const startFresh = vi.fn(async () => ({}) as never);
  const steps: string[] = [];
  const answers: ("confirmed" | "cancelled" | "unavailable")[] = [];
  const confirmErase = vi.fn(async () => answers.shift() ?? "cancelled");
  const personalDataReset = desktopPersonalDataReset({
    personal: {
      dropErasePlan: () => {
        oldData = null;
      },
      get oldData() {
        return oldData as never;
      },
      planErase: async () => {
        oldData = plan;
        return plan;
      },
      startFresh,
    },
    eraseTarget: () => ({ account: bea, deploymentId, owner: ada }),
    quiesce: async () => {
      steps.push("quiesce");
    },
    clearSession: async () => {
      steps.push("clear-session");
    },
    restart: () => {
      steps.push("restart");
    },
    confirmErase,
  });
  const mainFrame = { url: "app://opensteer/" };
  const sender = { mainFrame };
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const context = {
    options: {
      bridgeToken: "fixture",
      personalDataReset,
      isWorkspaceContents: (candidate: unknown) => candidate === sender,
    },
  } as unknown as DesktopBridgeContext;
  await personalDataReset.prepareErase();
  // Cancelled: nothing is moved, and the window hears it was cancelled, not that it failed.
  answers.push("cancelled");
  expect(await handleStartFresh(context)(event, { bridgeToken: "fixture" })).toBe("cancelled");
  expect(steps).toEqual([]);
  expect(startFresh).not.toHaveBeenCalled();
  answers.push("confirmed");
  expect(await handleStartFresh(context)(event, { bridgeToken: "fixture" })).toBeUndefined();
  expect(confirmErase).toHaveBeenCalledTimes(2);
  expect(steps).toEqual(["quiesce", "clear-session", "restart"]);
  expect(startFresh).toHaveBeenCalledExactlyOnceWith();
});

it("asks nothing before a repair the same owner already chose", async () => {
  const confirmErase = vi.fn(async () => "cancelled" as const);
  const startFresh = vi.fn(async () => ({}) as never);
  const personalDataReset = desktopPersonalDataReset({
    personal: {
      dropErasePlan: () => undefined,
      oldData: { deploymentId: createId("deployment"), entries: [] } as never,
      planErase: async () => {
        throw new Error("not planned");
      },
      startFresh,
    },
    quiesce: async () => undefined,
    clearSession: async () => undefined,
    restart: () => undefined,
    confirmErase,
  });
  await personalDataReset.startFresh();
  expect(confirmErase).not.toHaveBeenCalled();
  expect(startFresh).toHaveBeenCalledOnce();
});

describe("a planned Erase", () => {
  function erase() {
    const deploymentId = createId("deployment");
    const plan = { deploymentId, entries: [] } as never;
    let oldData: unknown = null;
    let target: EraseTarget | null = { account: bea, deploymentId, owner: ada };
    const startFresh = vi.fn(async () => ({}) as never);
    const quiesce = vi.fn(async () => undefined);
    const reset = desktopPersonalDataReset({
      personal: {
        dropErasePlan: () => {
          oldData = null;
        },
        get oldData() {
          return oldData as never;
        },
        planErase: async () => {
          oldData = plan;
          return plan;
        },
        startFresh,
      },
      eraseTarget: () => target,
      quiesce,
      clearSession: async () => undefined,
      restart: () => undefined,
      confirmErase: async () => "confirmed",
    });
    return {
      deploymentId,
      oldData: () => oldData,
      quiesce,
      reset,
      setTarget: (next: EraseTarget | null) => {
        target = next;
      },
      startFresh,
    };
  }

  it("is refused where this Mac holds no other account's Opensteer", async () => {
    const fixture = erase();
    fixture.setTarget(null);
    await expect(fixture.reset.prepareErase()).rejects.toThrow("no other account");
    expect(fixture.oldData()).toBeNull();
  });

  it("goes when the person closes it, so a later Start fresh moves nothing", async () => {
    const fixture = erase();
    await fixture.reset.prepareErase();
    fixture.reset.cancelErase();
    expect(fixture.oldData()).toBeNull();
    await expect(fixture.reset.startFresh()).rejects.toThrow("No old Personal database");
    expect(fixture.quiesce).not.toHaveBeenCalled();
  });

  it("goes when who is signed in changes", async () => {
    const fixture = erase();
    await fixture.reset.prepareErase();
    fixture.setTarget({ account: ada, deploymentId: fixture.deploymentId, owner: bea });
    fixture.reset.identityChanged();
    expect(fixture.oldData()).toBeNull();
  });

  it("moves nothing when this Mac's Opensteer became the signed-in account's own before it runs", async () => {
    const fixture = erase();
    await fixture.reset.prepareErase();
    // The owner signed back in: nothing here is another account's any more.
    fixture.setTarget(null);
    await expect(fixture.reset.startFresh()).rejects.toThrow("Nothing was removed");
    expect(fixture.quiesce).not.toHaveBeenCalled();
    expect(fixture.startFresh).not.toHaveBeenCalled();
    expect(fixture.oldData()).toBeNull();
  });
});
