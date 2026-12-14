import { describe, expect, it } from "vitest";
import {
  RunnerIntegrationsModuleSchema,
  runnerComputerUseNeedsInputSeat,
  runnerIntegrationsProtocolVersion,
  runnerOffersProtectedInputFeature,
  runnerSupportsComputerUse,
  type ComputerUseBridgeDriver,
} from "@opensteer/protocol";
import {
  v12WireCapabilities,
  v12WireResults,
} from "@opensteer/protocol/test-support/computer-use-driver-wire";
import {
  createDesktopAppProvider,
  desktopComputerUseNoInputSentence,
  desktopComputerUseUnsupportedSentence,
  desktopOperationStates,
} from "./desktop-app-provider.js";
import { portableDriverDescriptor, portableDriverStreamsVideo } from "./prepare.js";
import { computerAppProviders } from "./registry.js";

const { blocks, ...remedy } = v12WireResults.hello.remedies[0]!;
const elevated = { ...remedy, blocks: [...blocks] };

function driver(overrides: Partial<ComputerUseBridgeDriver> = {}): ComputerUseBridgeDriver {
  return {
    protocolVersion: 12,
    capabilities: v12WireCapabilities.windows,
    remedies: [],
    session: "interactive",
    seat: null,
    ...overrides,
  } as ComputerUseBridgeDriver;
}

describe("desktop computer use on Windows and Linux", () => {
  it("keeps viewing ready when only acting is blocked, and names the remedy as a code", () => {
    const state = desktopOperationStates(driver({ remedies: [elevated] }));
    expect(state("observe")).toEqual({ detail: null, remedy: null, state: "ready" });
    expect(state("act")).toEqual({
      detail: elevated.detail,
      // No macOS grant names this; older Hosts read the sentence, newer ones the code.
      remedy: null,
      remedyCode: "windows-elevated-target",
      state: "permission-required",
    });
  });

  it("says a view-only desktop cannot be operated instead of asking for a grant", () => {
    const state = desktopOperationStates(
      driver({ capabilities: v12WireCapabilities.linuxX11ViewOnly }),
    );
    expect(state("observe").state).toBe("ready");
    expect(state("act")).toEqual({
      detail: desktopComputerUseNoInputSentence,
      remedy: null,
      state: "unavailable",
    });
  });

  it("reports a locked or secure desktop as unavailable for every operation, with its code", () => {
    for (const session of ["locked", "secure-desktop"] as const) {
      const state = desktopOperationStates(driver({ session }));
      expect(state("observe")).toMatchObject({
        remedyCode: "desktop-session-locked",
        state: "unavailable",
      });
      expect(state("act").state).toBe("unavailable");
    }
  });

  it("reports nothing without the desktop app, and is registered only beside its bridge", async () => {
    const provider = createDesktopAppProvider();
    expect(provider.platforms).toEqual(["win32", "linux"]);
    for (const operation of await provider.inspect())
      expect(operation).toMatchObject({
        detail: desktopComputerUseUnsupportedSentence,
        state: "unavailable",
      });
    expect(
      computerAppProviders("win32", {}).some(({ platforms }) => platforms.includes("win32")),
    ).toBe(false);
    expect(
      computerAppProviders("win32", { desktopDriver: async () => driver() }).some(({ platforms }) =>
        platforms.includes("win32"),
      ),
    ).toBe(true);
  });

  it("never advertises background input or an Apple feature for Windows or Linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      const computerUseDriver = portableDriverDescriptor(platform, driver());
      expect(computerUseDriver).toMatchObject({
        protocolVersion: 12,
        backgroundControl: false,
        sharedDesktopInput: true,
      });
      // Even a descriptor that claims them is read without them.
      const module = RunnerIntegrationsModuleSchema.parse({
        platform,
        protocolVersion: runnerIntegrationsProtocolVersion,
        computerUseVersion: 2,
        computerUseDriver,
        loginText: 1,
        passwordSignIn: 2,
        cardUse: 1,
      });
      expect(runnerSupportsComputerUse(module)).toBe(true);
      expect(runnerComputerUseNeedsInputSeat(module)).toBe(true);
      for (const feature of ["loginText", "passwordSignIn", "cardUse"] as const)
        expect(runnerOffersProtectedInputFeature(module, feature)).toBe(false);
    }
  });

  it("promises window video only when the desktop's driver streams it", () => {
    const capabilities = v12WireCapabilities.windows;
    const streaming = driver({
      capabilities: { ...capabilities, capture: { ...capabilities.capture, video: true } },
    });
    const still = driver({
      capabilities: { ...capabilities, capture: { ...capabilities.capture, video: false } },
    });
    expect(portableDriverStreamsVideo(streaming)).toBe(true);
    expect(portableDriverStreamsVideo(still)).toBe(false);
    expect(portableDriverStreamsVideo(undefined)).toBe(false);
    for (const platform of ["win32", "linux"] as const) {
      // The Host reads the same window video and display profile it reads for a Mac.
      const module = RunnerIntegrationsModuleSchema.parse({
        platform,
        protocolVersion: runnerIntegrationsProtocolVersion,
        computerUseVersion: 2,
        computerUseDriver: portableDriverDescriptor(platform, streaming),
        macWindowVideoVersion: 1,
        displayProfile: 1,
      });
      expect(module).toMatchObject({ macWindowVideoVersion: 1, displayProfile: 1 });
    }
  });
});
