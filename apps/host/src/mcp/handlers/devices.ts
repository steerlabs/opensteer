import {
  accessSubject,
  devicePlugins,
  materializeAllowedApp,
  reachesAccessTarget,
} from "@opensteer/database";
import type { AccessTarget } from "@opensteer/protocol";
import { dataAppName } from "../../devices/access-requests.js";
import { accessRefused, accessUnavailable, type AccessAsk } from "../../access/access-ask.js";
import type { ComputerLookup } from "../../computer-use/computer-repl/computer-repl-service.js";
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
  type DeviceId,
  type RuledTool,
  type RunId,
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
import {
  noComputerUseMac,
  unknownComputerUseMac,
  unknownPhone,
  noPhone,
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
  readonly #access: AccessAsk;
  readonly #agentWork: AgentWorkService | undefined;
  readonly #store:
    (Pick<OpensteerStore, "requests"> & Partial<Pick<OpensteerStore, "database">>) | undefined;
  readonly #deviceAsks: Pick<DeviceAskReconciler, "pushDeviceAsk"> | undefined;
  readonly #requestHold: Pick<RequestHold, "admit" | "wait"> | undefined;
  readonly #longRequestHold: ((caller: RunCaller) => Promise<boolean>) | undefined;
  constructor(options: {
    readonly devices: DeviceToolDevices;
    readonly scripts?: ScriptReviewPorts;
    readonly access: AccessAsk;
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
    if (!result.isError || call.caller.kind === "connection") return null;
    const error = result.structuredContent?.error;
    if (!error || typeof error.code !== "string") return null;
    const context = replFailureContextOf(error);
    if (context?.accessLookup) {
      const target = await this.#computerTarget(call.caller, context.accessLookup);
      const asked = await this.#admit(call, target);
      const prior = context.hadEffect || error.performed.length > 0;
      if (!asked && !retry && !prior) return result;
      if (!asked && !prior && retry) {
        await call.checkLive?.();
        const resumed = await retry();
        // Readiness can follow access. Each step gets one retry, and only if nothing ran.
        const failure = resumed.structuredContent?.error;
        const readinessRetry =
          failure && !replFailureContextOf(failure)?.accessLookup ? retry : undefined;
        return (await this.#maybeAskOnComputerUseFailure(call, resumed, readinessRetry)) ?? resumed;
      }
      const next = asked?.next ?? "Access is allowed. Check current state before continuing.";
      return {
        content: [
          ...(prior ? result.content : []),
          {
            type: "text" as const,
            text:
              next +
              (asked ? " Request " + asked.requestId + "." : "") +
              (prior
                ? " Earlier actions already ran" +
                  (error.performed.length ? " (" + error.performed.join(", ") + ")" : "") +
                  ". The script was not repeated."
                : ""),
          },
        ],
        ...(asked && asked.status !== "pending" ? { isError: true as const } : {}),
      };
    }
    if (!this.#store) return null;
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
    const subject = await this.#computerTarget(
      caller,
      app ? { kind: "app", query: app } : { kind: "screen", query: computerId },
      computerId,
    );
    const waiting = await this.#admit(call, subject);
    if (waiting)
      return agentScriptOutput(await this.#access.direct(caller, waiting, "computer_use", call));
    await call.checkLive?.();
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

  async #computerTarget(
    caller: ToolCall<"computer_use">["caller"],
    lookup: ComputerLookup,
    deviceId?: DeviceId,
  ) {
    const { machines, phones } = await this.#devices.computerAppApprovals.computerUseInventory(
      caller.userId,
    );
    const needle = lookup.query.toLowerCase();
    const grant = callerLineage(caller)?.grant ?? null;
    if (lookup.kind === "screen") {
      const matches = phones
        .filter(
          (p) =>
            !grant ||
            grant.scope === "everything" ||
            grant.resources.some(
              (r) =>
                (r.kind === "device" ||
                  (r.kind === "computer-app" && r.app.kind === "phone-screen")) &&
                r.deviceId === p.deviceId,
            ),
        )
        .filter((p) =>
          deviceId
            ? p.deviceId === deviceId
            : [p.name, p.deviceId, p.connectionId].some((v) => v?.toLowerCase() === needle),
        );
      if (matches.length !== 1) {
        if (grant?.scope === "selected" && deviceId)
          throw accessUnavailable({ kind: "screen", deviceId });
        const mac = machines.find((m) => m.deviceId === deviceId);
        if (deviceId && !mac) throw refused("not_found", unknownPhone(deviceId));
        throw refused(
          "bad_request",
          mac ? mac.name + " is a Mac. Name one app on this computer." : noPhone,
        );
      }
      return { kind: "screen", deviceId: matches[0]!.deviceId } as const;
    }
    const phone = phones.find((p) => p.deviceId === deviceId);
    if (phone && grant?.scope !== "selected")
      throw refused("bad_request", phone.name + " is a phone. Choose its screen.");
    const visible = machines.filter(
      (m) =>
        (!deviceId || m.deviceId === deviceId) &&
        (!lookup.computer || m.name === lookup.computer) &&
        (reachesAccessTarget(grant, { kind: "apps", deviceId: m.deviceId }, []) ||
          (grant?.scope === "selected" &&
            grant.resources.some((r) => r.kind === "computer-app" && r.deviceId === m.deviceId))),
    );
    if (deviceId && !visible.length && grant?.scope === "selected")
      throw accessUnavailable({ kind: "apps", deviceId });
    const runner =
      caller.kind === "run"
        ? caller.claims.runnerId
        : caller.kind === "program" && caller.program.kind === "trigger"
          ? caller.program.runnerId
          : undefined;
    const local =
      runner && visible.length > 1
        ? await this.#devices.store.requireSelfDeviceId(runner)
        : undefined;
    const machine = visible.length === 1 ? visible[0] : visible.find((m) => m.deviceId === local);
    if (!machine && grant?.scope === "selected")
      throw refused("not_found", "That item is unavailable.");
    if (!machine && deviceId) throw refused("not_found", unknownComputerUseMac(deviceId));
    if (!machine)
      throw refused(
        "bad_request",
        visible.length ? "Name one computer for this app." : noComputerUseMac,
      );
    const apps = { kind: "apps", deviceId: machine.deviceId } as const;
    // Paused rows are not in the callable inventory. Match the identity that was granted,
    // including its signer, before asking the device to resolve a new app.
    const rows = await this.#access.database
      .selectFrom("integrationConnections")
      .selectAll()
      .where("ownerUserId", "=", caller.userId)
      .where("deviceId", "=", machine.deviceId)
      .where("integrationDefinitionId", "=", "macos-app")
      .where("status", "!=", "revoked")
      .execute();
    const known = rows.filter(
      (r) =>
        r.computerApp &&
        [r.id, r.computerApp.displayName, r.computerAppKey].some(
          (v) => v?.toLowerCase() === needle,
        ) &&
        reachesAccessTarget(
          grant,
          { kind: "app", deviceId: machine.deviceId, app: r.computerApp },
          [r],
        ),
    );
    if (known.length > 1) throw refused("bad_request", "Name one app by its identifier.");
    const saved = known[0]?.computerApp;
    if (!saved) {
      if (!reachesAccessTarget(grant, apps, [])) throw accessUnavailable(apps);
      const device = await accessSubject(this.#access.database, caller.userId, apps);
      if (!device || device.reach === "refuse" || device.reach === "selected")
        throw accessRefused({ target: apps, because: "rule" });
      if (machine.state === "offline") throw refused("conflict", machine.name + " is offline.");
    }
    const app =
      saved ??
      (await this.#devices.computerAppApprovals.resolveComputerApp({
        app: lookup.query,
        deviceId: machine.deviceId,
        ...(caller.kind === "run" ? { originatingRunId: caller.claims.runId } : {}),
      }));
    return { kind: "app", deviceId: machine.deviceId, app } as const;
  }

  async #admit(
    call: ToolCall<"computer_use"> | ToolCall<"access_request">,
    target: Exclude<AccessTarget, { kind: "device" }>,
    operation?: RuledTool,
  ) {
    const input = call.input;
    const level =
      "ask" in input
        ? input.ask.kind === "app" || input.ask.kind === "phone"
          ? input.ask.access
          : undefined
        : call.caller.kind === "connection"
          ? input.readOnly
            ? "read"
            : "read-write"
          : undefined;
    const tool =
      operation ??
      (level
        ? { name: level === "read" ? "observe" : "act", readOnly: level === "read" }
        : undefined);
    const result = await this.#access.ask(call.caller, target, {
      tool,
      callKey: call.operationKey,
      reason: call.input.reason,
      signal: call.signal,
      hold: "code" in call.input && call.hold !== false,
    });
    if (!result && target.kind === "app")
      await materializeAllowedApp(this.#access.database, call.caller.userId, {
        ...target,
        rule: null,
      });
    return result;
  }

  /** Asking ahead uses the same target and proposal as an ordinary call. */
  async requestAppAccess(
    call: ToolCall<"access_request">,
    ask: AccessAskOf<"app" | "phone" | "data-app" | "computer">,
  ) {
    const { caller } = call;
    let target: Exclude<AccessTarget, { kind: "device" }>;
    let operation: RuledTool | undefined;
    switch (ask.kind) {
      case "computer":
        target = { kind: ask.access === "apps" ? "apps" : "files", deviceId: ask.computerId };
        break;
      case "phone":
        target = await this.#computerTarget(
          caller,
          { kind: "screen", query: ask.computerId },
          ask.computerId,
        );
        break;
      case "app":
        target = await this.#computerTarget(
          caller,
          { kind: "app", query: ask.app },
          ask.computerId,
        );
        break;
      case "data-app": {
        const devices = await this.#access.database
          .selectFrom("devices")
          .select(["id", "platform"])
          .where("removedAt", "is", null)
          .where((eb) => eb.or([eb("ownerUserId", "=", caller.userId), eb("kind", "=", "home")]))
          .execute();
        const choices = devices.flatMap((d) =>
          devicePlugins(d.platform)
            .filter(
              (p) =>
                dataAppName(p) === ask.dataApp.toLowerCase() &&
                (!ask.computerId || d.id === ask.computerId),
            )
            .map((p) => ({
              operations: p.config.operations,
              target: {
                kind: "plugin" as const,
                pluginId: p.id,
                source: { kind: "device" as const, deviceId: d.id },
              },
            })),
        );
        if (choices.length !== 1)
          throw refused("bad_request", "Name one device that offers this plugin with computerId.");
        const choice = choices[0]!;
        target = choice.target;
        const discovered = await this.#access.database
          .selectFrom("integrationConnections")
          .select("builtinOperations")
          .where("deviceId", "=", choice.target.source.deviceId)
          .where("ownerUserId", "=", caller.userId)
          .where("integrationDefinitionId", "=", choice.target.pluginId)
          .where("connectionKind", "=", "computer")
          .where("status", "!=", "revoked")
          .executeTakeFirst();
        // This older input names a level, not an operation. Any tool of that level
        // suffices, but a read-only grant must never advertise a writable plugin.
        for (const item of discovered?.builtinOperations ?? choice.operations) {
          const readOnly = item.effect === "read";
          if (readOnly !== (ask.access === "read")) continue;
          operation = { name: item.name, readOnly };
          if ((await this.#access.decision(caller, target, operation)).answer !== "refuse") break;
        }
        if (!operation)
          throw refused("bad_request", "This plugin has no operations at that access level.");
        break;
      }
    }
    const result = await this.#admit(call, target, operation);
    return result
      ? domainRequestResult(
          { id: result.requestId, kind: "person.question", status: result.status },
          result.next,
          result.replayed,
        )
      : {
          ...immediateRequestResult(
            "person.question",
            "fulfilled",
            "Access is allowed. Use the tool to check readiness.",
          ),
          ...(target.kind === "plugin" ? {} : { computerId: target.deviceId }),
          ...(target.kind === "app" && "bundleId" in target.app ? { app: target.app } : {}),
        };
  }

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
            definitionId,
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
