import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { dataAppName } from "../devices/access-requests.js";
import { localTargetBlocked } from "../devices/target-blocked.js";
import {
  commandAgentStatus,
  commandStartedWork,
  formatAnswerAttachments,
  isPhoneDisplayDefinitionId,
  requestFormAttachmentParts,
  type ArtifactContentPart,
} from "@opensteer/core";
import { createHash } from "node:crypto";
import {
  BrowserRequestOutcomeSchema,
  OpensteerError,
  type Request,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import {
  integrationAccountLabel,
  IntegrationConnectionIdSchema,
  type IntegrationReadiness,
} from "@opensteer/integration-core";
import type { CommandService } from "@opensteer/orchestration";
import {
  PasswordSignInRequestResponseSchema,
  type PasswordSignInRequestResponse,
} from "@opensteer/protocol";
import { BrowserSignInRequestResponseSchema } from "@opensteer/protocol/browser-sources";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import { z } from "zod";
import type { PasswordSignInContinuationState } from "../browser/password-sign-in-service.js";
import type { ComputerAppApprovalService } from "../devices/computer-app-approval-service.js";
import type { DeviceService } from "../devices/device-service.js";
const retryMs = 5_000;
const cancelledContinuationReason = "Continuation delivery was cancelled by Thread input admission";
const triggerOriginatedContinuationReason =
  "Trigger-originated Requests receive no continuation: there is no Run or turn to resume, and the next Trigger occurrence observes the resolved state";
const tasklessContinuationReason =
  "Requests in no task receive no continuation: a connected agent's own ask is answered to the call that waits on it";
type RequestContinuationStore = Pick<
  OpensteerStore["requests"],
  "listPendingContinuations" | "nextContinuationDeadline" | "recordContinuationAttempt" | "get"
>;
type ThreadInputDisposition = Awaited<
  ReturnType<CommandService["enqueueThreadInput"]>
>["disposition"];

/**
 * A continuation may only report what the inventory actually holds, so the
 * outbox reads the installed state rather than assuming the approval worked.
 */
export type IntegrationInventorySource = Pick<
  DeviceService,
  "listDiscoveryInventory" | "listCallableTools" | "computerAccess"
> &
  Pick<ComputerAppApprovalService, "computerUseMachines" | "computerUsePhones">;
type IntegrationInventoryEntry = Awaited<
  ReturnType<IntegrationInventorySource["listDiscoveryInventory"]>
>[number];

/** Drains the one durable continuation outbox shared by every Request kind. */
export class ContinuationService {
  readonly #commands: Pick<CommandService, "enqueueThreadInput">;
  readonly #integrations: IntegrationInventorySource;
  readonly #onError: (error: unknown) => void;
  readonly #requests: RequestContinuationStore;
  readonly #passwordSignIn: (operationId: string) => PasswordSignInContinuationState;
  #closed = false;
  readonly #drains: DeadlineDrain;
  constructor(options: {
    readonly commands: Pick<CommandService, "enqueueThreadInput">;
    readonly integrations: IntegrationInventorySource;
    readonly onError: (error: unknown) => void;
    readonly requests: RequestContinuationStore;
    readonly passwordSignIn?: (operationId: string) => PasswordSignInContinuationState;
  }) {
    this.#commands = options.commands;
    this.#integrations = options.integrations;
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
  async outcome(request: Request): Promise<{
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
    const text =
      request.status === "withdrawn" ||
      (request.status === "cancelled" &&
        request.cancellationReason !== "resource-deleted" &&
        request.cancellationReason !== "plugin-interrupted" &&
        request.cancellationReason !== "plugin-expired" &&
        request.cancellationReason !== "authority-revoked")
        ? `Request ${request.id} ended as ${request.status}.`
        : await continuationMessage(request, this.#integrations, loginRef);
    return {
      request,
      text,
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
          outcomes.push({ request, text: outcome.text, files: answerAttachments(outcome.request) });
        } catch (error) {
          this.#onError(error);
          outcomes.push({
            request,
            text: `Request ${request.id} settled as ${request.status}. opensteer_request_answer shows status, not the answer.`,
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
        // The person's files ride the continuation as a message's do, so the
        // engine reads them as it reads any file the person sends.
        content: [
          {
            text: outcomes.map((outcome) => outcome.text).join("\n\n"),
            type: "text",
          },
          ...outcomes.flatMap((outcome) => outcome.files),
        ],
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
  return [first, ...rest].filter((batch) => batch.length > 0);
}

const IntegrationAccessAccountSchema = z.strictObject({
  accountIdentifier: z.string().trim().min(1).nullable(),
  displayName: z.string().trim().min(1),
});

const CatalogProvenanceSchema = z.object({
  definitionId: z.string().min(1),
});
export async function continuationMessage(
  request: Request,
  integrations: IntegrationInventorySource,
  loginRef?: string,
): Promise<string> {
  if (request.payload.kind === "plugin.approval" || request.payload.kind === "plugin.input") {
    const execution = request.payload.executionId;
    if (request.status === "cancelled")
      return `Plugin execution ${execution} was ${request.cancellationReason === "plugin-expired" ? "expired" : "interrupted"}. Earlier calls may have taken effect. Check current state with a safe read; never rerun the program blindly.`;
    return `The person ${request.status === "fulfilled" ? "answered" : "declined"} plugin Request ${request.id}. Call plugin_resume({executionId:${JSON.stringify(execution)}}) to collect the execution's result. Do not repeat the call or program; earlier effects are not rolled back.`;
  }
  if (request.command) return commandContinuation(request);
  if (request.mode === "durable" && request.status === "cancelled") {
    return `Request ${request.id} was cancelled (${request.cancellationReason}). The requested resource or authority is no longer available. Continue without it; opensteer_request_answer shows status, not the answer.`;
  }
  if (
    request.mode !== "durable" ||
    (request.status !== "fulfilled" && request.status !== "declined")
  ) {
    throw new Error("The Request continuation outbox contains an ineligible Request");
  }
  let computerFacts: ReturnType<IntegrationInventorySource["computerAccess"]> | undefined;
  const computerAccess = () =>
    (computerFacts ??= integrations.computerAccess({
      ownerUserId: request.requestedBy,
      ...(request.originatingThreadId ? { threadId: request.originatingThreadId } : {}),
      ...(request.originatingRunId ? { runId: request.originatingRunId } : {}),
    }));
  switch (request.kind) {
    case "plugin.account":
      return request.status === "fulfilled"
        ? `Plugin account Request ${request.id} was fulfilled. Discover the plugin's current tools with plugin_search and continue.`
        : `The person declined plugin account Request ${request.id}. Continue without this account; do not request it again unless asked.`;
    case "plugin.approval":
    case "plugin.input":
      throw new Error("Plugin execution continuation needs its execution payload");
    case "device.access": {
      if (request.payload.kind !== "device.access")
        throw new Error("Device access Request payload is invalid");
      const { machineId, machineName, access } = request.payload;
      return request.status === "fulfilled"
        ? `Request ${request.id} was fulfilled. ${access} access is now on for ${machineName} (${machineId}). This continuation Run rebuilds computer routes. Per-app, profile or OS authorization may still be needed. Continue the task using this Run's inventory.`
        : `Request ${request.id} was declined (Not now). Continue without ${access} on ${machineName} (${machineId}); do not request it again in this task.`;
    }
    case "person.question":
      return personQuestionContinuation(request);
    case "machine.full-disk-access": {
      if (request.payload.kind !== "machine.full-disk-access")
        throw new Error("macOS Full Disk Access Request payload is invalid");
      const { machineName } = request.payload;
      return request.status === "fulfilled"
        ? `Request ${request.id} was fulfilled. macOS Full Disk Access is now on for ${machineName}. Commands already authorized through machine access can now open Messages, Mail, Safari data, Desktop, Documents, and Downloads there. Continue the task.`
        : `Request ${request.id} was declined by the user. Continue the task without macOS Full Disk Access on ${machineName} and do not request it again unless the user asks.`;
    }
    case "browser.access": {
      if (request.status === "declined")
        return `Request ${request.id} was declined by the user. Browser profiles your Opensteer could already use are unchanged: browser_profile_list shows them. Do not request this access again unless the user asks.`;
      const outcome = BrowserRequestOutcomeSchema.safeParse(
        request.response.kind === "external" ? request.response.value : undefined,
      );
      if (!outcome.success)
        return `Request ${request.id} was fulfilled. Browser profile access is now available; browser_profile_list shows the profiles your Opensteer can use. Continue the task.`;
      const { id: profileId, name } = outcome.data.profile;
      return `Request ${request.id} was fulfilled. The person chose browser profile ${JSON.stringify(name)} (${profileId}); use it for this task even if you suggested another. Open a tab with Browser Harness newTab(url, { profile: "${profileId}" }), then continue the task.`;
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
    case "integration.access": {
      if (request.status === "declined") {
        return `Request ${request.id} was declined by the user. Continue the task without this integration access and do not request it again unless the user asks.`;
      }
      if (request.payload.kind !== "integration.access")
        throw new Error("Integration access Request payload is invalid");
      const { access, installationId, requestedServerId } = request.payload;
      const target = z
        .object({
          connectionId: IntegrationConnectionIdSchema.nullable(),
        })
        .safeParse(request.response.kind === "external" ? request.response.value : undefined);
      const entry = installationId
        ? (
            await inventoryFor(
              request,
              integrations,
              target.success
                ? {
                    access,
                    connectionId: target.data.connectionId,
                  }
                : undefined,
            )
          ).find(({ installation }) => installation.id === installationId)
        : undefined;
      const account = IntegrationAccessAccountSchema.safeParse(
        request.response.kind === "external" ? request.response.value?.account : undefined,
      );
      const grantedAccount = account.success
        ? ` Granted account: ${integrationAccountLabel(account.data)}.`
        : "";
      const subject = target.success
        ? target.data.connectionId === null
          ? "connectionless operations"
          : `connection ${target.data.connectionId}`
        : "an unrecorded connection";
      const integration =
        entry?.installation.title ?? installationId ?? "The requested integration";
      const receipt = `Request ${request.id} was fulfilled. ${integration} ${access} access was granted for ${subject}.${grantedAccount}`;
      if (!entry) {
        return `${receipt} The integration is no longer in the inventory this Run can see.`;
      }
      if (
        entry.installation.sourceKind === "built-in" &&
        CatalogProvenanceSchema.safeParse(entry.installation.provenance).data?.definitionId ===
          "macos-app"
      ) {
        const connectionId =
          request.response.kind === "external" ? request.response.value?.connectionId : undefined;
        const machines = (await computerAccess()).machines;
        for (const machine of machines) {
          const app = machine.apps.find(({ connectionId: id }) => id === connectionId);
          if (app)
            return computerAppContinuation(
              request,
              await computerAccess(),
              machine.name,
              app.name,
              app,
            );
        }
      }
      if (
        entry.installation.sourceKind === "built-in" &&
        isPhoneDisplayDefinitionId(
          CatalogProvenanceSchema.safeParse(entry.installation.provenance).data?.definitionId,
        )
      ) {
        const connectionId =
          request.response.kind === "external" ? request.response.value?.connectionId : undefined;
        const phone = (await computerAccess()).phones.find(
          ({ connection }) => connection !== null && connection.connectionId === connectionId,
        );
        if (phone) return phoneContinuation(request, await computerAccess(), phone);
      }
      if (!target.success) {
        return `${receipt} The fulfilled connection was not recorded; its current state is unverified.`;
      }
      const state = integrationState(entry, {
        connectionId: target.data.connectionId,
        serverId: requestedServerId,
      });
      switch (state.disposition) {
        case "ready":
          return `${receipt} Its ${access} access is active.`;
        case "needs-grant":
        case "needs-account":
        case "blocked":
          return `${receipt} ${state.detail} ${state.remedy}`;
      }
    }
    case "computer.app.access": {
      if (request.payload.kind !== "computer.app.access")
        throw new Error("Computer app access Request payload is invalid");
      const payload = request.payload;
      if (payload.app === null) {
        // A phone is asked for whole, so its continuation names the phone.
        const phone = (await computerAccess()).phones.find(
          ({ deviceId }) => deviceId === payload.deviceId,
        );
        if (request.status === "declined")
          return `Request ${request.id} was declined by the user. Continue the task without ${phone?.name ?? "that phone"} and do not request it again unless the user asks.`;
        return phone
          ? phoneContinuation(request, await computerAccess(), phone)
          : `Request ${request.id} was fulfilled, but that phone is no longer available to this task. Continue without it.`;
      }
      const asked = payload.app;
      const { displayName } = asked;
      const machines = (await computerAccess()).machines;
      const machine = machines.find(({ deviceId }) => deviceId === payload.deviceId);
      const mac = machine?.name ?? "that Mac";
      if (request.status === "declined")
        return `Request ${request.id} was declined by the user. Continue the task without ${displayName} on ${mac} and do not request it again unless the user asks.`;
      const app = machine?.apps.find(
        ({ bundleId }) => bundleId.toLowerCase() === asked.bundleId.toLowerCase(),
      );
      return computerAppContinuation(request, await computerAccess(), mac, displayName, app);
    }
    case "harness.approval":
    case "harness.input":
      throw new Error("A live harness Request cannot have a durable continuation");
  }
}
async function computerAppContinuation(
  request: Request,
  access: Awaited<ReturnType<IntegrationInventorySource["computerAccess"]>>,
  mac: string,
  displayName: string,
  app:
    | Awaited<ReturnType<IntegrationInventorySource["computerUseMachines"]>>[number]["apps"][number]
    | undefined,
): Promise<string> {
  const machine = access.machines.find(
    (machine) =>
      machine.name === mac &&
      machine.apps.some((entry) => entry.connectionId === app?.connectionId),
  );
  if (!machine || !app)
    return `Request ${request.id} was fulfilled, but ${displayName} on ${mac} is unavailable. Use computer_apps to find current targets.`;
  const result = access.app(machine, { displayName: app.name, bundleId: app.bundleId });
  return `Request ${request.id} was fulfilled. ${
    result.blocked
      ? `${result.blocked.message} ${result.blocked.next}`
      : `${displayName} on ${mac} is ready. Use app(${JSON.stringify(displayName)}, {computer:${JSON.stringify(mac)}}) in computer_use.`
  }`;
}
async function phoneContinuation(
  request: Request,
  access: Awaited<ReturnType<IntegrationInventorySource["computerAccess"]>>,
  phone: Awaited<ReturnType<IntegrationInventorySource["computerUsePhones"]>>[number],
): Promise<string> {
  const current = access.phones.find((entry) => entry.deviceId === phone.deviceId);
  const result = current ? access.phone(current) : null;
  return `Request ${request.id} was fulfilled. ${
    !result
      ? `${phone.name} is unavailable. Use computer_apps to find current targets.`
      : result.blocked
        ? `${result.blocked.message} ${result.blocked.next}`
        : `${phone.name} is ready. Use phone(${JSON.stringify(phone.deviceId)}) in computer_use.`
  }`;
}

function inventoryFor(
  request: Request,
  integrations: IntegrationInventorySource,
  target?: Parameters<IntegrationInventorySource["listDiscoveryInventory"]>[0]["target"],
): Promise<readonly IntegrationInventoryEntry[]> {
  return integrations.listDiscoveryInventory({
    ...(target
      ? {
          target,
        }
      : {}),
    ownerUserId: request.requestedBy,
    ...(request.originatingThreadId ? { threadId: request.originatingThreadId } : {}),
  });
}
type IntegrationState = {
  readonly detail: string | null;
  readonly disposition: "needs-account" | "needs-grant" | "ready" | "blocked";
  readonly remedy: string;
};

/**
 * Access continuations scope inventory to the fulfilled connection and access,
 * and consider only its requested server or matching connection requirements.
 * Installation continuations use the best state any server reaches: one usable server is
 * enough for the agent to proceed, and otherwise the nearest obstacle is the
 * one worth reporting — a missing personal grant is nearer than a missing
 * account, because the account already exists.
 */
function integrationState(
  entry: IntegrationInventoryEntry,
  target?: {
    readonly connectionId: string | null;
    readonly serverId: string | null;
  },
): IntegrationState {
  const states = entry.readiness.servers
    .filter((readiness) => {
      if (!target) return true;
      if (target.serverId && readiness.serverId !== target.serverId) return false;
      const server = entry.servers.find(({ id }) => id === readiness.serverId);
      return (
        !server || (server.connectionRequirement.kind === "none") === (target.connectionId === null)
      );
    })
    .map((readiness) => {
      const transport = entry.servers.find((server) => server.id === readiness.serverId)?.transport;
      const definition =
        transport?.type === "computer"
          ? deviceDefinitions.find((definition) => definition.id === transport.definitionId)
          : undefined;
      return readinessState(
        readiness,
        entry.installation.name,
        definition
          ? { dataApp: dataAppName(definition) }
          : {
              server:
                typeof entry.installation.manifest.name === "string"
                  ? entry.installation.manifest.name
                  : entry.installation.name,
            },
      );
    });
  return (
    states.find(({ disposition }) => disposition === "ready") ??
    states.find(({ disposition }) => disposition === "needs-grant") ??
    states.find(({ disposition }) => disposition === "needs-account") ??
    states[0] ?? {
      detail: `${entry.installation.name} ${target ? "has no matching server for the fulfilled target" : "exposes no servers"}.`,
      disposition: "blocked",
      remedy:
        "An administrator must repair the installation. Continue without it and tell the user.",
    }
  );
}
function readinessState(
  readiness: IntegrationReadiness,
  integration: string,
  target: Parameters<typeof localTargetBlocked>[2],
): IntegrationState {
  const blocked = localTargetBlocked(readiness, integration, target);
  return blocked
    ? {
        disposition:
          blocked.code === "access_required"
            ? "needs-grant"
            : blocked.code === "sign_in_required" || blocked.code === "reauthorization_required"
              ? "needs-account"
              : "blocked",
        detail: blocked.message,
        remedy: blocked.next,
      }
    : { disposition: "ready", detail: null, remedy: "" };
}
function isPermanentContinuationFailure(error: unknown): boolean {
  return error instanceof OpensteerError && !error.retryable;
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
  if (command.alsoCovers) {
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
        return `The person linked the requested plugin account (${asked}). Use plugin_search to check which tools are available to you.`;
      return `Opensteer verified the requested change (${asked}). Check current state before relying on it.`;
    case "approved-done": {
      const started = commandStartedWork(command.type);
      if (started)
        return `The person approved ${asked}. ${started} Check opensteer_state engines for the current result.`;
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
    return `The person allowed the ${request.callId.split(":")[1]} change once. To finish it, repeat the exact script and target with operationKey "${request.id}". If the approval was already used, check the current state before continuing.`;
  }
  const { presentation, response, settlement } = request;
  if (settlement?.subjectKind === "device-needs") {
    const device = settlement.deviceName ?? "The device";
    if (request.status === "declined") {
      return `The person declined access on ${device} (Request ${request.id}). Continue without it; do not ask again unless something changed.`;
    }
    const includesFiles = settlement.needs?.some(
      (need) => need.kind === "switch" && need.capability === "files",
    );
    return includesFiles
      ? `${device} is ready (Request ${request.id}). This continuation Run rebuilds computer routes. Continue the task.`
      : `${device} is ready (Request ${request.id}). Continue with what you were doing.`;
  }
  if (settlement?.subjectKind === "home-auth") {
    if (request.status === "declined") {
      return `The person dismissed the AI sign-in prompt (Request ${request.id}).`;
    }
    const switchedTo =
      response?.kind === "external" && typeof response.value?.switchedTo === "string"
        ? response.value.switchedTo
        : null;
    if (switchedTo)
      return `Switched to ${switchedTo} (Request ${request.id}). Continue where you left off.`;
    return response?.kind === "external" && response.value?.cause === "usage-reset"
      ? `Your AI account's usage limit has reset (Request ${request.id}). Continue where you left off.`
      : `Your AI account is ready again (Request ${request.id}). Continue where you left off.`;
  }
  const title = JSON.stringify(presentation.title);
  if (request.status === "declined")
    return `The person dismissed your question ${title} without answering (Request ${request.id}). Take that as no; do not ask it again unless something changed.`;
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
