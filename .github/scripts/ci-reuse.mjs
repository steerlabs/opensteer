// A squash merge usually lands exactly the tree its pull request's last CI run tested: GitHub
// runs pull requests on a merge of the branch into main's current head. When that run was
// green and tested this commit's tree on this commit's parent, it already ran every lane whose
// result follows from the tree and its diff, so the main push does not run them again.
// Dependency-free: `changes` runs this before any install.
import { browserShards } from "./ci-sharding.mjs";

/**
 * Lanes a pull request selects as a main push of the same diff does. Main still runs lint
 * (time-based quarantine expiry, published Stable API floor) and the Mac and Android work it
 * selects more widely than a pull request.
 */
export const reusableLanes = [
  "build-types",
  "build",
  "tests",
  "integration",
  "native-windows",
  "browser-journeys",
];
const exactSha = /^[0-9a-f]{40}$/u;
const planArtifact = /^plan-([0-9a-f]{40})$/u;

function client({ repository, token, request = fetch }) {
  return async (path) => {
    const response = await request(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
    return response.json();
  };
}

/**
 * Why run `run` cannot vouch for commit `sha`, or undefined when it can: it is this
 * repository's CI, its latest attempt passed for a pull request from this repository, and the
 * merge it tested (named by its plan artifact) has this commit's tree and first parent.
 */
async function problem({ run, merge }, { sha, repository, get }) {
  if (!Number.isSafeInteger(run) || !exactSha.test(merge ?? "")) return "malformed reuse record";
  const [commit, tested, details, { artifacts }] = await Promise.all([
    get(`git/commits/${sha}`),
    get(`git/commits/${merge}`),
    get(`actions/runs/${run}`),
    get(`actions/runs/${run}/artifacts?per_page=100`),
  ]);
  if (
    details.path !== ".github/workflows/ci.yml" ||
    details.event !== "pull_request" ||
    details.head_repository?.full_name !== repository ||
    details.status !== "completed" ||
    details.conclusion !== "success"
  )
    return `run ${run} is not a green pull request CI run from ${repository}`;
  const plans = artifacts.flatMap((artifact) => planArtifact.exec(artifact.name)?.[1] ?? []);
  if (plans.length !== 1 || plans[0] !== merge) return `run ${run} did not test ${merge}`;
  if (!exactSha.test(commit.tree?.sha ?? "") || tested.tree?.sha !== commit.tree.sha)
    return `${merge} has another tree than ${sha}`;
  if (!tested.parents?.[0]?.sha || tested.parents[0].sha !== commit.parents?.[0]?.sha)
    return `${merge} has another first parent than ${sha}`;
  return undefined;
}

/**
 * Why full run `run` of `head` cannot vouch for commit `sha`, or undefined when it can. A manual
 * run is always whole (`validateResults`), so nothing depends on the diff or on the parent: the
 * same tree is enough, and holds the same workflow.
 */
async function fullRunProblem({ run, head }, { sha, repository, get }) {
  if (!Number.isSafeInteger(run) || !exactSha.test(head ?? "")) return "malformed full run record";
  const [commit, tested, details] = await Promise.all([
    get(`git/commits/${sha}`),
    get(`git/commits/${head}`),
    get(`actions/runs/${run}`),
  ]);
  if (
    details.path !== ".github/workflows/ci.yml" ||
    details.event !== "workflow_dispatch" ||
    details.head_sha !== head ||
    details.head_repository?.full_name !== repository ||
    details.status !== "completed" ||
    details.conclusion !== "success"
  )
    return `run ${run} is not a green full CI run of ${head} from ${repository}`;
  if (!exactSha.test(commit.tree?.sha ?? "") || tested.tree?.sha !== commit.tree.sha)
    return `${head} has another tree than ${sha}`;
  return undefined;
}

/** Throws unless the recorded full run still vouches for this commit (its latest attempt). */
export async function verifyFullRun(fullRun, { sha, repository, token, request = fetch }) {
  const get = client({ repository, token, request });
  const found = await fullRunProblem(fullRun, { sha, repository, get });
  if (found) throw new Error(`Full run result does not hold: ${found}`);
}

/**
 * The newest full run of exactly this commit's tree, wherever it ran, if it is green: an older
 * green one does not outvote a newer that failed or still runs. Merges that go in together are
 * tested once, on a branch that holds them all.
 */
export async function findFullRun({ sha, repository, token, request = fetch }) {
  const get = client({ repository, token, request });
  const { tree } = await get(`git/commits/${sha}`);
  const { workflow_runs: runs } = await get(
    "actions/workflows/ci.yml/runs?event=workflow_dispatch&per_page=50",
  );
  const newest = runs
    .toSorted((a, b) => b.run_number - a.run_number)
    .find((run) => run.head_commit?.tree_id === tree.sha);
  if (!newest) return undefined;
  const fullRun = { run: newest.id, head: newest.head_sha };
  return (await fullRunProblem(fullRun, { sha, repository, get })) ? undefined : fullRun;
}

/** Throws unless the recorded run still vouches for this commit (its latest attempt). */
export async function verifyReuse(reused, { sha, repository, token, request = fetch }) {
  const found = await problem(reused, {
    sha,
    repository,
    get: client({ repository, token, request }),
  });
  if (found) throw new Error(`Reused pull request result does not hold: ${found}`);
}

/** The newest green run of the pull request merged as `sha` that tested exactly its tree. */
export async function findReuse({ sha, repository, token, request = fetch }) {
  const get = client({ repository, token, request });
  const pulls = (await get(`commits/${sha}/pulls`)).filter(
    (pull) =>
      pull.merge_commit_sha === sha &&
      pull.merged_at &&
      pull.base?.ref === "main" &&
      pull.head?.repo?.full_name === repository &&
      exactSha.test(pull.head?.sha ?? ""),
  );
  for (const pull of pulls) {
    const { workflow_runs: runs } = await get(
      `actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pull.head.sha}&status=success&per_page=20`,
    );
    for (const run of runs.toSorted((a, b) => b.run_number - a.run_number)) {
      const { artifacts } = await get(`actions/runs/${run.id}/artifacts?per_page=100`);
      const merge = artifacts.flatMap((artifact) => planArtifact.exec(artifact.name)?.[1] ?? []);
      if (merge.length !== 1) continue;
      const reused = { run: run.id, pullRequest: pull.number, merge: merge[0] };
      if (!(await problem(reused, { sha, repository, get }))) return reused;
    }
  }
  return undefined;
}

/**
 * The plan without what the pull request already ran on this tree. `ran` is that run's own plan,
 * which may be narrower than main's: what it left out stays in the plan, so main proves it. A
 * plan that could not be made says nothing about what ran, so main runs everything it selected.
 */
export function applyReuse(plan, reused, ran = plan) {
  if (ran.detectionError) return plan;
  const files = {};
  const shards = { ...plan.shards };
  for (const lane of ["tests", "integration"]) {
    const done = new Set(ran.files[lane]);
    files[lane] = plan.files[lane].filter((file) => !done.has(file));
    shards[lane] = Math.ceil(
      (plan.shards[lane] * files[lane].length) / (plan.files[lane].length || 1),
    );
  }
  const browser = Object.fromEntries(
    Object.entries(plan.browser).map(([part, selected]) => [part, selected && !ran.browser[part]]),
  );
  shards["browser-journeys"] = browserShards(browser);
  const rest = {
    "build-types": JSON.stringify(plan.typecheck) !== JSON.stringify(ran.typecheck),
    build: JSON.stringify(plan.build) !== JSON.stringify(ran.build),
    "native-windows": !ran.lanes["native-windows"],
    tests: files.tests.length > 0,
    integration: files.integration.length > 0,
    "browser-journeys": shards["browser-journeys"] > 0,
  };
  const lanes = reusableLanes.filter((lane) => plan.lanes[lane] && !rest[lane]);
  if (!lanes.length) return plan;
  return {
    ...plan,
    reasons: [
      ...plan.reasons,
      `pull request #${reused.pullRequest} run ${reused.run} passed ${lanes.join(", ")} on this tree`,
    ],
    // What the reused run covered, for the record; Check re-verifies the run itself.
    reused: { ...reused, lanes, files: ran.files, browser: ran.browser, typecheck: ran.typecheck },
    files,
    browser,
    whole: { tests: false, integration: false },
    shards,
    typecheck: rest["build-types"] ? plan.typecheck : [],
    build: rest.build ? plan.build : [],
    lanes: { ...plan.lanes, ...Object.fromEntries(lanes.map((lane) => [lane, false])) },
  };
}
