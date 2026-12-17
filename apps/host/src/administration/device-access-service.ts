import type {
  RequestId,
  RequestResponse,
  RunId,
  ThreadId,
  TriggerOccurrenceId,
  TriggerWatchActivationId,
  UserId,
} from "@opensteer/core";
import { DeviceIdSchema } from "@opensteer/core";
import type { OpensteerStore, RequestOriginInput } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import type { RunToolScope } from "../agents/run-tool-tokens.js";

export type DeviceAccessRequester =
  | RunToolScope
  | {
      readonly threadId: ThreadId;
      readonly requestedBy: UserId;
      readonly originatingRunId?: RunId;
      readonly originatingOccurrenceId?: TriggerOccurrenceId;
      readonly originatingWatchActivationId?: TriggerWatchActivationId;
    };

interface DeviceAccessServiceOptions {
  readonly store: Pick<OpensteerStore, "requests" | "getDeviceSelfRunnerId">;
  /** Whether a phone's screen can serve this capability now (only apps), beside its own app. */
  readonly deviceOnline?: (id: import("@opensteer/core").DeviceId, capability: string) => boolean;
  readonly runners: Pick<RunnerRegistry, "isRunnerConnected">;
}
export class DeviceAccessService {
  readonly #options: DeviceAccessServiceOptions;
  constructor(options: DeviceAccessServiceOptions) {
    this.#options = options;
  }
  async request(input: {
    readonly callId: string;
    readonly machineId: string;
    readonly access: string;
    readonly reason: string;
    readonly claims: DeviceAccessRequester;
  }) {
    const machineId = DeviceIdSchema.parse(input.machineId);
    const self = await this.#options.store.getDeviceSelfRunnerId(machineId);
    const origin: RequestOriginInput =
      "runId" in input.claims
        ? { originatingRunId: input.claims.runId, originatingThreadId: input.claims.threadId }
        : input.claims.originatingRunId !== undefined
          ? {
              originatingRunId: input.claims.originatingRunId,
              originatingThreadId: input.claims.threadId,
            }
          : input.claims.originatingOccurrenceId !== undefined
            ? {
                originatingOccurrenceId: input.claims.originatingOccurrenceId,
                originatingThreadId: input.claims.threadId,
              }
            : {
                originatingWatchActivationId: input.claims.originatingWatchActivationId!,
                originatingThreadId: input.claims.threadId,
              };
    const created = await this.#options.store.requests.createDeviceAccessRequest(
      {
        callId: input.callId,
        machineId,
        access: input.access,
        reason: input.reason,
        ...origin,
        requestedBy: input.claims.requestedBy,
      },
      // Online when a driver that serves the capability is: the device's own app, or its screen.
      () =>
        (self !== null && this.#options.runners.isRunnerConnected(self)) ||
        (this.#options.deviceOnline?.(machineId, input.access) ?? false),
    );
    return {
      kind: "device.access" as const,
      replayed: created.replayed,
      requestId: created.request.id,
      status: created.request.status,
    };
  }
  async decline(input: {
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly resolvedBy: UserId;
    readonly settlementSessionId?: string;
    readonly response: RequestResponse;
  }) {
    const result = await this.#options.store.requests.declineDeviceAccessRequest(input);
    return result;
  }
}
