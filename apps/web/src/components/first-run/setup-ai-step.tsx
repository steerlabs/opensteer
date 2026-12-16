import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import {
  acknowledgeDesktopTelemetryNotice,
  recordDesktopTelemetry,
} from "../../desktop/telemetry-store.js";
import { SetupTelemetryControl } from "../settings/sections/desktop-telemetry.js";
import {
  executionSelectionForPlacement,
  cloudAiOffline,
  cloudAiSignIn,
  lastExecutionSelection,
  mutationIdempotencyKey,
  placementForSelection,
  resolveExecutionSelection,
  type ExecutionSelection,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { act as owned, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { EngineMark } from "../model-picker.js";
import { ProviderLogo } from "../provider-brand.js";
import { ErrorNotice } from "../onboarding-card.js";
import { setupAiRows, type SetupAiRow, type SetupPlan } from "./setup-ai.js";
import { SetupFooter, SetupFrame } from "./setup-frame.js";
import { SetupList, SetupRow } from "./setup-list.js";
import { usePlanAccount } from "./use-plan-account.js";

/**
 * Step one: the AI the person already pays for. Rows come from what this
 * computer reports, so a sign-in finished in a browser, a CLI installed in a
 * terminal, or a change made in Settings simply shows up here.
 */
export function SetupAiStep({
  emitTelemetry = true,
  onBack,
  onNext,
  progress,
}: {
  readonly emitTelemetry?: boolean | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onNext: () => void;
  readonly progress: { readonly count: number; readonly index: number };
}) {
  const {
    addHarnessAccount,
    desktopBridge,
    desktopDeployment,
    executionPreferences,
    hostClient,
    openHarnessAuthentication,
    placements,
    refreshHarnessCatalog,
    snapshot,
    thisMachineId,
  } = useShell();
  const main = snapshot.environments.find((environment) => environment.kind === "main") ?? null;
  const preferBrowser =
    main !== null &&
    ((thisMachineId != null && main.runnerId === thisMachineId) ||
      desktopDeployment?.onThisComputer === true ||
      typeof desktopBridge?.receiveLoopbackAuthCallback === "function");
  const { more, rows } = useMemo(
    () => setupAiRows(placements, snapshot.environments, { preferBrowser }),
    [placements, preferBrowser, snapshot.environments],
  );
  // Right after this computer starts, its Runner has not said which engines
  // it has. That is a wait, not an empty computer.
  const discovering = main !== null && main.connected && main.harnessDrivers.length === 0;
  const offline = main !== null && !main.connected;
  const ready = rows.flatMap((row) => (row.kind === "ready" ? [row.placement] : []));
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const decided = chosen ?? lastExecutionSelection(executionPreferences);
  const selection = decided
    ? resolveExecutionSelection(decided, ready)
    : ready[0]
      ? executionSelectionForPlacement(ready[0])
      : null;
  const selected = selection ? (placementForSelection(ready, selection) ?? null) : null;
  const selectedRow =
    selected !== null
      ? (rows.find(
          (row): row is Extract<SetupAiRow, { kind: "ready" }> =>
            row.kind === "ready" && row.placement.harnessInstanceId === selected.harnessInstanceId,
        ) ?? null)
      : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [installing, setInstalling] = useState<readonly string[]>([]);
  const [startingInstall, setStartingInstall] = useState<readonly string[]>([]);
  const [installErrors, setInstallErrors] = useState<Readonly<Record<string, string>>>({});
  const addPlan = usePlanAccount({
    addHarnessAccount,
    harnesses: snapshot.harnesses,
    preferBrowser,
  });
  const viewedRef = useRef(false);

  useEffect(() => {
    if (!emitTelemetry || viewedRef.current) return;
    viewedRef.current = true;
    recordDesktopTelemetry(
      { name: "onboarding_step", properties: { step: "ai", action: "viewed" } },
      desktopBridge?.telemetry,
    );
  }, [desktopBridge?.telemetry, emitTelemetry]);

  // Coming back to this window is when a sign-in finished in a browser or a
  // CLI installed in a terminal should show: look again then, and only then.
  useEffect(() => {
    const check = () => {
      for (const placement of placements) {
        if (
          placement.environmentKind === "main" &&
          placement.availability === "authentication-required"
        ) {
          void refreshHarnessCatalog(placement).catch(() => undefined);
        }
      }
      void desktopBridge?.recheckLocalEngines().catch(() => undefined);
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [desktopBridge, placements, refreshHarnessCatalog]);

  const startInstall = async (
    planId: string,
    planName: string,
    environmentId: string,
    driverKind: string,
  ) => {
    if (startingInstall.includes(planId)) return;
    setStartingInstall((current) => [...current, planId]);
    setInstallErrors((current) => {
      if (!(planId in current)) return current;
      const next = { ...current };
      delete next[planId];
      return next;
    });
    try {
      await owned(
        hostClient,
        {
          label: `install ${planName}`,
          done: "installed",
          happened: `${planName} install started`,
        },
        async () => {
          const result = await hostClient.dispatch({
            driverKind,
            environmentId,
            idempotencyKey: mutationIdempotencyKey(
              `harness-install:${environmentId}:${driverKind}`,
            ),
            type: "harness.install",
          });
          if (result.type !== "harness.install") {
            throw new Error("AI engine install command mismatch.");
          }
          await hostClient.refresh();
        },
      );
    } catch (reason) {
      setInstallErrors((current) => ({
        ...current,
        [planId]: failureWords(reason) ?? "Installation failed.",
      }));
    } finally {
      setStartingInstall((current) => current.filter((id) => id !== planId));
    }
  };

  const act = (row: SetupAiRow) => {
    if (row.kind !== "plan") return;
    const { action, plan } = row;
    if (action.kind === "sign-in") {
      openHarnessAuthentication?.(
        action.placement,
        action.methodId ? { methodId: action.methodId } : undefined,
      );
    } else if (action.kind === "add") {
      addPlan(plan, action.environmentId, main?.name ?? "this computer");
    } else if (action.kind === "install") {
      void startInstall(plan.id, plan.name, action.environmentId, action.driverKind);
    } else if (action.kind === "get") {
      setInstalling((current) => (current.includes(plan.id) ? current : [...current, plan.id]));
      void openExternal(desktopBridge, action.installUrl);
    }
  };

  async function next() {
    if (saving) return;
    if (!selection) {
      if (emitTelemetry) {
        recordDesktopTelemetry(
          {
            name: "onboarding_step",
            properties: { step: "ai", action: "skipped", detail: "no_ai" },
          },
          desktopBridge?.telemetry,
        );
      }
      void acknowledgeDesktopTelemetryNotice(desktopBridge?.telemetry).catch(() => undefined);
      onNext();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await owned(
        hostClient,
        { label: "save this", done: "saved", happened: "this was saved" },
        () => hostClient.rememberExecution({ selection }),
      );
      if (emitTelemetry) {
        recordDesktopTelemetry(
          { name: "onboarding_step", properties: { step: "ai", action: "completed" } },
          desktopBridge?.telemetry,
        );
      }
      void acknowledgeDesktopTelemetryNotice(desktopBridge?.telemetry).catch(() => undefined);
      onNext();
    } catch (reason) {
      if (emitTelemetry) {
        recordDesktopTelemetry(
          {
            name: "onboarding_step",
            properties: { step: "ai", action: "failed", detail: "save_failed" },
          },
          desktopBridge?.telemetry,
        );
      }
      setError(failureWords(reason));
      setSaving(false);
    }
  }

  function skip() {
    if (emitTelemetry) {
      recordDesktopTelemetry(
        {
          name: "onboarding_step",
          properties: {
            step: "ai",
            action: "skipped",
            ...(ready.length === 0 ? { detail: "no_ai" as const } : {}),
          },
        },
        desktopBridge?.telemetry,
      );
    }
    void acknowledgeDesktopTelemetryNotice(desktopBridge?.telemetry).catch(() => undefined);
    onNext();
  }

  const rowView = (row: SetupAiRow) => (
    <AiRow
      installError={row.kind === "plan" ? (installErrors[row.plan.id] ?? null) : null}
      installing={
        row.kind === "plan" &&
        (installing.includes(row.plan.id) || startingInstall.includes(row.plan.id))
      }
      key={row.key}
      onAct={() => act(row)}
      onChoose={(placement) => setChosen(executionSelectionForPlacement(placement))}
      onOpenDocs={(url) => void openExternal(desktopBridge, url)}
      row={row}
      selected={
        row.kind === "ready" && selected?.harnessInstanceId === row.placement.harnessInstanceId
      }
    />
  );

  return (
    <SetupFrame
      description={
        main?.managedWorkspace
          ? cloudAiSignIn
          : "Sign in to the AI you already pay for, and pick one to start with."
      }
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={saving || !selected?.available}
              onClick={() => void next()}
              type="button"
            >
              {saving ? "Saving…" : "Continue"}
            </button>
          }
          onBack={onBack}
          onSkip={skip}
        />
      }
      progress={progress}
      stepKey="ai"
      title="Your AI"
    >
      {discovering ? (
        <SetupList label="AI on this computer">
          <SkeletonRow />
          <SkeletonRow />
          <SkeletonRow />
        </SetupList>
      ) : (
        <>
          {selectedRow ? (
            <p className="setup-frame__note" role="status">
              Using <strong>{selectedRow.name}</strong>
              {more.length > 0 ? (
                <>
                  {" · "}
                  <button className="link-btn" onClick={() => setMoreOpen(true)} type="button">
                    Change
                  </button>
                </>
              ) : null}
            </p>
          ) : null}
          <SetupList label="AI on this computer">
            {rows.map(rowView)}
            {more.length > 0 ? (
              <SetupRow
                as="button"
                detail="Cursor, GitHub Copilot and others"
                icon={<Icon name="plus" />}
                onClick={() => setMoreOpen(true)}
                title="More AI"
                trailing={<Icon className="setup-row__chevron" name="chevron-right" />}
              />
            ) : null}
          </SetupList>
          {offline ? (
            <p className="setup-frame__note" role="status">
              {main?.managedWorkspace ? (
                cloudAiOffline
              ) : (
                <>
                  <span aria-hidden className="spinner" /> Reconnecting to this computer…
                </>
              )}
            </p>
          ) : rows.length === 0 ? (
            <p className="setup-frame__note">
              No AI is available here yet. <Link to="/settings/ai">Add one in Settings</Link>
            </p>
          ) : null}
        </>
      )}
      <ErrorNotice message={error} />
      <SetupTelemetryControl bridge={desktopBridge?.telemetry} />
      {moreOpen ? (
        <Dialog onClose={() => setMoreOpen(false)} title="More AI">
          <div className="setup-more">
            <SetupList label="More AI">{more.map(rowView)}</SetupList>
            <p className="setup-more__note">
              Using an API key or a model running on this computer?{" "}
              <Link onClick={() => setMoreOpen(false)} to="/settings/ai">
                Add it in Settings
              </Link>
            </p>
          </div>
        </Dialog>
      ) : null}
    </SetupFrame>
  );
}

function AiRow({
  installError,
  installing,
  onAct,
  onChoose,
  onOpenDocs,
  row,
  selected,
}: {
  readonly installError: string | null;
  readonly installing: boolean;
  readonly onAct: () => void;
  readonly onChoose: (placement: ThreadPlacementOption) => void;
  readonly onOpenDocs: (url: string) => void;
  readonly row: SetupAiRow;
  readonly selected: boolean;
}) {
  if (row.kind === "ready") {
    return (
      <SetupRow
        as="button"
        checked={selected}
        detail={row.detail}
        icon={
          row.providerId ? (
            <ProviderLogo providerId={row.providerId} />
          ) : (
            <EngineMark driverKind={row.placement.driverKind} />
          )
        }
        onClick={() => onChoose(row.placement)}
        role="radio"
        title={row.name}
        tone="ready"
        trailing={<span aria-hidden className="setup-radio" />}
      />
    );
  }
  const { action, plan } = row;
  const icon = <PlanMark plan={plan} />;
  if (action.kind === "working") {
    return (
      <SetupRow
        detail="Getting ready…"
        icon={icon}
        title={plan.name}
        trailing={<span aria-hidden className="spinner" />}
      />
    );
  }
  if (action.kind === "attention") {
    return <SetupRow detail={action.detail} icon={icon} title={plan.name} tone="missing" />;
  }
  if (action.kind === "install") {
    const busy = installing || action.status === "installing";
    if (busy) {
      return (
        <SetupRow
          detail="Installing…"
          icon={icon}
          title={plan.name}
          trailing={<span aria-hidden className="spinner" />}
        />
      );
    }
    const failure = installError ?? (action.status === "failed" ? action.detail : null);
    if (failure !== null || action.status === "failed") {
      return (
        <SetupRow
          detail={failure ?? "Installation failed."}
          icon={icon}
          title={plan.name}
          tone="missing"
          trailing={
            <>
              {action.installUrl ? (
                <button
                  className="btn btn--ghost btn--small"
                  onClick={() => onOpenDocs(action.installUrl!)}
                  type="button"
                >
                  Docs
                </button>
              ) : null}
              <button className="btn btn--small" onClick={onAct} type="button">
                Try again
              </button>
            </>
          }
        />
      );
    }
    return (
      <SetupRow
        detail="Not on this computer"
        icon={icon}
        title={plan.name}
        tone="missing"
        trailing={
          <button className="btn btn--small" onClick={onAct} type="button">
            Install
          </button>
        }
      />
    );
  }
  if (action.kind === "get") {
    return (
      <SetupRow
        detail={installing ? "Install it. It shows up here on its own." : "Not on this computer"}
        icon={icon}
        title={plan.name}
        tone="missing"
        trailing={
          <button className="btn btn--small" onClick={onAct} type="button">
            Get
          </button>
        }
      />
    );
  }
  return (
    <SetupRow
      detail="Not signed in"
      icon={icon}
      title={plan.name}
      trailing={
        <button className="btn btn--small" onClick={onAct} type="button">
          Sign in
        </button>
      }
    />
  );
}

function PlanMark({ plan }: { readonly plan: SetupPlan }) {
  return <ProviderLogo providerId={plan.providerId} />;
}

function SkeletonRow() {
  return (
    <SetupRow
      detail={<span aria-hidden className="skeleton setup-row__skeleton" />}
      icon={<span aria-hidden className="skeleton setup-row__skeleton-icon" />}
      title={
        <span aria-hidden className="skeleton setup-row__skeleton setup-row__skeleton--title" />
      }
      tone="missing"
    />
  );
}

async function openExternal(
  bridge: { openExternalUrl: (input: { url: string }) => Promise<unknown> } | null,
  url: string,
): Promise<void> {
  if (bridge) {
    await bridge.openExternalUrl({ url }).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
