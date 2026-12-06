import type { HostClient } from "@opensteer/client/host";
import { useCallback, useEffect, useState } from "react";
import { Platform } from "react-native";
import type { ExpoUpdatesPort } from "../platform/home-ui-updates.js";
import { mobileInterfaceSource, type MobileInterfaceBuild } from "../platform/home-ui-interface.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { InterfaceSetting } from "./settings-form.types.js";

type RunningUi = Pick<
  ExpoUpdatesPort,
  "isEnabled" | "isEmbeddedLaunch" | "isEmergencyLaunch" | "updateId" | "runtimeVersion"
>;

/** The words for what the Home has chosen and what this phone runs. */
export function interfaceSettingModel(
  active: MobileInterfaceBuild | null,
  running: RunningUi,
  platform: "ios" | "android",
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
      : active.runtimeVersions[platform] !== running.runtimeVersion
        ? `${made} It was built for another version of this app, so this phone shows the standard interface.`
        : `${made} It opens the next time you open Opensteer.`;
  return { title: "Custom", detail, custom: true };
}

/** The Interface section: what is active, and the way back to the standard one. */
export function useInterfaceSetting(
  hostClient: HostClient | null,
  running: RunningUi,
  /** Opens the standard interface on this phone now: `HomeUiUpdates.useStandard`. */
  openStandard: () => Promise<void>,
): InterfaceSetting | null {
  const source = hostClient === null ? undefined : mobileInterfaceSource(hostClient);
  // undefined while the first read is out; the section appears once the Home has answered.
  const [active, setActive] = useState<MobileInterfaceBuild | null | undefined>(undefined);
  // The Home's choice is confirmed; opening it here is this phone's part. The reload can fail
  // (an app updated from the store since the build was set) or wait behind the launch's own
  // check, so the action does not wait for it: a failure asks the person to reopen Opensteer,
  // which opens the standard interface.
  const [reopen, setReopen] = useState(false);
  const open = useCallback(() => {
    void openStandard().catch(() => setReopen(true));
  }, [openStandard]);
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
      // The command's own receipt is the confirmation; nothing read afterwards can undo it.
      await source!.useStandard();
      setActive(null);
      open();
    },
    reconcile: async () => {
      // Only the Home's own record says whether the command took, including a build it holds
      // active but no longer serves.
      const held = await source!.read();
      setActive(held);
      if (held !== null) return notDone("switched");
      open();
      return { kind: "confirmed", value: undefined };
    },
  });
  if (!source || active === undefined) return null;
  const model = interfaceSettingModel(
    active?.compatible ? active : null,
    running,
    Platform.OS === "android" ? "android" : "ios",
  );
  return {
    title: model.title,
    detail:
      reopen && !model.custom
        ? "Reopen Opensteer to finish switching to the standard interface."
        : model.detail,
    action: model.custom ? { label: "Use standard interface", disabled: standard.running } : null,
    line: settingsFooter(standard.line) ?? null,
    onAction: () => void standard.run(undefined),
  };
}
