import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { GeneralSettingsController } from "./settings-general-controller.js";
import { AccountSettingsController } from "./settings-account-controller.js";
import { DevicesSettingsController } from "./settings-devices-controller.js";
import { AiSettingsController } from "./settings-ai-controller.js";
import { SignInsSettingsController } from "./settings-sign-ins-controller.js";
import { ExternalAgentsSettingsController } from "./settings-external-agents-controller.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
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

/**
 * Settings before any Home is open, pushed from the list of Homes: only what works without
 * one. Everything that belongs to a Home is on that Home's own page.
 */
export function SettingsScreen(): ReactNode {
  const navigation = useNavigation();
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
