import { asRemoteAccessStep } from "../access/remote-access-operation.test-support.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createId, type ComputerFolder } from "@opensteer/core";
import { hostApiVersion, hostApiVersionHeader } from "@opensteer/deployment-authority";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import {
  PersonalRemoteAccessStatusSchema,
  type ConfigurePersonalRemoteAccessRequest,
  type DeviceInitialAccess,
  type RunnerModuleName,
} from "@opensteer/protocol";
import type { MachineAccessHost } from "./machine-access.test-support.js";
import { startPersonalRuntime } from "./personal-startup.test-support.js";

export const nativeFsHelperBinary = resolve(
  "apps/runner/native-fs-helper/opensteer-native-fs-test",
);

export async function createMachineAccessDatabase(serverUrl: string) {
  return cloneTestDatabase("host", { serverUrl });
}

export async function configurePersonalRemoteAccess(
  host: Pick<MachineAccessHost, "runtime" | "ownerHeaders">,
  input: ConfigurePersonalRemoteAccessRequest,
) {
  // As the Mac app sends it: the step of the person's admitted request for this mode (AD10).
  const response = await asRemoteAccessStep(
    host.runtime.store.database,
    input.mode,
    () =>
      host.runtime.app.inject({
        method: "PUT",
        url: "/v1/personal-remote-access",
        headers: { ...host.ownerHeaders, [hostApiVersionHeader]: String(hostApiVersion) },
        payload: input,
      }),
    input.routeOrigin,
  );
  if (response.statusCode !== 200)
    throw new Error(`Remote access configuration failed: ${response.body}`);
  return PersonalRemoteAccessStatusSchema.parse(response.json());
}

/**
 * A change that needs the person present (adding a device, turning on something agents may use)
 * is made by a person: the fixture's owner sessions are the machine's own unattended claim, which
 * never is, so the person signing in moments ago stands in for them.
 */
export async function ownerSignedInMomentsAgo(
  host: Pick<MachineAccessHost, "store" | "ownerId">,
): Promise<void> {
  await host.store.database
    .updateTable("authSessions")
    .set({ signedInAt: new Date() })
    .where("userId", "=", host.ownerId)
    .execute();
}

/**
 * A computer the person adds for their agents, as setup leaves it: "Let agents use" on, with
 * Browser, Apps, Files and tasks allowed (tasks run where all files are). A new device starts off;
 * setup is where the person turns it on.
 */
const addedForAgents: DeviceInitialAccess = { use: true, browser: true, apps: true, files: true };

export async function enrollmentToken(
  host: Pick<MachineAccessHost, "api"> & Partial<Pick<MachineAccessHost, "store" | "ownerId">>,
  input: {
    readonly allowedModules: readonly RunnerModuleName[];
    readonly idempotencyKey: string;
    readonly name: string;
    /** What the person turns on while adding it; omitted: `addedForAgents`. */
    readonly access?: DeviceInitialAccess;
  },
) {
  if (host.store && host.ownerId)
    await ownerSignedInMomentsAgo({ ...host, store: host.store, ownerId: host.ownerId });
  const response = await host.api["commands.dispatch"]({
    type: "runner.enrollment.createLocal",
    ...input,
    access: input.access ?? addedForAgents,
    allowedModules: [...input.allowedModules],
  });
  if (!response.ok) throw new Error(response.error.message);
  if (response.data.type !== "runner.enrollment.createLocal")
    throw new Error("Runner enrollment receipt mismatch");
  return response.data.token;
}

export async function startPersonalMachineHost(input: {
  readonly databaseUrl: string;
  readonly agentHome?: ComputerFolder;
  readonly remoteAccess?: boolean;
  readonly browser?: Parameters<typeof startPersonalRuntime>[0]["browser"];
}): Promise<MachineAccessHost> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "personal-machines-")));
  let personal: Awaited<ReturnType<typeof startPersonalRuntime>> | undefined;
  try {
    const owned = await ownTestDatabaseProducer(input.databaseUrl, async () => {
      const runtime = await startPersonalRuntime({
        databaseUrl: input.databaseUrl,
        agentHome: input.agentHome ?? {
          computerId: createId("runner"),
          path: join(directory, "home"),
        },
        ...(input.browser ? { browser: input.browser } : {}),
      });
      return { runtime, close: () => runtime.close() };
    });
    personal = owned.runtime;
    const current = personal;
    const settings = await current.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const host: MachineAccessHost = {
      api: current.api,
      ownerId: settings.ownerId,
      hostingComputerId: current.agentHome.computerId,
      agentHome: current.agentHome,
      origin: current.hostOrigin,
      config: current.config,
      remoteAccess: input.remoteAccess ?? false,
      hostPort: Number(current.hostOrigin.port),
      get ownerHeaders() {
        return {
          cookie: current.sessionCookie,
          origin: current.hostOrigin.origin,
          [hostApiVersionHeader]: String(hostApiVersion),
        };
      },
      get runtime() {
        return current.host;
      },
      get store() {
        return current.host.store;
      },
      async close() {
        try {
          await current.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    };
    await ownerSignedInMomentsAgo(host);
    if (input.remoteAccess)
      await configurePersonalRemoteAccess(host, {
        schemaVersion: 1,
        mode: "private",
        routeOrigin: "https://personal.machine-access.test",
      });
    return host;
  } catch (error) {
    try {
      await personal?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }
}
