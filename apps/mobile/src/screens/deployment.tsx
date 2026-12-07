import { connectedAgentsCopy, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { deviceWords } from "@opensteer/client/computers";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useLayoutEffect, useMemo, type ReactNode } from "react";
import {
  deploymentStatusLabel,
  listedKind,
  type DeploymentRow,
} from "../client/deployment-rows.js";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { useHostValue, useMobileState } from "../ui/mobile-client-context.js";
import { useCloudComputerIds } from "./cloud-computer-ids.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { statusTone } from "./deployment-row.js";
import { deploymentsTitle } from "./deployments-title.js";
import { deviceListSections, phoneHere, type DeviceListRow } from "./devices-model.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import { aiSharingRow, contactSupportSection } from "./settings-home-rows.js";
import { useSettingsHost } from "./use-settings-host.js";

export type DeploymentScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/** Where a row of the page leads; every row pushes a page, none presents over it. */
export type DeploymentDestination =
  | {
      /** A page of this Home, opened with the Home it belongs to. */
      readonly name:
        | "Apps"
        | "Schedules"
        | "SettingsAI"
        | "SettingsAccount"
        | "SettingsDevices"
        | "SettingsExternalAgents"
        | "SettingsGeneral"
        | "SettingsMessaging"
        | "SettingsPlugins"
        | "SettingsSetup"
        | "SettingsSignIns";
    }
  | { readonly name: "Deployments" | "SettingsAiSharing" }
  | { readonly name: "SettingsDeviceDetail"; readonly machineId: string };

/** A Home's state in the colours its dot has in the sidebar and the list of Homes. */
const statusTones: Record<ReturnType<typeof statusTone>, NativeSettingsTone> = {
  green: "good",
  amber: "attention",
  red: "bad",
  muted: "neutral",
};

/**
 * One Home's own page, from the sidebar's last row and titled with its name: its state, its
 * devices, everything agents may reach through it, and its settings.
 */
export function DeploymentScreen(props: DeploymentScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const host = useAttachedHost(deploymentId);
  useHomeTitle(deploymentId);
  return host ? (
    <DeploymentPage deploymentId={deploymentId} host={host} key={deploymentId} />
  ) : (
    <DeploymentGate deploymentId={deploymentId} />
  );
}

/**
 * Titles the bar with the Home's name, before the first frame is drawn when
 * the name is known, and while the Home is still being attached.
 */
function useHomeTitle(deploymentId: string): void {
  const navigation = useNavigation();
  const { rows } = useMobileState();
  const name = rows.find((candidate) => candidate.deploymentId === deploymentId)?.name ?? "";
  useLayoutEffect(() => {
    navigation.setOptions({ title: name });
  }, [name, navigation]);
}

function DeploymentPage(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
}): ReactNode {
  const { deploymentId, host } = props;
  const navigation = useNavigation();
  const { rows } = useMobileState();
  const row = rows.find((candidate) => candidate.deploymentId === deploymentId) ?? null;
  const cloud = useCloudComputerIds().has(deploymentId);
  const devices = useDeviceRows(host, deploymentId, row?.name ?? "");
  const open = (to: DeploymentDestination): void => {
    switch (to.name) {
      case "Deployments":
      case "SettingsAiSharing":
        navigation.dispatch(StackActions.push(to.name));
        return;
      case "SettingsDeviceDetail":
        navigation.dispatch(StackActions.push(to.name, { deploymentId, machineId: to.machineId }));
        return;
      default:
        navigation.dispatch(StackActions.push(to.name, { deploymentId }));
    }
  };
  return <NativeSettingsPage sections={deploymentSections({ cloud, devices, open, row })} />;
}

/**
 * The page as Settings sections, in order: the Home's state and the way to the other Homes, its
 * devices, what agents use through it, what runs on its own, its settings, and support.
 */
export function deploymentSections(input: {
  readonly cloud: boolean;
  readonly devices: readonly DeviceListRow[];
  readonly open: (to: DeploymentDestination) => void;
  readonly row: DeploymentRow | null;
}): readonly NativeSettingsSection[] {
  const { open, row } = input;
  const page = (
    key: string,
    label: string,
    symbol: NonNullable<Extract<NativeSettingsRow, { kind: "button" }>["symbol"]>,
    to: DeploymentDestination,
  ): NativeSettingsRow => ({
    key,
    kind: "button",
    label,
    symbol,
    opens: true,
    onPress: () => open(to),
  });
  return [
    {
      key: "status",
      title: "",
      rows: [
        ...(row === null
          ? []
          : [
              {
                key: "status",
                kind: "status" as const,
                tone: statusTones[statusTone(row.status)],
                // One line of words, as the list of Homes says it: a status row's
                // detail is for an address, drawn in the address face.
                label: `${deploymentStatusLabel(row.status)} · ${listedKind(row, input.cloud).label}`,
              },
            ]),
        page("homes", deploymentsTitle, "list.bullet", { name: "Deployments" }),
      ],
    },
    {
      key: "devices",
      title: deviceWords("devices.title"),
      rows: [
        ...input.devices.flatMap((device): NativeSettingsRow[] => {
          const opens = device.opens;
          if (opens?.kind !== "device") return [];
          return [
            {
              key: device.key,
              kind: "button",
              label: device.title,
              detail: device.detail,
              symbol: device.symbol,
              ...(device.tone ? { tone: device.tone } : {}),
              opens: true,
              onPress: () => open({ name: "SettingsDeviceDetail", machineId: opens.machineId }),
            },
          ];
        }),
        page("manage-devices", "Add and manage devices", "laptopcomputer.and.iphone", {
          name: "SettingsDevices",
        }),
      ],
    },
    {
      key: "agents",
      title: "For your agents",
      rows: [
        page("ai", "AI", "sparkles", { name: "SettingsAI" }),
        page("plugins", "Plugins", "puzzlepiece.extension", { name: "SettingsPlugins" }),
        page("sign-ins", "Sign-ins", "key", { name: "SettingsSignIns" }),
        page("connected-agents", connectedAgentsCopy["agents.settings.label"], "link", {
          name: "SettingsExternalAgents",
        }),
        page("messaging", "Messaging", "bubble.left.and.bubble.right", {
          name: "SettingsMessaging",
        }),
      ],
    },
    {
      key: "on-its-own",
      title: "",
      rows: [
        page("automations", "Automations", "clock", { name: "Schedules" }),
        page("apps", "Apps", "square.grid.2x2", { name: "Apps" }),
      ],
    },
    {
      key: "settings",
      title: "Settings",
      rows: [
        page("setup", "Set up Opensteer", "checklist", { name: "SettingsSetup" }),
        page("general", "General", "gearshape", { name: "SettingsGeneral" }),
        page("account", "Account", "person.crop.circle", { name: "SettingsAccount" }),
        aiSharingRow(() => open({ name: "SettingsAiSharing" })),
      ],
    },
    contactSupportSection,
  ];
}

/** This Home's devices as its Devices page lists them, this phone first. */
function useDeviceRows(
  host: HostClient,
  deploymentId: string,
  deploymentName: string,
): readonly DeviceListRow[] {
  const snapshot = useSettingsHost(host);
  const iphone = useIphoneAppsState(useIphoneApps());
  const devicesAvailable = useHostValue(host, selectDevicesAvailable, false);
  const home = usePhoneHome({
    exposure: useHostValue(host, selectHomeExposure, undefined),
    homeKind: useHostValue(host, selectHomeKind, undefined),
    deploymentId: useHostValue(host, selectHomeDeploymentId, null),
  }).kind;
  const iphoneAppsAvailable = snapshot?.iphoneAppsAvailable ?? false;
  const machines = snapshot?.machines;
  return useMemo(() => {
    return deviceListSections({
      machines: machines ?? [],
      sessions: [],
      here: phoneHere({ deploymentId, iphoneAppsAvailable, iphone }),
      noun: thisPhoneNoun,
      home,
      deploymentName,
      devicesAvailable,
    })
      .filter((section) => section.key === "computers" || section.key === "phones")
      .flatMap((section) => section.rows);
  }, [deploymentId, deploymentName, devicesAvailable, home, iphone, iphoneAppsAvailable, machines]);
}

const selectDevicesAvailable = (snapshot: HostSnapshot): boolean =>
  snapshot.devicesAvailable === true;
