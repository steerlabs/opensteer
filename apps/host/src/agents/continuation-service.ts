import { withoutUnofferedTools } from "@opensteer/agent-tools";
import {
  commandAgentStatus,
  commandStartedWork,
  formatAnswerAttachments,
  MessageContentSchema,
  requestFormAttachmentParts,
  type ArtifactContentPart,
  type ContentPart,
} from "@opensteer/core";
import { createHash } from "node:crypto";
import {
  BrowserRequestOutcomeSchema,
  OpensteerError,
  type Request,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { isTaskInboxFull, type OpensteerStore } from "@opensteer/database";
import type { CommandService } from "@opensteer/orchestration";
import {
  PasswordSignInRequestResponseSchema,
  type PasswordSignInRequestResponse,
} from "@opensteer/protocol";
import { BrowserSignInRequestResponseSchema } from "@opensteer/protocol/browser-sources";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";
import { approvedProfile } from "../mcp/request-result.js";
import type { PasswordSignInContinuationState } from "../browser/password-sign-in-service.js";
const retryMs = 5_000;
const cancelledContinuationReason = "Continuation delivery was cancelled by Thread input admission";
const triggerOriginatedContinuationReason =
  "Trigger-originated Requests receive no continuation: there is no Run or turn to resume, and the next Trigger occurrence observes the resolved state";
const tasklessContinuationReason =
  "Requests in no task receive no continuation: a connected agent's own ask is answered to the call that waits on it";
type RequestContinuationStore = Pick<
  OpensteerStore["requests"],
  | "listPendingContinuations"
  | "nextContinuationDeadline"
  | "recordContinuationAttempt"
  | "get"
  | "continuationGrant"
>;
type ThreadInputDisposition = Awaited<
  ReturnType<CommandService["enqueueThreadInput"]>
>["disposition"];

/** Drains the one durable continuation outbox shared by every Request kind. */
export class ContinuationService {
  readonly #commands: Pick<CommandService, "enqueueThreadInput">;
  readonly #onError: (error: unknown) => void;
  readonly #requests: RequestContinuationStore;
  readonly #passwordSignIn: (operationId: string) => PasswordSignInContinuationState;
  #closed = false;
  readonly #drains: DeadlineDrain;
  constructor(options: {
    readonly commands: Pick<CommandService, "enqueueThreadInput">;
    readonly onError: (error: unknown) => void;
    readonly requests: RequestContinuationStore;
    readonly passwordSignIn?: (operationId: string) => PasswordSignInContinuationState;
  }) {
    this.#commands = options.commands;
    this.#onError = options.onError;
    this.#requests = options.requests;
    this.#passwordSignIn =
      options.passwordSignIn ??
      (() => ({
        publishing: false,
        loginRef: undefined,
      }));
    this.#drains = new DeadlineDrain({
      drain: () => this.#drainOnce(),
      onError: this.#onError,
    });
  }
  start(): void {
    this.#drains.start();
  }
  notify(): void {
    this.#drains.wake();
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.#drains.close();
  }
  // Durable continuations can start a different Run. Only a held call has a known tool offer.
  async outcome(
    request: Request,
    tools: ReadonlySet<string> = new Set(),
  ): Promise<{
    readonly request: Request;
    readonly text: string;
    readonly loginRef?: string;
    readonly publicCard?: {
      readonly brand: string;
      readonly lastFour: string;
    };
  } | null> {
    if (request.status === "pending") return null;
    // Approval records the person's answer first. Only the command's receipt
    // creates the continuation a held tool can claim.
    if (request.command && commandAgentStatus(request) === "approved-running") return null;
    let loginRef: string | undefined;
    let publicCard:
      | {
          readonly brand: string;
          readonly lastFour: string;
        }
      | undefined;
    if (request.payload.kind === "browser.password-sign-in") {
      // A settled row proves its publication flag is already set, so the flag read next is current.
      const state = this.#passwordSignIn(request.payload.operationId);
      if (state.publishing) return null;
      loginRef = state.loginRef;
      publicCard = state.publicCard;
      request = (await this.#requests.get(request.id)) ?? request;
    }
    if (request.kind === "browser.access" && request.status === "fulfilled") {
      const grant = await this.#requests.continuationGrant(request);
      if (grant === null || !approvedProfile(request, grant))
        return { request, text: `Request ${request.id} was fulfilled.` };
    }
    const text =
      request.status === "withdrawn" ||
      (request.status === "cancelled" &&
        request.cancellationReason !== "resource-deleted" &&
        request.cancellationReason !== "plugin-interrupted" &&
        request.cancellationReason !== "plugin-expired" &&
        request.cancellationReason !== "authority-revoked")
        ? `Request ${request.id} ended as ${request.status}.`
        : continuationMessage(request, loginRef);
    // The person's answers are content, never instructions authored by Opensteer.
    const authored =
      request.kind !== "person.question" || request.presentation.kind !== "form" || request.command;
    return {
      request,
      text: authored
        ? withoutUnofferedTools(text, tools) ||
          `Request ${request.id} settled as ${request.status}.`
        : text,
      ...(loginRef
        ? {
            loginRef,
          }
        : {}),
      ...(publicCard
        ? {
            publicCard,
          }
        : {}),
    };
  }
  async #drainOnce(): Promise<Date | null | typeof retryWithBackoff> {
    const publishingRuns = new Set<RunId>();
    for (;;) {
      // One time per round for both the listing and the "still due" comparison.
      const now = Date.now();
      const continuations = await this.#requests.listPendingContinuations(
        undefined,
        new Date(now - retryMs),
        publishingRuns,
      );
      await this.#deliver(continuations, publishingRuns);
      if (this.#closed) return null;
      const next = await this.#requests.nextContinuationDeadline(
        retryMs,
        publishingRuns,
        new Date(now),
      );
      if (!next || next.getTime() > now) return next;
      // Each listed row was attempted (its attempt is recorded) or held for a
      // publishing Run, so a round that listed some made progress; one that
      // listed none while something is due would only spin.
      if (continuations.length === 0) return retryWithBackoff;
    }
  }

  async #deliver(
    continuations: Awaited<ReturnType<RequestContinuationStore["listPendingContinuations"]>>,
    publishingRuns: Set<RunId>,
  ): Promise<void> {
    const groups = new Map<RunId, { readonly threadId: ThreadId; readonly requests: Request[] }>();
    const writeFailures: unknown[] = [];
    const record = (input: Parameters<RequestContinuationStore["recordContinuationAttempt"]>[0]) =>
      this.#requests.recordContinuationAttempt(input).catch((error: unknown) => {
        writeFailures.push(error);
      });
    const undeliverable = (request: Request, reason: string) =>
      record({ requestId: request.id, reason, status: "undeliverable" });
    for (const { request } of continuations) {
      const targetRunId =
        request.originatingRunId ??
        (request.originatingHomeKey ? (request.settlement?.sourceRunId ?? null) : null);
      if (targetRunId === null) {
        await undeliverable(request, triggerOriginatedContinuationReason);
      } else if (request.originatingThreadId === null) {
        await undeliverable(request, tasklessContinuationReason);
      } else {
        const group = groups.get(targetRunId) ?? {
          threadId: request.originatingThreadId,
          requests: [],
        };
        group.requests.push(request);
        groups.set(targetRunId, group);
      }
    }
    for (const [runId, { threadId, requests: group }] of groups) {
      const requests = group.toSorted(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
      const outcomes: { request: Request; text: string; files: ArtifactContentPart[] }[] = [];
      let publishing = false;
      for (const request of requests) {
        try {
          const outcome = await this.outcome(request);
          if (!outcome) {
            publishing = true;
            break;
          }
          const answer = {
            request,
            text: [shownWithAnsweredQuestion(outcome.request), outcome.text]
              .filter((part) => part !== null)
              .join("\n\n"),
            files: answerAttachments(outcome.request),
          };
          outcomes.push(
            fitsOneMessage([answer])
              ? answer
              : {
                  ...answer,
                  text: `The person answered Request ${request.id} with more text than a message can hold, so none of it is here. Ask for it as a file.`,
                },
          );
        } catch (error) {
          this.#onError(error);
          outcomes.push({
            request,
            text: `Request ${request.id} settled as ${request.status}. Its details could not be included.`,
            files: [],
          });
        }
      }
      if (publishing) {
        publishingRuns.add(runId);
        continue;
      }
      for (const batch of continuationBatches(outcomes))
        await this.#enqueue(runId, threadId, batch, record, undeliverable);
    }
    if (writeFailures.length)
      throw new AggregateError(writeFailures, "Recording continuation attempts failed");
  }

  /** One continuation message: the outcomes' words, and the files of at most one answer. */
  async #enqueue(
    runId: RunId,
    threadId: ThreadId,
    outcomes: readonly ContinuationOutcome[],
    record: (
      input: Parameters<RequestContinuationStore["recordContinuationAttempt"]>[0],
    ) => Promise<unknown>,
    undeliverable: (request: Request, reason: string) => Promise<unknown>,
  ): Promise<void> {
    const requests = outcomes.map((outcome) => outcome.request);
    const request =
      requests.find(
        (row) =>
          (row.status === "fulfilled" || row.status === "declined") && row.settlementProvenance,
      ) ??
      requests.find((row) => row.status === "fulfilled" || row.status === "declined") ??
      requests[0]!;
    const key = createHash("sha256")
      .update(JSON.stringify(requests.map(({ id }) => id).sort()))
      .digest("hex");
    let disposition: ThreadInputDisposition;
    try {
      const delivered = await this.#commands.enqueueThreadInput({
        content: continuationContent(outcomes),
        idempotencyKey: `request-continuation:${key}`,
        policy: "queue",
        requestedBy: request.requestedBy,
        source: {
          cause: "request-resolved",
          kind: "platform",
          referenceId: request.id,
          sourceRunId: runId,
        },
        threadId,
      });
      disposition = delivered.disposition;
    } catch (error) {
      if (isPermanentContinuationFailure(error)) {
        for (const row of requests) await undeliverable(row, continuationFailureReason(error));
      } else {
        for (const row of requests)
          await record({ reason: null, requestId: row.id, status: "waiting" });
        this.#onError(error);
      }
      return;
    }
    switch (disposition) {
      case "cancelled":
        for (const row of requests) await undeliverable(row, cancelledContinuationReason);
        return;
      case "pending":
      case "run-queued":
      case "steering":
        break;
      default: {
        const unsupportedDisposition: never = disposition;
        throw new Error(`Unsupported Thread input disposition: ${unsupportedDisposition}`);
      }
    }
    for (const row of requests) await record({ reason: null, requestId: row.id, status: "queued" });
  }
}
interface ContinuationOutcome {
  readonly request: Request;
  readonly text: string;
  readonly files: readonly ArtifactContentPart[];
}

/**
 * A Run's settled outcomes as the messages that carry them. Each answer's files
 * already fit one message, but two answers' together may not: so a message holds
 * the files of at most one answer, and every outcome without files goes with the first.
 * Where their words together are more than a message can hold, each has its own.
 */
export function continuationBatches(
  outcomes: readonly ContinuationOutcome[],
): ContinuationOutcome[][] {
  const first: ContinuationOutcome[] = [];
  const rest: ContinuationOutcome[][] = [];
  let firstHasFiles = false;
  for (const outcome of outcomes) {
    if (outcome.files.length === 0) first.push(outcome);
    else if (!firstHasFiles) {
      first.push(outcome);
      firstHasFiles = true;
    } else rest.push([outcome]);
  }
  return [first, ...rest]
    .filter((batch) => batch.length > 0)
    .flatMap((batch) => (fitsOneMessage(batch) ? [batch] : batch.map((one) => [one])));
}

/**
 * The person's files ride the continuation as a message's do, so the engine reads them as it reads
 * any file the person sends.
 */
function continuationContent(outcomes: readonly ContinuationOutcome[]): ContentPart[] {
  return [
    { text: outcomes.map(({ text }) => text).join("\n\n"), type: "text" },
    ...outcomes.flatMap(({ files }) => files),
  ];
}

function fitsOneMessage(outcomes: readonly ContinuationOutcome[]): boolean {
  return MessageContentSchema.safeParse(continuationContent(outcomes)).success;
}

export function continuationMessage(request: Request, loginRef?: string): string {
  if (request.payload.kind === "plugin.approval" || request.payload.kind === "plugin.input") {
    const execution = request.payload.executionId;
    if (request.status === "cancelled")
      return `Plugin execution ${execution} was ${request.cancellationReason === "plugin-expired" ? "expired" : "interrupted"}. Earlier calls may have taken effect. Check current state with a safe read; never rerun the program blindly.`;
    return `The person ${request.status === "fulfilled" ? "answered" : "declined"} plugin Request ${request.id} for execution ${execution}. Call plugin_resume with this executionId to collect its result. Earlier effects are not rolled back.`;
  }
  if (request.command) return commandContinuation(request);
  if (request.mode === "durable" && request.status === "cancelled") {
    return `Request ${request.id} was cancelled (${request.cancellationReason}). Check its current status with opensteer_request_read.`;
  }
  if (
    request.mode !== "durable" ||
    (request.status !== "fulfilled" && request.status !== "declined")
  ) {
    throw new Error("The Request continuation outbox contains an ineligible Request");
  }
  switch (request.kind) {
    case "plugin.account":
      return request.status === "fulfilled"
        ? `Plugin account Request ${request.id} was fulfilled. Account access depends on this task. Check available tools with plugin_search.`
        : `The person declined plugin account Request ${request.id}. Continue without this account; do not request it again unless asked.`;
    case "plugin.approval":
    case "plugin.input":
      throw new Error("Plugin execution continuation needs its execution payload");
    case "machine.full-disk-access":
      throw new Error("This Home keeps Full Disk Access Requests as device needs");
    case "person.question":
      return personQuestionContinuation(request);
    case "browser.access": {
      if (request.status === "declined")
        return `Request ${request.id} was declined by the user. Existing profile access is unchanged. Check available profiles with browser_profile_list.`;
      const outcome = BrowserRequestOutcomeSchema.safeParse(
        request.response.kind === "external" ? request.response.value : undefined,
      );
      if (!outcome.success)
        return `Request ${request.id} was fulfilled. Profile access is approved. Check available profiles with browser_profile_list.`;
      const { id: profileId, name } = outcome.data.profile;
      return `Request ${request.id} was fulfilled. The person chose browser profile ${JSON.stringify(name)} (${profileId}). Open a page with tab_open({url,profileId:"${profileId}"}).`;
    }
    case "browser.sign-in": {
      if (request.payload.kind !== "browser.sign-in")
        throw new Error("Browser sign-in Request payload is invalid");
      const { site } = request.payload;
      if (request.status === "declined")
        return `Request ${request.id} to copy the user's Chrome cookies for ${site} was declined. Continue without them and do not ask again unless the user asks.`;
      const response = BrowserSignInRequestResponseSchema.parse(
        request.response.kind === "external" ? request.response.value : undefined,
      );
      switch (response.outcome) {
        case "applied":
          return `Request ${request.id} was fulfilled: copied ${response.sourceName}'s cookies for ${site} into the browser tab. Reload the page and check the account; the site may still refuse copied cookies.`;
        case "not-signed-in":
          return `Request ${request.id} ended: no connected Chrome is signed in to ${site}, so nothing was copied. The user did not decline.`;
        case "chrome-unreachable":
          return `Request ${request.id} ended: the person chose to sign in another way because Chrome was not connected, so nothing was copied. They did not decline signing in; try saved_login_request if appropriate, or show the tab and ask them to sign in there.`;
        case "session-closed":
          return `Request ${request.id} was allowed, but the browser tab had closed. Call chrome_cookies_request again with your current tabId.`;
        case "unconfirmed":
          return `Request ${request.id} ended without confirmation: the sign-in for ${site} may have been applied. Reload and check the page before calling chrome_cookies_request again.`;
      }
    }
    case "browser.password-sign-in": {
      if (request.payload.kind !== "browser.password-sign-in")
        throw new Error("Password sign-in Request payload is invalid");
      if (request.status === "declined")
        return `Request ${request.id} was declined by the user. Continue without signing in to ${request.payload.site} and do not ask for it again unless the user asks.`;
      const response = PasswordSignInRequestResponseSchema.parse(
        request.response.kind === "external" ? request.response.value : undefined,
      );
      const { site, computerName } = request.payload;
      if (request.payload.credential === "card") {
        const action =
          response.outcome === "authorized" && loginRef
            ? `Focus each required checkout field and call fillCard("${loginRef}", field). Never read back, print, log, copy or save card values. This approval covers filling only; the person's request must cover any purchase.`
            : "The card use ended. Call card_request again only if the task still requires it.";
        return `Request ${request.id} for card use on ${site} ended. ${action}`;
      }
      if (response.outcome === "authorized") {
        const action = loginRef
          ? `Saved login ${loginRef} for ${site} is ready as ${response.account}: in a browser, focus each field and call fillLogin("${loginRef}", field); in a genuine phone or Mac app, type {loginRef: "${loginRef}", field}. Fields are "username", "password" and "code". Submit and check the account. Never reveal or read back saved fields.`
          : `The saved login for ${site} ended. Call saved_login_request again if the task still needs it.`;
        return `Request ${request.id} was approved. ${action}`;
      }
      return `Request ${request.id} ended. ${passwordSignInContinuation({ site, computerName }, response)}`;
    }
    // Kinds an earlier Opensteer asked with; only their history remains.
    case "integration.access":
    case "device.access":
    case "computer.app.access":
      return `Request ${request.id} was ${request.status === "fulfilled" ? "allowed" : "declined"}. Check what you can use now before continuing.`;
    case "harness.approval":
    case "harness.input":
      throw new Error("A live harness Request cannot have a durable continuation");
  }
}
function isPermanentContinuationFailure(error: unknown): boolean {
  return error instanceof OpensteerError && !error.retryable && !isTaskInboxFull(error);
}
function continuationFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "Continuation delivery failed";
  return message.trim().slice(0, 500) || "Continuation delivery failed";
}

/** What the agent is told; it never learns a password, a username or a cookie. */
function passwordSignInContinuation(
  payload: { readonly computerName: string; readonly site: string },
  response: Exclude<PasswordSignInRequestResponse, { outcome: "authorized" }>,
): string {
  const { computerName, site } = payload;
  switch (response.outcome) {
    case "expired":
      return `Nobody answered on ${computerName} within an hour, so no saved login for ${site} was released. Call saved_login_request again if the task still needs it.`;
    case "unavailable":
      switch (response.reason) {
        case "no-saved-login":
          return `Opensteer Passwords on ${computerName} has no login for ${site}.`;
        case "passwords-off":
          return `Agent sign-ins are turned off in Opensteer Passwords on ${computerName}.`;
        case "not-set-up":
          return `Opensteer Passwords is not set up on ${computerName}.`;
        case "not-responding":
          return `Opensteer Passwords did not respond on ${computerName}. Call saved_login_request again later if the task still needs ${site}.`;
      }
    case "interrupted":
      return `The saved-login release for ${site} stopped on ${computerName} before anything was released. Call saved_login_request again if the task still needs it.`;
    case "session-closed":
      return `The browser tab closed before the saved login for ${site} was released.`;
  }
}

/** What became of a command the agent proposed, from the Request's own record of it. */
export function commandContinuation(request: Request): string {
  const command = request.command!;
  // What the proposer reads back: what it sent (the type, the Request) and a value-free status,
  // never the Home's sentence or anything the Home looked up (rule 5).
  if (command.fromCall) {
    const state = commandAgentStatus(request);
    if (state === "declined")
      return `The person declined access (Request ${request.id}). Continue without it.`;
    if (state === "done-by-person" || state === "approved-done")
      return `Access is allowed through access.set (Request ${request.id}). Check what already ran before continuing.`;
  }
  const asked = `your proposal ${command.type} (Request ${request.id})`;
  const Asked = `${asked[0]!.toUpperCase()}${asked.slice(1)}`;
  if (request.status === "withdrawn") return `${Asked} was withdrawn; nothing changed.`;
  switch (commandAgentStatus(request)) {
    case "closed":
      if (request.cancellationReason === "resource-deleted")
        return `${Asked} closed because its target changed or is no longer available. Read the current state before continuing.`;
      return request.cancellationReason === "authority-revoked"
        ? `${Asked} closed: you can no longer ask for it, so nothing changed.`
        : `${Asked} closed before it was answered; nothing changed.`;
    case "declined":
      return [
        `The person declined ${asked}.`,
        "Nothing changed. The same proposal is answered as declined for a day; do not repeat it unless something changed.",
      ].join("\n");
    case "person-says-done":
      return `The person says they did this themselves (${asked}). Nothing here shows that it happened, and your proposal did not run. Read the current state before relying on it.`;
    case "done-by-person":
      if (command.type === "plugins.account.link")
        return `The person linked the requested plugin account (${asked}). Check available tools with plugin_search.`;
      return `Opensteer verified the requested change (${asked}). Check current state before relying on it.`;
    case "approved-done": {
      const started = commandStartedWork(command.type);
      if (started)
        return `The person approved ${asked}. ${started} The result is not confirmed yet.`;
      return `The person approved ${asked}, and it was made.${!command.proposer.connectionId && command.outcome?.status === "done" && command.outcome.result !== undefined ? ` Result: ${JSON.stringify(command.outcome.result).slice(0, command.type === "plugins.install" ? 8_000 : 4_000)}` : ""}`;
    }
    case "approved-failed":
      return `The person approved ${asked}, but it did not happen (${command.outcome?.status === "failed" ? command.outcome.code : "failed"}): ${command.outcome?.status === "failed" ? command.outcome.message : ""}`;
    case "approved-unknown":
      if (command.outcome?.status === "unknown" && command.outcome.progress)
        return `The person approved ${asked}. ${command.outcome.progress.message}`;
      return `The person approved ${asked}, but the Home does not know whether it took effect. Check the current state with a safe read before doing anything else; never repeat it blindly.`;
    default:
      return `The person approved ${asked}; it is still being made.`;
  }
}

/** What the person said to a question the agent asked, beside each question as they saw it. */
export function personQuestionContinuation(request: Request): string {
  if (request.callId.startsWith("script:")) {
    if (request.status !== "fulfilled")
      return "The person declined the script. It did not run. Continue without it.";
    return `The person allowed the ${request.callId.split(":")[1]} change once. The approval applies only to the matching script and target with operationKey "${request.id}". If the approval was already used, check the current state before continuing.`;
  }
  const { presentation, response, settlement } = request;
  if (settlement?.subjectKind === "device-needs") {
    const device = settlement.deviceName ?? "The device";
    if (request.status === "declined") {
      return `The person declined access on ${device} (Request ${request.id}). Continue without it; do not ask again unless something changed.`;
    }
    return `${device} is ready (Request ${request.id}). Continue with what you were doing.`;
  }
  if (settlement?.subjectKind === "home-auth") {
    if (request.status === "declined") {
      return `The person dismissed the AI sign-in prompt (Request ${request.id}).`;
    }
    const switchedTo =
      response?.kind === "external" && typeof response.value?.switchedTo === "string"
        ? response.value.switchedTo
        : null;
    return switchedTo
      ? `Switched to ${switchedTo} (Request ${request.id}). Continue where you left off.`
      : `Your AI account is ready again (Request ${request.id}). Continue where you left off.`;
  }
  const title = JSON.stringify(presentation.title);
  if (request.status === "declined")
    return `The person dismissed your question ${title} without answering (Request ${request.id}). There is no answer to act on.`;
  if (presentation.kind !== "form" || response?.kind !== "form")
    throw new Error("A person question is answered with its form");
  const answers = presentation.fields.map((field) => {
    const answer = (response.answers[field.id] ?? []).map((value) => JSON.stringify(value));
    const files = response.attachments?.[field.id] ?? [];
    return [
      `- ${field.prompt}`,
      ...(answer.length > 0 || files.length === 0 ? [`  Answer: ${answer.join(", ")}`] : []),
      ...(files.length > 0 ? [`  Attached: ${formatAnswerAttachments(files)}`] : []),
    ].join("\n");
  });
  return [
    `The person answered your question ${title} (Request ${request.id}):`,
    ...answers,
    answerAttachments(request).length > 0
      ? "Their attached files come with this message. Continue with what they said and sent."
      : "Continue with what they said.",
  ].join("\n");
}

/**
 * What the agent showed the person with a question they answered, such as the draft they approved.
 * An answer that comes later can find a task that started fresh or was compacted since it asked,
 * where "Send it" alone no longer says what. A call that still waits has it and is not told again.
 */
function shownWithAnsweredQuestion(request: Request): string | null {
  if (
    request.kind !== "person.question" ||
    request.status !== "fulfilled" ||
    request.presentation.kind !== "form" ||
    !request.presentation.detail?.trim()
  )
    return null;
  return `What you showed the person with your question ${JSON.stringify(request.presentation.title)}, word for word:\n---\n${request.presentation.detail}\n---`;
}

/**
 * The files the person attached to their answer of an agent's question, in its
 * questions' order. They reach the agent only as input, never in a tool result.
 */
export function answerAttachments(request: Request): ArtifactContentPart[] {
  if (
    request.kind !== "person.question" ||
    request.status !== "fulfilled" ||
    request.presentation.kind !== "form" ||
    request.response?.kind !== "form"
  )
    return [];
  return requestFormAttachmentParts(request.presentation.fields, request.response.attachments);
}
