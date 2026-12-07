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
): {
  readonly title: string;
  readonly detail: string;
  /** A custom build is in use: the way back to the standard one is offered. */
  readonly custom: boolean;
  /** A rebuild would bring it up to date with this Opensteer or this app. */
  readonly updatable: boolean;
} {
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
      updatable: false,
    };
  const task = active.updateTaskId ? " Its update is in your tasks." : "";
  if (!active.compatible)
    return {
      title: "Standard",
      detail: `Your interface was built for an earlier Opensteer, so the standard one is shown until it is updated.${task}`,
      custom: false,
      updatable: true,
    };
  const made = `Made${active.author ? ` by ${active.author}` : ""} on ${new Date(
    active.createdAt,
  ).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.`;
  const otherApp = active.runtimeVersions[platform] !== running.runtimeVersion;
  const detail =
    runningBuild === active.buildId.replace(/^uib_/u, "").toLowerCase()
      ? made
      : otherApp
        ? `${made} It was built for another version of this app, so this phone shows the standard interface.`
        : `${made} It opens the next time you open Opensteer.`;
  const earlier = active.behind ? " It was built for an earlier Opensteer." : "";
  return {
    title: "Custom",
    detail: `${detail}${earlier}${task}`,
    custom: true,
    updatable: active.behind || otherApp,
  };
}

/** The Interface section: what is active, its update, and the way back to the standard one. */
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
  // A task of the person's rebuilds it; the interface in use stays until that task publishes.
  const update = useScreenAction(hostClient, "mobile-interface-update", {
    label: "update the interface",
    done: "started",
    happened: "the update started",
    execute: async () => {
      // The command's own receipt is the confirmation; the read only shows its task.
      await source!.update();
      void source!.read().then(setActive, () => undefined);
    },
    reconcile: async () => {
      const held = await source!.read();
      setActive(held);
      if (!held?.updateTaskId) return notDone("started");
      return { kind: "confirmed", value: undefined };
    },
  });
  if (!source || active === undefined) return null;
  const model = interfaceSettingModel(
    active,
    running,
    Platform.OS === "android" ? "android" : "ios",
  );
  const busy = standard.running || update.running;
  return {
    title: model.title,
    detail:
      reopen && active === null
        ? "Reopen Opensteer to finish switching to the standard interface."
        : model.detail,
    actions: [
      ...(model.updatable
        ? [{ label: "Update", disabled: busy, onPress: () => void update.run(undefined) }]
        : []),
      ...(model.custom
        ? [
            {
              label: "Use standard interface",
              disabled: busy,
              onPress: () => void standard.run(undefined),
            },
          ]
        : []),
    ],
    line: settingsFooter(update.line ?? standard.line) ?? null,
  };
}
