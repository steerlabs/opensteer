import {
  RunnerIdSchema,
  desktopAppKey,
  desktopAppSigner,
  deviceThingDecision,
  type AccessDecision,
  type DesktopAppIdentity,
  type RuledDevice,
} from "@opensteer/core";
import { accessTargetKey, type AccessChange, type AccessDeviceView } from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { accessCopy as words } from "./copy.js";

function appRules(device: AccessDeviceView): RuledDevice {
  return {
    off: device.access === "none",
    rules: {
      preset: device.access === "ask" ? "ask" : "allow",
      ...(device.apps ? { apps: device.apps.rule } : {}),
    },
  };
}
function inheritedAppDecision(device: AccessDeviceView) {
  return deviceThingDecision(
    appRules(device),
    device.apps?.canAllowAll ? "app" : "shared-input",
    null,
  );
}
/**
 * One app and what holds for it. A choice is for the build it was made for: once another developer
 * signs the app, the Home refuses it, whatever was chosen, until it is chosen again.
 */
export function appRow(device: AccessDeviceView, app: DesktopAppIdentity) {
  const saved = device.apps?.set.find((item) => desktopAppKey(item.app) === desktopAppKey(app));
  const resigned = saved && desktopAppSigner(saved.app) !== desktopAppSigner(app);
  return appRuleRow(device, app, resigned ? "refuse" : (saved?.rule ?? null));
}

function appRuleRow(device: AccessDeviceView, app: DesktopAppIdentity, own: AccessDecision | null) {
  const decision = deviceThingDecision(
    appRules(device),
    device.apps?.canAllowAll ? "app" : "shared-input",
    own,
  );
  const target = { kind: "app", app, deviceId: device.deviceId } as const;
  return {
    key: accessTargetKey(target),
    title: app.displayName,
    target,
    decision,
    summary: words.rule[decision],
    checked: decision !== "refuse",
    change: (value: AccessDecision | null): AccessChange => ({
      ...target,
      rule: value === inheritedAppDecision(device) ? null : value,
    }),
  };
}

export interface InstalledAppPage {
  readonly apps: readonly {
    identity: DesktopAppIdentity;
    iconPng?: string | undefined;
    running: boolean;
  }[];
  readonly desktopApps?: InstalledAppPage["apps"] | undefined;
  readonly total: number;
  readonly unavailableReason?: "offline" | "not-ready" | undefined;
}
export async function readAppPage(
  client: Pick<HostClient, "rpc" | "getSnapshot">,
  device: AccessDeviceView,
  query = "",
  offset = 0,
  signal?: AbortSignal,
): Promise<InstalledAppPage> {
  const machine = client.getSnapshot().machines.find((m) => m.id === device.deviceId);
  const runnerId = RunnerIdSchema.safeParse(machine?.selfRunnerId ?? device.deviceId);
  if (!device.apps || !runnerId.success)
    return { apps: [], total: 0, unavailableReason: "not-ready" };
  return unwrapRpcResult(
    await client.rpc["integration.computer.apps.installed"](
      { runnerId: runnerId.data, query, offset, limit: 50, icons: true },
      signal ? { signal } : undefined,
    ),
  );
}
export function appPickerView(
  device: AccessDeviceView,
  page: InstalledAppPage,
  query = "",
  offset = 0,
) {
  const selected = device.apps?.rule === "selected";
  const rows = [...page.apps, ...(page.desktopApps ?? [])].map((item) => ({
    ...appRow(device, item.identity),
    iconPng: item.iconPng ?? null,
    running: item.running,
  }));
  return {
    title: words.chooseApps,
    note: words.pickApps(device.name, selected),
    placeholder: words.searchApps(page.total),
    total: page.total,
    nextOffset: rows.length && offset + rows.length < page.total ? offset + rows.length : null,
    selected,
    disabled: !device.apps || device.access === "none" || device.apps.rule === "refuse",
    rows,
    empty: page.total || page.unavailableReason ? null : words.noApp(query.trim(), device.name),
    unavailable: page.unavailableReason ?? null,
  };
}

export function computerUseView(device: AccessDeviceView) {
  const { deviceId, apps, screen } = device;
  const off = device.access === "none";
  const rule =
    off || !apps ? "refuse" : apps.rule === "allow" && !apps.canAllowAll ? "ask" : apps.rule;
  const rows =
    rule === "refuse"
      ? []
      : (apps?.set ?? [])
          .filter((item) => item.rule !== inheritedAppDecision(device))
          .map(({ app, rule }) => appRuleRow(device, app, rule))
          .sort((a, b) => a.title.localeCompare(b.title));
  const choices = (
    !apps || off
      ? []
      : (["allow", "ask", "selected", "refuse"] as const).filter(
          (v) => v !== "allow" || apps.canAllowAll,
        )
  ).map((value) => ({
    value,
    label: words.apps[value][0],
    note: words.apps[value][1],
    change: {
      kind: "apps",
      deviceId,
      rule: device.access === value ? null : value,
    } satisfies AccessChange,
  }));
  const screenDecision = off ? "refuse" : (screen?.decision ?? "ask");
  return {
    title: words.computerUse,
    disabled: off,
    rule,
    choices,
    rows,
    note: off
      ? words.disabled(device.name)
      : screen
        ? words.screenNote
        : apps && !apps.canAllowAll
          ? words.sharedInput
          : null,
    screen: screen
      ? {
          title: words.screen,
          decision: screenDecision,
          summary: words.rule[screenDecision],
          choices: off
            ? []
            : words.decisions.map((choice) => ({
                ...choice,
                change: {
                  kind: "screen",
                  deviceId,
                  rule: choice.value === "ask" ? null : choice.value,
                } satisfies AccessChange,
              })),
        }
      : null,
    heading: rule === "selected" ? words.selectedApps : words.changedApps,
    choose:
      rule === "refuse"
        ? null
        : { title: words.chooseApps, detail: rows.length ? null : words.chooseHint[rule] },
    summary: screen ? words.rule[screenDecision] : words.appSummary(rule, rows.length),
    detail: screen ? words.screen : words.appDetail(rule === "selected" ? 0 : rows.length),
  };
}
