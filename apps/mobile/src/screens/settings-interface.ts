import type { HostClient } from "@opensteer/client/host";
import { useCallback, useEffect, useState } from "react";
import type { ExpoUpdatesPort } from "../platform/home-ui-updates.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { InterfaceSetting } from "./settings-form.types.js";

/** The Home's active mobile build, as Settings shows it; null is the standard interface. */
export interface MobileInterfaceBuild {
  readonly buildId: string;
  readonly createdAt: string;
  readonly author: string | null;
  /** The runtime version the build was made for on this phone's platform, if any. */
  readonly runtimeVersion: string | null;
}

/**
 * The Home's mobile interface: `ui.get` and `ui.activate` through the command door. Registered
 * per attached client, like the other Home-specific ports; a Home without one shows no row.
 */
export interface MobileInterfaceSource {
  read(): Promise<MobileInterfaceBuild | null>;
  /** `ui.activate { platform: "mobile", buildId: null }`. */
  useStandard(): Promise<void>;
}

const sources = new WeakMap<object, MobileInterfaceSource>();

export function registerMobileInterfaceSource(client: object, source: MobileInterfaceSource): void {
  sources.set(client, source);
}

type RunningUi = Pick<
  ExpoUpdatesPort,
  "isEnabled" | "isEmbeddedLaunch" | "isEmergencyLaunch" | "updateId" | "runtimeVersion"
>;

/** The words for what the Home has chosen and what this phone runs. */
export function interfaceSettingModel(
  active: MobileInterfaceBuild | null,
  running: RunningUi,
): { readonly title: string; readonly detail: string; readonly custom: boolean } {
  const runningBuild =
    running.isEnabled && !running.isEmbeddedLaunch && !running.isEmergencyLaunch
      ? (running.updateId?.toLowerCase() ?? null)
      : null;
  if (active === null)
    return {
      title: "Standard",
      detail:
        runningBuild === null
          ? "Opensteer’s own interface."
          : "The standard interface opens the next time you open Opensteer.",
      custom: false,
    };
  const made = `Made${active.author ? ` by ${active.author}` : ""} on ${new Date(
    active.createdAt,
  ).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.`;
  const detail =
    runningBuild === active.buildId.replace(/^uib_/u, "").toLowerCase()
      ? made
      : active.runtimeVersion === null || active.runtimeVersion !== running.runtimeVersion
        ? `${made} It was built for another version of this app, so this phone shows the standard interface.`
        : `${made} It opens the next time you open Opensteer.`;
  return { title: "Custom", detail, custom: true };
}

/** The Interface section: what is active, and the way back to the standard one. */
export function useInterfaceSetting(
  hostClient: HostClient | null,
  running: RunningUi,
): InterfaceSetting | null {
  const source = hostClient === null ? undefined : sources.get(hostClient);
  // undefined while the first read is out; the section appears once the Home has answered.
  const [active, setActive] = useState<MobileInterfaceBuild | null | undefined>(undefined);
  const refresh = useCallback(async () => {
    if (!source) return;
    const next = await source.read();
    setActive(next);
    return next;
  }, [source]);
  useEffect(() => {
    setActive(undefined);
    if (!source) return;
    let live = true;
    void source.read().then(
      (next) => live && setActive(next),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [source]);
  const standard = useScreenAction(hostClient, "mobile-interface-standard", {
    label: "use the standard interface",
    done: "switched",
    happened: "the standard interface was chosen",
    execute: async () => {
      await source!.useStandard();
      await refresh();
    },
    reconcile: async () =>
      (await refresh()) === null ? { kind: "confirmed", value: undefined } : notDone("switched"),
  });
  if (!source || active === undefined) return null;
  const model = interfaceSettingModel(active, running);
  return {
    title: model.title,
    detail: model.detail,
    action: model.custom ? { label: "Use standard interface", disabled: standard.running } : null,
    line: settingsFooter(standard.line) ?? null,
    onAction: () => void standard.run(undefined),
  };
}
