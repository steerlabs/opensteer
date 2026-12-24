/** Shared authoring capability. Preparing files never installs an app or connects an account. */
export * from "./contracts/index.ts";
export { detectMcpAccess } from "./implementation/detection.ts";
export { generateCustomApp } from "./implementation/custom.ts";
export {
  rewriteUpstreamFile,
  rewriteUpstreamPackage,
  rewriteUpstreamSource,
} from "./implementation/upstream-source.ts";
