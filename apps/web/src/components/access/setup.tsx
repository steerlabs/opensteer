import { useCallback, useState } from "react";
import { RunnerIdSchema } from "@opensteer/core";
import { accessChangeTarget, computerUseMaxInstalledApps } from "@opensteer/protocol";
import {
  accessCopy as words,
  accessRevision,
  previewAccessChange,
  setupAccessChanges,
  saveAccess,
  type AccessChange,
  type AccessView,
} from "@opensteer/client/access";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act, localSession, Refusal } from "../use-action.js";
import type { AppSource } from "./access-panel.js";

/**
 * Save what was chosen in setup onto the device the Home now lists, one change at a time and each
 * against the revision it was read at. Narrower choices go first and the device's own access last,
 * so a sequence that stops never leaves it more open than chosen. A failed save stops it.
 */
export async function applySetupRules(client: HostClient, draft: AccessView, runnerId: string) {
  const choice = draft.devices[0]!;
  const current = await client.getAccess();
  const target = current.devices.find((d) => d.deviceId === runnerId);
  if (!target) throw new Refusal("This computer isn’t ready yet. Try again.");
  let latest = current;
  const id = target.deviceId;
  const changes = setupAccessChanges(draft, choice, id);
  // The draft is the whole answer, so choices the Home holds and the draft doesn't are cleared
  // first: an unfinished enrollment's, or the computer the tasks run on, set up again. A new
  // computer is cleared while still off; the one the tasks run on can't be off.
  if (target.changed && (target.main || target.access === "none"))
    changes.unshift({ kind: "device", deviceId: id, access: target.access, reset: true });
  for (const change of changes) {
    const result = await act(
      client,
      { label: "save access", done: "saved", happened: "access changed" },
      () => saveAccess(client, latest, change),
    );
    if (result.message) throw new Refusal(result.message);
    if (change !== changes.at(-1)) {
      latest = await client.getAccess();
      if (result.revision !== accessRevision(latest, accessChangeTarget(change)))
        throw new Refusal(words.conflict);
    }
  }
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
