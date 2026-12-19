import { computerUseHelperProtocolVersion } from "@opensteer/protocol";
import { computerUseHelperSocketPath } from "../helper-paths.js";
import type { MacComputerUseStrategy } from "./strategy.js";

export { macHelperDriverDescription, macHelperParams, macHelperRefusal } from "../helper-client.js";

/**
 * macOS: the Swift helper. It keeps its own protocol, its socket, its
 * signature checks, its install and its Locked Use; the v11 ↔ v12 adapter in
 * `helper-client.ts` refuses anything only a Windows or Linux driver reads
 * before it reaches Swift, and describes the helper in v12 terms for readers
 * that ask.
 */
export function macosComputerUseStrategy(homeDirectory?: string): MacComputerUseStrategy {
  return {
    kind: "macos-helper",
    platform: "darwin",
    backend: "macos",
    protocolVersion: computerUseHelperProtocolVersion,
    endpoint: computerUseHelperSocketPath(homeDirectory),
  };
}
