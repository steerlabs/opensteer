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

function isProvider(value: unknown): value is WorkspaceProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    "views" in value &&
    typeof value.views === "function" &&
    "change" in value &&
    typeof value.change === "function" &&
    (!("checkPersonalLinuxCapacity" in value) ||
      typeof value.checkPersonalLinuxCapacity === "function") &&
    (!("setupPersonalLinux" in value) || typeof value.setupPersonalLinux === "function") &&
    (!("arrivePersonalLinux" in value) || typeof value.arrivePersonalLinux === "function") &&
    (!("verifyPermit" in value) || typeof value.verifyPermit === "function") &&
    (!("wake" in value) || typeof value.wake === "function") &&
    (!("sshWake" in value) || typeof value.sshWake === "function") &&
    (!("browserController" in value) || typeof value.browserController === "function") &&
    (!("register" in value) || typeof value.register === "function")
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
    ...(provider.browserController
      ? { browserController: provider.browserController.bind(provider) }
      : {}),
    // Never a reason not to start.
    ...(typeof provider.secondBrowserController === "function"
      ? { secondBrowserController: provider.secondBrowserController.bind(provider) }
      : {}),
    views: provider.views.bind(provider),
    change: provider.change.bind(provider),
    ...(provider.checkPersonalLinuxCapacity
      ? { checkPersonalLinuxCapacity: provider.checkPersonalLinuxCapacity.bind(provider) }
      : {}),
    ...(provider.setupPersonalLinux
      ? { setupPersonalLinux: provider.setupPersonalLinux.bind(provider) }
      : {}),
    ...(provider.arrivePersonalLinux
      ? { arrivePersonalLinux: provider.arrivePersonalLinux.bind(provider) }
      : {}),
    ...(provider.verifyPermit ? { verifyPermit: provider.verifyPermit.bind(provider) } : {}),
    ...(provider.wake ? { wake: provider.wake.bind(provider) } : {}),
    ...(provider.sshWake ? { sshWake: provider.sshWake.bind(provider) } : {}),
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
