import type { CommandTools } from "./commands.js";
import type { Tab } from "@opensteer/core";
import { parseAgentWorkBinding, type AuthoritySubject } from "@opensteer/database";
import type { TabCommand } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type {
  AgentWorkService,
  DirectOperationContext,
} from "../../agent-work/agent-work-service.js";
import { lentDevice, lentNow, type LendingReader } from "../lent-now.js";
import type { TabActor, TabServicePort } from "../../tabs/ports.js";
import { callerLineage, type AgentCaller } from "../agent-caller.js";
import { operationId } from "../operations.js";
import { directResult as direct, requireDirectWork } from "./direct.js";
import type { ToolCall } from "./types.js";

/** The tab commands an agent sends through the door: all but person-only view/local-sync commands. */
export type AgentTabCommand = Exclude<
  TabCommand,
  { readonly type: "tab.activate" | "tab.registerLocal" | "tab.syncLocal" }
>;

export function tabActor(caller: AgentCaller): TabActor {
  if (caller.kind === "run") return { kind: "run", claims: caller.claims };
  if (caller.kind === "connection") return { kind: "connection", caller };
  return {
    kind: "browser-binding",
    authority: { agentBindingId: caller.key, ownerId: caller.userId },
    owner: { kind: "task", threadId: caller.anchor.id },
  };
}
/** A connected agent's direct work acting on tabs: its own, stopped with it. */
export function agentActor(context: DirectOperationContext): TabActor {
  return {
    kind: "browser-binding",
    authority: { agentBindingId: context.bindingId, ownerId: context.ownerUserId },
    owner: { kind: "agent", connectionId: context.connectionId },
    signal: context.signal,
  };
}
function tabForCaller(visible: (deviceId: string) => boolean, tab: Tab) {
  const { computer, ...rest } = tab;
  return visible(computer.computerId) ? tab : rest;
}

/** The command already projected its receipt for this caller. Never infer failure from omitted details. */
export function tabOpenResult(
  outcome: Awaited<ReturnType<CommandTools["opensteer_command"]>>,
  hint?: string,
) {
  const receipt = outcome.status === "answered" ? outcome.outcome : outcome;
  const request = "requestId" in outcome ? { requestId: outcome.requestId } : {};
  switch (receipt.status) {
    case "done": {
      const tab = (receipt.result as { tab?: unknown } | undefined)?.tab;
      return tab
        ? { ...request, tab, ...(hint ? { next: hint } : {}) }
        : {
            ...request,
            status: receipt.status,
            message: "The open command completed without returning tab details.",
            next: "Check tab_list before opening again.",
          };
    }
    case "unknown":
      return {
        ...request,
        status: receipt.status,
        message: receipt.progress?.message ?? "Opensteer could not confirm whether the tab opened.",
        next: "Check tab_list before opening again.",
      };
    case "failed":
      return { ...request, status: receipt.status, code: receipt.code, message: receipt.message };
    case "running":
      return {
        ...request,
        status: receipt.status,
        next: "The approved command is running. Check opensteer_request_read for the outcome.",
      };
    // Once approved, the page opens without another word from here.
    case "pending":
      return hint ? { ...receipt, next: `${receipt.next} ${hint}` } : receipt;
    default:
      return receipt;
  }
}

export class TabToolHandlers {
  readonly #tabs: TabServicePort;
  readonly #work: AgentWorkService | undefined;
  readonly #lending: LendingReader | undefined;
  constructor(tabs: TabServicePort, work?: AgentWorkService, lending?: LendingReader) {
    this.#tabs = tabs;
    this.#work = work;
    this.#lending = lending;
  }
  /**
   * The person's Devices a tab may name to this caller: of what its connection lineage is lent
   * now. Without the rule to read, a selected grant learns of none.
   */
  async #visible(caller: AgentCaller): Promise<(deviceId: string) => boolean> {
    if (this.#lending) return lentDevice(await lentNow(caller, this.#lending));
    return callerLineage(caller)?.grant.scope === "selected" ? () => false : () => true;
  }

  async tab_list({
    caller,
    input,
    operationKey,
    hold,
    discoveryInput,
    discoveryTab,
  }: ToolCall<"tab_list">) {
    const { taskId: _task, reason, operationKey: _key, operationId: _id, ...filters } = input;
    const list = async (reader: TabActor) => {
      const visible = await this.#visible(caller);
      const result = await this.#tabs.list(reader, filters, visible, discoveryTab);
      return { ...result, tabs: result.tabs.map((tab) => tabForCaller(visible, tab)) };
    };
    if (caller.kind !== "connection") return list(tabActor(caller));
    return direct(
      await requireDirectWork(this.#work).run({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        reason,
        operationKey,
        ...(hold === false ? { hold } : {}),
        tool: "tab_list",
        input: discoveryInput ? { discovery: discoveryInput, read: input } : input,
        ...(discoveryInput ? { reportReplay: true } : {}),
        target: null,
        targetName: "Your tabs",
        effect: "read",
        calls: `tab_list ${canonicalJson(filters)}`,
        execute: (context) => list(agentActor(context)),
        summarize: (result) => ({ tabs: result.tabs.length }),
      }),
    );
  }
  /**
   * A tab command from the agents' command door, after its admission: as the subject the door
   * admitted (a connected agent's open work acts as itself), as `tab_list` reads it.
   */
  async command(
    caller: AgentCaller,
    subject: AuthoritySubject,
    command: AgentTabCommand,
    reason?: string,
  ) {
    let subjectActor = tabActor(caller);
    const work = subject.kind === "binding" ? parseAgentWorkBinding(subject.bindingId) : null;
    if (subject.kind === "binding" && work)
      subjectActor = {
        kind: "browser-binding",
        authority: { agentBindingId: subject.bindingId, ownerId: caller.userId },
        owner: { kind: "agent", connectionId: work.connectionId },
      };
    if (caller.kind === "connection")
      subjectActor.agentActivity = { connectionId: caller.connectionId, reason };
    const result = await this.#tabs.executeCommand(subjectActor, command);
    if (caller.kind === "connection")
      this.#work?.liveWork.changed(caller.userId, caller.connectionId);
    return result.type === "tab.open"
      ? { ...result, tab: tabForCaller(await this.#visible(caller), result.tab) }
      : result;
  }
  async tab_close({ caller, input, operationKey }: ToolCall<"tab_close">) {
    const result = await this.#tabs.close(
      caller.kind === "connection"
        ? {
            kind: "connection",
            caller,
            agentActivity: { connectionId: caller.connectionId, reason: input.reason },
          }
        : tabActor(caller),
      input.tabIds ?? [input.tabId!],
      operationId(caller, operationKey, "tab_close"),
    );
    if (caller.kind === "connection")
      this.#work?.liveWork.changed(caller.userId, caller.connectionId);
    const { closed, failed } = result;
    return {
      ...result,
      status: failed.length ? (closed.length ? "partial" : "failed") : "completed",
      next:
        "Closed " +
        closed.length +
        " tabs. " +
        failed.length +
        " failed. Closing a tab leaves its program running.",
    };
  }
  async tab_organize({ caller, input, operationKey }: ToolCall<"tab_organize">) {
    return this.#tabs.organize(
      tabActor(caller),
      input,
      operationId(caller, operationKey, "tab_organize"),
    );
  }
  async tab_group_update({ caller, input, operationKey }: ToolCall<"tab_group_update">) {
    return this.#tabs.updateGroup(
      tabActor(caller),
      input,
      operationId(caller, operationKey, "tab_group_update"),
    );
  }
}
