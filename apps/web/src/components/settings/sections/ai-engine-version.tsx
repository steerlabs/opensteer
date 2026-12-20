import type { EngineManualStep, EngineStatus } from "@opensteer/client/host";
import { CopyBlock } from "../../copy-block.js";
import { ExternalLink } from "../../external-link.js";
import { Icon } from "../../icon.js";

export type EngineStepKind = NonNullable<EngineStatus["action"]>["kind"];

export interface StatusWords {
  readonly label: string;
  readonly tone: EngineStatus["tone"] | "warn";
}

export function StatusWord({ label, tone }: StatusWords) {
  return <span className={`ai-status ai-status--${tone}`}>{label}</span>;
}

/** The engine's state in a few words, and its one version. */
export function EngineState({
  status: { fullVersion, label, tone, version },
}: {
  readonly status: EngineStatus;
}) {
  return (
    <span className="settings-engine__state" role="status">
      {label !== null ? (
        <span className={`settings-engine__label settings-engine__label--${tone}`}>{label}</span>
      ) : null}
      {/* Read aloud as words; the line's own gap spaces them on screen. */}
      {label !== null && version ? " " : null}
      {version ? (
        <span className="settings-engine__version" title={fullVersion ?? undefined}>
          {version.current}
          {version.next !== null ? (
            <>
              <span aria-hidden> → </span>
              <span className="visually-hidden"> to </span>
              {version.next}
            </>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** Warm when something new is waiting or a step failed, plain when it is only an offer. */
function EngineActionButton({
  action,
  busy,
  label = action.label,
  onStep,
}: {
  readonly action: NonNullable<EngineStatus["action"]>;
  readonly busy: boolean;
  readonly label?: string;
  readonly onStep: (kind: EngineStepKind) => void;
}) {
  return (
    <button
      aria-label={action.accessibleLabel}
      className={`btn btn--small${action.prominent ? " ai-step" : ""}`}
      disabled={busy}
      onClick={() => onStep(action.kind)}
      type="button"
    >
      {label}
    </button>
  );
}

/** A listed engine's word on itself: only when a step is waiting, running or failed. */
export function EngineStepSummary({
  busy,
  onStep,
  status,
  versioned = false,
}: {
  readonly busy: boolean;
  readonly onStep: (kind: EngineStepKind) => void;
  readonly status: EngineStatus;
  /** Where there is room to say which version the update is to. */
  readonly versioned?: boolean;
}) {
  const { action, label, tone, version, working } = status;
  if (working)
    return (
      <span className="ai-status" role="status">
        <span aria-hidden className="spinner spinner--tiny" />
        {label}
      </span>
    );
  return (
    <>
      {tone === "bad" && label ? <StatusWord label={label} tone="bad" /> : null}
      {action && (action.prominent || action.kind === "install") ? (
        <EngineActionButton
          action={action}
          busy={busy}
          {...(versioned && action.kind === "update" && tone !== "bad" && version?.next
            ? { label: `${action.label} ${version.next}` }
            : {})}
          onStep={onStep}
        />
      ) : null}
    </>
  );
}

/** Whether the engine's version is news: an update waits, runs or failed. */
export function engineNeedsNotice(status: EngineStatus): boolean {
  return status.working || status.tone === "accent" || status.tone === "bad";
}

/**
 * The version this computer runs, the one step to change it, why that matters, and how to do it
 * by hand where Opensteer can't or didn't.
 */
export function EngineVersion({
  busy,
  hint,
  installed,
  onStep,
  status,
}: {
  readonly busy: boolean;
  /** Which newer models wait on a newer version. */
  readonly hint: string | null;
  /** False for an engine still to be installed, whose steps say most of it. */
  readonly installed: boolean;
  readonly onStep: (kind: EngineStepKind) => void;
  readonly status: EngineStatus;
}) {
  const { action, label, manual, modelHint, tone, version, working } = status;
  const detail =
    installed || tone === "bad" || (action === null && !working) ? status.detail : null;
  const said = label !== null || version !== null || action !== null;
  if (!said && manual === null && detail === null && modelHint === null && hint === null)
    return null;
  return (
    <section
      aria-label="Version"
      className={`ai-strip${tone === "bad" ? " ai-strip--bad" : engineNeedsNotice(status) ? " ai-strip--ember" : ""}`}
    >
      {said ? (
        <div className="ai-strip__line">
          <span className="ai-strip__words">
            {working ? <span aria-hidden className="spinner spinner--tiny" /> : null}
            <EngineState status={status} />
          </span>
          {action ? <EngineActionButton action={action} busy={busy} onStep={onStep} /> : null}
        </div>
      ) : null}
      {detail !== null ? (
        <p
          className={`settings-engine__detail${tone === "bad" ? " settings-engine__detail--bad" : ""}`}
        >
          {tone === "bad" ? <Icon name="alert-circle" /> : null}
          <span>{detail}</span>
        </p>
      ) : null}
      {manual ? <ManualStep manual={manual} /> : null}
      {modelHint !== null ? <p className="settings-engine__hint">{modelHint}</p> : null}
      {hint !== null ? <p className="settings-engine__hint">{hint}</p> : null}
    </section>
  );
}

/** A command to copy and run, or the page that explains the install. */
function ManualStep({ manual }: { readonly manual: EngineManualStep }) {
  if (manual.command !== null)
    return (
      <CopyBlock className="settings-engine__command" label={manual.lead} value={manual.command} />
    );
  return (
    <p className="settings-engine__detail">
      <span>{manual.lead}</span>
      {manual.url !== null ? (
        <ExternalLink className="settings-link" href={manual.url}>
          Open the install guide
        </ExternalLink>
      ) : null}
    </p>
  );
}
