import { CommandRequestStore, RequestStore, type OpensteerStore } from "@opensteer/database";
import { AccessAsk } from "../access/access-ask.js";
import { CommandRequestService } from "../commands/requests.js";
import { minThreadAccessMode, type Thread } from "@opensteer/core";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import type { DeviceServicesTestHarness } from "../devices/device-services.test-support.js";
import type {
  TriggerCapabilityClaims,
  TriggerControlScope,
} from "../triggers/trigger-control-service.js";
import type { AgentCaller, RunCaller } from "./agent-caller.js";
import { DeviceToolHandlers } from "./handlers/devices.js";
import { agentToolHandlers } from "./handlers/index.js";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";

type TriggerScope = TriggerCapabilityClaims<"opensteer-trigger-integration-tools">;

/** The device tools over MCP, with the device services a test built behind them. */
export function createIntegrationMcpFixture(options: {
  readonly platform: Pick<DeviceServicesTestHarness, "database" | "devices">;
  readonly publicUrl?: URL;
  readonly store?: OpensteerStore;
  readonly runTokens: { authenticate(token: string): Promise<RunCapabilityClaims<string>> };
  readonly triggerTokens: { authenticate(token: string): Promise<TriggerScope> };
}) {
  const { database } = options.platform;
  const requests = new RequestStore(database);
  const commands = new CommandRequestService({
    database,
    requests,
    store: new CommandRequestStore(database, requests),
  });
  const devices = new DeviceToolHandlers({
    devices: options.platform.devices,
    access: new AccessAsk(database, () => commands),
    ...(options.store ? { scripts: { store: options.store } } : {}),
  });
  const unavailable = new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("Unexpected product tool");
      },
    },
  );
  const handlers = agentToolHandlers({
    tabs: unavailable as never,
    administration: new Proxy(
      {},
      {
        get: () => {
          throw new Error("Unexpected administration tool");
        },
      },
    ) as never,
    devices,
    product: unavailable as never,
    triggers: unavailable as never,
  });
  return new OpensteerMcpService({
    handlers,
    store: {
      requests: { get: async () => null },
      getThreadForOwner: Reflect.get(unavailable, "getThreadForOwner"),
    } as never,
    callers: {
      authenticate: async (token: string): Promise<AgentCaller> => {
        const run = await options.runTokens.authenticate(token).catch(() => null);
        const claims = run ?? (await options.triggerTokens.authenticate(token));
        if (run && options.store) {
          const thread = await options.store.getThreadForOwner(run.threadId, run.requestedBy);
          if (!thread) throw new Error("Missing task");
          const key = `run:${run.runId}`;
          const { mode } = await options.store.admitExecution({
            ownerUserId: run.requestedBy,
            subject: { kind: "binding", bindingId: key },
          });
          return {
            kind: "run",
            key,
            userId: run.requestedBy,
            accessMode: minThreadAccessMode(mode, thread.accessMode),
            thread,
            claims: run as RunCaller["claims"],
          };
        }
        const thread = {
          id: claims.threadId,

          environmentId: claims.environmentId,
          lineageRootThreadId: claims.threadId,
          accessMode: "full-access",
        } as Thread;
        const base = {
          key: run ? `run:${run.runId}` : `trigger:${(claims as TriggerScope).occurrenceId}`,
          userId: claims.requestedBy,
          accessMode: thread.accessMode,
        };
        return run
          ? { ...base, kind: "run", thread, claims: run as RunCaller["claims"] }
          : {
              ...base,
              kind: "program",
              anchor: thread,
              program: {
                ...claims,
                kind: "trigger",
                aud: "opensteer-trigger-control",
              } as TriggerControlScope & { kind: "trigger" },
            };
      },
    },
  });
}
