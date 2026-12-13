import { fileURLToPath } from "node:url";

export function hostWorkerArtifact() {
  const file = (name: string) => fileURLToPath(new URL(`../dist/worker/${name}`, import.meta.url));
  return { module: file("host.js"), wasm: file("esbuild.wasm"), vendor: file("vendor.json") };
}
