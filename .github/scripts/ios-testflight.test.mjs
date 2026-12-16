import assert from "node:assert/strict";
import { test } from "node:test";
import { distribute } from "./ios-testflight.mjs";

const automatic = "Internal Testers (Automatic)";
const manual = "Internal Testers";
const submission = "2026-12-16T18:00:00Z";
const http = (status, retryAfter) => Object.assign(Error(`HTTP ${status}`), { status, retryAfter });
function group(name, all, internal = true) {
  return {
    id: all ? "auto" : "manual",
    attributes: { name, isInternalGroup: internal, hasAccessToAllBuilds: all },
  };
}
const both = [group(automatic, true), group(manual, false)];

function build({
  state = "READY_FOR_BETA_TESTING",
  assigned = false,
  processingState = "VALID",
  expired = false,
  platform = "IOS",
  version = "0.1.945",
  number = "15",
} = {}) {
  return {
    data: [
      {
        id: "ipa",
        attributes: {
          version: number,
          uploadedDate: "2026-12-16T18:38:00Z",
          processingState,
          expired,
        },
        relationships: {
          preReleaseVersion: { data: { id: "release" } },
          buildBetaDetail: { data: { id: "details" } },
          betaGroups: { data: assigned ? [{ id: "manual" }] : [] },
        },
      },
    ],
    included: [
      { type: "preReleaseVersions", id: "release", attributes: { version, platform } },
      { type: "buildBetaDetails", id: "details", attributes: { internalBuildState: state } },
    ],
  };
}
const active = { state: "IN_BETA_TESTING" };

function scenario({
  groups = both,
  empty = [],
  reads = [build(active)],
  writes = [],
  submittedAt,
} = {}) {
  const log = { delays: [], posts: 0, receipts: 0, reads: 0 };
  const request = async (path, method, data) => {
    if (method === "POST") {
      assert.equal(path, "builds/ipa/relationships/betaGroups");
      assert.deepEqual(data, [{ type: "betaGroups", id: "manual" }]);
      const response = writes[log.posts++];
      if (response) throw response;
      return;
    }
    if (path === "apps/6790934479/betaGroups?limit=200") return { data: groups };
    const testers = /^betaGroups\/(auto|manual)\/relationships\/betaTesters\?limit=1$/u.exec(path);
    if (testers) return { data: empty.includes(testers[1]) ? [] : [{ id: "tester" }] };
    assert.equal(
      path,
      "builds?filter[app]=6790934479&filter[preReleaseVersion.platform]=IOS&filter[preReleaseVersion.version]=0.1.945&filter[version]=15&include=preReleaseVersion,buildBetaDetail,betaGroups&limit[betaGroups]=50",
    );
    const response = reads[Math.min(log.reads++, reads.length - 1)];
    if (response instanceof Error) throw response;
    return response;
  };
  return {
    log,
    run: () =>
      distribute("0.1.945", "15", request, {
        wait: (ms) => log.delays.push(ms),
        log: () => {},
        onUploaded: () => log.receipts++,
        submittedAt,
      }),
  };
}

test("Apple can activate the automatic group without listing a manual relationship", async () => {
  const { run, log } = scenario({
    reads: [{ data: [] }, build({ processingState: "PROCESSING" }), build(), build(active)],
  });
  assert.equal(await run(), automatic);
  assert.deepEqual(log, { delays: [5000, 10000, 20000], posts: 0, receipts: 1, reads: 4 });
});

test("a delayed automatic assignment falls back only to the populated manual internal group", async () => {
  const { run, log } = scenario({
    reads: [build(), build(), build(), build(), build({ ...active, assigned: true })],
  });
  assert.equal(await run(), manual);
  assert.equal(log.posts, 1);
  assert.equal(log.delays.length, 4);
});

test("retries Apple's assignment 404 and conflict, then waits for both membership and active testing", async () => {
  const { run, log } = scenario({
    groups: [group(manual, false)],
    reads: [
      build(),
      build(),
      build(),
      build(),
      build({ assigned: true }),
      build({ ...active, assigned: true }),
    ],
    writes: [http(404), http(409)],
  });
  assert.equal(await run(), manual);
  assert.deepEqual(log, {
    delays: [5000, 10000, 20000, 30000, 30000],
    posts: 3,
    receipts: 1,
    reads: 6,
  });
});

test("re-reads after a lost POST response and avoids assigning a second time", async () => {
  const { run, log } = scenario({
    empty: ["auto"],
    reads: [build(active), build({ ...active, assigned: true })],
    writes: [new TypeError("fetch failed")],
  });
  assert.equal(await run(), manual);
  assert.equal(log.posts, 1);
});

test("observes rate limits and recovers a matching queued upload after EAS loses its connection", async () => {
  const { run, log } = scenario({
    submittedAt: submission,
    reads: [http(429, 42), http(503), ...Array(75).fill({ data: [] }), build(active)],
  });
  assert.equal(await run(), automatic);
  assert.equal(log.delays[0], 42000);
  assert.equal(log.receipts, 1);
  assert.equal(log.posts, 0);
});

test("the receipt survives a later failure, but an empty, external or misconfigured group cannot qualify the build", async () => {
  for (const options of [
    { empty: ["auto", "manual"] },
    { groups: [group(manual, false, false)] },
    { groups: [group(automatic, false), group(manual, true)] },
    { groups: [group(manual, false), group(manual, false)] },
    { groups: [group("Someone else", true)] },
  ]) {
    const { run, log } = scenario(options);
    await assert.rejects(run(), /internal group/u);
    assert.equal(log.receipts, 1);
    assert.equal(log.posts, 0);
  }
});

test("an unsuccessful submission never adopts an old build or an unrelated Apple result", async () => {
  const old = scenario({ submittedAt: "2026-12-16T20:00:00Z" });
  await assert.rejects(old.run(), /predates/u);
  assert.equal(old.log.receipts, 0);
  const missing = scenario({
    submittedAt: submission,
    reads: [
      build({ platform: "MAC_OS" }),
      build({ number: "14" }),
      build({ version: "0.1.944" }),
      { data: [] },
    ],
  });
  await assert.rejects(missing.run(), /not confirmed/u);
  assert.equal(missing.log.receipts, 0);
  assert.equal(missing.log.posts, 0);
});

test("an upload still processing when verification times out can be reused after an EAS disconnect", async () => {
  const { run, log } = scenario({
    submittedAt: submission,
    reads: [build({ processingState: "PROCESSING", state: "PROCESSING" })],
  });
  await assert.rejects(run(), /not confirmed/u);
  assert.equal(log.receipts, 1);
  assert.equal(log.posts, 0);
});

test("export compliance blocks distribution but preserves a fresh Apple upload receipt", async () => {
  for (const state of ["MISSING_EXPORT_COMPLIANCE", "IN_EXPORT_COMPLIANCE_REVIEW"]) {
    const { run, log } = scenario({ submittedAt: submission, reads: [build({ state })] });
    await assert.rejects(run(), new RegExp(state, "u"));
    assert.deepEqual(log, { delays: [], posts: 0, receipts: 1, reads: 1 });
  }
});

test("auth errors, expired and rejected builds fail immediately without a receipt", async () => {
  for (const response of [
    http(401),
    http(403),
    build({ state: "EXPIRED" }),
    build({ expired: true }),
    build({ processingState: "INVALID" }),
    build({ processingState: "FAILED" }),
    build({ state: "PROCESSING_EXCEPTION" }),
  ]) {
    const { run, log } = scenario({ reads: [response] });
    await assert.rejects(run(), /Cannot distribute|HTTP/u);
    assert.deepEqual(log, { delays: [], posts: 0, receipts: 0, reads: 1 });
  }
});

test("a successful POST alone cannot authorize publishing or trigger duplicate writes", async () => {
  const { run, log } = scenario({ groups: [group(manual, false)], reads: [build()] });
  await assert.rejects(run(), /not confirmed/u);
  assert.equal(log.posts, 1);
  assert.equal(log.receipts, 1);
  assert.equal(log.delays.length, 20);
});

test("rejects invalid build selectors before contacting Apple", async () => {
  for (const [version, number] of [
    ["", "15"],
    ["0.1.945", "0"],
    ["0.1.945", "15&filter[app]=2"],
  ]) {
    await assert.rejects(distribute(version, number, assert.fail), /Expected an iOS/u);
  }
});
