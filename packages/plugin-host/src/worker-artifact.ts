import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";

export function hostWorkerArtifact() {
  const file = (name: string) => fileURLToPath(new URL(`../dist/worker/${name}`, import.meta.url));
  return { module: file("host.js"), wasm: file("esbuild.wasm"), vendor: file("vendor.json") };
}

/** Separate HMAC domains keep even a shared Home master key from making handles portable. */
export function hostCredentialSecret(secret: string) {
  return createHmac("sha256", secret).update("plugin host credential handles").digest("hex");
}
