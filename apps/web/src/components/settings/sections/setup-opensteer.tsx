import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { computeSetupView, type SetupHomeKind, type SetupViewRow } from "@opensteer/core";
import {
  hostsDeployment,
  isDeviceAsleep,
  shouldOfferDeviceApps,
} from "@opensteer/client/computers";
import { unwrapRpcResult } from "@opensteer/client/host";
import { useShell } from "../../app-shell.js";
import { useHomeKind } from "../../devices/home-facts.js";
import { deviceRoute, devicesRoute } from "../../devices/device-routes.js";
import { SectionHeader, SettingsGroup, SettingsRow, type SettingsView } from "../primitives.js";

function targetRoute(row: SetupViewRow): string {
  switch (row.target) {
    case "ai":
      return "/settings/ai";
    case "devices":
    case "add-mac":
      return devicesRoute;
    case "phone":
      return "/settings/account";
    case "chrome":
      return "/settings/sign-ins/chrome";
    case "plugins":
      return "/settings/plugins";
    case "messaging":
      return "/settings/messaging";
    case "connected-agents":
      return "/settings/external-agents";
    case "automations":
      return "/automations";
    case "passwords":
      return "/settings/sign-ins/passwords";
    case "device":
      return row.deviceId ? deviceRoute(row.deviceId) : devicesRoute;
  }
}

function toSetupHomeKind(kind: ReturnType<typeof useHomeKind>["kind"]): SetupHomeKind {
  if (kind === "cloud") return "cloud";
  if (kind === "server") return "linux";
  return "mac";
}

/**
 * Settings → Set up Opensteer: one Home-computed overview of what is ready, what to connect next,
 * more ways to use Opensteer, more devices, and OS permissions shown factually as asked when needed.
 */
export function SetupOpensteerSection({ view }: { readonly view: SettingsView }) {
  const { desktopBridge, hostClient, placements, snapshot } = useShell();
  const homeKindFact = useHomeKind();
  const location = useLocation();
  const [chromeConnectedCount, setChromeConnectedCount] = useState(0);
  const [hasPhoneSession, setHasPhoneSession] = useState(false);
  const [pluginCount, setPluginCount] = useState(0);
  const [messagingChannelCount, setMessagingChannelCount] = useState(0);
  const [connectedAgentCount, setConnectedAgentCount] = useState(0);
  const [automationCount, setAutomationCount] = useState(0);
  const [passwordsAvailable, setPasswordsAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.all([
      hostClient.rpc["browser.sources.get"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active)
            setChromeConnectedCount(data.sources.filter((source) => source.connected).length);
        })
        .catch(() => undefined),
      hostClient.rpc["sessions.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active)
            setHasPhoneSession(data.sessions.some((session) => session.form === "mobile"));
        })
        .catch(() => undefined),
      hostClient.rpc["plugins.installed.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) setPluginCount(data.plugins?.length ?? 0);
        })
        .catch(() => undefined),
      hostClient.rpc["channels.get"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) setMessagingChannelCount(data.accounts.length);
        })
        .catch(() => undefined),
      hostClient.rpc["connections.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) {
            setConnectedAgentCount(data.connections.length);
          }
        })
        .catch(() => undefined),
      hostClient.rpc["triggers.list"]({})
        .then((result) => unwrapRpcResult(result))
        .then((data) => {
          if (active) {
            setAutomationCount(
              data.triggers.filter((trigger) => trigger.status === "active").length,
            );
          }
        })
        .catch(() => undefined),
      desktopBridge
        ?.passwordsStatus()
        .then((status) => {
          if (active) setPasswordsAvailable(status.availability === "available");
        })
        .catch(() => undefined),
    ]);
    return () => {
      active = false;
    };
  }, [desktopBridge, hostClient]);

  useEffect(() => {
    const anchor = location.hash.replace(/^#/, "");
    if (!anchor) return;
    document
      .getElementById(`setup-row-${anchor}`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [location.hash]);

  const offerApps = shouldOfferDeviceApps(snapshot);
  const setupView = useMemo(() => {
    const harnesses = placements.map((placement) => ({
      id: placement.harnessInstanceId,
      name: placement.accountName || placement.engineName,
      ready: placement.available,
    }));
    const machines = snapshot.machines.map((machine) => ({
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
    return computeSetupView({
      homeKind: toSetupHomeKind(homeKindFact.kind),
      guestComputer: !offerApps,
      viewer: view.facts.desktop ? "mac" : "web",
      harnesses,
      machines,
      hasPhoneSession,
      chromeConnectedCount,
      passwordsAvailable,
      pluginCount,
      messagingChannelCount,
      connectedAgentCount,
      automationCount,
    });
  }, [
    automationCount,
    chromeConnectedCount,
    connectedAgentCount,
    hasPhoneSession,
    homeKindFact.kind,
    messagingChannelCount,
    offerApps,
    passwordsAvailable,
    placements,
    pluginCount,
    snapshot.machines,
    view.facts.desktop,
  ]);

  return (
    <>
      <SectionHeader
        lead="Everything connected to this Opensteer and what you can add whenever you want."
        title="Set up Opensteer"
      />
      {setupView.sections.map((section) => (
        <SettingsGroup
          heading={section.title}
          headingId={`setup-section-${section.id}`}
          key={section.id}
          note={section.subtitle ?? null}
        >
          {section.rows.map((row) => (
            <div id={row.anchor ? `setup-row-${row.anchor}` : undefined} key={row.id}>
              <SettingsRow
                action={
                  <Link className="btn btn--small" to={targetRoute(row)}>
                    {row.statusLabel}
                  </Link>
                }
                detail={row.locationNote ? `${row.detail} · ${row.locationNote}` : row.detail}
                title={row.title}
              />
            </div>
          ))}
        </SettingsGroup>
      ))}
    </>
  );
}
