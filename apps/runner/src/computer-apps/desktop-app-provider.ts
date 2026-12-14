import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition } from "@opensteer/integration-core/computer-app";
import {
  desktopSessionProblem,
  driverCanAct,
  driverCanView,
  permissionRemedyLegacyRemedy,
  type ComputerUseBridgeDriver,
  type PermissionRemedy,
  type PermissionRemedyBlock,
} from "@opensteer/protocol";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import { macosAppDefinitionId } from "./macos-app-provider.js";
import {
  ComputerAppError,
  type ComputerAppOperationInspection,
  type ComputerAppProvider,
  type ComputerAppValue,
} from "./provider.js";

/**
 * Desktop computer use keeps its one catalog id on every OS: `macos-app` is the
 * id every approval, connection and grant already names, so a Windows or Linux
 * computer's apps are approved under it too rather than under a second id
 * older clients could not read.
 */
export const desktopAppDefinitionId = macosAppDefinitionId;

export const desktopComputerUseUnsupportedSentence =
  "Computer use needs the Opensteer desktop app.";
export const desktopComputerUseNoInputSentence =
  "Opensteer can see these apps but cannot operate them.";
export const desktopComputerUseNoCaptureSentence = "Opensteer cannot see the desktop.";
const desktopComputerUseProbeFailedSentence =
  "Computer use could not read what the desktop allows.";
const desktopComputerUseWaitingSentence =
  "Waiting for the Opensteer desktop app to describe its computer use.";

export interface DesktopAppProviderOptions {
  /**
   * The bridge's v12 driver description, read through `permissions.get`; absent
   * when this Runner has no bridge at all, which is a computer without the
   * desktop app rather than one whose permissions are denied.
   */
  readonly driver?: () => Promise<ComputerUseBridgeDriver | undefined>;
}

/**
 * Computer use on a Windows or Linux computer, as `runner.integrations.status`
 * sees it.
 *
 * Readiness is per operation and honest about each: `observe` needs capture,
 * `act` needs an input route. A desktop that can be seen but not operated —
 * a view-only X11 session, a Wayland portal whose remote-control consent was
 * declined, a target running as administrator — stays ready for viewing and
 * says what `act` needs. Nothing here promises background input: a Windows or
 * Linux driver acts through the person's own pointer and keyboard, which the
 * Host leases one task at a time.
 *
 * Like the Mac provider it cannot be invoked: observe and act travel on the
 * computer-use frame with the app and access the Host resolved.
 */
export function createDesktopAppProvider(
  options: DesktopAppProviderOptions = {},
): ComputerAppProvider {
  const probe = options.driver;
  return {
    definitionId: desktopAppDefinitionId,
    platforms: ["win32", "linux"],

    async inspect(): Promise<readonly ComputerAppOperationInspection[]> {
      const state = await readState(probe);
      return operationNames().map((operation) => ({ ...state(operation), operation }));
    },

    invoke(): Promise<ComputerAppValue> {
      return Promise.reject(
        new ComputerAppError("unsupported", "Computer use operations do not go through invoke."),
      );
    },
  };
}

type OperationState = Omit<ComputerAppOperationInspection, "operation">;
type OperationStates = (operation: string) => OperationState;

async function readState(
  probe: (() => Promise<ComputerUseBridgeDriver | undefined>) | undefined,
): Promise<OperationStates> {
  if (!probe)
    return () => ({
      detail: desktopComputerUseUnsupportedSentence,
      remedy: null,
      state: "unavailable",
    });
  let driver: ComputerUseBridgeDriver | undefined;
  try {
    driver = await probe();
  } catch (error) {
    const detail =
      error instanceof ComputerUseBridgeError
        ? error.message
        : desktopComputerUseProbeFailedSentence;
    return () => ({ detail, remedy: null, state: "unavailable" });
  }
  if (!driver)
    return () => ({
      detail: desktopComputerUseWaitingSentence,
      remedy: null,
      state: "unavailable",
    });
  return desktopOperationStates(driver);
}

/** What each operation's row says for one driver description; exported for the tests. */
export function desktopOperationStates(driver: ComputerUseBridgeDriver): OperationStates {
  const sessionProblem =
    driver.session === "interactive" || driver.session === "locked-available"
      ? null
      : desktopSessionProblem(driver.session, driver.capabilities.backend);
  if (sessionProblem)
    return () => ({
      detail: sessionProblem,
      remedy: null,
      // A locked or secure desktop is said as a code too, so no reader parses the sentence.
      ...(driver.session === "locked" || driver.session === "secure-desktop"
        ? { remedyCode: "desktop-session-locked" as const }
        : {}),
      state: "unavailable",
    });
  const view = driverCanView(driver.capabilities, driver.remedies)
    ? ready()
    : driver.capabilities.capture.scopes.length === 0
      ? ({
          detail: desktopComputerUseNoCaptureSentence,
          remedy: null,
          state: "unavailable",
        } as const)
      : blocked(driver.remedies, "capture");
  const act =
    view.state !== "ready"
      ? view
      : driver.capabilities.input.scope === "none"
        ? ({
            detail: desktopComputerUseNoInputSentence,
            remedy: null,
            state: "unavailable",
          } as const)
        : driverCanAct(driver.capabilities, driver.remedies)
          ? ready()
          : blocked(driver.remedies, "input");
  return (operation) => (operation === "act" ? act : view);
}

function ready(): OperationState {
  return { detail: null, remedy: null, state: "ready" };
}

function blocked(
  remedies: readonly PermissionRemedy[],
  part: PermissionRemedyBlock,
): OperationState {
  const remedy = remedies.find((candidate) => candidate.blocks.includes(part));
  return {
    detail: remedy?.detail ?? desktopComputerUseProbeFailedSentence,
    // Only the remedies an older Host has a name for travel as one; the sentence says the rest.
    remedy: remedy ? permissionRemedyLegacyRemedy(remedy.code) : null,
    ...(remedy ? { remedyCode: remedy.code } : {}),
    state: "permission-required",
  };
}

function operationNames(): readonly string[] {
  const definition = getDeviceDefinition(desktopAppDefinitionId);
  if (!definition || !isComputerAppDefinition(definition)) return [];
  return definition.config.operations.map(({ name }) => name);
}
