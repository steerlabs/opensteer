import { AccessPhoneSetup } from "./access-phone-setup.js";
import { hostsDeployment, isServiceMachine } from "@opensteer/client/computers";
import type { HostClient } from "@opensteer/client/host";
import { deviceAccess } from "@opensteer/protocol";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Linking, Platform } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { resetToDeployment } from "../navigation-ref.js";
import { useIphoneApps } from "../iphone-apps/context.js";
import { opensteerOn } from "../iphone-apps/model.js";
import { aiCompanies, aiCompanyNames, genericAiCompany } from "@opensteer/client/ai-sharing";
import { DeploymentGate, useAttachedHost } from "../screens/deployment-gate.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { useHostValue, useMobileSelector } from "../ui/mobile-client-context.js";
import { useMobileNotifications } from "../ui/notifications-context.js";
import {
  PhoneSetup,
  phoneSetupDraft,
  phoneSetupSharesAnything,
  type PhoneSetupDraft,
} from "./phone-setup.js";
import { SetupStep } from "./setup-form.js";
import { dismissPhoneSetup } from "./use-phone-setup.js";
import {
  readyBody,
  readyRows,
  readyTitle,
  setupDisclosure,
  setupFailureText,
  setupSwitches,
} from "./setup-view.js";

type SetupProps = StaticScreenProps<{ readonly deploymentId: string }>;

export function SetUpPhoneScreen({ route }: SetupProps): ReactNode {
  const hostClient = useAttachedHost(route.params.deploymentId);
  return hostClient === null ? (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  ) : hostClient.accessRulesAvailable?.() ? (
    <AccessPhoneSetup
      key={route.params.deploymentId}
      deploymentId={route.params.deploymentId}
      host={hostClient}
    />
  ) : (
    <SetUpPhone deploymentId={route.params.deploymentId} hostClient={hostClient} />
  );
}

function SetUpPhone(props: { readonly deploymentId: string; readonly hostClient: HostClient }) {
  const navigation = useNavigation();
  const controller = useIphoneApps();
  const { registration } = useMobileNotifications();
  const selectDeploymentName = useCallback(
    ({ rows }: MobileClientState) =>
      rows.find((row) => row.deploymentId === props.deploymentId)?.name ?? "Opensteer",
    [props.deploymentId],
  );
  const deploymentName = useMobileSelector(selectDeploymentName);
  const platform = Platform.OS === "android" ? "android" : "ios";
  const progress = controller.getState().phoneSetups?.[props.deploymentId];
  const [draft, setDraft] = useState<PhoneSetupDraft>(
    () => progress?.draft ?? phoneSetupDraft(controller, platform),
  );
  const setup = useRef<PhoneSetup | null>(null);
  setup.current ??= new PhoneSetup(draft, progress);
  const state = useSyncExternalStore(
    setup.current.subscribe,
    setup.current.getState,
    setup.current.getState,
  );
  const devicesAvailable = useHostValue(
    props.hostClient,
    (snapshot) => snapshot.devicesAvailable === true,
    false,
  );
  const companies = useHostValue(
    props.hostClient,
    (snapshot) => aiCompanyNames(aiCompanies(snapshot)),
    genericAiCompany,
  );
  const busy = state.phase.kind === "enrolling" || state.phase.kind === "asking";
  const failed = state.phase.kind === "failed";
  const canDefer = !busy && (failed || progress !== undefined);
  usePreventRemove(!canDefer && state.phase.kind !== "ready", () => undefined);
  const policy = useHostValue(
    props.hostClient,
    (snapshot) =>
      snapshot.machines.find((machine) => machine.id === progress?.runnerId)?.access?.policy ??
      null,
    null,
  );
  const access = devicesAvailable && policy ? deviceAccess(policy) : null;
  const switches = setupSwitches({
    busy,
    devicesAvailable,
    draft,
    held: access?.use ? access : null,
    noun: thisPhoneNoun,
    state,
  });
  const opensteer = opensteerOn(deploymentName);

  const run = (): void => {
    if (busy || draft.name.trim() === "") return;
    void setup
      .current!.run({
        controller,
        deploymentId: props.deploymentId,
        draft,
        hostClient: props.hostClient,
        notifications: registration,
      })
      .catch(() => undefined);
  };

  const homeName = useHostValue(
    props.hostClient,
    (snapshot) =>
      snapshot.machines.find(
        (machine) =>
          !isServiceMachine(machine) && (machine.kind === "home" || hostsDeployment(machine)),
      )?.name ?? null,
    null,
  );
  const name = draft.name.trim();
  const settled = readyRows(state, devicesAvailable);
  return (
    <SetupStep
      ready={
        state.phase.kind === "ready"
          ? {
              agent: settled.agent,
              body: readyBody({ homeName, name, sharesAnything: phoneSetupSharesAnything(state) }),
              here: settled.here,
              noun: thisPhoneNoun,
              onDone: () => resetToDeployment(props.deploymentId),
              title: readyTitle(name),
            }
          : null
      }
      setup={{
        agent: switches.agent,
        busy,
        continueLabel: failed ? "Try again" : "Continue",
        disclosure: setupDisclosure(opensteer, companies, thisPhoneNoun),
        failure: setupFailureText(state, opensteer, thisPhoneNoun),
        name: draft.name,
        notifications: switches.notifications,
        noun: thisPhoneNoun,
        onContinue: run,
        onName: (next) => setDraft((current) => ({ ...current, name: next })),
        onNotNow: canDefer
          ? () => {
              void dismissPhoneSetup(controller, props.deploymentId)
                .then(() => navigation.goBack())
                .catch(() => undefined);
            }
          : null,
        onOpenSettings: () => void Linking.openSettings(),
        onToggle: (key, value) =>
          setDraft((current) =>
            key === "browser"
              ? { ...current, browser: value }
              : key === "notifications"
                ? { ...current, notifications: value }
                : { ...current, apps: { ...current.apps, [key]: value } },
          ),
        photos: switches.photos,
        title: `Set up this ${thisPhoneNoun}`,
      }}
    />
  );
}
