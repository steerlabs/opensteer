import { accessCopy as words, deviceAccessRows, type AccessView } from "@opensteer/client/access";
import type { AuthSessionSummary } from "@opensteer/core";
import {
  computerGlyph,
  deviceWords,
  devicesScreen,
  isPhoneMachine,
  type DeviceRowTone,
  type DeviceScreenRow,
  type HomeKindFact,
} from "@opensteer/client/computers";
import type { MachineSummary, OtherDevice } from "@opensteer/protocol";
import type { IphoneAppsState } from "../iphone-apps/controller.js";
import { phoneMembership } from "../phone-setup/phone-setup.js";
import type { SFSymbolName } from "../ui/symbol.js";
import { isThisPhone } from "./phone-screen-model.js";
import { computerSymbols } from "./settings-model.js";

type DeviceRowOpens =
  | { readonly kind: "device"; readonly machineId: string }
  | { readonly kind: "set-up" }
  | { readonly kind: "use-here"; readonly elsewhere: string; readonly elsewhereName: string }
  | { readonly kind: "session"; readonly session: AuthSessionSummary }
  | null;

export interface DeviceListRow {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly symbol: SFSymbolName;
  readonly opens: DeviceRowOpens;
  /** Amber for a Device that is asleep or needs an update; absent otherwise. */
  readonly tone?: "attention";
}

interface DeviceListSection {
  readonly key: "main" | "computers" | "phones" | "signed-in";
  readonly title: string;
  readonly footer: string | null;
  readonly rows: readonly DeviceListRow[];
}

export type PhoneHere =
  | { readonly state: "member"; readonly runnerId: string }
  | { readonly state: "elsewhere"; readonly deploymentId: string; readonly deploymentName: string }
  | { readonly state: "needs-setup"; readonly deviceName: string }
  | { readonly state: "none" };

/**
 * Where this phone stands with the Opensteer `deploymentId`: one of its devices, set up with
 * another Opensteer (named as this phone lists it, else as it was set up), still being set up, or
 * none of these. Only a phone listed as ready is one of its devices.
 */
export function phoneHere(input: {
  readonly deploymentId: string;
  readonly iphoneAppsAvailable: boolean;
  readonly iphone: IphoneAppsState;
  /** How this phone lists another Opensteer, where it does. */
  readonly deploymentName?: (deploymentId: string) => string | undefined;
}): PhoneHere {
  const membership = phoneMembership({
    deploymentId: input.deploymentId,
    host: { iphoneAppsAvailable: input.iphoneAppsAvailable },
    iphone: input.iphone,
  });
  const enrollment = input.iphone.snapshot.enrollment;
  if (membership.state === "elsewhere" && enrollment !== null)
    return {
      state: "elsewhere",
      deploymentId: enrollment.deploymentId,
      deploymentName: input.deploymentName?.(enrollment.deploymentId) ?? membership.deploymentName,
    };
  if (membership.state === "needs-setup" || membership.state === "finish-setup")
    return { state: "needs-setup", deviceName: input.iphone.snapshot.deviceName };
  if (membership.state === "ready" && enrollment?.state === "enrolled")
    return { state: "member", runnerId: enrollment.runnerId };
  return { state: "none" };
}

const homeSymbols = { server: "server.rack", cloud: "cloud" } as const;

/** The phone's Devices screen: Main computer, Computers, Phones, then Also signed in. */
export function deviceListSections(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  readonly here: PhoneHere;
  readonly noun: string;
  readonly home: HomeKindFact;
  readonly deploymentName: string;
  readonly devicesAvailable: boolean;
  /** Undefined for an older Home, null while reading the rules. */
  readonly access?: AccessView | null;
  readonly otherDevices?: readonly OtherDevice[];
  readonly now?: Date;
}): readonly DeviceListSection[] {
  const runnerId = input.here.state === "member" ? input.here.runnerId : null;
  // The phone this app is: its own device, or the phone its app joined beside screen control.
  const hereId =
    runnerId === null
      ? null
      : (input.machines.find((machine) => isThisPhone(machine, runnerId))?.id ?? runnerId);
  const rules = input.access !== undefined;
  const access = new Map(
    input.access
      ? deviceAccessRows(input.access, hereId).map((row) => [
          String(row.device.deviceId),
          row.summary,
        ])
      : [],
  );
  const screen = devicesScreen({
    machines: input.machines,
    sessions: input.sessions,
    hereId,
    home: input.home,
    deploymentName: input.deploymentName,
    devicesAvailable: input.devicesAvailable,
    ...(input.now ? { now: input.now } : {}),
  });
  const homeMachine = input.machines.find(({ id }) => id === screen.main.machineId) ?? null;
  const mainRow: DeviceListRow = {
    key: screen.main.machineId ?? "main",
    title: screen.main.title,
    detail: [access.get(screen.main.machineId ?? ""), screen.main.detail]
      .filter(Boolean)
      .join(" · "),
    symbol:
      screen.main.symbol === "laptop"
        ? homeMachine === null
          ? "laptopcomputer"
          : computerSymbols[computerGlyph(homeMachine)]
        : homeSymbols[screen.main.symbol],
    opens:
      screen.main.machineId === null ? null : { kind: "device", machineId: screen.main.machineId },
    ...(attention(screen.main.tone) ? { tone: "attention" as const } : {}),
  };
  const row = (device: DeviceScreenRow): DeviceListRow => {
    const tags = [
      device.main ? deviceWords("devices.tag.main") : null,
      device.thisDevice ? deviceWords("devices.tag.thisDevice") : null,
      device.temporary ? deviceWords("devices.temporary.badge") : null,
    ];
    return {
      key: device.machine.id,
      title: device.title,
      detail: [
        ...tags,
        access.get(device.machine.id),
        rules && device.online && !device.machine.phoneDisplay
          ? device.online.label
          : device.detail,
      ]
        .filter(Boolean)
        .join(" · "),
      symbol: deviceSymbol(device.machine, device.thisDevice),
      opens: { kind: "device", machineId: device.machine.id },
      ...(attention(device.tone) ? { tone: "attention" as const } : {}),
    };
  };
  const computerRows = screen.computers.filter((device) => !device.main).map(row);
  const thisPhoneInList = screen.phones.some((device) => device.thisDevice);
  const syntheticHere: DeviceListRow[] = thisPhoneInList
    ? []
    : input.here.state === "elsewhere"
      ? [
          {
            key: "this-phone",
            title: `This ${input.noun}`,
            detail: `Set up with ${input.here.deploymentName}`,
            symbol: "smartphone",
            opens: {
              kind: "use-here",
              elsewhere: input.here.deploymentId,
              elsewhereName: input.here.deploymentName,
            },
          },
        ]
      : input.here.state === "needs-setup"
        ? [
            {
              key: "this-phone",
              title: input.here.deviceName,
              detail: `${deviceWords("devices.tag.thisDevice")} · Finish setting up`,
              symbol: "smartphone",
              opens: { kind: "set-up" },
            },
          ]
        : [];
  const phoneRows = [...syntheticHere, ...screen.phones.map(row)];
  // This phone's own unbound session is the phone itself, never "also signed in".
  const signedIn = screen.alsoSignedIn
    .filter(({ session }) => !session.current)
    .map(({ session, label, status }): DeviceListRow => ({
      key: session.id,
      title: label,
      detail: status,
      symbol: session.form === "mobile" ? "smartphone" : "globe",
      opens: { kind: "session", session },
    }));
  const sections: DeviceListSection[] = [
    {
      key: "main",
      title: deviceWords("devices.section.main"),
      footer: rules ? words.devicesNote : screen.lead,
      rows: [mainRow],
    },
    ...(!rules && computerRows.length > 0
      ? [
          {
            key: "computers" as const,
            title: deviceWords("devices.section.computers"),
            footer: null,
            rows: computerRows,
          },
        ]
      : []),
    rules
      ? {
          key: "phones",
          title: words.others,
          footer: null,
          rows: [...phoneRows, ...computerRows],
        }
      : phoneRows.length > 0
        ? {
            key: "phones",
            title: deviceWords("devices.section.phones"),
            footer: null,
            rows: phoneRows,
          }
        : {
            key: "phones",
            title: "",
            footer: deviceWords("devices.phones.empty"),
            rows: [],
          },
    ...(signedIn.length > 0
      ? [
          {
            key: "signed-in" as const,
            title: deviceWords("devices.section.alsoSignedIn"),
            footer: screen.alsoSignedInCaption,
            rows: signedIn,
          },
        ]
      : []),
  ];
  return sections;
}

function attention(tone: DeviceRowTone): boolean {
  return tone === "asleep" || tone === "attention";
}

function deviceSymbol(machine: MachineSummary, thisDevice: boolean): SFSymbolName {
  if (thisDevice || isPhoneMachine(machine)) return "smartphone";
  if (machine.kind === "server") return "server.rack";
  return computerSymbols[computerGlyph(machine)];
}
