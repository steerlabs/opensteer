import type { ModelSelection, ThreadAccessMode } from "@opensteer/core";
import type { HarnessModelDescriptor } from "@opensteer/protocol";
import type { AccessModeEngine } from "./access-mode-control.js";

/** The conversation's access mode, and how a change to it is applied. */
export interface ExecutionAccess {
  /** Null while no engine is chosen: nothing is ruled out yet. */
  readonly engine: AccessModeEngine | null;
  readonly mode: ThreadAccessMode;
  /**
   * The mode without the pick, which every engine is measured against. While `mode` differs, the
   * picked engine cannot keep it, and the picker says the one it will use.
   */
  readonly kept?: ThreadAccessMode | undefined;
  readonly onApply: (mode: ThreadAccessMode) => Promise<void> | void;
  readonly startedByOther?: boolean | undefined;
}

/**
 * What the choice in force can still be set to, beside which model runs it:
 * the model's own options (reasoning, speed and the like) and the access mode.
 */
export interface ExecutionSettings {
  readonly access: ExecutionAccess | null;
  /** The choice the settings belong to, "Codex · GPT-5.6-Sol"; null while nothing runs. */
  readonly current: string | null;
  readonly options: {
    readonly model: HarnessModelDescriptor;
    /** Settles once the change is applied or has failed. */
    readonly onChange: (options: ModelSelection["options"]) => Promise<void> | void;
    readonly values: ModelSelection["options"];
  } | null;
}
