import { computeSetupView, type SetupHomeKind, type SetupViewRow } from "@opensteer/core";
import {
  hostsDeployment,
  isDeviceAsleep,
  shouldOfferDeviceApps,
} from "@opensteer/client/computers";
import {
  threadPlacementOptions,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { useSettingsHost } from "./use-settings-host.js";

export type SettingsSetupScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

function toSetupHomeKind(kind: ReturnType<typeof usePhoneHome>["kind"]["kind"]): SetupHomeKind {
  if (kind === "cloud") return "cloud";
  if (kind === "server") return "linux";
  return "mac";
}

/**
 * Settings → Set up Opensteer on mobile: same Home-computed 5 sections as Web,
 * annotating Mac-only items ("On your Mac") and Passwords on Cloud Computer ("Mac Home only").
 */
export function SettingsSetupScreen(props: SettingsSetupScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const host = useAttachedHost(deploymentId);
  return host ? (
    <SettingsSetupPage deploymentId={deploymentId} host={host} key={deploymentId} />
  ) : (
    <DeploymentGate deploymentId={deploymentId} />
  );
}

function SettingsSetupPage(props: {
  readonly deploymentId: string;
  readonly host: HostClient;
}): ReactNode {
  const { deploymentId, host } = props;
  const navigation = useNavigation();
  const snapshot = useSettingsHost(host);
  const offerApps = useHostValue(host, shouldOfferDeviceApps, null);
  const hostHarnesses = useHostValue(host, selectHarnesses, emptyHarnesses);
  const hostEnvironments = useHostValue(host, selectEnvironments, emptyEnvironments);
  const home = usePhoneHome({
    exposure: useHostValue(host, selectHomeExposure, undefined),
    homeKind: useHostValue(host, selectHomeKind, undefined),
    deploymentId: useHostValue(host, selectHomeDeploymentId, null),
  }).kind;
  const [chromeConnectedCount, setChromeConnectedCount] = useState(0);
  const [pluginCount, setPluginCount] = useState(0);
  const [messagingChannelCount, setMessagingChannelCount] = useState(0);
  const [connectedAgentCount, setConnectedAgentCount] = useState(0);
  const [automationCount, setAutomationCount] = useState(0);

  useEffect(() => {
    let active = true;
    void Promise.all([
      host.rpc["browser.sources.get"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active)
            setChromeConnectedCount(data.sources.filter((source) => source.connected).length);
        })
        .catch(() => undefined),
      host.rpc["plugins.installed.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) setPluginCount(data.plugins?.length ?? 0);
        })
        .catch(() => undefined),
      host.rpc["channels.get"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) setMessagingChannelCount(data.accounts.length);
        })
        .catch(() => undefined),
      host.rpc["connections.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) {
            setConnectedAgentCount(data.connections.length);
          }
        })
        .catch(() => undefined),
      host.rpc["triggers.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) {
            setAutomationCount(
              data.triggers.filter((trigger) => trigger.status === "active").length,
            );
          }
        })
        .catch(() => undefined),
    ]);
    return () => {
      active = false;
    };
  }, [host]);

  const sections = useMemo<readonly NativeSettingsSection[]>(() => {
    const placements = threadPlacementOptions(hostEnvironments, hostHarnesses);
    const harnesses = placements.map((placement) => ({
      id: placement.harnessInstanceId,
      name: placement.accountName || placement.engineName,
      ready: placement.available,
    }));
    const machines = (snapshot?.machines ?? []).map((machine) => ({
      id: machine.id,
      name: machine.name,
      platform: machine.device?.platform ?? null,
      status: machine.status,
      isHome: hostsDeployment(machine),
      asleep: isDeviceAsleep(machine),
      isPhone:
        Boolean(machine.phoneDisplay) ||
        machine.device?.platform === "ios" ||
        machine.device?.platform === "android",
      facts: machine.facts ?? null,
    }));
    const view = computeSetupView({
      homeKind: toSetupHomeKind(home.kind),
      guestComputer: !offerApps,
      viewer: "phone",
      harnesses,
      machines,
      hasPhoneSession: true,
      chromeConnectedCount,
      pluginCount,
      messagingChannelCount,
      connectedAgentCount,
      automationCount,
    });

    const openRow = (row: SetupViewRow): void => {
      switch (row.target) {
        case "ai":
          navigation.dispatch(StackActions.push("SettingsAI", { deploymentId }));
          return;
        case "devices":
        case "add-mac":
          navigation.dispatch(StackActions.push("SettingsDevices", { deploymentId }));
          return;
        case "phone":
          navigation.dispatch(StackActions.push("SettingsAccount", { deploymentId }));
          return;
        case "chrome":
          navigation.dispatch(StackActions.push("Chrome", { deploymentId }));
          return;
        case "plugins":
          navigation.dispatch(StackActions.push("SettingsPlugins", { deploymentId }));
          return;
        case "messaging":
          navigation.dispatch(StackActions.push("SettingsMessaging", { deploymentId }));
          return;
        case "connected-agents":
          navigation.dispatch(StackActions.push("SettingsExternalAgents", { deploymentId }));
          return;
        case "automations":
          navigation.dispatch(StackActions.push("Schedules", { deploymentId }));
          return;
        case "passwords":
          navigation.dispatch(StackActions.push("SettingsSignIns", { deploymentId }));
          return;
        case "device":
          if (row.deviceId) {
            navigation.dispatch(
              StackActions.push("SettingsDeviceDetail", { deploymentId, machineId: row.deviceId }),
            );
          } else {
            navigation.dispatch(StackActions.push("SettingsDevices", { deploymentId }));
          }
      }
    };

    return view.sections.map((section): NativeSettingsSection => ({
      key: section.id,
      title: section.title,
      ...(section.subtitle ? { footer: { text: section.subtitle } } : {}),
      rows: section.rows.map((row): NativeSettingsRow => {
        const detailParts = [row.statusLabel, row.locationNote ?? null, row.detail].filter(
          (part): part is string => Boolean(part),
        );
        return {
          key: row.id,
          kind: "button",
          label: row.title,
          detail: detailParts.join(" · "),
          ...(row.status === "attention" ? { tone: "attention" as const } : {}),
          opens: true,
          onPress: () => openRow(row),
        };
      }),
    }));
  }, [
    automationCount,
    chromeConnectedCount,
    connectedAgentCount,
    deploymentId,
    home.kind,
    hostEnvironments,
    hostHarnesses,
    messagingChannelCount,
    navigation,
    offerApps,
    pluginCount,
    snapshot?.machines,
  ]);

  return <NativeSettingsPage sections={sections} />;
}

const emptyHarnesses: HostSnapshot["harnesses"] = [];
const selectHarnesses = (snapshot: HostSnapshot): HostSnapshot["harnesses"] => snapshot.harnesses;
const emptyEnvironments: HostSnapshot["environments"] = [];
const selectEnvironments = (snapshot: HostSnapshot): HostSnapshot["environments"] =>
  snapshot.environments;
