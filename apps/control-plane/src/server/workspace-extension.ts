import { isPromise } from "node:util/types";
import type {
  WorkspaceExtensionV1,
  WorkspaceProvider,
} from "../cloud-computers/workspace-provider.js";
import { releasedRunner } from "../cloud-computers/home-releases.js";
import type { ControlPlaneConfig } from "../config.js";
import { ControlPlaneError } from "./errors.js";
import type { ControlPlaneDependencies } from "./runtime.js";

// An operator mounts this file read-only. Keep the runtime import out of the
// public bundle and never accept a module specifier from configuration.
const entrypoint = "file:///var/run/opensteer-account-extension/workspace-v1.mjs";
type LoadExtension = (url: typeof entrypoint) => Promise<unknown>;
const loadExtension: LoadExtension = (url) => import(/* @vite-ignore */ url);

/** Errors at this boundary must not include the module's messages, causes or stack. */
export class WorkspaceExtensionError extends Error {}

async function loadVersionOne(load: LoadExtension): Promise<WorkspaceExtensionV1> {
  try {
    const module = await load(entrypoint);
    if (
      typeof module === "object" &&
      module !== null &&
      "apiVersion" in module &&
      module.apiVersion === 1 &&
      "open" in module &&
      typeof module.open === "function"
    ) {
      return module as WorkspaceExtensionV1;
    }
  } catch {
    throw new WorkspaceExtensionError("Could not load the Account workspace extension.");
  }
  throw new WorkspaceExtensionError("Account workspace extension does not implement API 1.");
}

type OptionalMethod = Exclude<keyof WorkspaceProvider, "change" | "deviceExit" | "views">;
/**
 * Every one of them. A provider's method that is missing here does not compile, so none is lost.
 * False: anything else under that name is left out, and never a reason not to start.
 */
const optionalMethods = Object.entries({
  arrivePersonalLinux: true,
  browserController: true,
  browserSourceOwner: true,
  checkPersonalLinuxCapacity: true,
  computerUsage: true,
  machine: true,
  register: true,
  secondBrowserController: false,
  publicBrowserController: false,
  setAccountStopped: true,
  setComputerPlan: true,
  setupPersonalLinux: true,
  sshWake: true,
  verifyPermit: true,
  wake: true,
} satisfies Record<OptionalMethod, boolean>) as [OptionalMethod, boolean][];

function isProvider(value: unknown): value is WorkspaceProvider {
  if (typeof value !== "object" || value === null) return false;
  const methods = value as Partial<Record<keyof WorkspaceProvider, unknown>>;
  return (
    typeof methods.views === "function" &&
    typeof methods.change === "function" &&
    optionalMethods.every(
      ([name, required]) => !required || !(name in methods) || typeof methods[name] === "function",
    )
  );
}

/** Route registration runs synchronously during server construction. Bind the
 * provider methods to their original instance so class private fields work. */
function withSafeRegistration(provider: WorkspaceProvider): WorkspaceProvider {
  const { register } = provider;
  if (!register) return provider;
  return {
    ...(provider.deviceExit === true && provider.browserController
      ? { deviceExit: true as const }
      : {}),
    views: provider.views.bind(provider),
    change: provider.change.bind(provider),
    ...Object.fromEntries(
      optionalMethods.flatMap(([name]) => {
        const method: unknown = provider[name];
        return typeof method === "function" ? [[name, method.bind(provider)]] : [];
      }),
    ),
    register(app) {
      try {
        const result: unknown = register.call(provider, app);
        if (!isPromise(result)) return;
        // An async hook cannot hold up the caller. Consume its rejection and
        // refuse startup before the server can expose an incomplete API.
        void result.catch(() => {});
      } catch {
        throw new WorkspaceExtensionError("Could not register Account workspace routes.");
      }
      throw new WorkspaceExtensionError(
        "Account workspace route registration must be synchronous.",
      );
    },
  };
}

/** Selection never reads the mount. Only the post-migration factory loads code. */
export function workspaceDependencies(
  config: Pick<ControlPlaneConfig, "publicOrigin" | "cloudComputers">,
  version: string | undefined,
  load: LoadExtension = loadExtension,
): Pick<ControlPlaneDependencies, "workspaces"> {
  if (version === undefined) return {};
  if (version !== "1")
    throw new WorkspaceExtensionError("Unsupported OPENSTEER_ACCOUNT_WORKSPACE_API.");
  if (!config.cloudComputers)
    throw new WorkspaceExtensionError("Account workspace extensions require Cloud Computers.");

  const origin = config.publicOrigin.origin;
  const settings = config.cloudComputers;
  return {
    workspaces: async (database, arrivingAgentHome) => {
      const extension = await loadVersionOne(load);
      try {
        const opening = extension.open({
          database,
          origin,
          ControlPlaneError,
          releasedRunner: (db, id, archive) => releasedRunner(db, settings, id, archive),
          ...(arrivingAgentHome ? { arrivingAgentHome } : {}),
        });
        if (isPromise(opening)) {
          const provider = await opening;
          if (isProvider(provider)) return withSafeRegistration(provider);
        }
      } catch {
        throw new WorkspaceExtensionError("Could not open the Account workspace extension.");
      }
      throw new WorkspaceExtensionError(
        "Account workspace extension returned an invalid provider.",
      );
    },
  };
}
