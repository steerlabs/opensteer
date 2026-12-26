import { useEffect, useRef, useState } from "react";
import {
  type PersonalCommandAction,
  selectInterface,
  unwrapRpcResult,
} from "@opensteer/client/host";
import { feedbackActions } from "@opensteer/client/feedback";
import type { UiBuild, UiPlatform, UiState } from "@opensteer/protocol";
import { desktopBridge } from "../../../desktop/desktop-bridge.js";
import { InlineFailure } from "../../notice.js";
import { useStandingPopUp } from "../../pop-up.js";
import { useAreaNavigate } from "../../workspace/area-link.js";
import { useShell } from "../../app-shell.js";
import { SettingsDisclosure, SettingsError, SettingsRow } from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";
import { failedHere, inSafeMode, openCustomHere, useWindowRecovery } from "./interface-window.js";

const platforms = [
  ["web", "Desktop & web"],
  ["mobile", "Phone sidebar"],
] as const;

function buildTitle(build: UiBuild): string {
  return `Build ${build.buildId.slice(4, 12)}`;
}

/** The shared selection. The current window may be using Standard independently. */
function interfaceDetail(platform: UiPlatform, active: UiBuild | null): string {
  if (!active) return "Standard";
  if (!active.compatible)
    return platform === "mobile"
      ? "Standard is active. The selected sidebar is incompatible with this version of Opensteer. Ask an agent for a new sidebar."
      : "Standard is active. Your custom interface needs an update to work with this version of Opensteer.";
  const name = active.author.label || buildTitle(active);
  return `Custom · ${name}`;
}

/** The Home's interface builds, read again whenever another client publishes or switches one. */
function useUiState() {
  const { hostClient } = useShell();
  return useSettingsRead(
    async () => unwrapRpcResult(await hostClient.rpc["ui.get"]({})),
    "ui-builds",
    true,
    undefined,
    "interface builds",
    "settings",
  );
}

export function useWebInterfaceRefresh(onReload: () => void = () => window.location.reload()) {
  const served = /^https?:$/u.test(window.location.protocol) && !desktopBridge() && !inSafeMode();
  const { data } = useUiState();
  const reloading = useRef(false);
  useEffect(() => {
    if (!served || !data) return;
    const { active, builds } = data.platforms.web;
    const current = document.documentElement.dataset.customInterface?.split(".")[0] ?? null;
    const target = active?.compatible && !failedHere(active) ? active.buildId : null;
    if (current === target) return;
    const reload = () => {
      if (!reloading.current) {
        reloading.current = true;
        onReload();
      }
    };
    const hidden = () => {
      if (document.hidden) reload();
    };
    if (builds.some((b) => b.buildId === current && b.revoked) || active?.compatible === false)
      reload();
    else hidden();
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, [data, served, onReload]);
  return data;
}

export function WebInterfaceRefresh({
  onReload,
}: {
  readonly onReload?: () => void;
} = {}) {
  const data = useWebInterfaceRefresh(onReload);
  const update = data?.update;
  return update ? (
    <InterfaceUpdate
      key={update.source + update.release}
      update={update}
      active={data.platforms.web.active}
    />
  ) : null;
}

function InterfaceUpdate({
  update,
  active,
}: {
  update: NonNullable<UiState["update"]>;
  active: UiBuild | null;
}) {
  const navigate = useAreaNavigate();
  const key = "interface-update:" + update.source + ":" + update.release;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  function dismiss() {
    setDismissed(true);
    try {
      localStorage.setItem(key, "1");
    } catch {
      /* Storage is optional. */
    }
  }
  const repair = () => {
    if (!active) return;
    const text = [
      "Update my custom interface for this Opensteer release. Follow opensteer:interface and keep my changes.",
      update.reason,
      "Build " +
        update.source +
        ", saved commit " +
        (active.customRevision ?? "unknown") +
        ", release " +
        update.release +
        ".",
      update.merged &&
        "The merge is kept in ui/updates/" +
          update.merged +
          ".bundle, and what stopped its build in " +
          update.merged +
          ".log beside it.",
      "Work in a separate copy and ask me to use the result in this task.",
    ]
      .filter(Boolean)
      .join("\n");
    navigate("/?draft=" + crypto.randomUUID(), { state: { interfaceTask: text } });
    dismiss();
  };
  const undo = useInterfaceChoice(
    { platform: "web", buildId: update.source, expectedActiveBuildId: update.result ?? null },
    { onSuccess: dismiss },
  );
  const failed = !update.result;
  useStandingPopUp(
    "interface-update",
    dismissed || active?.buildId !== (update.result ?? update.source)
      ? null
      : {
          title: failed ? "Couldn’t update your interface." : "Your interface is updated.",
          detail: undo.error ?? update.reason,
          tone: failed || undo.error ? "failed" : "done",
          onClose: dismiss,
          action: failed
            ? { label: feedbackActions.openTask, run: repair }
            : { busy: undo.busy, label: feedbackActions.undo, run: () => void undo.choose() },
        },
  );
  return null;
}
type Choice = Pick<
  Extract<PersonalCommandAction, { type: "ui.activate" }>,
  "platform" | "buildId" | "expectedActiveBuildId"
>;

/** Switches to one build; what came of it is said by whatever offered the choice. */
function useInterfaceChoice(
  goal: Choice,
  {
    onChange,
    onSuccess,
  }: { onChange?: (() => void) | undefined; onSuccess?: (() => void) | undefined },
) {
  const { hostClient, desktopDeployment } = useShell();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function choose() {
    setBusy(true);
    setError(null);
    const { platform, buildId, expectedActiveBuildId } = goal;
    try {
      const active = await selectInterface(hostClient, platform, expectedActiveBuildId, buildId);
      onChange?.();
      onSuccess?.();
      if (platform === "mobile") return;
      const desktop = desktopBridge();
      if (!desktop && !inSafeMode()) window.location.reload();
      else if (active)
        setError((await openCustomHere(desktopDeployment?.id, active))?.message ?? null);
      else await desktop?.openStandardUi?.();
    } catch {
      try {
        const state = unwrapRpcResult(await hostClient.rpc["ui.get"]({})).platforms[platform];
        setError(
          (state.active?.buildId ?? null) !== expectedActiveBuildId ||
            (buildId && !state.builds.some((b) => b.buildId === buildId && !b.revoked))
            ? "The interface changed."
            : "Couldn’t switch interfaces. Try again.",
        );
      } catch {
        setError("Reconnect and try again.");
      }
      onChange?.();
    } finally {
      setBusy(false);
    }
  }
  return { busy, choose, error };
}

export function InterfaceRequestAction({
  goal,
  disabled = false,
  label,
  onChange,
  onSuccess,
}: {
  goal: Choice;
  disabled?: boolean;
  label?: string;
  onChange?: () => void;
  onSuccess?: () => void;
}) {
  const { busy, choose, error } = useInterfaceChoice(goal, { onChange, onSuccess });
  return (
    <>
      <button
        className="btn btn--small btn--primary"
        type="button"
        disabled={disabled || busy}
        onClick={() => void choose()}
      >
        {busy ? "Switching…" : (label ?? (goal.buildId ? "Use this interface" : "Use Standard"))}
      </button>
      <InlineFailure>{error}</InlineFailure>
    </>
  );
}

export function InterfaceGroup() {
  const read = useUiState();
  const state = read.data?.platforms;
  const recovery = useWindowRecovery(state?.web.active);
  if (!state) return read.error ? <SettingsError message={read.error} /> : null;
  return (
    <SettingsDisclosure
      id="settings-general-interface"
      title="Interface"
      icon="devices"
      status={recovery ? "Standard here" : state.web.active?.compatible ? "Custom" : "Standard"}
      attention={!!recovery || !!read.error}
    >
      {recovery && <SettingsRow {...recovery} />}
      {platforms.map(([platform, title]) => {
        const { active, restoreBuildId, builds } = state[platform];
        const previous = builds.find(
          (b) => b.buildId === restoreBuildId && b.compatible && !b.revoked,
        );
        return (
          <SettingsRow
            key={platform}
            title={title}
            detail={interfaceDetail(platform, active)}
            action={
              active || previous ? (
                <InterfaceRequestAction
                  onChange={read.reload}
                  label={active ? "Use Standard" : "Use Custom"}
                  goal={{
                    platform,
                    buildId: active ? null : previous!.buildId,
                    expectedActiveBuildId: active?.buildId ?? null,
                  }}
                />
              ) : null
            }
          />
        );
      })}
      {read.error && <SettingsError message={read.error} />}
    </SettingsDisclosure>
  );
}
