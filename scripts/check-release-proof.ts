import { readFileSync } from "node:fs";
import { requireReleaseProof } from "../apps/control-plane/src/cloud-computers/home-release-proof.js";

// The Account's own rule, run by the release that made the signature. Without it nobody would see why
// Cloud Computers no longer update.
const [list, proof] = process.argv.slice(2);
if (!list || !proof) {
  console.error("Usage: pnpm exec tsx scripts/check-release-proof.ts RELEASE_JSON SIGNATURE");
  process.exit(2);
}
try {
  requireReleaseProof(readFileSync(list), JSON.parse(readFileSync(proof, "utf8")));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
