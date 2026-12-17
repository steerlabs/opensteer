import { useCallback, useState } from "react";
import { RunnerIdSchema } from "@opensteer/core";
import { accessChangeTarget, computerUseMaxInstalledApps } from "@opensteer/protocol";
import {
  accessCopy as words,
  accessRevision,
  previewAccessChange,
  setupAccessChanges,
  setupClears,
  setupSaveOrder,
  saveAccess,
  type AccessChange,
  type AccessDeviceView,
  type AccessView,
} from "@opensteer/client/access";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act, ActionNotDone, localSession, Refusal } from "../use-action.js";
import type { AppSource } from "./access-panel.js";

/**
 * Save what was chosen in setup onto the device the Home now lists, one change at a time and each
 * against the revision it was read at, in an order where a sequence that stops leaves nothing more
 * open than before and as chosen (`setupSaveOrder`). A failed save stops it.
 *
 * `drawnFrom` is the access a draft was drawn over, as the person saw it. If this computer's
 * access changed since, nothing saves: the person sees the change before choosing again. Without
 * it, the draft replaces only a computer that is off; one already on is left as it is.
 */
export async function applySetupRules(
  client: HostClient,
  draft: AccessView,
  runnerId: string,
  drawnFrom?: AccessView,
) {
  const choice = draft.devices[0]!;
  const current = await client.getAccess();
  const target = current.devices.find((d) => d.deviceId === runnerId);
  if (!target) throw new Refusal("This computer isn’t ready yet. Try again.");
  // Every change setup makes is to this computer, so its revision covers them all.
  const drawn = drawnFrom?.devices.find((d) => d.deviceId === runnerId);
  if (drawnFrom && drawn?.revision !== target.revision) throw new ChangedElsewhere();
  if (!drawnFrom && target.access !== "none") throw new AlreadyOn();
  let latest = current;
  const id = target.deviceId;
  const chosen = setupAccessChanges(draft, choice, id);
  // The draft is the whole answer, so choices the Home holds and the draft doesn't are cleared:
  // all at once while the computer is off, before anything turns it on; one at a time on one that
  // is on (the one the tasks run on, or one a lost reply left on), where a reset would open
  // everything under it until the draft's choices were saved again. A computer that is off is
  // its setup's until setup turns it on: no agent can use it, and what the person confirms on its
  // own screen replaces what it holds, from an earlier attempt or from elsewhere.
  const off = target.access === "none";
  const changes = setupSaveOrder(
    current,
    off ? chosen : [...chosen, ...setupClears(current, chosen, id)],
    id,
  );
  if (off && target.changed)
    changes.unshift({ kind: "device", deviceId: id, access: "none", reset: true });
  for (const change of changes) {
    const result = await act(
      client,
      { label: "save access", done: "saved", happened: "access changed" },
      () => saveAccess(client, latest, change),
    ).catch(async (error: unknown) => {
      // Where the last save is the computer's own access, finding it set after a reply that never
      // came means every choice was saved: setup finished, and a retry would find nothing to do.
      // A lost reply to any earlier save, one that narrows the computer included, stops setup.
      if (
        change === changes.at(-1) &&
        change.kind === "device" &&
        error instanceof ActionNotDone &&
        error.outcome.kind === "unconfirmed"
      ) {
        const now = await client.getAccess().catch(() => null);
        if (now?.devices.find((d) => d.deviceId === id)?.access === change.access) return null;
      }
      throw error;
    });
    if (result === null) return;
    if (result.outcome === "conflict") throw new ChangedElsewhere();
    if (change !== changes.at(-1)) {
      latest = await client.getAccess();
      if (result.revision !== accessRevision(latest, accessChangeTarget(change)))
        throw new ChangedElsewhere();
    }
  }
}

/**
 * A computer setup was to turn on was already on: turned on from Devices, or by an earlier
 * attempt whose answers were lost. Setup changes nothing on it, and says where its choices are.
 */
export class AlreadyOn extends Refusal {
  constructor() {
    super("This computer was already on, so nothing here changed. Check it in Devices.");
  }
}

/** This computer's access changed elsewhere since the person chose, or while setup saved. */
export class ChangedElsewhere extends Refusal {
  constructor() {
    super(words.conflict);
  }
}

/** Whether agents may use any app on a computer, which is what macOS's own permissions are for. */
export function allowsApps(device: AccessDeviceView): boolean {
  return device.access !== "none" && !!device.apps && device.apps.rule !== "refuse";
}

/** A draft of what agents may use, changed in place until setup saves it. */
export function useAccessDraft(initial: AccessView | (() => AccessView)) {
  const [draft, setDraft] = useState(initial);
  const change = useCallback(
    (changes: readonly AccessChange[]) =>
      setDraft((prior) => changes.reduce(previewAccessChange, prior)),
    [],
  );
  return [draft, change] as const;
}

/**
 * Where setup lists a computer's apps: the desktop app beside it, which can before the computer
 * joins, else the Home for a computer it already lists. Null when neither can.
 */
export function setupAppSource(
  bridge: OpensteerDesktopBridge,
  client: HostClient,
  runnerId: string | null,
): AppSource | null {
  if (bridge.computerUseSetupApps)
    return {
      session: localSession,
      read: (query, offset) =>
        bridge.computerUseSetupApps!({
          query,
          offset,
          limit: computerUseMaxInstalledApps,
          icons: true,
        }),
    };
  const runner = RunnerIdSchema.safeParse(runnerId);
  if (!runner.success) return null;
  return {
    session: client,
    read: async (query, offset, signal) =>
      unwrapRpcResult(
        await client.rpc["integration.computer.apps.installed"](
          { runnerId: runner.data, query, offset, limit: computerUseMaxInstalledApps, icons: true },
          { signal },
        ),
      ),
  };
}

/** The folder picker on the computer being set up, as the panel asks for it: a path or nothing. */
export function setupFolderPicker(bridge: OpensteerDesktopBridge) {
  return async () => (await bridge.pickFolder())?.path ?? null;
}
