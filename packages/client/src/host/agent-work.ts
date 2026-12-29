import {
  agentGrantPluginTargetKey,
  requestOperationCallsHeading,
  requestOrigin,
  requestTitleText,
} from "@opensteer/core";
import type {
  AgentCommandActivity,
  AgentConnectionId,
  AgentOperationTarget,
  AgentOperationView,
  AnsweredQuestion,
  Request,
  ThreadAccessMode,
} from "@opensteer/core";
import {
  browserProfileAccessWarning,
  connectedAgentDisplayName,
  type AgentConnection,
} from "@opensteer/protocol";
import { outsideProse, scriptReviewText } from "@opensteer/protocol/command-review";
import { agentWho, type AgentWho } from "./agent-identity.js";
import { workSentence, workWords } from "./agent-work-copy.js";
import { hasReviewDetail } from "./question-answers.js";
import { joinSentenceParts, named, plainSentence, type SentencePart } from "./sentence-parts.js";

/** A connected agent as `connections.list` names it: enough to say who it is. */
export type NamedConnection = Pick<AgentConnection, "label" | "clientName"> & {
  readonly id: string;
} & Partial<
    Pick<
      AgentConnection,
      "client" | "credential" | "identity" | "identityAtConsent" | "verificationWithdrawnAt"
    >
  >;

/** The parts of a direct operation's Request the Home now joins into one block of text. */
export interface AgentOperationRequestSlot {
  readonly operationId: string;
  readonly connection: NamedConnection;
  /** The Home's own words: what, where and who. */
  readonly summary: string;
  /** The exact script or calls. */
  readonly calls: string;
  /** The agent's own reason: its words, not checked. */
  readonly agentReason: string | null;
  readonly target: AgentOperationTarget;
  /** It reached its deadline unanswered. */
  readonly expired?: boolean;
}

/** A direct operation's Request in its parts, as the Home sends them on the Request. */
export function operationRequestSlot(
  request: Pick<RequestLike, "agentOperation">,
  connection: NamedConnection | null | undefined,
): AgentOperationRequestSlot | null {
  const operation = request.agentOperation;
  if (!operation) return null;
  return {
    operationId: operation.operationId,
    connection: connection ?? { id: operation.connectionId, label: "", clientName: "" },
    summary: operation.summary,
    calls: operation.calls,
    agentReason: operation.agentReason,
    target: operation.target,
    ...(operation.expired ? { expired: true } : {}),
  };
}

/**
 * A script in a plain question, including one opened from a link. A receipt has no call id,
 * only the Home's plain format and heading. The calls and optional reason share one string.
 */
export function requestDetailText(
  source: Pick<Request, "kind" | "presentation" | "callId" | "agentOperation"> | AnsweredQuestion,
): string | undefined {
  const detail = "presentation" in source ? source.presentation.detail : source.detail;
  if (!detail) return detail;
  if ("presentation" in source) {
    if (!hasReviewDetail(source)) return detail;
    if (!source.agentOperation && !/^script:(?:browser_use|computer_use):/u.test(source.callId))
      return detail;
  } else if (source.detailFormat !== "plain") return detail;
  const heading = detail.indexOf(requestOperationCallsHeading);
  if (heading === -1) return detail;
  const start = heading + requestOperationCallsHeading.length;
  // Keep the reason's first LF separate from a final CR in the script. Task questions
  // and receipts have only the heading from operationReviewForm to mark that boundary.
  const calls = "presentation" in source ? source.agentOperation?.calls : undefined;
  const reasonStart =
    calls !== undefined && detail.startsWith(calls, start)
      ? start + calls.length
      : detail.lastIndexOf("\n\nThe agent's own reason (its words, not checked): ");
  if (reasonStart < start) return detail.slice(0, start) + scriptReviewText(detail.slice(start));
  return (
    detail.slice(0, start) +
    scriptReviewText(detail.slice(start, reasonStart)) +
    scriptReviewText(detail.slice(reasonStart))
  );
}

/* ------------------------------------------------------------------------- *
 * The agent, as a task or a tab names it.
 * ------------------------------------------------------------------------- */

export interface NamedAgent {
  readonly name: string;
  readonly initial: string;
  readonly providerId: string | null;
  readonly who: AgentWho | null;
}

const unknownAgent: NamedAgent = {
  name: workWords("work.someAgent"),
  initial: "A",
  providerId: null,
  who: null,
};

export function namedAgent(
  connection: Omit<NamedConnection, "id">,
  withdrawnAt?: string | null,
  redirect?: string,
  expected?: boolean,
): NamedAgent & { readonly who: AgentWho };
export function namedAgent(
  connection: Omit<NamedConnection, "id"> | null | undefined,
  withdrawnAt?: string | null,
  redirect?: string,
  expected?: boolean,
): NamedAgent;
export function namedAgent(
  connection: Omit<NamedConnection, "id"> | null | undefined,
  withdrawnAt?: string | null | undefined,
  redirect?: string,
  expected = false,
): NamedAgent {
  if (!connection) return unknownAgent;
  // A pending request supplies its redirect. A connection uses the Home's stored origin.
  const who = agentWho(
    {
      clientName: connection.clientName,
      client: connection.client,
      credential: connection.credential,
      redirect: redirect ?? connection.client?.redirectOrigin ?? null,
      identity: connection.identity,
      identityAtConsent: connection.identityAtConsent,
      withdrawnAt: connection.verificationWithdrawnAt ?? withdrawnAt,
    },
    redirect === undefined ? { allowed: true } : { allowed: false, expected },
  );
  const name =
    connectedAgentDisplayName(connection, who.verified ? who.heading : null) || unknownAgent.name;
  return {
    name,
    // Distinguish similar claims without giving either a verified mark.
    initial: /^chatgpt\b/i.test(name)
      ? "Ch"
      : /^claude\b/i.test(name)
        ? "Cl"
        : (Array.from(name)[0]?.toUpperCase() ?? "A"),
    providerId: who.providerId,
    who,
  };
}

export function agentNamePart(agent: Pick<NamedAgent, "name" | "who">): SentencePart {
  return agent.who !== null && agent.name !== unknownAgent.name ? { name: agent.name } : agent.name;
}

/** Verified names can stand in the product's words. Self-declared names keep their boundary. */
export function connectedAgentNamePart(agent: Pick<NamedAgent, "name" | "who">): SentencePart {
  return agent.who?.verified ? agent.name : agentNamePart(agent);
}

export function agentActionParts(
  key: "work.stop" | "work.resume" | "work.watch" | "work.watchPhone",
  agent: NamedAgent,
  distinction?: string,
): readonly SentencePart[] {
  return joinSentenceParts(
    [workSentence(key, { agent: connectedAgentNamePart(agent) }), distinction ? [distinction] : []],
    " — ",
  );
}

/**
 * A place as the person watching is shown it: an app by the name it gives itself, which the Home
 * leaves out of everything it asks, stores or tells an agent. For display only.
 */
export function shownTarget<Target extends Pick<AgentOperationTarget, "grant" | "name">>(
  target: Target,
): Target {
  const name = target.grant.kind === "device-thing" ? target.grant.app?.displayName : undefined;
  return name ? { ...target, name } : target;
}

export function agentPlaceParts(
  { name, device }: Pick<AgentOperationTarget, "name" | "device">,
  sharedDeviceName?: string | null,
): readonly SentencePart[] {
  return device && device.name !== name && device.name !== sharedDeviceName
    ? [named(name), " · ", named(device.name)]
    : [named(name)];
}

/**
 * One place an agent works, whatever it is called now: the granted resource and the device it is
 * on. Runner ids keep two devices apart even when they share a name.
 */
export function agentPlaceKey(target: Pick<AgentOperationTarget, "grant" | "device">): string {
  return JSON.stringify([placeResourceKey(target.grant), target.device?.id ?? null]);
}

function placeResourceKey(grant: AgentOperationTarget["grant"]): string {
  switch (grant.kind) {
    case "browser-profile":
      return `browser-profile:${grant.profileId}`;
    case "device-thing":
      return `device-thing:${grant.deviceId}/${grant.thing}`;
    case "plugin":
      return `plugin:${agentGrantPluginTargetKey(grant.target)}`;
    case "device":
      return "device";
  }
}

/* ------------------------------------------------------------------------- *
 * One operation, as the agent's history reads it.
 * ------------------------------------------------------------------------- */

export type OperationTone = "ok" | "bad" | "warn" | "muted" | "busy";
export type OperationGlyph = "globe" | "app" | "plugin" | "list";

export interface OperationRow {
  readonly id: string;
  readonly glyph: OperationGlyph;
  readonly mode?: ThreadAccessMode;
  /** What it did, in plain words: "Opened a tab in Personal on Studio Mac". */
  readonly action: string;
  readonly actionParts?: readonly SentencePart[];
  /** Who allowed it: you, Auto, full access, or reading only; null before anyone did. */
  readonly allowedBy: string | null;
  readonly outcome: { readonly label: string; readonly tone: OperationTone };
  /** The plain statement an unknown outcome needs. */
  readonly detail: string | null;
  readonly at: string;
}

const glyphs: Readonly<Record<AgentOperationTarget["grant"]["kind"], OperationGlyph>> = {
  "browser-profile": "globe",
  "device-thing": "app",
  plugin: "plugin",
  device: "list",
};
const knownTools = new Set([
  "tab_list",
  "tab_open",
  "tab_close",
  "browser_use",
  "browser_connect",
  "browser_sign_ins",
  "browser_sign_ins_copy",
  "browser_sign_ins_change",
  "computer_use",
  "plugin_call",
]);

/** The tool's own key in the copy (`op.<key>`), or `other` for a tool this app has no words for. */
export function operationToolKey(tool: string): string {
  return knownTools.has(tool) ? tool : "other";
}

/** What the operation did, or would do while it has not run, in the copy's words. */
function operationActionParts(operation: AgentOperationView): readonly SentencePart[] {
  const target = named(operation.target.name);
  const tool = operationToolKey(operation.tool);
  // Past tense only for what ran; a waiting, running, refused or uncertain one may not have.
  const ran = operation.outcome === "completed" || operation.outcome === "failed";
  return workSentence(`op.${ran ? "" : "base."}${tool}` as "op.tab_open", { target });
}

export function operationRow(operation: AgentOperationView): OperationRow {
  const base = operationActionParts(operation);
  const device = operation.target.device;
  const actionParts = device
    ? [...base, ...workSentence("op.onDevice", { action: "", device: named(device.name) })]
    : base;
  const action = plainSentence(actionParts, { quoteNames: false });
  const decision = operation.decision;
  // A refusal says why by its decision: the person's no, their Stop, an access change, or a
  // browser or page that changed or was not ready (nothing was sent: not a question of access).
  const allowedBy =
    decision === null
      ? null
      : decision.by === "refused"
        ? decision.reason === "person"
          ? workWords("op.refused.person")
          : decision.reason === "stopped"
            ? workWords("work.stopped")
            : decision.reason === "changed" || operation.ending
              ? null
              : workWords("op.refused.other", { message: decision.message })
        : decision.by === "full-access" &&
            operation.mode !== "full-access" &&
            operation.target.grant.kind === "browser-profile"
          ? workWords("op.by.ownBrowser")
          : workWords(`op.by.${decision.by}`);
  const outcome = operationOutcome(operation);
  return {
    id: operation.id,
    glyph: glyphs[operation.target.grant.kind],
    mode: operation.mode,
    action,
    actionParts,
    allowedBy,
    outcome,
    detail: operationDetail(operation),
    at: operationTime(operation),
  };
}

/** Explain an unknown outcome or say what stopped the operation before it was sent. */
export function operationDetail(operation: AgentOperationView): string | null {
  if (operation.outcome === "unknown")
    return workWords(`op.ending.${operation.ending ?? "contact-lost"}`);
  const decision = operation.decision;
  if (operation.outcome === "refused") {
    if (decision?.by === "refused" && decision.reason === "stopped")
      return workWords("op.ending.stopped");
    const { ending } = operation;
    if (ending)
      return workWords(
        ending === "contact-lost" ? "op.unsent.contact-lost" : `op.ending.${ending}`,
      );
    if (decision?.by === "refused" && decision.reason === "changed") return decision.message;
  }
  return null;
}

export function operationTime(operation: AgentOperationView): string {
  return operation.completedAt ?? operation.handedOffAt ?? operation.createdAt;
}

function operationOutcome(operation: AgentOperationView): OperationRow["outcome"] {
  switch (operation.outcome) {
    case "completed":
      return { label: workWords("op.outcome.completed"), tone: "ok" };
    case "failed":
      return { label: workWords("op.outcome.failed"), tone: "bad" };
    case "refused": {
      const reason = operation.decision?.by === "refused" ? operation.decision.reason : null;
      return reason === "person"
        ? { label: workWords("op.refused.person"), tone: "muted" }
        : reason === "stopped"
          ? { label: workWords("work.stopped"), tone: "muted" }
          : reason === "changed" || operation.ending
            ? { label: workWords("op.outcome.notSent"), tone: "warn" }
            : { label: workWords("op.outcome.refused"), tone: "bad" };
    }
    case "unknown":
      return { label: workWords("op.outcome.unknown"), tone: "warn" };
    case null:
      return operation.state === "pending"
        ? { label: workWords("op.state.pending"), tone: "warn" }
        : { label: workWords("op.state.running"), tone: "busy" };
  }
}

/**
 * One command the agent sent through the door, as a row beside its operations: the Home's own
 * sentence, which names the agent and the task it came from (C5), and what became of it.
 */
export function commandActivityRow(command: AgentCommandActivity): OperationRow {
  return {
    id: command.id,
    glyph: "list",
    action: command.sentence,
    allowedBy: null,
    outcome: commandOutcome(command),
    detail:
      command.status === "unknown" || command.outcome === "unknown"
        ? workWords("op.ending.contact-lost")
        : null,
    at: command.createdAt,
  };
}

function commandOutcome(command: AgentCommandActivity): OperationRow["outcome"] {
  switch (command.status) {
    case "running":
      return { label: workWords("op.state.running"), tone: "busy" };
    case "done":
      return { label: workWords("op.outcome.completed"), tone: "ok" };
    case "failed":
      return { label: workWords("op.outcome.failed"), tone: "bad" };
    case "unknown":
      return { label: workWords("op.outcome.unknown"), tone: "warn" };
    case "asked":
      return { label: workWords("cmd.asked"), tone: "warn" };
    case "approved": {
      const then =
        command.outcome === "done"
          ? null
          : command.outcome === "failed"
            ? { word: workWords("op.outcome.failed"), tone: "bad" as const }
            : command.outcome === "unknown"
              ? { word: workWords("op.outcome.unknown"), tone: "warn" as const }
              : { word: workWords("op.state.running"), tone: "busy" as const };
      return then
        ? { label: workWords("cmd.approvedThen", { outcome: then.word }), tone: then.tone }
        : { label: workWords("cmd.approved"), tone: "ok" };
    }
    case "declined":
      return { label: workWords("cmd.declined"), tone: "muted" };
    case "withdrawn":
      return { label: workWords("cmd.withdrawn"), tone: "muted" };
    case "closed":
      return { label: workWords("cmd.closed"), tone: "muted" };
  }
}

/**
 * A page of activity as one list, newest first: the operations and the commands of the same span,
 * in the order they happened, never as two blocks.
 */
export function activityRows(page: {
  readonly operations: readonly AgentOperationView[];
  readonly commands: readonly AgentCommandActivity[];
}): readonly OperationRow[] {
  const rows = [
    ...page.operations.map((operation) => ({
      row: operationRow(operation),
      at: operation.createdAt,
    })),
    ...page.commands.map((command) => ({
      row: commandActivityRow(command),
      at: command.createdAt,
    })),
  ];
  return rows.sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1)).map(({ row }) => row);
}

/* ------------------------------------------------------------------------- *
 * What a connected agent asks: the Request a direct operation opens, and its own questions.
 * ------------------------------------------------------------------------- */

/** The Home's two answers for a direct operation, by the values it offers. */
export const operationAnswerValues = { allow: "allow", deny: "deny" } as const;

/** What this reads of a Request: a whole Request or a pending view of one both fit. */
type RequestLike = Pick<Request, "originatingThreadId" | "originatingConnectionId"> & {
  readonly id: string;
  readonly status: Request["status"];
  readonly agentOperation?: Request["agentOperation"] | undefined;
  readonly presentation:
    | {
        readonly kind: "form";
        readonly title: string;
        readonly detail?: string | undefined;
        readonly fields: readonly {
          readonly id: string;
          readonly choices?: readonly { readonly value: string }[] | undefined;
        }[];
      }
    | { readonly kind: "choice" | "external"; readonly title: string };
  readonly response?:
    | { readonly kind: "form"; readonly answers: Readonly<Record<string, readonly string[]>> }
    | { readonly kind: "choice" | "external" }
    | null
    | undefined;
};

/** The connected agent a Request came from (`requestOrigin`), or null for a task's or the Home's. */
export function requestAgentId(
  request: Pick<Request, "originatingThreadId" | "originatingConnectionId">,
): AgentConnectionId | null {
  const origin = requestOrigin(request);
  return origin.kind === "agent" ? origin.connectionId : null;
}

/**
 * The field a direct operation's approval is answered on, or null for any other Request. Only
 * the Home says a Request is an approval, by naming that field in its operation parts: a
 * question whose answers happen to read allow and deny is still a question.
 */
export function operationDecisionField(request: RequestLike): string | null {
  if (requestAgentId(request) === null || request.presentation.kind !== "form") return null;
  const named = request.agentOperation?.decisionFieldId;
  if (!named) return null;
  return request.presentation.fields.some(({ id }) => id === named) ? named : null;
}

/** A connected agent's question names the agent as a part of its own; null for any other. */
export function agentQuestionTitleParts(
  request: Pick<Request, "kind" | "originatingThreadId" | "originatingConnectionId">,
  connection: NamedConnection | null,
): readonly SentencePart[] | null {
  if (request.kind !== "person.question" || requestAgentId(request) === null) return null;
  const agent = namedAgent(connection);
  if (agent.name === unknownAgent.name) return [workWords("ask.agentTitleUnnamed")];
  return workSentence("ask.agentTitle", { agent: connectedAgentNamePart(agent) });
}

/**
 * Where a connected agent's question offers to share more with it: its own page, when the
 * connection that asked holds chosen things (one that holds everything has nothing more to be
 * given, and a chat's grant is set where it listens). Null for any other request, and while the
 * connection is not among those listed.
 */
export function agentQuestionShare(
  request: Pick<Request, "kind" | "originatingThreadId" | "originatingConnectionId">,
  connections: readonly AgentConnection[] | null,
): { readonly connectionId: string; readonly labelParts: readonly SentencePart[] } | null {
  const connectionId = requestAgentId(request);
  if (request.kind !== "person.question" || connectionId === null) return null;
  const connection = connections?.find(({ id }) => id === connectionId);
  if (!connection || connection.bridge || connection.revokedAt) return null;
  if (connection.grant.scope !== "selected") return null;
  return {
    connectionId: connection.id,
    labelParts: workSentence("ask.share", {
      agent: connectedAgentNamePart(namedAgent(connection)),
    }),
  };
}

/**
 * What a Request that no task's row says asks, in one line: an operation's question in the Home's words, else its
 * own question's only prompt, else the Request's title.
 */
export function agentRequestQuestion(
  request: Pick<Request, "kind" | "presentation" | "agentOperation" | "command">,
): string {
  const presentation = request.presentation;
  // The form prompt describes how approval works. The Home's sentence says what was asked.
  if (request.command?.sentence) return request.command.sentence;
  if (request.agentOperation) return presentation.title;
  const prompt =
    request.kind === "person.question" &&
    presentation.kind === "form" &&
    presentation.fields.length === 1
      ? presentation.fields[0]?.prompt.trim()
      : null;
  return prompt || requestTitleText(presentation);
}

export type OperationRequestState = "pending" | "allowed" | "denied" | "expired" | "withdrawn";

export interface OperationRequestView {
  readonly by: readonly SentencePart[];
  readonly agent: NamedAgent;
  /** The Home's question, never the agent's words. */
  readonly question: string;
  /** "“{agent}”: {question}", for a row that names the agent and its ask. */
  readonly listTitle: string;
  readonly listTitleParts: readonly SentencePart[];
  /** The Home's summary of what, where and who; its whole text when the parts aren't sent. */
  readonly summary: string;
  /** Where it would act: "Shopping · Studio Mac"; null when the Home sent no parts. */
  readonly context: string | null;
  readonly contextParts: readonly SentencePart[] | null;
  /** The agent's own reason, labelled as its words; separate from everything else. */
  readonly agentWords: {
    readonly label: string;
    readonly labelParts: readonly SentencePart[];
    readonly text: string;
  } | null;
  /** The script or calls with unseen characters written out, behind one tap. */
  readonly calls: { readonly show: string; readonly hide: string; readonly text: string } | null;
  readonly state: OperationRequestState;
  /** Shown once it is no longer pending. */
  readonly settled: string | null;
  readonly settledParts: readonly SentencePart[] | null;
  readonly answers: {
    readonly fieldId: string;
    readonly allow: { readonly label: string; readonly value: string };
    readonly deny: { readonly label: string; readonly value: string };
  } | null;
  readonly after: string;
  readonly afterParts: readonly SentencePart[];
}

export function operationRequestView(input: {
  readonly distinction?: string | undefined;
  readonly request: RequestLike;
  /** The agent that asked, as `connections.list` holds it, to name it and say why an ask closed. */
  readonly connection?:
    | (NamedConnection & Partial<Pick<AgentConnection, "stoppedAt" | "revokedAt">>)
    | null
    | undefined;
}): OperationRequestView | null {
  const { request, connection } = input;
  const slot = operationRequestSlot(request, connection ?? null);
  const fieldId = operationDecisionField(request);
  if (fieldId === null || request.presentation.kind !== "form") return null;
  const agent = namedAgent(slot?.connection ?? connection);
  const agentName = agentNamePart(agent);
  const question = request.presentation.title;
  const answered =
    request.response?.kind === "form" ? request.response.answers[fieldId]?.[0] : undefined;
  const state: OperationRequestState =
    request.status === "pending"
      ? "pending"
      : request.status === "fulfilled"
        ? answered === operationAnswerValues.allow
          ? "allowed"
          : "denied"
        : request.status === "declined"
          ? "denied"
          : slot?.expired
            ? "expired"
            : "withdrawn";
  const suffix = input.distinction ? [" · ", input.distinction] : [];
  const listTitleParts = [
    ...workSentence("ask.title", { agent: agentName }, { question }),
    ...suffix,
  ];
  const reason = slot?.agentReason ? outsideProse(slot.agentReason) : "";
  const agentWordsLabelParts = reason ? workSentence("ask.says", { agent: agentName }) : null;
  const connect = request.agentOperation?.browserConnection;
  const settledParts: readonly SentencePart[] | null =
    state === "allowed"
      ? [workWords(connect ? "ask.connected" : "ask.allowed")]
      : state === "denied"
        ? [workWords("ask.denied")]
        : state === "expired"
          ? workSentence("ask.expired", { agent: agentName })
          : state === "withdrawn"
            ? connection?.revokedAt
              ? workSentence("ask.withdrawn.revoked", { agent: agentName })
              : connection?.stoppedAt
                ? workSentence("ask.withdrawn.stopped", { agent: agentName })
                : [workWords("ask.withdrawn")]
            : null;
  const afterParts =
    slot?.target.grant.kind === "browser-profile" &&
    !slot.summary.endsWith(browserProfileAccessWarning)
      ? [workWords("ask.sites")]
      : workSentence("ask.after", { agent: agentName });
  // The card usually replaces the summary with the place. Keep the Home's warning alongside it.
  const contextParts = slot
    ? [
        ...agentPlaceParts(slot.target),
        ...(slot.target.grant.kind === "browser-profile" &&
        slot.summary.endsWith(browserProfileAccessWarning)
          ? [". ", browserProfileAccessWarning]
          : []),
      ]
    : null;
  return {
    agent,
    by: [connectedAgentNamePart(agent), ...suffix],
    question,
    listTitle: plainSentence(listTitleParts),
    listTitleParts,
    summary: slot?.summary ?? request.presentation.detail ?? "",
    context: contextParts ? plainSentence(contextParts, { quoteNames: false }) : null,
    contextParts,
    agentWords: agentWordsLabelParts
      ? {
          label: plainSentence(agentWordsLabelParts),
          labelParts: agentWordsLabelParts,
          text: reason,
        }
      : null,
    calls: slot
      ? {
          show: workWords("ask.calls"),
          hide: workWords("ask.hideCalls"),
          text: scriptReviewText(slot.calls),
        }
      : null,
    state,
    settled: settledParts ? plainSentence(settledParts) : null,
    settledParts,
    answers:
      state === "pending"
        ? {
            fieldId,
            allow: {
              label: workWords(connect ? "ask.connect" : "ask.allow"),
              value: operationAnswerValues.allow,
            },
            deny: { label: workWords("ask.deny"), value: operationAnswerValues.deny },
          }
        : null,
    after: plainSentence(afterParts),
    afterParts,
  };
}
