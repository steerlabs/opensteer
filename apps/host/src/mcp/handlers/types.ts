import type { AgentTool } from "@opensteer/agent-tools";
import type { Tab } from "@opensteer/core";
import type { z } from "zod";
import type { AgentCaller } from "../agent-caller.js";
import type { ObserveCommandEffect } from "../../commands/dispatch.js";

type ToolByName = { [T in AgentTool as T["name"]]: T };
export type ToolInput<Name extends AgentTool["name"]> = z.output<ToolByName[Name]["input"]>;
export interface RequestDelivery {
  claim?: () => Promise<boolean>;
}
export type ToolCall<Name extends AgentTool["name"]> = {
  readonly caller: AgentCaller;
  readonly input: ToolInput<Name>;
  readonly operationKey: string;
  readonly signal?: AbortSignal;
  readonly observeCommandEffect?: ObserveCommandEffect;
  /**
   * `false`: a call that needs the person's answer returns `pending` at once instead of waiting
   * for it. Only a plugin's sandbox code asks this; its invocation has its own deadline.
   */
  readonly hold?: false;
  /**
   * The call may stay open for `requestHoldLimitMs`: the Run's engine allows it, and the answer is
   * a stream, whose keep-alive stops a proxy between them from closing it.
   */
  readonly longHold?: true;
  /** Claim the answer only after the wait result has passed validation and presentation. */
  readonly delivery?: RequestDelivery;
  readonly checkLive?: () => Promise<void>;
  readonly liveCaller?: () => Promise<AgentCaller>;
  readonly discoveryInput?: ToolInput<"discover">;
  readonly discoveryTab?: (tab: Tab) => boolean;
};
// Domains may return richer records; callTool validates and projects the wire output once.
export type AgentToolHandlers = {
  [T in AgentTool as T["name"]]: ((call: ToolCall<T["name"]>) => Promise<unknown>) & {
    readonly targets?: (call: ToolCall<T["name"]>) => Promise<readonly string[]>;
    readonly authorize?: (call: ToolCall<T["name"]>) => Promise<void>;
  };
};
