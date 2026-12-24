import {
  currentBrowserExit,
  type BrowserExitView,
  type BrowserExitSetting,
} from "@opensteer/control-plane-protocol/browser-exit";
import type { HostClient, HostSnapshot } from "./client.js";
import type { MachineSummary } from "@opensteer/protocol";

export const selectBrowserExit = (s: HostSnapshot) => s.browserExit;
export function exitSwitch(machine: MachineSummary, view: BrowserExitView | undefined) {
  const capability = machine.capabilities?.find((c) => c.id === "browser-exit");
  if (!view || !capability) return null;
  const device = view.devices.find((d) => d.deviceId === machine.id);
  const pending = capability.reason?.kind === "permission-required";
  return {
    enabled: !!(device?.enabled || device?.enrolling),
    pending,
    detail: pending
      ? "Approve the background service on this computer in System Settings."
      : device?.enrolling
        ? "Finishing registration. Turn off to cancel."
        : device?.enabled
          ? "Available to your Cloud Browser, including its agents. Turn off to stop sharing this connection."
          : "Sites will see this computer’s internet address. Downloads also use your upload bandwidth. Approval is required on this computer.",
    change: (client: HostClient, on: boolean) =>
      client.dispatch({
        type: on ? "device.exit.enable" : "device.exit.disable",
        browserId: view.browserId,
        deviceId: machine.id,
        expectedRevision: device?.revision ?? 0,
        idempotencyKey: globalThis.crypto.randomUUID(),
      }),
  };
}

/** Said beside the main browser's choice of a computer, while there are other cloud browsers. */
export const otherBrowsersExitWords = "Your other cloud browsers use the managed connection.";

export function exitOptions(saved: BrowserExitView, machines: HostSnapshot["machines"]) {
  const view = currentBrowserExit(saved, Date.now());
  const name = (id: string) => machines.find((m) => m.id === id)?.name ?? "Your computer";
  const selected = view.selected;
  const label = (choice: BrowserExitSetting) =>
    choice.kind === "device" ? name(choice.deviceId) : "Managed connection";
  const current = label(selected);
  const live = view.observation;
  const active = live?.applied ? label(live.applied) : null;
  const words = {
    managed: "Managed connection selected.",
    carrying: current + " is carrying browser traffic.",
    waiting: "Waiting for " + current + ".",
    offline: current + " is offline.",
    asleep: current + " is asleep.",
    approval: "Approval is needed on " + current + ".",
  };
  const changing =
    !!view.switching ||
    !!view.conflict ||
    (active !== null && (view.appliedVersion !== live?.version || active !== current));
  const notice =
    changing || !!live?.unconfirmed || (selected.kind === "device" && view.health !== "carrying");
  const description = view.conflict
    ? "The exit changed elsewhere. Choose the connection again."
    : changing
      ? `Switching to ${current}.${active ? ` The current browser’s route is ${active}.` : ""}`
      : live?.unconfirmed
        ? `${current} selected. The running browser’s route is unconfirmed.`
        : live?.removed
          ? "This computer was removed. Choose a connection to continue."
          : words[view.health];
  const options: { key: string; name: string; setting: BrowserExitSetting; selected: boolean }[] = [
    {
      key: "managed",
      name: "Managed connection",
      selected: selected.kind === "proxy",
      setting: { kind: "proxy", source: "managed" },
    },
  ];
  for (const d of view.devices)
    if (d.enabled)
      options.push({
        key: d.deviceId,
        name: name(d.deviceId),
        selected:
          selected.kind === "device" &&
          d.deviceId === selected.deviceId &&
          d.revision === selected.revision,
        setting: { kind: "device", deviceId: d.deviceId, revision: d.revision },
      });
  return {
    options,
    current,
    description,
    notice,
    reapply: !!view.conflict || !!live?.unconfirmed,
    editable: !view.switching && (view.mutable || !!view.restartRequired),
    warning: view.restartRequired
      ? "Changing the connection restarts the browser for every tab and agent. Unsaved page changes will be lost."
      : undefined,
    change: (client: HostClient, setting: BrowserExitSetting) =>
      client.dispatch({
        type: "browser.exit.set",
        browserId: view.browserId,
        setting,
        expectedVersion: view.version,
        ...(view.restartRequired ? { applyNow: true as const } : {}),
        idempotencyKey: globalThis.crypto.randomUUID(),
      }),
  };
}
