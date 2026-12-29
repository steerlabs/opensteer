import { agentUseWords } from "@opensteer/client/access";
import type { HostSnapshot } from "@opensteer/client/host";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { GeneralSettingsController } from "./settings-general-controller.js";
import { AccountSettingsController } from "./settings-account-controller.js";
import { DevicesSettingsController } from "./settings-devices-controller.js";
import { AiSettingsController } from "./settings-ai-controller.js";
import { SignInsSettingsController } from "./settings-sign-ins-controller.js";
import { ExternalAgentsSettingsController } from "./settings-external-agents-controller.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { aiSharingRow, contactSupportSection } from "./settings-home-rows.js";
import type { SettingsPage } from "./settings-form.types.js";

const pages = {
  general: GeneralSettingsController,
  account: AccountSettingsController,
  devices: DevicesSettingsController,
  ai: AiSettingsController,
  "sign-ins": SignInsSettingsController,
  "external-agents": ExternalAgentsSettingsController,
};

export type SettingsDestination =
  | {
      readonly name:
        | "Apps"
        | "Schedules"
        | "SettingsAI"
        | "SettingsAccount"
        | "SettingsCompany"
        | "SettingsDevices"
        | "SettingsExternalAgents"
        | "SettingsGeneral"
        | "SettingsMessaging"
        | "SettingsPlugins"
        | "SettingsSetup"
        | "SettingsSignIns";
    }
  | { readonly name: "SettingsAiSharing" };

export type SettingsScreenProps = StaticScreenProps<{ readonly deploymentId?: string } | undefined>;

/**
 * Settings: when opened from Account with Opensteer open, holds Automations, Apps, what agents
 * use, General, Account settings, AI sharing, and support. Before Opensteer is open, holds only
 * what works without a computer.
 */
export function SettingsScreen(props?: Partial<SettingsScreenProps>): ReactNode {
  const navigation = useNavigation();
  const deploymentId = props?.route?.params?.deploymentId;
  if (deploymentId === undefined) {
    return (
      <NativeSettingsPage
        sections={[
          {
            key: "settings",
            title: "",
            rows: [aiSharingRow(() => navigation.navigate("SettingsAiSharing"))],
          },
          contactSupportSection,
        ]}
      />
    );
  }
  const open = (to: SettingsDestination): void => {
    if (to.name === "SettingsAiSharing") {
      navigation.dispatch(StackActions.push("SettingsAiSharing"));
      return;
    }
    navigation.dispatch(StackActions.push(to.name, { deploymentId }));
  };
  return <SettingsHub deploymentId={deploymentId} open={open} />;
}

const selectCompanyName = (snapshot: HostSnapshot) => snapshot.company?.name ?? null;

/** The hub names the company once there is one. */
function SettingsHub(props: {
  readonly deploymentId: string;
  readonly open: (to: SettingsDestination) => void;
}): ReactNode {
  const company = useHostValue(useAttachedHost(props.deploymentId), selectCompanyName, null);
  return <NativeSettingsPage sections={settingsHubSections({ company, open: props.open })} />;
}

/** The Settings hub's sections when Opensteer is open. */
export function settingsHubSections(input: {
  /** The company this Opensteer works for; its page is in the hub only then. */
  readonly company?: string | null;
  readonly open: (to: SettingsDestination) => void;
}): readonly NativeSettingsSection[] {
  const page = (
    key: string,
    label: string,
    symbol: NonNullable<Extract<NativeSettingsRow, { kind: "button" }>["symbol"]>,
    to: SettingsDestination,
  ): NativeSettingsRow => ({
    key,
    kind: "button",
    label,
    symbol,
    opens: true,
    onPress: () => input.open(to),
  });
  return [
    {
      key: "on-its-own",
      title: "",
      rows: [
        page("automations", "Automations", "clock", { name: "Schedules" }),
        page("apps", "Apps", "square.grid.2x2", { name: "Apps" }),
      ],
    },
    {
      key: "agents",
      title: "For your agents",
      rows: [
        page("devices", "Devices", "laptopcomputer.and.iphone", { name: "SettingsDevices" }),
        page("plugins", "Plugins", "puzzlepiece.extension", { name: "SettingsPlugins" }),
        page("connected-agents", agentUseWords.agents, "agents", {
          name: "SettingsExternalAgents",
        }),
        page("sign-ins", "Sign-ins", "key", { name: "SettingsSignIns" }),
        page("ai", "AI", "sparkles", { name: "SettingsAI" }),
        page("messaging", "Messaging", "bubble.left.and.bubble.right", {
          name: "SettingsMessaging",
        }),
      ],
    },
    {
      key: "settings",
      title: "Settings",
      rows: [
        page("setup", "Set up Opensteer", "checklist", { name: "SettingsSetup" }),
        page("general", "General", "gearshape", { name: "SettingsGeneral" }),
        page("account", "Account settings", "person.crop.circle", { name: "SettingsAccount" }),
        ...(input.company
          ? [page("company", input.company, "person.2", { name: "SettingsCompany" })]
          : []),
        aiSharingRow(() => input.open({ name: "SettingsAiSharing" })),
      ],
    },
    contactSupportSection,
  ];
}

type Props = StaticScreenProps<{ readonly deploymentId: string }>;
function Page({ route, page }: Props & { readonly page: SettingsPage }) {
  const host = useAttachedHost(route.params.deploymentId);
  const Controller = pages[page];
  return host ? (
    <Controller key={route.params.deploymentId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}
export const SettingsGeneralScreen = (props: Props) => <Page {...props} page="general" />;
export const SettingsAccountScreen = (props: Props) => <Page {...props} page="account" />;
export const SettingsDevicesScreen = (props: Props) => <Page {...props} page="devices" />;
export const SettingsAIScreen = (props: Props) => <Page {...props} page="ai" />;
export const SettingsSignInsScreen = (props: Props) => <Page {...props} page="sign-ins" />;
export const SettingsExternalAgentsScreen = (props: Props) => (
  <Page {...props} page="external-agents" />
);

export function SettingsSessionDetailScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string; readonly sessionId: string }>) {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <AccountSettingsController key={route.params.deploymentId} sessionId={route.params.sessionId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}
