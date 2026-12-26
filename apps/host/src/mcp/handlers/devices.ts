import {
  accessDeviceId,
  accessSubject,
  grantedThing,
  reachesAccessTarget,
} from "@opensteer/database";
import type { AccessTarget } from "@opensteer/protocol";
import { accessRefused, accessUnavailable, type AccessAsk } from "../../access/access-ask.js";
import type { ComputerLookup } from "../../computer-use/computer-repl/computer-repl-service.js";
import { computerAppIdentityKey, macAppIdentityOf } from "@opensteer/integration-core/computer-app";
import { taskScriptReview, type ScriptReviewPorts } from "../../agent-work/task-script-review.js";
import { createHash } from "node:crypto";
import { immediateRequestResult, requestResult as domainRequestResult } from "../request-result.js";
import { connectionComputerKinds } from "@opensteer/agent-tools";
import type { AccessAskOf } from "@opensteer/agent-tools/tools";
import {
  givenResources,
  hiddenTarget,
  isPhoneDisplayDefinitionId,
  sameGrantedApp,
  type PhoneDisplayDefinitionId,
} from "@opensteer/core";
import {
  OpensteerError,
  refused,
  requestOperationCallsMaxLength,
  ToolBlockedError,
  type DeviceId,
  type RunId,
} from "@opensteer/core";
import type { DeviceNeedAsk } from "../../devices/device-need-ask.js";
import { replFailureContextOf } from "../../computer-use/computer-repl/computer-repl-service.js";
import {
  type AgentWorkService,
  type DirectOperationResult,
  type DirectOperationContext,
} from "../../agent-work/agent-work-service.js";
import { callerLineage, type ConnectionCaller } from "../agent-caller.js";
import { directResult, endedScriptOutput, requireDirectWork, scriptFailure } from "./direct.js";
import type { RunToolScope } from "../../agents/run-tool-tokens.js";
import type { ComputerInventoryAuthority } from "../../computer-use/computer-use-service.js";
import type { DeviceRequester } from "../../devices/computer-access.js";
import type { DeviceService } from "../../devices/device-service.js";
import {
  noComputerUseMac,
  unknownComputerUseMac,
  unknownPhone,
  noPhone,
} from "../../devices/computer-use-discovery.js";
import type { ToolCall } from "./types.js";
import { requireRun } from "../operations.js";

type DeviceToolDevices = Pick<
  DeviceService,
  | "computerAccess"
  | "appResolver"
  | "computerToolEnabled"
  | "deviceLink"
  | "computerUseVersion"
  | "runComputerCode"
  | "runProgramComputerCode"
  | "runAgentComputerCode"
  | "agentComputerTarget"
  | "runAgentInventory"
  | "runInventoryAuthority"
  | "selfDeviceId"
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
  readonly #needAsk: Pick<DeviceNeedAsk, "ask" | "refused"> | undefined;
  constructor(options: {
    readonly devices: DeviceToolDevices;
    readonly scripts?: ScriptReviewPorts;
    readonly access: AccessAsk;
    /** The direct-work pipeline a connected agent's own `computer_use` runs through. */
    readonly agentWork?: AgentWorkService;
    readonly needAsk?: Pick<DeviceNeedAsk, "ask" | "refused">;
  }) {
    this.#devices = options.devices;
    this.#scripts = options.scripts;
    this.#access = options.access;
    this.#agentWork = options.agentWork;
    this.#needAsk = options.needAsk;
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
   * "The Call Asks": when a Run or automation hits something only the person can do on the device,
   * the call asks in its task (`DeviceNeedAsk`) and a Run waits there. The script runs again only
   * when nothing of it had an effect. Automations return pending at once.
   */
  async #maybeAskOnComputerUseFailure(
    call: ToolCall<"computer_use">,
    result: Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>>,
    retry?: () => Promise<Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>>>,
  ): Promise<{
    content: Awaited<ReturnType<DeviceToolDevices["runComputerCode"]>>["content"];
    isError?: true;
    structuredContent?: Record<string, unknown>;
  } | null> {
    if (!result.isError || call.caller.kind === "connection") return null;
    const error = result.structuredContent?.error;
    if (!error || typeof error.code !== "string") return null;
    const context = replFailureContextOf(error);
    const receipt = (answer?: { status: string; requestId: string; replayed: boolean } | null) => ({
      status: answer?.status ?? "ready",
      ...(answer ? { requestId: answer.requestId, replayed: answer.replayed } : {}),
      performed: error.performed,
      mayHaveRun: Boolean(context?.hadEffect || error.performed.length),
      repeated: false,
    });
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
        structuredContent: receipt(asked),
        ...(asked && asked.status !== "pending" ? { isError: true as const } : {}),
      };
    }
    if (!context?.deviceRefusal || !this.#needAsk) return null;
    const needs = await this.#needAsk.refused(context.deviceRefusal);
    if (!needs) return null;
    const answer = await this.#needAsk.ask(call.caller, needs, {
      tool: "computer_use",
      operationKey: call.operationKey,
      reason: call.input.reason,
      signal: call.signal,
      hold: call.hold,
    });
    if (answer.status !== "ready")
      return {
        ...(answer.status === "pending" ? {} : { isError: true as const }),
        structuredContent: receipt(answer),
        content: [
          {
            type: "text" as const,
            text:
              answer.text +
              (receipt(answer).mayHaveRun
                ? " Earlier actions may have run. The script was not repeated."
                : ""),
          },
        ],
      };
    if (retry && !context.hadEffect && error.performed.length === 0) {
      await call.checkLive?.();
      return retry();
    }
    return {
      structuredContent: receipt(answer),
      content: [
        ...result.content,
        {
          type: "text" as const,
          text: `${answer.text} ${
            error.performed.length > 0
              ? `Earlier actions already ran (${error.performed.join("; ")}).`
              : "Earlier actions in this script may already have run."
          } The script was not repeated; check the current state before deciding what to do next.`,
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
              target: named.id,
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
    const requester: DeviceRequester & { readonly direct?: true } =
      caller.kind === "connection"
        ? // A connected agent drives what it holds itself, through computer_use.
          { ownerUserId: caller.userId, connectionId: caller.connectionId, direct: true }
        : { ownerUserId: caller.userId, agentBindingId: caller.key };
    const run = caller.kind === "run" ? caller.claims : null;
    const { computerId, query = "", limit = 20 } = call.input;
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
    const { machines, phones } = await this.#devices.appResolver.computerUseInventory(
      caller.userId,
    );
    const needle = lookup.query.toLowerCase();
    const grant = callerLineage(caller)?.grant ?? null;
    if (lookup.kind === "screen") {
      const matches = phones
        .filter(({ screen }) => grantedThing(grant, screen) !== null)
        .filter((p) =>
          deviceId
            ? p.deviceId === deviceId
            : [p.name, p.deviceId, p.id].some((v) => v.toLowerCase() === needle),
        );
      if (matches.length !== 1) {
        if (grant?.scope === "selected" && deviceId)
          throw accessUnavailable({ kind: "screen", deviceId });
        const mac = machines.find((m) => m.deviceId === deviceId);
        if (deviceId && !mac) throw hiddenTarget(unknownPhone(deviceId), "not_found");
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
            givenResources(grant).some(
              (r) => r.kind === "device-thing" && r.deviceId === m.deviceId,
            ))),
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
      runner && visible.length > 1 ? await this.#devices.selfDeviceId(runner) : undefined;
    const machine = visible.length === 1 ? visible[0] : visible.find((m) => m.deviceId === local);
    if (!machine && grant?.scope === "selected")
      throw hiddenTarget("That item is unavailable.", "not_found");
    if (!machine && deviceId) throw hiddenTarget(unknownComputerUseMac(deviceId), "not_found");
    if (!machine)
      throw refused(
        "bad_request",
        visible.length ? "Name one computer for this app." : noComputerUseMac,
      );
    const apps = { kind: "apps", deviceId: machine.deviceId } as const;
    // Match the identity that was granted or chosen, including its signer, before asking the
    // device to resolve a new app.
    const resolver = this.#devices.appResolver;
    const known = resolver
      .grantedApps(machine, grant)
      .filter(({ id, name, bundleId }) =>
        [id, name, bundleId].some((value) => value.toLowerCase() === needle),
      );
    if (known.length > 1) throw refused("bad_request", "Name one app by its identifier.");
    const saved = known[0]?.subject.app;
    if (!saved) {
      if (!reachesAccessTarget(grant, apps, [])) throw accessUnavailable(apps);
      const device = await accessSubject(this.#access.database, caller.userId, apps);
      if (!device || device.reach === "refuse" || device.reach === "selected")
        throw accessRefused({ target: apps, because: "rule" });
      if (machine.state === "offline") throw refused("conflict", machine.name + " is offline.");
    }
    // What the app calls itself now is kept, for the person's review beside the name they chose.
    if (saved && !sameGrantedApp(resolver.namedApp(known[0]!.id), saved))
      resolver.nameApp(machine.deviceId, saved);
    const app =
      saved ??
      (await resolver.resolveComputerApp({
        app: lookup.query,
        deviceId: machine.deviceId,
        ...(caller.kind === "run" ? { originatingRunId: caller.claims.runId } : {}),
      }));
    return { kind: "app", deviceId: machine.deviceId, app } as const;
  }

  async #admit(
    call: ToolCall<"computer_use"> | ToolCall<"access_request">,
    target: Exclude<AccessTarget, { kind: "device" }>,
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
    const tool = level
      ? { name: level === "read" ? "observe" : "act", readOnly: level === "read" }
      : undefined;
    return this.#access.ask(call.caller, target, {
      tool,
      callKey: call.operationKey,
      reason: call.input.reason,
      signal: call.signal,
      hold: "code" in call.input && call.hold !== false,
    });
  }

  /**
   * One ask of `access_request`. What the person's own setting refuses is asked of no one, a
   * computer at No access above all, so the agent is told where they change it.
   */
  async asking<Result>(
    { caller, input: { ask } }: ToolCall<"access_request">,
    work: () => Promise<Result>,
  ): Promise<Result> {
    try {
      if (ask.kind === "computer") {
        const target = {
          kind: ask.access === "apps" ? "apps" : "files",
          deviceId: ask.computerId,
        } as const;
        // Read before the ask looks the computer up, where one at No access is not found.
        const found = await this.#access.decision(caller, target);
        if ("blocked" in found) throw accessRefused({ target, because: "rule" }, found.blocked);
      }
      return await work();
    } catch (error) {
      if (!(error instanceof ToolBlockedError) || !error.blocked.access) throw error;
      const deviceId = accessDeviceId(error.blocked.access.target as AccessTarget);
      const link = deviceId && this.#devices.deviceLink(deviceId);
      if (!link) throw error;
      throw new ToolBlockedError({
        ...error.blocked,
        next: `Do not ask again. Tell the person they can change this at ${link}.`,
      });
    }
  }

  /** Asking ahead uses the same target and proposal as an ordinary call. */
  async requestAppAccess(
    call: ToolCall<"access_request">,
    ask: AccessAskOf<"app" | "phone" | "computer">,
  ) {
    const { caller } = call;
    const target =
      ask.kind === "computer"
        ? ({
            kind: ask.access === "apps" ? "apps" : "files",
            deviceId: ask.computerId,
          } as const)
        : await this.#computerTarget(
            caller,
            ask.kind === "phone"
              ? { kind: "screen", query: ask.computerId }
              : { kind: "app", query: ask.app },
            ask.computerId,
          );
    const result = await this.#admit(call, target);
    const receipt = result
      ? domainRequestResult(
          { id: result.requestId, kind: "person.question", status: result.status },
          result.next,
          result.replayed,
        )
      : immediateRequestResult(
          "person.question",
          "fulfilled",
          target.kind === "app" || target.kind === "screen"
            ? "Access is allowed. Check app or phone readiness in computer_apps."
            : "Access is allowed. Check device availability in computer_list.",
        );
    return {
      ...receipt,
      computerId: target.deviceId,
      ...(target.kind === "app" && "bundleId" in target.app ? { app: target.app } : {}),
    };
  }

  async #installedApps(
    requester: DeviceRequester,
    run: RunToolScope | null,
    deviceId: DeviceId,
    query: string,
    limit: number,
    offset: number,
    call: ToolCall<"computer_apps">,
  ) {
    const resolver = this.#devices.appResolver;
    const access = await this.#devices.computerAccess(requester, run ?? undefined);
    const nextCursor = (total: number, count: number) =>
      offset + count < total ? String(offset + limit) : null;
    const phone = access.phones.find((candidate) => candidate.deviceId === deviceId);
    if (phone && isPhoneDisplayDefinitionId(phone.definitionId)) {
      const definitionId = phone.definitionId;
      return this.#liveInventory(call, deviceId, phone.name, definitionId, async (authority) => {
        const installed = await resolver.installedComputerApps(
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
      throw hiddenTarget(
        access.grantScoped
          ? "That computer is unavailable to this connected agent."
          : unknownComputerUseMac(deviceId),
        "not_found",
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
      const installed = await resolver.installedComputerApps(
        { actorUserId: requester.ownerUserId, deviceId, query, limit, offset, icons: false },
        access.machines,
        authority,
      );
      const apps = installed.apps.map(({ identity }) => {
        // A Windows or Linux app is named by its storage key where a Mac app's bundle id goes.
        const key = macAppIdentityOf(identity)?.bundleId ?? computerAppIdentityKey(identity);
        return { name: identity.displayName, bundleId: key, ...access.app(machine, identity) };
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
                  target: named.id,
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
  async #overview(requester: DeviceRequester, run: RunToolScope | null) {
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
 * The two plain ways to write a phone unlock: `.unlock("...")` and
 * `{ type: "unlock", passcode: "..." }`, each with one literal that holds no quote, escape,
 * interpolation or line break and has nothing beside it.
 */
const plainPhoneUnlock =
  /(\.\s*unlock\s*\(\s*|\{\s*(["']?)type\2\s*:\s*(["'])unlock\3\s*,\s*(["']?)passcode\4\s*:\s*)(["'`])([^"'`\\$\r\n]+)\5(?=\s*(?:,\s*)?[)}])/gu;

/** An unlock without a passcode, as `unlock()` takes none: `.unlock()` and `{ type: "unlock" }`. */
const bareUnlock = /\.\s*unlock\s*\(\s*\)|\{\s*(["']?)type\1\s*:\s*(["'])unlock\2\s*(?:,\s*)?\}/gu;

/**
 * Scrubs phone passcodes from a script before it is kept in an operation record or shown in an
 * approval prompt.
 *
 * The script stays readable only when every mention of `unlock` or `passcode` is one of the plain
 * forms above or an unlock without a passcode, and the rest of it does not hold the value. That is
 * compared by letters and digits alone, so `123_456` or `"123" + "456"` counts. Anything else
 * becomes a static placeholder.
 *
 * These are text rules, not a parser: they go by the words `unlock` and `passcode`.
 */
export function redactPhonePasscodes(code: string): string {
  const bare = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const values = new Set<string>();
  const rest = code
    .replace(plainPhoneUnlock, (...match) => {
      values.add(bare(match[6] as string));
      return " ";
    })
    .replace(bareUnlock, " ");
  const bareRest = bare(rest);
  if (/unlock|passcode/iu.test(rest) || [...values].some((value) => bareRest.includes(value)))
    return "[redacted phone unlock script]";
  return code.replace(plainPhoneUnlock, '$1"[REDACTED]"');
}
