import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { DevicePermissionKey, DevicePermissionsMap } from "@opensteer/core";
import { hostsDeployment } from "@opensteer/client/computers";
import { devicePermissionsOf, turnOnLabel } from "@opensteer/client/host";
import type { DesktopDevicePermissions, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useShell } from "../app-shell.js";
import { useHereId } from "../computers/here.js";
import { usePopUps } from "../pop-up.js";
import { act, popUpFailure } from "../use-action.js";

interface PermissionStore {
  readonly get: () => DesktopDevicePermissions | null;
  readonly subscribe: (listener: () => void) => () => void;
}

const nowhere: PermissionStore = { get: () => null, subscribe: () => () => undefined };
const stores = new WeakMap<OpensteerDesktopBridge, PermissionStore>();

/** One read and one subscription for the window, however many rows show it; none while none do. */
function storeFor(bridge: OpensteerDesktopBridge): PermissionStore {
  const known = stores.get(bridge);
  if (known) return known;
  const listeners = new Set<() => void>();
  let state: DesktopDevicePermissions | null = null;
  let stop: (() => void) | null = null;
  const learn = (next: DesktopDevicePermissions) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const store: PermissionStore = {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      if (!stop) {
        // A change heard while the read is on its way is newer than its answer.
        let told = false;
        const off = bridge.onDevicePermissionsChanged((next) => {
          told = true;
          learn(next);
        });
        stop = () => {
          told = true;
          off();
        };
        void bridge.devicePermissions().then(
          (read) => {
            if (!told) learn(read);
          },
          () => {
            if (!told && state === null) learn({ permissions: {} });
          },
        );
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
  };
  stores.set(bridge, store);
  return store;
}

/** What this computer's own system allows, as it stands; null in a browser and until it is read. */
export function useDesktopPermissions(): DesktopDevicePermissions | null {
  const { desktopBridge } = useShell();
  const store = desktopBridge ? storeFor(desktopBridge) : nowhere;
  return useSyncExternalStore(store.subscribe, store.get);
}

/** Whether this window is the app on that device, which is where its permissions are turned on. */
export function useIsHere(): (deviceId: string | null | undefined) => boolean {
  const { desktopBridge, desktopDeployment, snapshot } = useShell();
  const hereId = useHereId();
  return useCallback(
    (deviceId) => {
      if (!desktopBridge || !deviceId) return false;
      const machine = snapshot.machines.find(
        (entry) => entry.id === deviceId || entry.selfRunnerId === deviceId,
      );
      if (hereId !== null && (hereId === deviceId || hereId === machine?.selfRunnerId)) return true;
      return (
        machine !== undefined &&
        hostsDeployment(machine) &&
        desktopDeployment?.onThisComputer === true
      );
    },
    [desktopBridge, desktopDeployment?.onThisComputer, hereId, snapshot.machines],
  );
}

/** What any device's own system allows: this Mac's as it stands, another's as it last said. */
export function usePermissionsOf(): (deviceId: string) => DevicePermissionsMap | null {
  const { snapshot } = useShell();
  const desktop = useDesktopPermissions();
  const isHere = useIsHere();
  return useCallback(
    (deviceId) => {
      const machine = snapshot.machines.find(
        (entry) => entry.id === deviceId || entry.selfRunnerId === deviceId,
      );
      if (!machine) return null;
      const said = devicePermissionsOf(machine);
      return desktop && machine.device?.platform === "macos" && isHere(deviceId)
        ? { ...said, ...desktop.permissions }
        : said;
    },
    [desktop, isHere, snapshot.machines],
  );
}

/** Takes the person through these on this computer. Nothing opens until it is called. */
export function useTurnOn(): (permissions: readonly DevicePermissionKey[]) => void {
  const { desktopBridge } = useShell();
  const popUps = usePopUps();
  return useCallback(
    (permissions) => {
      if (!desktopBridge) return;
      void act(
        null,
        { label: "open System Settings", done: "opened", happened: "System Settings opened" },
        () => desktopBridge.turnOnPermissions({ permissions: [...permissions] }),
      ).catch(popUpFailure(popUps));
    },
    [desktopBridge, popUps],
  );
}

/** The one button for a permission that is off, wherever it is missed. */
export function TurnOnButton({
  className = "btn btn--small",
  name,
  permissions,
}: {
  readonly className?: string;
  /** What is turned on, for someone who can't see the row it is in. */
  readonly name: string;
  readonly permissions: readonly DevicePermissionKey[];
}): ReactNode {
  const turnOn = useTurnOn();
  return (
    <button
      aria-label={`${turnOnLabel} ${name}`}
      className={className}
      onClick={() => turnOn(permissions)}
      type="button"
    >
      {turnOnLabel}
    </button>
  );
}
