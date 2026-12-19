import {
  needPermission,
  osPermissionNeed,
  computerUseMacPermissions,
  DeviceFactsSchema,
  deviceNeedsKey,
  devicePermissionFeature,
  requestHoldLimitMs,
  shortRequestHoldMs,
  type DeviceFacts,
  type DeviceId,
  type DeviceNeed,
  type DevicePermissionKey,
  type DevicePermissionState,
  type MacPermission,
  type RequestId,
} from "@opensteer/core";
import type { DatabaseSchema, OpensteerStore, RequestOriginInput } from "@opensteer/database";
import { sql, type Kysely } from "kysely";
import type { ProgramCaller, RunCaller } from "../mcp/agent-caller.js";
import { operationId } from "../mcp/operations.js";
import type { RequestHold } from "../mcp/request-hold.js";
import { deviceCapabilityName } from "./device-capabilities.js";
import { permissionRequiredCode } from "./target-blocked.js";

/** What one call waits for on one device, as its Request says it. */
export interface DeviceNeeds {
  readonly deviceId: DeviceId;
  readonly deviceName: string;
  readonly title: string;
  readonly needs: readonly [DeviceNeed, ...DeviceNeed[]];
}

export interface DeviceNeedAnswer {
  readonly requestId: RequestId;
  /** `ready`: the device has what the call needed. `pending`: the person has not done it yet. */
  readonly status: "ready" | "pending" | "declined" | "ended";
  readonly replayed: boolean;
  /** The answer in the words an agent reads. */
  readonly text: string;
}

type TaskCaller = RunCaller | ProgramCaller;

export interface DeviceNeedAskOptions {
  readonly database: Kysely<DatabaseSchema>;
  readonly requests: Pick<OpensteerStore["requests"], "createDeviceNeedsRequest">;
  readonly hold?: Pick<RequestHold, "admit" | "wait"> | undefined;
  readonly longHold?: ((caller: RunCaller) => Promise<boolean>) | undefined;
  /** A Request is open, so the device is worth reading again until it is answered. */
  readonly asked?:
    ((deviceId: DeviceId, options?: { readonly force?: boolean }) => void) | undefined;
  /** Resolves once a call there no longer meets these permissions as off, or soon after. */
  readonly caughtUp?:
    | ((
        deviceId: DeviceId,
        permissions: readonly DevicePermissionKey[],
        signal?: AbortSignal,
      ) => Promise<void>)
    | undefined;
}

/**
 * What a call needs that only a person can do on a device: a permission, a switch, an update, or
 * waking it. The call itself asks, in the task that made it, and a Run waits there for the answer.
 * Nothing is sent to the device: it shows nothing until the person turns it on themselves, and
 * `DeviceAskReconciler` answers the Request from what the device then reports.
 */
export class DeviceNeedAsk {
  readonly #options: DeviceNeedAskOptions;

  constructor(options: DeviceNeedAskOptions) {
    this.#options = options;
  }

  /** What a device's own refusal waits for, or null where the person has nothing to turn on. */
  async refused(refusal: {
    readonly code: string;
    readonly machineId: DeviceId;
    readonly capability?: string | undefined;
    readonly permission?: MacPermission | undefined;
    /** What else the same call needs, each asked for only if the device says it is off. */
    readonly also?: readonly MacPermission[] | undefined;
  }): Promise<DeviceNeeds | null> {
    const device = await this.#device(refusal.machineId);
    if (!device) return null;
    // Only a Mac reports these permissions, so no other device could ever answer for one.
    const permission = device.platform === "macos" ? refusal.permission : undefined;
    return refusedDeviceNeeds({ ...refusal, ...device, permission });
  }

  /** A Mac's permission, where that Mac has not said it is on. */
  async permission(deviceId: DeviceId, lacking: MacPermission): Promise<DeviceNeeds | null> {
    const device = await this.#device(deviceId);
    return device?.platform === "macos" && device.facts?.permissions[lacking] !== "granted"
      ? permissionNeeds({ ...device, refused: lacking })
      : null;
  }

  async #device(deviceId: DeviceId) {
    const row = await this.#options.database
      .selectFrom("devices")
      .select(["name", "facts", "platform"])
      .where("id", "=", deviceId)
      .where("removedAt", "is", null)
      .executeTakeFirst();
    return row
      ? {
          deviceId,
          deviceName: row.name,
          platform: row.platform,
          facts: DeviceFactsSchema.safeParse(row.facts).data ?? null,
        }
      : undefined;
  }

  /** Opens the Request, or finds the one this task already waits on. */
  async open(
    caller: TaskCaller,
    { deviceId, deviceName, needs, title }: DeviceNeeds,
    call: { readonly id: string; readonly reason?: string | undefined },
  ) {
    // A live refusal can arrive while `devices.facts` still holds an older "granted" from before
    // revocation. Downgrade any contradicted grant before opening so reconciliation cannot
    // immediately false-fulfill the Request against stale facts.
    let downgraded = false;
    const contradicted = needs.flatMap((need) =>
      need.kind === "os-permission" ? [needPermission(need)] : [],
    );
    if (contradicted.length > 0) {
      const device = await this.#device(deviceId);
      const stale = contradicted.filter(
        (permission) => device?.facts?.permissions[permission] === "granted",
      );
      if (stale.length > 0) {
        downgraded = true;
        const patch = Object.fromEntries(stale.map((permission) => [permission, "denied"]));
        await this.#options.database
          .updateTable("devices")
          .set({
            facts: sql<DeviceFacts>`jsonb_set(
              coalesce(facts, '{}'::jsonb),
              '{permissions}',
              coalesce(facts -> 'permissions', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
              true
            )`,
          })
          .where("id", "=", deviceId)
          .where("removedAt", "is", null)
          .execute();
      }
    }
    const detail = call.reason?.trim();
    const { request, replayed } = await this.#options.requests.createDeviceNeedsRequest({
      callId: call.id,
      deviceId,
      deviceName,
      needs,
      title,
      ...(detail ? { detail } : {}),
      ...taskRequestOrigin(caller),
      requestedBy: caller.userId,
    });
    if (request.status === "pending")
      this.#options.asked?.(deviceId, downgraded ? { force: true } : undefined);
    return { request, replayed };
  }

  async ask(
    caller: TaskCaller,
    wanted: DeviceNeeds,
    call: {
      readonly tool: string;
      readonly operationKey: string;
      readonly reason?: string | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly hold?: boolean | undefined;
    },
  ): Promise<DeviceNeedAnswer> {
    const admittedAt = Date.now();
    const { hold } = this.#options;
    const held = caller.kind === "run" && hold && call.hold !== false ? { caller, hold } : null;
    const steersAtAdmission = held ? await held.hold.admit(held.caller) : 0;
    const { request, replayed } = await this.open(caller, wanted, {
      id: operationId(caller, call.operationKey, `${call.tool}:${deviceNeedsKey(wanted.needs)}`),
      reason: call.reason,
    });
    const answer = held
      ? await held.hold.wait({
          caller: held.caller,
          result: { requestId: request.id, status: request.status },
          tool: call.tool,
          admittedAt,
          steersAtAdmission,
          limitMs: (await this.#options.longHold?.(held.caller))
            ? requestHoldLimitMs
            : shortRequestHoldMs,
          signal: call.signal ?? new AbortController().signal,
        })
      : null;
    const status = answer ? String(answer.record.status) : request.status;
    const base = { requestId: request.id, replayed };
    switch (status) {
      case "fulfilled":
        // What a device says of its permissions and what its apps say of themselves arrive apart.
        await this.#options.caughtUp?.(
          wanted.deviceId,
          wanted.needs.flatMap((need) =>
            need.kind === "os-permission" ? [needPermission(need)] : [],
          ),
          call.signal,
        );
        return {
          ...base,
          status: "ready",
          text: `${wanted.deviceName} is ready (Request ${request.id}).`,
        };
      case "pending": {
        const next = typeof answer?.record.next === "string" ? ` ${answer.record.next}` : "";
        return {
          ...base,
          status: "pending",
          text: `${wanted.title}. The person was asked in this task (Request ${request.id}).${next}`,
        };
      }
      default:
        return {
          ...base,
          status: status === "declined" ? status : "ended",
          text:
            answer?.text ??
            `${wanted.title}. Request ${request.id} was ${status}. Continue without it.`,
        };
    }
  }
}

export function taskRequestOrigin(caller: TaskCaller): RequestOriginInput {
  if (caller.kind === "run")
    return {
      originatingRunId: caller.claims.runId,
      originatingThreadId: caller.claims.threadId,
    };
  return caller.program.kind === "trigger"
    ? {
        originatingOccurrenceId: caller.program.occurrenceId,
        originatingThreadId: caller.anchor.id,
      }
    : {
        originatingWatchActivationId: caller.program.activationId,
        originatingThreadId: caller.anchor.id,
      };
}

/**
 * The permissions one call needs, as one thing to turn on: every one of them the device last said
 * is off, and always the one that refused it.
 */
export function permissionNeeds(input: {
  readonly deviceId: DeviceId;
  readonly deviceName: string;
  readonly refused: MacPermission;
  readonly also?: readonly MacPermission[] | undefined;
  readonly facts: DeviceFacts | null;
}): DeviceNeeds {
  const { deviceId, deviceName, facts, refused } = input;
  const also: readonly MacPermission[] = computerUseMacPermissions.some(
    (permission) => permission === refused,
  )
    ? computerUseMacPermissions
    : (input.also ?? []);
  const stateOf = (permission: MacPermission): DevicePermissionState =>
    facts?.permissions[permission] ?? "unknown";
  const need = (permission: MacPermission, state: DevicePermissionState) =>
    osPermissionNeed({ deviceId, deviceName }, permission, state);
  const refusedState = stateOf(refused);
  return {
    deviceId,
    deviceName,
    title: `${devicePermissionFeature(refused)} is off on ${deviceName}`,
    needs: [
      // The refusal is newer than what the device last reported.
      need(refused, refusedState === "granted" ? "denied" : refusedState),
      ...also
        .filter((permission) => permission !== refused)
        .map((permission) => [permission, stateOf(permission)] as const)
        .filter(([, state]) => state !== "granted" && state !== "unknown")
        .map(([permission, state]) => need(permission, state)),
    ],
  };
}

/**
 * What a device's own refusal says the person can do about it, or null where there is nothing to
 * ask: its sentence is then the whole answer.
 */
export function refusedDeviceNeeds(input: {
  readonly code: string;
  readonly deviceId: DeviceId;
  readonly deviceName: string;
  readonly capability?: string | undefined;
  readonly permission?: MacPermission | undefined;
  readonly also?: readonly MacPermission[] | undefined;
  readonly facts: DeviceFacts | null;
}): DeviceNeeds | null {
  const { deviceId, deviceName } = input;
  switch (input.code) {
    case "device-asleep":
      return {
        deviceId,
        deviceName,
        title: `Waiting for ${deviceName}`,
        needs: [{ kind: "awake", deviceId, deviceName, settledOn: "device" }],
      };
    case "device-access-off": {
      const capability =
        input.capability === "browser" || input.capability === "files" ? input.capability : "apps";
      return {
        deviceId,
        deviceName,
        title: `Turn on ${deviceCapabilityName(capability)} on ${deviceName}`,
        needs: [{ kind: "switch", deviceId, deviceName, capability, settledOn: "any-client" }],
      };
    }
    case permissionRequiredCode:
      return input.permission ? permissionNeeds({ ...input, refused: input.permission }) : null;
    case "update_required":
      return {
        deviceId,
        deviceName,
        title: `Update Opensteer on ${deviceName}`,
        needs: [{ kind: "update", deviceId, deviceName, settledOn: "device" }],
      };
    default:
      return null;
  }
}
