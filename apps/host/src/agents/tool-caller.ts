import type { RunId, ThreadId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import type { Transaction } from "kysely";
import type { RunCapabilityClaims } from "./run-capability.js";
import type { PluginElicit } from "../plugins/plugin-service.js";

/** The Run one tool call belongs to, for the operations that need one. */
export interface RunToolContext {
  readonly runId: RunId;
  readonly threadId: ThreadId;
}

/**
 * Who one tool call is for: its Run when there is one (whose claims name its task), or the exact
 * execution it is admitted under. A Trigger occurrence and a connected agent's direct work produce
 * no Run, and the one thing that requires a Run says so itself rather than every other transport
 * carrying a context it never reads.
 */
export interface ToolCaller {
  readonly run: RunCapabilityClaims<string> | null;
  /**
   * The exact execution (`run:`, `trigger:`, `watch:` or `agent:`) the call is admitted under. A task is
   * never a substitute: without this the call has no authority.
   */
  readonly agentBindingId: string;
  /**
   * The execution works under a connected agent's authority, as the read that authenticated it
   * resolved (`AgentCaller.agentConnection`). Carried, never decided here.
   */
  readonly connectionWork?: true;
  /** For a call through the plugin tools: asks the person through the calling execution. */
  readonly elicit?: PluginElicit;
  readonly authorize?: () => Promise<void>;
  readonly authorizeAtHandoff?: (transaction: Transaction<DatabaseSchema>) => Promise<void>;
}
