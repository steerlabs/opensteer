import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { appStoreConnect } from "./app-store-connect.mjs";

const app = "6790934479";
const automatic = "Internal Testers (Automatic)";
const manual = "Internal Testers";

function resourceId(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9-]+$/u.test(value))
    throw Error("Invalid Apple resource ID");
  return value;
}

async function internalGroups(request) {
  const { data, links } = await request(`apps/${app}/betaGroups?limit=200`);
  if (links?.next) throw Error("Incomplete TestFlight group list");
  async function group(name, allBuilds) {
    const matches = data.filter(
      (entry) => entry.attributes.name === name && entry.attributes.isInternalGroup === true,
    );
    if (matches.length > 1) throw Error(`Ambiguous internal group ${name}`);
    const match = matches[0];
    if (!match || match.attributes.hasAccessToAllBuilds !== allBuilds) return;
    const id = resourceId(match.id);
    // Only request relationship IDs. No tester names or email addresses are needed.
    const testers = await request(`betaGroups/${id}/relationships/betaTesters?limit=1`);
    if (testers.data.length) return id;
  }
  const autoId = await group(automatic, true);
  const manualId = await group(manual, false);
  if (!autoId && !manualId)
    throw Error(
      `No populated internal group named ${automatic} or ${manual} with the expected distribution settings`,
    );
  return { autoId, manualId };
}

async function findBuild(request, version, number, submittedAt) {
  const { data, included, links } = await request(
    `builds?filter[app]=${app}&filter[preReleaseVersion.platform]=IOS&filter[preReleaseVersion.version]=${version}&filter[version]=${number}&include=preReleaseVersion,buildBetaDetail,betaGroups&limit[betaGroups]=50`,
  );
  const matches = data.filter((build) => {
    const release = included?.find(
      (record) =>
        record.type === "preReleaseVersions" &&
        record.id === build.relationships?.preReleaseVersion?.data?.id,
    );
    return (
      build.attributes.version === number &&
      release?.attributes.platform === "IOS" &&
      release.attributes.version === version
    );
  });
  if (links?.next || matches.length > 1) throw Error("Ambiguous App Store Connect build");
  const build = matches[0];
  if (!build) return;
  const { processingState, expired, uploadedDate } = build.attributes;
  // An unsuccessful EAS command could also mean a duplicate build number.
  if (submittedAt && !(Date.parse(uploadedDate) >= Date.parse(submittedAt))) {
    throw Error("The matching Apple build predates this submission or has no upload date");
  }
  const state = included.find(
    (record) =>
      record.type === "buildBetaDetails" &&
      record.id === build.relationships?.buildBetaDetail?.data?.id,
  )?.attributes.internalBuildState;
  if (
    expired ||
    !["PROCESSING", "VALID"].includes(processingState) ||
    ["PROCESSING_EXCEPTION", "EXPIRED"].includes(state)
  ) {
    throw Error(
      `Cannot distribute ${version} (${number}): ${expired ? "expired" : processingState + " / " + state}`,
    );
  }
  return {
    id: resourceId(build.id),
    processingState,
    state,
    groups: build.relationships.betaGroups?.data ?? [],
  };
}

function transient(error) {
  return (
    [404, 409, 429].includes(error.status) ||
    error.status >= 500 ||
    error.name === "TimeoutError" ||
    (error instanceof TypeError && error.message === "fetch failed")
  );
}

// A completed upload can be visible to GET before Apple accepts the relationship POST.
// Re-read membership on every attempt, including after an ambiguous network failure.
export async function distribute(
  version,
  number,
  request,
  { wait = sleep, submittedAt, onUploaded, log = console.log } = {},
) {
  if (!/^\d+\.\d+\.\d+$/u.test(version ?? "") || !/^[1-9]\d*$/u.test(number ?? ""))
    throw Error("Expected an iOS marketing version and numeric build number");
  let groups;
  let uploaded = false;
  let posted = false;
  let readyChecks = 0;
  let reason = "build still processing or not visible";
  // If EAS lost its connection, the submission may still be queued at Expo.
  const minutes = submittedAt ? 60 : 10;
  const deadline = Date.now() + minutes * 60_000;
  for (let attempt = 0; attempt <= minutes * 2; attempt++) {
    let delay = Math.min(5 * 2 ** attempt, 30);
    try {
      const build = await findBuild(request, version, number, submittedAt);
      // Apple can acknowledge the exact IPA long before processing or compliance clears.
      // Preserve that receipt even if this verification run never reaches distribution.
      if (build && !uploaded) {
        onUploaded?.();
        uploaded = true;
      }
      if (
        build?.state &&
        !["PROCESSING", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(build.state)
      ) {
        throw Error(`Cannot distribute ${version} (${number}): ${build.state}`);
      }
      if (build?.processingState === "VALID" && build.state && build.state !== "PROCESSING") {
        groups ??= await internalGroups(request);
        const { autoId, manualId } = groups;
        const assigned = manualId && build.groups.some((group) => group.id === manualId);
        // Apple grants automatic groups every build, even when absent from betaGroups.
        if (build.state === "IN_BETA_TESTING" && (autoId || assigned))
          return assigned ? manual : automatic;
        // Give automatic distribution time to take effect before using the original group.
        readyChecks++;
        if (manualId && !assigned && !posted && (!autoId || readyChecks > 3)) {
          await request(`builds/${build.id}/relationships/betaGroups`, "POST", [
            { type: "betaGroups", id: manualId },
          ]);
          posted = true;
        }
        reason = "waiting for Apple to confirm Internal Testers access and active testing";
      }
    } catch (error) {
      if (!transient(error)) throw error;
      reason = error.message;
      if (error.retryAfter > delay) delay = error.retryAfter;
    }
    if (attempt === minutes * 2 || Date.now() + delay * 1000 > deadline) break;
    log(`TestFlight ${version} (${number}): ${reason}. Checking again in ${delay}s.`);
    await wait(delay * 1000);
  }
  throw Error(
    `TestFlight ${version} (${number}) not confirmed: ${reason}. Check the EAS submission and retry distribution for the existing build.`,
  );
}

if (import.meta.main) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("Usage: VERSION=X.Y.Z BUILD_NUMBER=N node .github/scripts/ios-testflight.mjs");
  } else {
    const { VERSION, BUILD_NUMBER, UNCONFIRMED_SINCE, GITHUB_OUTPUT } = process.env;
    const group = await distribute(VERSION, BUILD_NUMBER, appStoreConnect(), {
      submittedAt: UNCONFIRMED_SINCE,
      onUploaded() {
        if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, "upload_confirmed=true\n");
      },
    });
    console.log(`Verified ${group} access to Opensteer ${VERSION} (${BUILD_NUMBER}).`);
  }
}
