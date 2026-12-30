import { connectionAccessModes, type ThreadAccessMode } from "@opensteer/core";
import { taskModeNames } from "@opensteer/protocol";

export interface AccessModeOption {
  description: string;
  label: string;
  mode: ThreadAccessMode;
}

/**
 * How much a Thread may do without asking, in the order a reader trades
 * supervision for speed. The words are the product's, not the protocol's, so
 * every client offers the same four choices described the same way.
 */
export const accessModeOptions: readonly AccessModeOption[] = [
  {
    description: "Ask before commands and file changes.",
    label: taskModeNames["approval-required"],
    mode: "approval-required",
  },
  {
    description: "Auto-approve edits, ask before other actions.",
    label: taskModeNames["auto-accept-edits"],
    mode: "auto-accept-edits",
  },
  {
    description: "Approve routine actions; ask before anything else.",
    label: taskModeNames.auto,
    mode: "auto",
  },
  {
    description: "Allow commands and edits without prompts. It can still ask you a question.",
    label: taskModeNames["full-access"],
    mode: "full-access",
  },
];

/**
 * The choices a connection's mode is chosen from: the modes it may hold (`connectionAccessModes`),
 * in the same words and order. A connected agent has three; a chat has all four.
 */
export function connectionAccessModeOptions(kind: "agent" | "chat"): readonly AccessModeOption[] {
  const modes = connectionAccessModes(kind);
  return accessModeOptions
    .filter((option) => modes.includes(option.mode))
    .map((option) =>
      kind === "agent" && option.mode === "auto"
        ? {
            ...option,
            description:
              "Ask before direct changes. In tasks, approve routine actions automatically.",
          }
        : option,
    );
}

/** Modes an engine has and the Home lets nobody choose now, and why. */
export interface WithheldAccessModes {
  readonly modes: readonly ThreadAccessMode[];
  readonly reason: string;
}
/** What an engine enforces here, and what the Home withholds of it. */
export interface AccessModeOffer {
  readonly accessModes: readonly ThreadAccessMode[] | null;
  readonly engineName: string;
  readonly withheldAccessModes?: WithheldAccessModes | null | undefined;
}

/**
 * Why this engine cannot be held to this mode, or null when it can. An engine
 * declares the modes it enforces and the Host refuses the rest, so a control
 * says which engine cannot keep the promise instead of quietly running the
 * Thread under a different one. A null declaration is the engine saying
 * nothing — the work location is away — and rules nothing out.
 */
export function accessModeUnavailableReason(
  mode: ThreadAccessMode,
  engine: AccessModeOffer,
): string | null {
  // A mode the engine has and the Home withholds: the Home's own reason, not the engine's fault.
  if (engine.withheldAccessModes?.modes.includes(mode)) return engine.withheldAccessModes.reason;
  if (engine.accessModes === null || engine.accessModes.includes(mode)) return null;
  return `${engine.engineName} cannot enforce this mode`;
}

/**
 * Why work cannot start in this mode on this engine, in the words a composer
 * shows beside its blocked send; null when the engine can enforce the mode.
 */
export function accessModeConflict(mode: ThreadAccessMode, engine: AccessModeOffer): string | null {
  const reason = accessModeUnavailableReason(mode, engine);
  if (reason === null) return null;
  if (reason === engine.withheldAccessModes?.reason) return `${reason} Choose another access mode.`;
  const label = accessModeOptions.find((option) => option.mode === mode)?.label ?? mode;
  return `${engine.engineName} can't run in ${label}. Choose another access mode.`;
}
