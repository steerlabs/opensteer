/**
 * The contract between the `integrations` module handler and one app on this
 * computer.
 *
 * A provider owns exactly one definition and answers for itself: the handler
 * never reasons about Messages, Notes or anything else, and a provider never
 * learns which task asked. Arguments arrive already validated against the
 * catalog's `inputSchema`, so the provider's own narrowing is the second of two
 * checks rather than the only one — but it is still mandatory, because a
 * provider that trusted the shape it was handed would turn a Host bug into a
 * malformed SQL parameter or an AppleScript argument.
 */

import type {
  ComputerAppErrorCode,
  ComputerAppRemedy,
  PermissionRemedyCode,
  ComputerAppState,
} from "@opensteer/protocol";
import type { z } from "zod";

/**
 * `busy` is the handler's answer, never a provider's: it is a fact about how
 * much this computer is already doing, which one app cannot know.
 */
export type ComputerAppProviderErrorCode = Exclude<ComputerAppErrorCode, "busy">;

/** The JSON a provider may answer with, which is what the frame can carry. */
export type ComputerAppValue = z.infer<ReturnType<typeof z.json>>;

/**
 * The only error a provider raises on purpose. Anything else that escapes is
 * `failed` with a bounded, path-free message, so a provider that throws a raw
 * `Error` degrades safely rather than leaking a stack or a home directory.
 */
export class ComputerAppError extends Error {
  // Assigned rather than declared as a constructor parameter property, which
  // this repository's `erasableSyntaxOnly` forbids.
  readonly code: ComputerAppProviderErrorCode;

  constructor(code: ComputerAppProviderErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "ComputerAppError";
  }
}

export interface ComputerAppOperationInspection {
  readonly operation: string;
  readonly state: ComputerAppState;
  readonly detail: string | null;
  readonly remedy: ComputerAppRemedy | null;
  /** The structured driver-protocol-12 remedy, sent only to a Host that negotiated it. */
  readonly remedyCode?: PermissionRemedyCode | undefined;
}

export interface ComputerAppProvider {
  readonly definitionId: string;
  readonly platforms: readonly NodeJS.Platform[];
  /**
   * What this app's state is right now. Cheap and side-effect free: it is
   * polled on a cadence and must never prompt the person at the computer.
   */
  inspect(): Promise<readonly ComputerAppOperationInspection[]>;
}

/**
 * What a Home that still invokes a plugin reached only through MCP is told. Nothing on this
 * computer is reached through `invoke` any more.
 */
export const updateHomeSentence = "Update Opensteer on your main computer.";
