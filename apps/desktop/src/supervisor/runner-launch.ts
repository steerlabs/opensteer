import {
  harnessCatalog,
  harnessExecutableEnvironmentVariable,
  shipsHarnessRuntimeBytes,
} from "@opensteer/core";
import { nodeTrustEnvironment } from "../../../../deploy/container/opensteer-node-trust.mjs";
import type { DesktopConfiguration } from "../config.js";
import type { VerifiedPersonalRuntimeRelease } from "../releases/personal-runtime-release.js";
import type { PersonalDeploymentManifest } from "../secrets/personal-deployment-store.js";
import type { DesktopLocalRunnerTarget } from "./local-runner-authority.js";
import type { PersonalLocalBrowserHandle } from "./personal-local-runtime.js";

export function runnerRuntime(release: VerifiedPersonalRuntimeRelease) {
  return {
    agentSkillsDirectory: release.assets.agentSkills,
    browserHarnessExecutable: release.entrypoints.browserHarness,
    harnessExecutables: release.harnesses,
    nodeExecutable: release.entrypoints.node,
  };
}

type RunnerRole =
  | {
      readonly kind: "main";
      readonly manifest: Pick<
        PersonalDeploymentManifest,
        "hostPort" | "environmentId" | "runnerId" | "name"
      >;
      readonly entrypoints: Pick<
        VerifiedPersonalRuntimeRelease["entrypoints"],
        "nativeFsHelper" | "runner"
      >;
      readonly browser: PersonalLocalBrowserHandle;
    }
  | {
      readonly kind: "local";
      readonly target: DesktopLocalRunnerTarget;
      readonly config: DesktopConfiguration;
      readonly homeDirectory: string;
      readonly name: string;
      readonly browser: PersonalLocalBrowserHandle | undefined;
    };

/** Both roles run on this computer. Only its own Home supplies a fixed identity and loopback route. */
export function runnerLaunch(
  input: RunnerRole & {
    readonly appVersion: string | null | undefined;
    readonly baseEnvironment: Readonly<Record<string, string>>;
    readonly computerUse: { readonly token: string; readonly url: URL } | null | undefined;
    readonly dataDirectory: string;
    readonly runtime: ReturnType<typeof runnerRuntime>;
    readonly enrollmentToken: string | null | undefined;
  },
) {
  const { browser, computerUse, enrollmentToken, runtime } = input;
  const role =
    input.kind === "main"
      ? {
          OPENSTEER_DEPLOYMENT_KIND: "personal",
          OPENSTEER_ENVIRONMENT_ID: input.manifest.environmentId,
          OPENSTEER_HOST_URL: `http://127.0.0.1:${input.manifest.hostPort}`,
          OPENSTEER_MODE: "production",
          OPENSTEER_NATIVE_FS_HELPER: input.entrypoints.nativeFsHelper,
          OPENSTEER_RUNNER_ID: input.manifest.runnerId,
          OPENSTEER_RUNNER_NAME: input.manifest.name,
        }
      : {
          HOME: input.homeDirectory,
          OPENSTEER_DEPLOYMENT_KIND: input.target.deploymentShape.kind,
          OPENSTEER_HOST_URL: new URL(input.target.hostUrl).toString(),
          OPENSTEER_MODE: input.config.mode,
          OPENSTEER_NATIVE_FS_HELPER: input.config.localExecution.nativeFsHelperBinary,
          OPENSTEER_RUNNER_NAME: input.name,
        };
  return {
    arguments: [],
    component: "runner" as const,
    cwd: input.dataDirectory,
    executable:
      input.kind === "main"
        ? input.entrypoints.runner
        : input.config.localExecution.runnerWorkerPath,
    environment: nodeTrustEnvironment(
      {
        ...input.baseEnvironment,
        ...role,
        ...(input.appVersion ? { OPENSTEER_APP_VERSION: input.appVersion } : {}),
        ...(browser
          ? {
              OPENSTEER_BROWSER_BRIDGE_URL: browser.url.toString(),
              OPENSTEER_BROWSER_RUNTIME_ID: browser.runtimeId,
              ...(browser.signIn ? { OPENSTEER_BROWSER_SIGN_IN: "1" } : {}),
              ...(browser.personFill ? { OPENSTEER_BROWSER_PERSON_FILL: "1" } : {}),
            }
          : {}),
        ...(computerUse ? { OPENSTEER_COMPUTER_USE_BRIDGE_URL: computerUse.url.toString() } : {}),
        OPENSTEER_AGENT_SKILLS_DIRECTORY: runtime.agentSkillsDirectory,
        OPENSTEER_BROWSER_HARNESS: runtime.browserHarnessExecutable,
        // Installed engines are found on the computer by the Runner itself.
        ...Object.fromEntries(
          harnessCatalog
            .filter(shipsHarnessRuntimeBytes)
            .map((entry) => [
              harnessExecutableEnvironmentVariable(entry.kind),
              runtime.harnessExecutables[entry.kind],
            ]),
        ),
        OPENSTEER_NODE_EXECUTABLE: runtime.nodeExecutable,
        OPENSTEER_RUNNER_DATA_DIR: input.dataDirectory,
        OPENSTEER_RUNNER_KIND: input.kind,
        OPENSTEER_RUNNER_MODULES: [
          "agents",
          ...(browser ? ["browser"] : []),
          "integrations",
          // Messages uses the same helper as computer use.
          ...(computerUse ? ["messaging"] : []),
          "shell",
        ].join(","),
      },
      { environmentInputs: "drop" },
    ),
    // Stdin for the main process, a private worker message for a device.
    secretInput: {
      ...(browser ? { OPENSTEER_BROWSER_BRIDGE_TOKEN: browser.bridgeToken } : {}),
      ...(computerUse ? { OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: computerUse.token } : {}),
      ...(enrollmentToken ? { OPENSTEER_RUNNER_ENROLLMENT_TOKEN: enrollmentToken } : {}),
    },
  };
}
