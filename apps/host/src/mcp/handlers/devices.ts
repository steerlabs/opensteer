import { computerAppIdentityKey, macAppIdentityOf } from "@opensteer/integration-core/computer-app";
import { taskScriptReview, type ScriptReviewPorts } from "../../agent-work/task-script-review.js";
import { createHash } from "node:crypto";
import { immediateRequestResult, requestResult as domainRequestResult } from "../request-result.js";
import { connectionComputerKinds } from "@opensteer/agent-tools";
import type { AccessAskOf } from "@opensteer/agent-tools/tools";
import type { IntegrationRequester } from "@opensteer/database";
import { isPhoneDisplayDefinitionId, type PhoneDisplayDefinitionId } from "@opensteer/core";
import {
  OpensteerError,
  refused,
  requestHoldLimitMs,
  requestOperationCallsMaxLength,
  shortRequestHoldMs,
  ToolBlockedError,
  type Request,
  type DeviceId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import {
  inferDeviceNeedsFromError,
  type DeviceAskReconciler,
} from "../../devices/device-ask-reconciler.js";
import { replFailureContextOf } from "../../computer-use/computer-repl/computer-repl-service.js";
import type { RequestHold } from "../request-hold.js";
import type { RunCaller } from "../agent-caller.js";
import {
  type AgentWorkService,
  type DirectOperationResult,
  type DirectOperationContext,
} from "../../agent-work/agent-work-service.js";
import { callerLineage, type ConnectionCaller } from "../agent-caller.js";
import { directResult, endedScriptOutput, requireDirectWork, scriptFailure } from "./direct.js";
import type { RunToolScope } from "../../agents/run-tool-tokens.js";
import type { ComputerInventoryAuthority } from "../../computer-use/computer-use-service.js";
import type { DeviceService } from "../../devices/device-service.js";
import type {
  AccessAsker,
  AccessRequestOrigin,
  AccessRequestOutcome,
  AccessRequests,
} from "../../devices/access-requests.js";
import {
  computerAppRequestShape,
  noComputerUseMac,
  noPhone,
  phoneRequestShape,
  unknownComputerUseMac,
  unknownPhone,
} from "../../devices/computer-use-discovery.js";
import type { ToolCall } from "./types.js";
import { lentNow, lentRequester } from "../lent-now.js";
import { operationId, requireRun } from "../operations.js";

type DeviceToolDevices = Pick<
  DeviceService,
  | "computerAccess"
  | "computerAppApprovals"
  | "computerToolEnabled"
  | "computerUseVersion"
  | "listCallableTools"
  | "runComputerCode"
  | "runProgramComputerCode"
  | "runAgentComputerCode"
  | "agentComputerTarget"
  | "runAgentInventory"
  | "runInventoryAuthority"
  | "store"
>;

/**
 * The device tools: `computer_use`, the listing of Macs, phones and their apps it works from, and
 * the one way a task asks for an app, a phone, a device data app or a local server.
 */
export class DeviceToolHandlers {
  readonly #devices: DeviceToolDevices;
  readonly #scripts: ScriptReviewPorts | undefined;
  readonly #access: Pick<AccessRequests, "requestDataApp">;
  readonly #agentWork: AgentWorkService | undefined;
  readonly #store:
    (Pick<OpensteerStore, "requests"> & Partial<Pick<OpensteerStore, "database">>) | undefined;
  readonly #deviceAsks: Pick<DeviceAskReconciler, "pushDeviceAsk"> | undefined;
  readonly #requestHold: Pick<RequestHold, "admit" | "wait"> | undefined;
  readonly #longRequestHold: ((caller: RunCaller) => Promise<boolean>) | undefined;
  constructor(options: {
    readonly devices: DeviceToolDevices;
    readonly scripts?: ScriptReviewPorts;
    readonly access: Pick<AccessRequests, "requestDataApp">;
    /** The direct-work pipeline a connected agent's own `computer_use` runs through. */
    readonly agentWork?: AgentWorkService;
    readonly store?: Pick<OpensteerStore, "requests"> & Partial<Pick<OpensteerStore, "database">>;
    readonly deviceAsks?: Pick<DeviceAskReconciler, "pushDeviceAsk">;
    readonly requestHold?: Pick<RequestHold, "admit" | "wait">;
    readonly longRequestHold?: (caller: RunCaller) => Promise<boolean>;
  }) {
    this.#devices = options.devices;
    this.#scripts = options.scripts;
    this.#access = options.access;
    this.#agentWork = options.agentWork;
    this.#store = options.store;
    this.#deviceAsks = options.deviceAsks;
    this.#requestHold = options.requestHold;
    this.#longRequestHold = options.longRequestHold;
  }

  async computer_use(call: ToolCall<"computer_use">) {
    if (call.caller.kind === "connection") return this.#agentComputerUse(call.caller, call);
    if (
      !this.#scripts &&
      (call.caller.accessMode === "approval-required" ||
        call.caller.accessMode === "auto-accept-edits")
    )
      throw refused("forbidden", "The person cannot review a script here. Nothing ran.");
    const script =
      this.#scripts &&
      taskScriptReview(this.#scripts, "computer_use", call, redactPhonePasscodes(call.input.code));
    if (call.caller.kind === "program") {
      const replKey =
        `run_${createHash("sha256").update(call.caller.key).digest("hex").slice(0, 24)}` as RunId;
      const result = await this.#devices.runProgramComputerCode(
        {
          ownerUserId: call.caller.userId,
          threadId: call.caller.anchor.id,
          bindingId: call.caller.key,
          replKey,
          script,
          ...(call.checkLive ? { recheck: call.checkLive } : {}),
          ...(callerLineage(call.caller) ? { connectionWork: true as const } : {}),
        },
        call.input.code,
        call.signal ?? AbortSignal.timeout(100_000),
      );
      return (
        (await script?.result()) ??
        (await this.#maybeAskOnComputerUseFailure(call, result)) ??
        result
      );
    }
    const run = requireRun(call.caller).claims;
    if (!(await this.#devices.computerToolEnabled(run)))
      throw refused(
        "conflict",
        "computer_use is not available on this computer yet. Update Opensteer on it to use it.",
      );
    const execute = () =>
      this.#devices.runComputerCode(
        {
          run,
          agentBindingId: `run:${run.runId}`,
          script,
          ...(call.caller.kind === "run" && call.caller.agentConnection
            ? { connectionWork: true as const }
            : {}),
        },
        call.input.code,
        call.signal ?? AbortSignal.timeout(100_000),
      );
    const result = await execute();
    return (
      (await script?.result()) ??
      (await this.#maybeAskOnComputerUseFailure(call, result, execute)) ??
      result
    );
  }

  /**
   * "The Call Asks": when a Run or automation hits a fixable live device requirement
   * (`device-asleep`, `device-access-off`, `permission_required` / `permission-required`,
   * `update_required` / `incompatible-version`), open one unified device-needs Request,
   * push it to the target device (unless in a connection lineage — Rule 3), and (for Runs)
   * hold in-place. Only auto-retries when the failed script had zero side effects (`performed`
   * empty and no earlier mutating step ran). Automations return pending at once.
   */
  async #maybeAskOnComputerUseFailure(
    call: ToolCall<"computer_use">,
    result: Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>>,
    retry?: () => Promise<Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>>>,
  ): Promise<Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>> | null> {
    if (!result.isError || !this.#store || call.caller.kind === "connection") return null;
    const error = result.structuredContent?.error;
    if (!error || typeof error.code !== "string") return null;
    const context = replFailureContextOf(error);
    let deviceName = context?.deviceName;
    let platform = context?.platform;
    if ((!deviceName || !platform) && typeof error.machineId === "string" && this.#store.database) {
      const row = await this.#store.database
        .selectFrom("devices")
        .select(["name", "platform"])
        .where("id", "=", error.machineId as DeviceId)
        .where("removedAt", "is", null)
        .executeTakeFirst()
        .catch(() => undefined);
      if (row) {
        deviceName ??= row.name;
        if (
          !platform &&
          (row.platform === "macos" ||
            row.platform === "android" ||
            row.platform === "ios" ||
            row.platform === "linux" ||
            row.platform === "windows")
        ) {
          platform = row.platform;
        }
      }
    }
    const inferred = inferDeviceNeedsFromError({
      code: error.code,
      message: typeof error.message === "string" ? error.message : "",
      machineId: typeof error.machineId === "string" ? error.machineId : undefined,
      deviceName,
      platform,
      capability: typeof error.capability === "string" ? error.capability : undefined,
      permission: context?.permission,
      remedyCode: context?.remedyCode,
      permissionState: context?.permissionState,
      minVersion: context?.minVersion,
    });
    if (!inferred) return null;
    const origin =
      call.caller.kind === "run"
        ? ({ originatingRunId: call.caller.claims.runId } as const)
        : call.caller.program.kind === "trigger"
          ? ({ originatingOccurrenceId: call.caller.program.occurrenceId } as const)
          : ({ originatingWatchActivationId: call.caller.program.activationId } as const);
    const threadId =
      call.caller.kind === "run" ? call.caller.claims.threadId : call.caller.anchor.id;
    const callId = operationId(call.caller, call.operationKey, `computer_use:${error.code}`);
    const detail = call.input.reason?.trim() || error.message;
    const created = await this.#store.requests.createDeviceNeedsRequest({
      callId,
      deviceId: inferred.deviceId,
      deviceName: inferred.deviceName,
      needs: inferred.needs,
      title: inferred.title,
      ...(detail ? { detail } : {}),
      ...(inferred.externalAction ? { externalAction: inferred.externalAction } : {}),
      ...origin,
      originatingThreadId: threadId,
      requestedBy: call.caller.userId,
    });
    if (!callerLineage(call.caller)) {
      await this.#deviceAsks?.pushDeviceAsk(inferred.deviceId, created.request);
    }
    if (call.caller.kind !== "run" || !this.#requestHold) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Waiting on ${inferred.deviceName} (Request ${created.request.id}). ${inferred.title}.`,
          },
        ],
      };
    }
    const steersAtAdmission = await this.#requestHold.admit(call.caller);
    const limitMs = (await this.#longRequestHold?.(call.caller))
      ? requestHoldLimitMs
      : shortRequestHoldMs;
    const held = await this.#requestHold.wait({
      caller: call.caller,
      result: { requestId: created.request.id, status: created.request.status },
      tool: "computer_use",
      admittedAt: Date.now(),
      steersAtAdmission,
      limitMs,
      signal: call.signal ?? new AbortController().signal,
    });
    if (!held) return null;
    if (held.record.status === "pending") {
      const nextText = typeof held.record.next === "string" ? held.record.next : inferred.title;
      return {
        content: [
          {
            type: "text" as const,
            text:
              held.text ??
              `Waiting on ${inferred.deviceName} (Request ${created.request.id}). ${nextText}`,
          },
        ],
      };
    }
    const hadPriorEffect =
      context === undefined ||
      context.hadEffect ||
      (Array.isArray(error.performed) && error.performed.length > 0);
    if (held.record.status === "fulfilled") {
      if (retry && !hadPriorEffect) {
        return retry();
      }
      const priorSummary =
        Array.isArray(error.performed) && error.performed.length > 0
          ? ` Earlier actions already ran (${error.performed.join("; ")}).`
          : context?.hadEffect === true
            ? " Earlier actions in this script already ran."
            : " Opensteer could not prove this script had no earlier side effects.";
      return {
        content: [
          ...result.content,
          {
            type: "text" as const,
            text: `${inferred.deviceName} is ready again (Request ${created.request.id}).${priorSummary} Opensteer did not re-run the script automatically; observe current state before deciding what to do next.`,
          },
        ],
      };
    }
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text:
            held.text ??
            `Request ${created.request.id} ended as ${String(held.record.status ?? "closed")}.`,
        },
      ],
    };
  }

  /**
   * A connected agent drives the one app or phone screen it names, reviewed as one operation on
   * that target: the script is shown in full, and every callback stays on that target.
   */
  async #agentComputerUse(caller: ConnectionCaller, call: ToolCall<"computer_use">) {
    const { code, computerId, app, reason, readOnly = false } = call.input;
    // A named app the grant does not hold reads as any other thing outside it (rule 5), below.
    const { phones } = connectionComputerKinds(caller.grant);
    if (!computerId)
      throw refused(
        "bad_request",
        "Name the app or phone screen shared with you: computerId, and app for a Mac app, from discover.",
      );
    if (!phones && !app)
      throw refused(
        "bad_request",
        "Name the Mac app shared with you in app (name or bundleId from discover).",
      );
    if (code.length > requestOperationCallsMaxLength)
      throw refused(
        "bad_request",
        `Use at most ${requestOperationCallsMaxLength.toLocaleString("en-US")} characters per connected computer operation.`,
      );
    const named = await this.#devices.agentComputerTarget(
      { ownerUserId: caller.userId, connectionId: caller.connectionId },
      computerId,
      app,
    );
    // The device's own refusal first, as a read hears it: no operation, so no Request to answer.
    if (named.blocked) throw new ToolBlockedError(named.blocked);
    if (!readOnly && named.access === "read")
      throw refused("forbidden", "This target allows observation only. Use readOnly: true.");
    return agentScriptOutput(
      await requireDirectWork(this.#agentWork).run({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        reason,
        operationKey: call.operationKey,
        ...(call.hold === false ? { hold: call.hold } : {}),
        tool: "computer_use",
        input: call.input,
        target: named.target,
        targetGeneration: named.generation,
        effect: readOnly ? "read" : "write",
        calls: redactPhonePasscodes(code),
        execute: async (context) => {
          await context.recheck();
          const result = await this.#devices.runAgentComputerCode(
            {
              ownerUserId: context.ownerUserId,
              connectionId: context.connectionId,
              bindingId: context.bindingId,
              target: named.connectionId,
              deviceId: named.deviceId,
              ...(named.driver ? { driver: named.driver } : {}),
              generation: named.generation,
              readOnly,
              recheck: context.recheck,
              ...(context.computerSubmitted ? { submitted: context.computerSubmitted } : {}),
              ...(app && context.computerStopped ? { stopped: context.computerStopped } : {}),
            },
            code,
            context.signal,
          );
          if (context.signal.aborted && context.signal.reason instanceof OpensteerError)
            context.signal.throwIfAborted();
          return result;
        },
        scriptFailure,
        summarize: (result) => ({
          failed: result.isError === true,
          content: result.content.length,
        }),
      }),
    );
  }

  async computer_apps(call: ToolCall<"computer_apps">) {
    const caller = call.caller;
    if (caller.kind === "connection")
      await this.#devices.store.connectionDiscoveryScope(caller.userId, caller.connectionId);
    // What the one rule lends the caller's connection lineage now, read once for the call.
    const lent = await lentNow(caller, (owner, grant) =>
      this.#devices.store.grantedDeviceApprovals(owner, grant),
    );
    const requester: IntegrationRequester & { readonly direct?: true } =
      caller.kind === "connection"
        ? // A connected agent drives what it holds itself, through computer_use.
          {
            ownerUserId: caller.userId,
            connectionId: caller.connectionId,
            direct: true,
            ...lentRequester(lent),
          }
        : { ownerUserId: caller.userId, agentBindingId: caller.key, ...lentRequester(lent) };
    const run = caller.kind === "run" ? caller.claims : null;
    const { computerId, query, limit } = call.input;
    const offset = call.input.cursor ?? 0;
    return computerId
      ? this.#installedApps(requester, run, computerId, query, limit, offset, call)
      : this.#overview(requester, run);
  }

  /** One Mac app, a whole phone or one device data app, asked through `access_request`. */
  async requestAppAccess(
    call: ToolCall<"access_request">,
    ask: AccessAskOf<"app" | "phone" | "data-app">,
  ) {
    const caller = call.caller;
    const { reason } = call.input;
    const callId = operationId(caller, call.operationKey, "access_request");
    if (caller.kind === "connection")
      throw refused(
        "forbidden",
        "Only a running task or automation script can ask for local access.",
      );
    const threadId = caller.kind === "run" ? caller.claims.threadId : caller.anchor.id;
    const origin: AccessRequestOrigin =
      caller.kind === "run"
        ? { originatingRunId: caller.claims.runId, originatingThreadId: threadId }
        : caller.program.kind === "trigger"
          ? { originatingOccurrenceId: caller.program.occurrenceId, originatingThreadId: threadId }
          : {
              originatingWatchActivationId: caller.program.activationId,
              originatingThreadId: threadId,
            };
    const requestedBy = caller.userId;
    const runnerId =
      caller.kind === "run"
        ? caller.claims.runnerId
        : caller.program.kind === "trigger"
          ? caller.program.runnerId
          : undefined;
    if (ask.kind !== "data-app") {
      return (
        (await this.#replay(origin, callId)) ??
        (ask.kind === "phone"
          ? this.#requestPhone({ origin, requestedBy, threadId }, { ...ask, reason }, callId)
          : this.#requestComputerApp(
              { origin, requestedBy, threadId, ...(runnerId ? { runnerId } : {}) },
              { ...ask, reason },
              callId,
            ))
      );
    }
    const replay = await this.#replay(origin, callId);
    if (replay) return replay;
    const asker: AccessAsker = {
      origin,
      callId,
      reason,
      requestedBy,
    };
    const outcome = await this.#access.requestDataApp(asker, {
      dataApp: ask.dataApp,
      computerId: ask.computerId,
      access: ask.access,
    });
    return accessResult(outcome, caller.kind === "run");
  }

  /**
   * Asks for one app on one Mac. Which Mac is decided here rather than by the model: the id it
   * named, otherwise the Mac this task is already running on, and otherwise nothing — a
   * Deployment with several Macs is a choice a person makes, so the refusal names the eligible
   * ones instead of picking.
   */
  async #requestComputerApp(
    scope: {
      readonly origin: AccessRequestOrigin;
      readonly requestedBy: UserId;
      readonly threadId: ThreadId;
      readonly runnerId?: RunnerId;
    },
    input: Omit<AccessAskOf<"app">, "kind"> & { readonly reason: string },
    callId: string,
  ) {
    const { machines: macs, phones } =
      await this.#devices.computerAppApprovals.computerUseInventory(scope.requestedBy);
    const executingDeviceId = scope.runnerId
      ? await this.#devices.store.requireSelfDeviceId(scope.runnerId)
      : undefined;
    const named = input.computerId
      ? macs.find(({ deviceId }) => deviceId === input.computerId)
      : ((executingDeviceId
          ? macs.find(({ deviceId }) => deviceId === executingDeviceId)
          : undefined) ?? (macs.length === 1 ? macs[0] : undefined));
    if (!named) {
      const phone = input.computerId
        ? phones.find(({ deviceId }) => deviceId === input.computerId)
        : undefined;
      if (phone)
        throw refused(
          "bad_request",
          `${phone.name} is a phone, which is asked for whole: call ${phoneRequestShape}.`,
        );
      if (macs.length === 0) throw refused("conflict", noComputerUseMac);
      throw refused(
        "bad_request",
        input.computerId
          ? `That computer is not one of yours set up for computer use. These are: ${macs.map(({ name }) => name).join(", ")}.`
          : `This task is not running on a Mac set up for computer use, so name one with computerId. These are set up: ${macs
              .map(({ name, deviceId }) => `${name} (${deviceId})`)
              .join(", ")}.`,
      );
    }
    const created = await this.#devices.computerAppApprovals.requestComputerAppAccess({
      access: input.access,
      app: input.app,
      reason: input.reason,
      callId,
      ...("originatingRunId" in scope.origin && scope.origin.originatingRunId
        ? { originatingRunId: scope.origin.originatingRunId }
        : "originatingOccurrenceId" in scope.origin && scope.origin.originatingOccurrenceId
          ? { originatingOccurrenceId: scope.origin.originatingOccurrenceId }
          : scope.origin.originatingWatchActivationId
            ? { originatingWatchActivationId: scope.origin.originatingWatchActivationId }
            : {}),
      ownerUserId: scope.requestedBy,
      deviceId: named.deviceId,
      threadId: scope.threadId,
    });
    return computerAccessResult(created, "originatingRunId" in scope.origin);
  }

  /**
   * Asks for a whole phone, which only ever means one of this person's phones on this
   * Deployment, named by its id: nothing here picks a phone, and a phone of somebody else's is
   * the same unknown id as a typo.
   */
  async #requestPhone(
    scope: {
      readonly origin: AccessRequestOrigin;
      readonly requestedBy: UserId;
      readonly threadId: ThreadId;
    },
    input: Omit<AccessAskOf<"phone">, "kind"> & { readonly reason: string },
    callId: string,
  ) {
    const { machines, phones } = await this.#devices.computerAppApprovals.computerUseInventory(
      scope.requestedBy,
    );
    const phone = phones.find(({ deviceId }) => deviceId === input.computerId);
    if (!phone) {
      const mac = machines.find(({ deviceId }) => deviceId === input.computerId);
      throw refused(
        "bad_request",
        mac
          ? `${mac.name} is a Mac, whose apps are asked for one at a time: call ${computerAppRequestShape}.`
          : phones.length === 0
            ? noPhone
            : unknownPhone(input.computerId),
      );
    }
    const created = await this.#devices.computerAppApprovals.requestComputerAppAccess({
      access: input.access,
      app: null,
      reason: input.reason,
      callId,
      ...("originatingRunId" in scope.origin && scope.origin.originatingRunId
        ? { originatingRunId: scope.origin.originatingRunId }
        : "originatingOccurrenceId" in scope.origin && scope.origin.originatingOccurrenceId
          ? { originatingOccurrenceId: scope.origin.originatingOccurrenceId }
          : scope.origin.originatingWatchActivationId
            ? { originatingWatchActivationId: scope.origin.originatingWatchActivationId }
            : {}),
      ownerUserId: scope.requestedBy,
      deviceId: phone.deviceId,
      threadId: scope.threadId,
    });
    return computerAccessResult(created, "originatingRunId" in scope.origin);
  }

  /** A retried ask answers with the Request it already opened. */
  async #replay(origin: AccessRequestOrigin, callId: string) {
    const replay = await this.#devices.store.requests.findByCallIdentity({
      ...origin,
      callId,
    });
    if (!replay) return null;
    if (replay.kind !== "integration.access" && replay.kind !== "computer.app.access")
      throw new Error("MCP call identity belongs to another Request kind");
    return requestResult(replay, true, origin.originatingRunId !== undefined);
  }

  /**
   * Approvals already waiting for this person: app setup requests on a Mac, phone access
   * Requests, and grant requests by requested connection. The listing reads them so it never
   * tells the model to ask a second time.
   */

  async #installedApps(
    requester: IntegrationRequester,
    run: RunToolScope | null,
    deviceId: DeviceId,
    query: string,
    limit: number,
    offset: number,
    call: ToolCall<"computer_apps">,
  ) {
    const approvals = this.#devices.computerAppApprovals;
    const access = await this.#devices.computerAccess(requester, run ?? undefined);
    const nextCursor = (total: number, count: number) =>
      offset + count < total ? String(offset + limit) : null;
    const phone = access.phones.find((candidate) => candidate.deviceId === deviceId);
    if (phone && isPhoneDisplayDefinitionId(phone.definitionId)) {
      const definitionId = phone.definitionId;
      return this.#liveInventory(call, deviceId, phone.name, definitionId, async (authority) => {
        const installed = await approvals.installedComputerApps(
          {
            actorUserId: requester.ownerUserId,
            deviceId,
            query,
            limit,
            offset,
            definitionId,
          },
          access.phones,
          authority,
        );
        return {
          apps: installed.apps,
          total: installed.total,
          nextCursor: nextCursor(installed.total, installed.apps.length),
        };
      });
    }
    const machine = access.machines.find((candidate) => candidate.deviceId === deviceId);
    if (!machine)
      throw refused(
        "not_found",
        access.grantScoped
          ? "That computer is unavailable to this connected agent."
          : unknownComputerUseMac(deviceId),
      );
    if (access.grantScoped) {
      // A selected grant learns nothing else installed on the Mac: only its own apps, paged.
      const needle = query.toLowerCase();
      const granted = access
        .appEntries(machine)
        .filter(
          (app) =>
            !needle ||
            app.name.toLowerCase().includes(needle) ||
            app.bundleId.toLowerCase().includes(needle),
        )
        .map(({ id: _id, ...app }) => app);
      const apps = granted.slice(offset, offset + limit);
      return {
        computer: { computerId: deviceId, name: machine.name, ...access.machine(machine), apps },
        total: granted.length,
        nextCursor: nextCursor(granted.length, apps.length),
      };
    }
    return this.#liveInventory(call, deviceId, machine.name, undefined, async (authority) => {
      const installed = await approvals.installedComputerApps(
        { actorUserId: requester.ownerUserId, deviceId, query, limit, offset, icons: false },
        access.machines,
        authority,
      );
      const apps = installed.apps.map(({ identity }) => {
        // A Windows or Linux app is named by its storage key where a Mac app's bundle id goes.
        const key = macAppIdentityOf(identity)?.bundleId ?? computerAppIdentityKey(identity);
        return {
          name: identity.displayName,
          bundleId: key,
          ...access.app(machine, { displayName: identity.displayName, bundleId: key }),
        };
      });
      return {
        computer: { computerId: deviceId, name: machine.name, ...access.machine(machine), apps },
        total: installed.total,
        nextCursor: nextCursor(installed.total, apps.length),
      };
    });
  }

  async #liveInventory<Result extends { readonly total: number }>(
    call: ToolCall<"computer_apps">,
    deviceId: DeviceId,
    name: string,
    /** The phone's display definition, or undefined for a Mac. */
    definitionId: PhoneDisplayDefinitionId | undefined,
    read: (authority?: ComputerInventoryAuthority) => Promise<Result>,
  ) {
    const caller = call.caller;
    if (caller.kind !== "connection")
      return read(
        this.#devices.runInventoryAuthority(deviceId, definitionId, call.signal, call.checkLive),
      );
    const named = definitionId
      ? await this.#devices.agentComputerTarget(
          { ownerUserId: caller.userId, connectionId: caller.connectionId },
          deviceId,
          undefined,
        )
      : null;
    return directResult(
      await requireDirectWork(this.#agentWork).run({
        ownerUserId: caller.userId,
        agentConnectionId: caller.connectionId,
        operationKey: call.operationKey,
        ...(call.hold === false ? { hold: call.hold } : {}),
        tool: "computer_apps",
        input: call.discoveryInput
          ? { discovery: call.discoveryInput, read: call.input }
          : call.input,
        ...(call.discoveryInput ? { reportReplay: true } : {}),
        target: named?.target ?? null,
        targetName: name,
        targetGeneration: named?.generation ?? null,
        effect: "read",
        calls: "List installed apps",
        execute: async (context: DirectOperationContext) => {
          await context.recheck();
          const result = await this.#devices.runAgentInventory(
            deviceId,
            context,
            context.signal,
            named
              ? {
                  ...context,
                  target: named.connectionId,
                  deviceId,
                  generation: named.generation,
                  readOnly: true,
                  ...(named.driver ? { driver: named.driver } : {}),
                }
              : undefined,
            read,
          );
          context.signal.throwIfAborted();
          return result;
        },
        summarize: ({ total }) => ({ count: total }),
      }),
    );
  }

  // Cached discovery only; no device receives a lookup.
  async #overview(requester: IntegrationRequester, run: RunToolScope | null) {
    const access = await this.#devices.computerAccess(requester, run ?? undefined);
    return {
      ...(access.machines.length && access.phones.length
        ? {}
        : {
            guidance: {
              ...(!access.machines.length ? { computers: noComputerUseMac } : {}),
              ...(!access.phones.length ? { phones: noPhone } : {}),
            },
          }),
      computers: access.machines.map((machine) => ({
        computerId: machine.deviceId,
        name: machine.name,
        ...access.machine(machine),
        apps: access.appEntries(machine).map(({ id: _id, ...app }) => app),
      })),
      phones: access.phones.map((phone) => ({
        computerId: phone.deviceId,
        definitionId: phone.definitionId,
        name: phone.name,
        ...access.phone(phone),
      })),
    };
  }
}

/**
 * A connected agent's `computer_use` answer in the tool's own shape: the script's content, or a
 * line saying what to do next, with the operation's receipt beside it.
 */
function agentScriptOutput(
  outcome: DirectOperationResult<Awaited<ReturnType<DeviceService["runAgentComputerCode"]>>>,
) {
  if ((outcome.status === "failed" || outcome.status === "unknown") && outcome.scriptError) {
    const { status, operationId, next } = outcome;
    return endedScriptOutput(
      { status, operationId, next },
      outcome.scriptError,
      outcome.result?.content,
    );
  }
  const receipt = directResult(
    outcome.status === "completed"
      ? { status: outcome.status, operationId: outcome.operationId }
      : outcome,
  );
  if (outcome.status === "completed")
    return outcome.result
      ? {
          ...outcome.result,
          structuredContent: { ...outcome.result.structuredContent, ...receipt },
        }
      : {
          content: [{ type: "text" as const, text: "This script already ran." }],
          structuredContent: receipt,
        };
  return {
    content: [
      ...(outcome.status === "unknown" ? (outcome.result?.content ?? []) : []),
      { type: "text" as const, text: outcome.next },
    ],
    structuredContent: receipt,
  };
}

/** What a task's ask for an app or a phone answers. */
function computerAccessResult(
  created: Awaited<ReturnType<DeviceService["computerAppApprovals"]["requestComputerAppAccess"]>>,
  fromRun = true,
) {
  if (created.status === "pending")
    return requestResult(created.request, created.replayed, fromRun);
  return {
    ...immediateRequestResult(
      "computer.app.access",
      "fulfilled",
      created.app
        ? `${created.app.displayName} on ${created.computer} is ready. Use app(${JSON.stringify(created.app.displayName)}, {computer:${JSON.stringify(created.computer)}}) in computer_use.`
        : `${created.computer} screen access is approved. Use phone(${JSON.stringify(created.computerId)}) in computer_use.`,
    ),
    computerId: created.computerId,
    computer: created.computer,
    ...(created.app === null || macAppIdentityOf(created.app) ? { app: created.app } : {}),
  };
}
function accessResult(outcome: AccessRequestOutcome, fromRun: boolean) {
  if (outcome.kind === "request") return requestResult(outcome.request, outcome.replayed, fromRun);
  return {
    ...immediateRequestResult(
      "integration.access",
      "fulfilled",
      `${outcome.name} has a personal ${outcome.access} grant. This task's access mode still limits execution. Use plugin_search for its tools.`,
    ),
    replayed: false,
  };
}
function requestResult(
  request: Pick<Request, "id" | "kind" | "status">,
  replayed: boolean,
  fromRun = true,
) {
  return domainRequestResult(request, requestGuidance(request, replayed, fromRun), replayed);
}
function requestGuidance(
  request: Pick<Request, "kind" | "status">,
  replayed: boolean,
  fromRun: boolean,
): string {
  switch (request.status) {
    case "pending":
      if (!fromRun)
        return `${replayed ? "An equivalent Request is already pending. " : ""}The person can approve this Request from any Opensteer app. Nothing is granted until they answer. A later occurrence can check access.`;
      return `${replayed ? "An equivalent Request is already pending; its outcome goes to the task that opened it. " : ""}The person has been asked to approve from any Opensteer app. Nothing is granted until they answer; you will be told in the originating task when they answer.`;
    case "fulfilled":
      return request.kind === "computer.app.access"
        ? "This request was fulfilled. Use computer_use with the approved app or phone."
        : "This request was fulfilled. Use plugin_search for its tools.";
    case "declined":
      return "The person declined this request. Continue without it.";
    case "withdrawn":
      return "This request was withdrawn. Continue without it.";
    case "cancelled":
      return "This request was cancelled. Check current access if the task still needs it.";
  }
}

/**
 * Scrubs phone passcodes from connected-agent scripts before they are
 * persisted in durable operation logs or approval prompts.
 *
 * Simple `p.unlock("...")` and `{ type: "unlock", passcode: "..." }` literals
 * are replaced in-place for readable audit logs; any other JS form that
 * references `unlock` or `passcode` (bracket access like `p["unlock"]`,
 * inline comments, variables, or expressions) collapses the entire saved script
 * to a static placeholder so passcodes cannot leak into durable records.
 */
export function redactPhonePasscodes(code: string): string {
  const scrubbed = code
    .replace(
      /(\bunlock\s*\(\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gu,
      '$1"[REDACTED]"',
    )
    .replace(
      /((?:["']?passcode["']?)\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gu,
      '$1"[REDACTED]"',
    );
  const residual = scrubbed
    .replace(/(?:\.|\?\.)\s*unlock\s*\(\s*"\[REDACTED\]"\s*\)/gu, "")
    .replace(/(?:["']?type["']?)\s*:\s*["']unlock["']/gu, "")
    .replace(/(?:["']?passcode["']?)\s*:\s*"\[REDACTED\]"/gu, "");
  if (/unlock|passcode/iu.test(residual)) {
    return "[redacted phone unlock script]";
  }
  return scrubbed;
}
