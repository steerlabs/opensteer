import { accessCopy as words } from "@opensteer/client/access";
import type { AuthSessionSummary } from "@opensteer/core";
import {
  cloudWords,
  computerGlyph,
  deviceChoice,
  deviceStoppedLabel,
  deviceWords,
  devicesScreen,
  isPhoneMachine,
  type DeviceRowTone,
  type DeviceScreenRow,
  type HomeKindFact,
  type MainComputerFacts,
} from "@opensteer/client/computers";
import type { MachineSummary } from "@opensteer/protocol";
import type { IphoneAppsState } from "../iphone-apps/controller.js";
import type { IphoneStatusLine } from "../iphone-apps/model.js";
import { phoneMembership } from "../phone-setup/phone-membership.js";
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
  readonly key: "main" | "others" | "signed-in";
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
  readonly iphone: IphoneAppsState;
  /** How this phone lists another Opensteer, where it does. */
  readonly deploymentName?: (deploymentId: string) => string | undefined;
}): PhoneHere {
  const membership = phoneMembership({ deploymentId: input.deploymentId, iphone: input.iphone });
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

/** The phone's Devices screen: the main computer, every other device, then Also signed in. */
export function deviceListSections(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  readonly here: PhoneHere;
  /** How this phone knows itself to be, which its Home may not have heard. */
  readonly hereStatus?: IphoneStatusLine;
  /** False while the Home can't be reached: how its devices are now is then not known. */
  readonly live: boolean;
  readonly noun: string;
  readonly home: HomeKindFact;
  readonly offerApps: boolean | null;
  readonly environments?: MainComputerFacts["environments"];
  readonly deploymentName: string;
  readonly now?: Date;
}): readonly DeviceListSection[] {
  const runnerId = input.here.state === "member" ? input.here.runnerId : null;
  // The phone this app is: its own device, or the phone its app joined beside screen control.
  const hereId =
    runnerId === null
      ? null
      : (input.machines.find((machine) => isThisPhone(machine, runnerId))?.id ?? runnerId);
  const screen = devicesScreen({
    machines: input.machines,
    sessions: input.sessions,
    hereId,
    home: input.home,
    environments: input.environments,
    deploymentName: input.deploymentName,
    ...(input.now ? { now: input.now } : {}),
  });
  const homeMachine = input.machines.find(({ id }) => id === screen.main.machineId) ?? null;
  const mainRow: DeviceListRow = {
    key: screen.main.machineId ?? "main",
    title: screen.main.title,
    detail: [
      input.live ? screen.main.detail : "",
      homeMachine && deviceChoice(homeMachine) === "none" ? words.preset.none : null,
    ]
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
    ...(input.live && attention(screen.main.tone) ? { tone: "attention" as const } : {}),
  };
  const row = (device: DeviceScreenRow): DeviceListRow => {
    const tags = [
      device.main ? deviceWords("devices.tag.main") : null,
      device.thisDevice ? deviceWords("devices.tag.thisDevice") : null,
      device.temporary ? deviceWords("devices.temporary.badge") : null,
    ];
    const own = device.thisDevice && !deviceStoppedLabel(device.machine) ? input.hereStatus : null;
    const blocked = deviceChoice(device.machine) === "none";
    const status = own
      ? [own.text, own.tone === "green" || blocked ? device.choice : null]
      : [input.live ? device.detail : blocked ? device.choice : null];
    return {
      key: device.machine.id,
      title: device.title,
      detail: [...tags, ...status].filter(Boolean).join(" · "),
      symbol: deviceSymbol(device.machine, device.thisDevice),
      opens: { kind: "device", machineId: device.machine.id },
      ...((own ? own.tone === "amber" : input.live && attention(device.tone))
        ? { tone: "attention" as const }
        : {}),
    };
  };
  const computerRows = screen.computers.filter((device) => !device.main).map(row);
  const skipSetup = !input.offerApps || screen.phones.some((device) => device.thisDevice);
  const syntheticHere: DeviceListRow[] = skipSetup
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
      footer: input.offerApps === false ? cloudWords("cloud.web.guest") : words.devicesNote,
      rows: [mainRow],
    },
    ...(phoneRows.length + computerRows.length > 0
      ? [
          {
            key: "others" as const,
            title: words.others,
            footer: null,
            rows: [...phoneRows, ...computerRows],
          },
        ]
      : []),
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

export function deviceSymbol(machine: MachineSummary, thisDevice = false): SFSymbolName {
  if (thisDevice || isPhoneMachine(machine)) return "smartphone";
  if (machine.kind === "server") return "server.rack";
  return computerSymbols[computerGlyph(machine)];
}
