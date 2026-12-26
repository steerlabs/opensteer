import { readFileSync } from "node:fs";

// The Account's own rule, run by the release that made the signature. Without it nobody would see why
// Cloud Computers no longer update.
const usage = "Usage: pnpm exec tsx scripts/check-release-proof.ts RELEASE_JSON SIGNATURE";
const [list, proof] = process.argv.slice(2);
if (process.argv.includes("--help")) console.log(usage);
else if (!list || !proof) {
  console.error(usage);
  process.exitCode = 2;
} else {
  // Loaded only here, so that --help answers at once.
  const { requireReleaseProof } =
    await import("../apps/control-plane/src/cloud-computers/home-release-proof.js");
  try {
    requireReleaseProof(readFileSync(list), JSON.parse(readFileSync(proof, "utf8")));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
