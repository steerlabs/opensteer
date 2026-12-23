import {
  useDefaultModel,
  useIdleCompactionSettings,
  useModelAccess,
  useUsageLimitRecoverySettings,
} from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import { useNavigation } from "@react-navigation/native";
import type { ReactNode } from "react";
import { useMobileState } from "../ui/mobile-client-context.js";
import { AiSettingsForm } from "./settings-ai-form.js";
import { useAiAccounts, type AiSettingsAccounts } from "./settings-ai-accounts.js";
import { useBackgroundModels } from "./settings-background-models.js";
import type { BackgroundModelsForm } from "./settings-form.types.js";
import { SettingsPageLayout } from "./settings-page-layout.js";
import { useShowTab } from "../tabs/viewer-open.js";
export function AiSettingsController(): ReactNode {
  const page = "ai";
  const navigation = useNavigation();
  const { selection } = useMobileState();
  const hostClient = selection.hostClient;
  // Each engine's version and updates are with its accounts (`useAiAccounts`).
  const idleCompaction = useIdleCompactionSettings(hostClient);
  const usageLimitRecovery = useUsageLimitRecoverySettings(hostClient);
  const modelAccess = useModelAccess(hostClient);
  const defaultModel = useDefaultModel(hostClient);
  const form = (
    backgroundModels: BackgroundModelsForm | null,
    aiAccounts: AiSettingsAccounts | null,
  ) => (
    <AiSettingsForm
      aiAccounts={
        aiAccounts && {
          ...aiAccounts,
          onAddComputer: () => {
            if (selection.deploymentId)
              navigation.navigate("SettingsDevices", { deploymentId: selection.deploymentId });
          },
        }
      }
      defaultModel={defaultModel}
      modelAccess={modelAccess}
      {...(hostClient ? { idleCompaction, usageLimitRecovery } : {})}
      onChooseModel={() => {
        if (selection.deploymentId)
          navigation.navigate("NewThread", { deploymentId: selection.deploymentId });
      }}
      onSetUpAi={() => {
        if (selection.deploymentId)
          navigation.navigate("SetupAi", { add: true, deploymentId: selection.deploymentId });
      }}
      backgroundModels={backgroundModels}
      page={page}
    />
  );
  return hostClient === null ? (
    <SettingsPageLayout>{form(null, null)}</SettingsPageLayout>
  ) : (
    <WithHost deploymentId={selection.deploymentId} host={hostClient} key={selection.deploymentId}>
      {form}
    </WithHost>
  );
}

function WithHost(props: {
  readonly children: (
    backgroundModels: BackgroundModelsForm | null,
    aiAccounts: AiSettingsAccounts,
  ) => ReactNode;
  readonly deploymentId: string | null;
  readonly host: HostClient;
}): ReactNode {
  const showTab = useShowTab(props.deploymentId ?? "");
  const accounts = useAiAccounts(props.host, props.deploymentId === null ? undefined : showTab);
  const backgroundModels = useBackgroundModels(props.host, accounts.backgroundNote);
  return (
    <>
      <SettingsPageLayout>{props.children(backgroundModels, accounts.form)}</SettingsPageLayout>
      {accounts.sheet}
    </>
  );
}
