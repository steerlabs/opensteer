import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  acknowledgeDesktopTelemetryNotice,
  recordDesktopTelemetry,
} from "../../desktop/telemetry-store.js";
import { CloudAiAway } from "../settings/sections/cloud-ai-away.js";
import { SetupTelemetryControl } from "../settings/sections/desktop-telemetry.js";
import {
  companyRefuses,
  executionSelectionForPlacement,
  cloudAiLead,
  lastExecutionSelection,
  mutationIdempotencyKey,
  noPlanSignsIn,
  placementForSelection,
  resolveExecutionSelection,
  type ExecutionSelection,
} from "@opensteer/client/host";
import { act as owned, failureWords } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { EngineMark } from "../model-picker.js";
import { OptionRow } from "../option-row.js";
import { ProviderLogo } from "../provider-brand.js";
import { ErrorNotice } from "../onboarding-card.js";
import {
  companyAi,
  ownAi,
  setupAiRows,
  setupPlans,
  type SetupAiRow,
  type SetupPlan,
} from "./setup-ai.js";
import { SetupFooter, SetupFrame, type SetupProgress } from "./setup-frame.js";
import { usePlanAccount } from "./use-plan-account.js";

type ReadyRow = Extract<SetupAiRow, { kind: "ready" }>;
type PlanRow = Extract<SetupAiRow, { kind: "plan" }>;

/**
 * The two engines the step leads with, by plan, named for the app a person runs rather than the
 * plan it signs in with. Every other plan waits under More AI. Anything already signed in comes
 * first whatever it is, so nothing the person has is hidden.
 */
const leadEngines: Readonly<Record<string, string>> = { claude: "Claude Code", chatgpt: "Codex" };

const leads = (row: SetupAiRow) => row.kind === "ready" || Object.hasOwn(leadEngines, row.plan.id);

/**
 * Setup's last step: the AI the person already pays for. Rows come from what the computer the
 * agents run on reports, so a sign-in finished in a browser, a CLI installed in a terminal, or a
 * change made in Settings simply shows up here.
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
  readonly progress: SetupProgress;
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
  const titleId = useId();
  const choiceName = useId();
  const main = snapshot.environments.find((environment) => environment.kind === "main") ?? null;
  const here =
    main !== null &&
    ((thisMachineId != null && main.runnerId === thisMachineId) ||
      desktopDeployment?.onThisComputer === true);
  const preferBrowser =
    here || (main !== null && typeof desktopBridge?.receiveLoopbackAuthCallback === "function");
  const refused = companyRefuses(snapshot.company, "accounts");
  const { more, rows } = useMemo(
    () => setupAiRows(placements, snapshot.environments, { preferBrowser, refused }),
    [placements, preferBrowser, refused, snapshot.environments],
  );
  const choices = rows.filter((row): row is ReadyRow => row.kind === "ready");
  /** The company whose account is among those ready to use. */
  const giver = choices.some(({ placement }) =>
    snapshot.harnesses.some(({ company, id }) => company && id === placement.harnessInstanceId),
  )
    ? (snapshot.company?.name ?? "Your company")
    : null;
  const plans = rows.filter((row): row is PlanRow => row.kind === "plan" && leads(row));
  const others = [...rows, ...more].filter((row): row is PlanRow => !leads(row));
  // Claude Code signs in on the computer itself, with the person's own CLI.
  const signedInThere = here
    ? "Signed in on this computer"
    : main?.name
      ? `Signed in on ${main.name}`
      : "Signed in";
  // Right after this computer starts, its Runner has not said which engines
  // it has. That is a wait, not an empty computer.
  const discovering = main !== null && main.connected && main.harnessDrivers.length === 0;
  const offline = main !== null && !main.connected;
  const ready = choices.map((row) => row.placement);
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const decided = chosen ?? lastExecutionSelection(executionPreferences);
  const selection = decided
    ? resolveExecutionSelection(decided, ready)
    : ready[0]
      ? executionSelectionForPlacement(ready[0])
      : null;
  const selected = selection ? (placementForSelection(ready, selection) ?? null) : null;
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

  // Saving the choice can outlive this step. A late reply mustn't take someone back to Home.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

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

  const act = ({ action, plan }: PlanRow) => {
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

  async function finish() {
    if (saving || !selection) return;
    setSaving(true);
    setError(null);
    try {
      await owned(
        hostClient,
        { label: "save this", done: "saved", happened: "this was saved" },
        () => hostClient.rememberExecution({ selection }),
      );
      if (!active.current) return;
      if (emitTelemetry) {
        recordDesktopTelemetry(
          { name: "onboarding_step", properties: { step: "ai", action: "completed" } },
          desktopBridge?.telemetry,
        );
      }
      void acknowledgeDesktopTelemetryNotice(desktopBridge?.telemetry).catch(() => undefined);
      onNext();
    } catch (reason) {
      if (!active.current) return;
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
    active.current = false;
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

  const planView = (row: PlanRow, choosing: boolean) => (
    <PlanChoice
      choosing={choosing}
      installError={installErrors[row.plan.id] ?? null}
      installing={installing.includes(row.plan.id) || startingInstall.includes(row.plan.id)}
      key={row.key}
      onAct={() => act(row)}
      onOpenDocs={(url) => void openExternal(desktopBridge, url)}
      row={row}
    />
  );

  return (
    <SetupFrame
      description={
        giver
          ? companyAi(giver)
          : refused
            ? null
            : main?.managedWorkspace
              ? cloudAiLead(main)
              : "Sign in to one you already pay for."
      }
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={saving || !selected?.available}
              onClick={() => void finish()}
              type="button"
            >
              {saving ? "Finishing…" : "Finish setup"}
            </button>
          }
          onBack={onBack}
          onSkip={skip}
          skipLabel="Skip for now"
        />
      }
      progress={progress}
      stepKey="ai"
      title="Which AI should your agents use?"
      titleId={titleId}
      width="wide"
    >
      {discovering ? (
        <div className="setup-ai">
          <LoadingRows label="Looking for AI" rows={2} />
        </div>
      ) : (
        <>
          <div className="setup-ai">
            {choices.length > 0 ? (
              <div aria-labelledby={titleId} className="setup-ai__choices" role="radiogroup">
                {choices.map((row) => (
                  <ReadyChoice
                    checked={selected?.harnessInstanceId === row.placement.harnessInstanceId}
                    disabled={saving}
                    key={row.key}
                    name={choiceName}
                    onChoose={() => setChosen(executionSelectionForPlacement(row.placement))}
                    row={row}
                    signedInThere={signedInThere}
                  />
                ))}
              </div>
            ) : null}
            {plans.map((row) => planView(row, true))}
            {refused ? (
              <OptionRow
                as="content"
                className="setup-ai__plan"
                detail={refused}
                framed
                leading={<RadioPlace />}
                title={ownAi}
              />
            ) : null}
            {others.length > 0 ? (
              <OptionRow
                as="button"
                className="setup-ai__more"
                detail="Cursor, GitHub Copilot and others"
                framed
                leading={<RadioPlace />}
                onClick={() => setMoreOpen(true)}
                title="More AI"
                trailing={<Icon name="chevron-right" />}
              />
            ) : null}
          </div>
          {main && noPlanSignsIn(main) ? (
            <p className="setup-frame__note">
              <Link to="/settings/ai">Add an API key in Settings</Link>
            </p>
          ) : null}
          {offline && main?.managedWorkspace ? (
            <CloudAiAway className="setup-frame__note" client={hostClient} environment={main} />
          ) : offline ? (
            <p className="setup-frame__note" role="status">
              <span aria-hidden className="spinner" /> Reconnecting to this computer…
            </p>
          ) : rows.length === 0 && others.length === 0 && !refused ? (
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
            {others.map((row) => planView(row, false))}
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

/** An engine that already works here: one of the radios the person picks between. */
function ReadyChoice({
  checked,
  disabled,
  name,
  onChoose,
  row,
  signedInThere,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly name: string;
  readonly onChoose: () => void;
  readonly row: ReadyRow;
  readonly signedInThere: string;
}) {
  const plan = setupPlans.find(
    ({ driverKind, sourceId }) =>
      driverKind === row.placement.driverKind && sourceId === row.placement.sourceId,
  );
  const engine = plan ? leadEngines[plan.id] : undefined;
  // A plan Opensteer adds an account for signs in with the plan; Claude's only through the
  // person's own Claude Code, on the computer it runs on.
  const signedIn =
    plan && engine ? (plan.addable ? `Signed in with ${plan.name}` : signedInThere) : row.detail;
  const detail = row.account ?? signedIn;
  return (
    <OptionRow
      as="radio"
      checked={checked}
      detail={detail ? <span className="setup-ai__ready">{detail}</span> : undefined}
      disabled={disabled}
      framed
      leading={
        <AiMark>
          {row.providerId ? (
            <ProviderLogo providerId={row.providerId} />
          ) : (
            <EngineMark driverKind={row.placement.driverKind} />
          )}
        </AiMark>
      }
      name={name}
      onSelect={onChoose}
      title={engine ?? row.name}
      value={row.placement.harnessInstanceId}
    />
  );
}

/**
 * A plan that doesn't work here yet, with the one thing that changes that: sign in, install, or
 * get its app. In the step's list it keeps the radio's place empty, so its mark lines up with the
 * choices above it.
 */
function PlanChoice({
  choosing,
  installError,
  installing,
  onAct,
  onOpenDocs,
  row: { action, plan },
}: {
  readonly choosing: boolean;
  readonly installError: string | null;
  readonly installing: boolean;
  readonly onAct: () => void;
  readonly onOpenDocs: (url: string) => void;
  readonly row: PlanRow;
}) {
  const engine = leadEngines[plan.id];
  const row = (detail: ReactNode, trailing?: ReactNode) => (
    <OptionRow
      as="content"
      className="setup-ai__plan"
      detail={detail}
      framed
      leading={
        <>
          {choosing ? <RadioPlace /> : null}
          <AiMark>
            <PlanMark plan={plan} />
          </AiMark>
        </>
      }
      title={engine ?? plan.name}
      trailing={trailing}
    />
  );
  const button = (label: string) => (
    <button className="btn btn--small" onClick={onAct} type="button">
      {label}
    </button>
  );
  const spinner = <span aria-hidden className="spinner" />;
  switch (action.kind) {
    case "working":
      return row("Getting ready…", spinner);
    case "attention":
      return row(<span className="setup-ai__attention">{action.detail}</span>);
    case "install": {
      if (installing || action.status === "installing") return row("Installing…", spinner);
      if (installError === null && action.status !== "failed")
        return row("Not installed", button("Install"));
      const docs = action.installUrl;
      return row(
        <span className="setup-ai__attention">
          {installError ?? action.detail ?? "Installation failed."}
        </span>,
        <>
          {docs ? (
            <button
              className="btn btn--ghost btn--small"
              onClick={() => onOpenDocs(docs)}
              type="button"
            >
              Docs
            </button>
          ) : null}
          {button("Try again")}
        </>,
      );
    }
    case "get":
      return row(
        installing ? "Install it. It shows up here on its own." : "Not installed",
        button("Get"),
      );
    case "sign-in":
    case "add":
      return engine
        ? row(`Uses your ${plan.name} plan`, button(`Sign in with ${plan.name}`))
        : row("Not signed in", button("Sign in"));
  }
}

/** The radio's place on a row that can't be chosen yet: the radio's own size, empty. */
function RadioPlace() {
  return <span aria-hidden className="option-row__control" />;
}

function AiMark({ children }: { readonly children: ReactNode }) {
  return (
    <span aria-hidden className="option-row__glyph setup-ai__mark">
      {children}
    </span>
  );
}

function PlanMark({ plan }: { readonly plan: SetupPlan }) {
  return <ProviderLogo providerId={plan.providerId} />;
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
