import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
  harnessRuntimeExpectedVersion,
  shippedHarnessCatalogEntry,
  shippedHarnessKinds,
  type ShippedHarnessKind,
} from "../packages/core/src/harness-catalog.js";

/*
 * The engines this tree ships, against what their publishers have released.
 *
 *   pnpm engines                 which pins are behind
 *   pnpm engines verify          execute every shipped CLI and assert its pin
 *   pnpm engines update [kind…]  move pins to the latest releases
 *
 * An update rewrites the pnpm catalog, reinstalls, and records what each new
 * binary actually prints for `--version` in the harness catalog, using the
 * same resolution the Runner launches it by. It qualifies nothing: the checks
 * and `pnpm test:engines` decide whether the new engines may ship.
 *
 * `--json` prints the check, or each update with the pull request that
 * proposes it, for `.github/workflows/engine-updates.yml`, which moves one
 * engine per pull request and never merges one.
 */

const repositoryRoot = resolve(import.meta.dirname, "..");
const workspacePath = resolve(repositoryRoot, "pnpm-workspace.yaml");
const harnessCatalogPath = resolve(repositoryRoot, "packages/core/src/harness-catalog.ts");
const stableVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export interface EngineRelease {
  readonly kind: ShippedHarnessKind;
  readonly npmPackage: string;
  readonly pinned: string;
  readonly latest: string;
}

export interface EngineUpdate {
  readonly kind: ShippedHarnessKind;
  readonly npmPackage: string;
  readonly from: string;
  readonly to: string;
  readonly runtimeVersion: string;
}

export type EngineReleaseState = "current" | "behind" | "ahead";

/** A proposal for one engine's update, which a person reviews, qualifies and merges. */
export interface EnginePullRequest {
  readonly title: string;
  readonly body: string;
}

export function compareStableVersions(left: string, right: string): number {
  const components = (version: string): readonly bigint[] => {
    if (!stableVersionPattern.test(version)) {
      throw new Error(`Expected a stable x.y.z version, got ${JSON.stringify(version)}`);
    }
    return version.split(".").map(BigInt);
  };
  const leftParts = components(left);
  const rightParts = components(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0n) - (rightParts[index] ?? 0n);
    if (difference !== 0n) return difference > 0n ? 1 : -1;
  }
  return 0;
}

export function engineReleaseState(release: EngineRelease): EngineReleaseState {
  const comparison = compareStableVersions(release.latest, release.pinned);
  return comparison === 0 ? "current" : comparison > 0 ? "behind" : "ahead";
}

export function releasesToUpdate(
  releases: readonly EngineRelease[],
  kinds: readonly ShippedHarnessKind[],
): readonly EngineRelease[] {
  return releases.filter(
    (release) =>
      kinds.includes(release.kind) && compareStableVersions(release.latest, release.pinned) > 0,
  );
}

export async function engineReleases(
  fetchLatest: (npmPackage: string) => Promise<string> = latestNpmVersion,
  kinds: readonly ShippedHarnessKind[] = shippedHarnessKinds,
): Promise<readonly EngineRelease[]> {
  const catalog = pnpmCatalog(await readFile(workspacePath, "utf8"));
  return Promise.all(
    [...new Set(kinds)].map(async (kind) => {
      const npmPackage = enginePackage(kind);
      const pinned = catalog[npmPackage];
      if (!pinned) throw new Error(`pnpm-workspace.yaml does not pin ${npmPackage}`);
      return { kind, latest: await fetchLatest(npmPackage), npmPackage, pinned };
    }),
  );
}

export async function updateEngines(
  kinds: readonly ShippedHarnessKind[],
  fetchLatest: (npmPackage: string) => Promise<string> = latestNpmVersion,
): Promise<readonly EngineUpdate[]> {
  const behind = releasesToUpdate(await engineReleases(fetchLatest, kinds), kinds);
  if (behind.length === 0) return [];

  let workspace = await readFile(workspacePath, "utf8");
  for (const release of behind) {
    workspace = withCatalogPin(workspace, release.npmPackage, release.pinned, release.latest);
  }
  await writeFile(workspacePath, workspace);
  await run("pnpm", ["install", "--no-frozen-lockfile"]);

  // Imported only now, so every engine package it resolves is the one just
  // installed rather than one this process already loaded.
  const { harnessRuntimeVersionMismatches } =
    await import("../apps/runner/src/harness/verify-harness-runtimes.js");
  const printed = new Map(
    (await harnessRuntimeVersionMismatches(process.execPath)).map((mismatch) => [
      mismatch.kind,
      mismatch.actual,
    ]),
  );
  const { catalog, updates } = recordRuntimeVersions(
    await readFile(harnessCatalogPath, "utf8"),
    behind,
    printed,
  );
  if (
    updates.some((update) => update.runtimeVersion !== harnessRuntimeExpectedVersion(update.kind))
  ) {
    await writeFile(harnessCatalogPath, catalog);
  }
  return updates;
}

export function recordRuntimeVersions(
  source: string,
  releases: readonly EngineRelease[],
  printed: ReadonlyMap<ShippedHarnessKind, string>,
): { readonly catalog: string; readonly updates: readonly EngineUpdate[] } {
  const unexpected = [...printed.keys()].filter(
    (kind) => !releases.some((release) => release.kind === kind),
  );
  if (unexpected.length > 0) {
    throw new Error(
      `Engines not being updated print an unexpected --version: ${unexpected.join(", ")}`,
    );
  }
  let catalog = source;
  const updates = releases.map((release): EngineUpdate => {
    const expected = harnessRuntimeExpectedVersion(release.kind);
    const runtimeVersion = printed.get(release.kind) ?? expected;
    if (!runtimeVersion) throw new Error(`${release.npmPackage} printed an empty --version`);
    if (runtimeVersion !== expected) {
      catalog = withExpectedVersion(catalog, release.kind, expected, runtimeVersion);
    }
    return {
      from: release.pinned,
      kind: release.kind,
      npmPackage: release.npmPackage,
      runtimeVersion,
      to: release.latest,
    };
  });
  return { catalog, updates };
}

export function withCatalogPin(
  workspace: string,
  npmPackage: string,
  from: string,
  to: string,
): string {
  const key = npmPackage.startsWith("@") ? `"${npmPackage}"` : npmPackage;
  const line = `  ${key}: ${from}\n`;
  if (workspace.split(line).length !== 2) {
    throw new Error(`pnpm-workspace.yaml does not pin ${npmPackage} at ${from} exactly once`);
  }
  return workspace.replace(line, `  ${key}: ${to}\n`);
}

export function withExpectedVersion(
  source: string,
  kind: ShippedHarnessKind,
  from: string,
  to: string,
): string {
  const entryStart = `    kind: ${JSON.stringify(kind)},`;
  if (source.split(entryStart).length !== 2) {
    throw new Error(`The harness catalog does not declare ${kind} exactly once`);
  }
  const start = source.indexOf(entryStart);
  const end = source.indexOf("\n  },", start);
  if (end === -1) throw new Error(`The harness catalog has no end for ${kind}`);
  const entry = source.slice(start, end);
  const literal = `expectedVersion: ${JSON.stringify(from)},`;
  if (entry.split(literal).length !== 2) {
    throw new Error(
      `The harness catalog does not state ${JSON.stringify(from)} for ${kind} exactly once`,
    );
  }
  return `${source.slice(0, start)}${entry.replace(literal, `expectedVersion: ${JSON.stringify(to)},`)}${source.slice(end)}`;
}

export function enginePullRequest(update: EngineUpdate): EnginePullRequest {
  const entry = shippedHarnessCatalogEntry(update.kind);
  const qualifications = [
    `shipped ${entry.label}`,
    ...("installed" in entry && entry.installed ? [`installed ${entry.label}`] : []),
  ]
    .map((label) => `\`pnpm test:engines -- -t '${label}'\``)
    .join(" and ");
  const body = [
    `Moves the shipped ${entry.label} engine (\`${update.npmPackage}\`) from ${update.from} to ${update.to}. Each engine updates in its own pull request.`,
    "",
    `- pnpm catalog pin and lockfile: \`${update.npmPackage}\` ${update.from} → ${update.to} ([release](https://www.npmjs.com/package/${update.npmPackage}/v/${update.to}))`,
    `- Harness catalog \`expectedVersion\`: \`${update.runtimeVersion}\`, what the installed binary printed for \`--version\``,
    "",
    "`pnpm engines update` qualifies nothing. Before merging:",
    "",
    `- [ ] Read the ${entry.label} changes from ${update.from} to ${update.to} and adapt \`packages/harness-${update.kind}\` to any protocol, flag or configuration change`,
    "- [ ] `pnpm engines verify` and `pnpm check:changed --base origin/main`",
    `- [ ] Qualify on real accounts: ${qualifications}`,
  ].join("\n");
  return {
    body,
    title: `chore(engines): update ${entry.label} to ${update.to}`,
  };
}

/** The pinned version of each shipped engine, as `pnpm engines` reads it from the pnpm catalog. */
export function enginePins(workspace: string): Readonly<Record<string, string | undefined>> {
  const catalog = pnpmCatalog(workspace);
  return Object.fromEntries(
    shippedHarnessKinds.map((kind) => [enginePackage(kind), catalog[enginePackage(kind)]]),
  );
}

function enginePackage(kind: ShippedHarnessKind): string {
  const { runtime } = shippedHarnessCatalogEntry(kind);
  return runtime.npmPackage;
}

function pnpmCatalog(workspace: string): Readonly<Record<string, string>> {
  const parsed = parse(workspace) as { readonly catalog?: Readonly<Record<string, unknown>> };
  return Object.fromEntries(
    Object.entries(parsed.catalog ?? {}).map(([name, version]) => [name, String(version)]),
  );
}

async function latestNpmVersion(npmPackage: string): Promise<string> {
  const response = await fetch(`https://registry.npmjs.org/${npmPackage}/latest`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`npm answered HTTP ${response.status} for ${npmPackage}`);
  const { version } = (await response.json()) as { readonly version?: unknown };
  if (typeof version !== "string" || !stableVersionPattern.test(version)) {
    throw new Error(`npm reported no stable latest version for ${npmPackage}`);
  }
  return version;
}

function run(command: string, arguments_: readonly string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...arguments_], {
      cwd: repositoryRoot,
      shell: false,
      // Standard output carries only the summary, which a workflow reuses.
      stdio: ["ignore", 2, 2],
    });
    child.once("error", rejectPromise);
    child.once("close", (code) =>
      code === 0
        ? resolvePromise()
        : rejectPromise(new Error(`${command} ${arguments_.join(" ")} exited ${code ?? "early"}`)),
    );
  });
}

function requestedKinds(arguments_: readonly string[]): readonly ShippedHarnessKind[] {
  if (arguments_.length === 0) return shippedHarnessKinds;
  return arguments_.map((argument) => {
    const kind = shippedHarnessKinds.find((candidate) => candidate === argument);
    if (!kind) throw new Error(`${argument} is not an engine this tree ships`);
    return kind;
  });
}

const usage = `Usage:
  pnpm engines                 Check which shipped engine pins are behind npm
  pnpm engines verify          Execute every shipped CLI and assert its pinned --version
  pnpm engines update [kind…]  Bump catalog pins, reinstall, and update harness-catalog.ts
  pnpm engines --help          Show this help

  --json                       With the check or update: print JSON, each update with the
                               title and body of the pull request proposing it
                               (.github/workflows/engine-updates.yml, one engine per PR)

Update one engine per change, then qualify on real accounts (spends real capacity; use
spending-limited OPENAI_API_KEY / ANTHROPIC_API_KEY or machine sign-ins, never log keys):
  pnpm engines verify
  pnpm check:changed --base origin/main
  pnpm test:engines -- -t 'shipped <Label>'     (and 'installed <Label>' if declared)
  OPENSTEER_ENGINE_E2E_OUTPUT=/abs/dir          Override qualification JSON artifact directory

Special cases:
  - Antigravity checks Google's release channel on demand. Qualify with -t 'downloaded Antigravity'.
  - To refresh Claude Code in the Runner image, run pnpm exec tsx scripts/container-claude.ts.
  - Models refresh on their own from the model-data branch. To refresh the bundled copy, run pnpm exec tsx scripts/provider-models.ts.
  - Sign-in timeout: apps/host/src/browser/password-sign-in-timeout.engine.test.ts.
  - New models: verify against the account's live engine catalog (never hardcode unlisted
    models) and review role rankings in packages/core/src/background-models.ts.
  - Local model servers (e.g. oMLX):
      OPENSTEER_LOCAL_ENDPOINT_QUALIFY=1 \\
      OPENSTEER_LOCAL_ENDPOINT_OMLX_SETTINGS="$HOME/.omlx/settings.json" \\
      OPENSTEER_LOCAL_ENDPOINT_MODEL_ID=<native-model-id> \\
      pnpm test:engines -- -t 'local endpoint qualification'
    Non-oMLX endpoints set OPENSTEER_LOCAL_ENDPOINT_BASE_URL, OPENSTEER_LOCAL_ENDPOINT_API_KEY,
    OPENSTEER_LOCAL_ENDPOINT_CONTEXT_WINDOW, and optionally OPENSTEER_LOCAL_ENDPOINT_RUNTIME,
    OPENSTEER_LOCAL_ENDPOINT_MODEL_ID, and OPENSTEER_LOCAL_ENDPOINT_ARTIFACT_DIR.
`;

async function main(arguments_: readonly string[]): Promise<void> {
  const all = arguments_[0] === "--" ? arguments_.slice(1) : arguments_;
  const json = all.includes("--json");
  const [command, ...rest] = all.filter((argument) => argument !== "--json");
  if (command === "--help" || command === "-h" || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(usage);
    return;
  }
  if (command === "verify") {
    if (json) throw new Error("pnpm engines verify has no --json output");
    if (rest.length > 0)
      throw new Error("pnpm engines verify checks every shipped engine; no arguments expected");
    const { harnessRuntimeVersionMismatches } =
      await import("../apps/runner/src/harness/verify-harness-runtimes.js");
    const mismatches = await harnessRuntimeVersionMismatches(process.execPath);
    if (mismatches.length > 0) {
      throw new Error(
        mismatches
          .map(
            ({ kind, executable, actual, expected }) =>
              `${kind}: ${executable} printed ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
          )
          .join("\n"),
      );
    }
    for (const kind of shippedHarnessKinds) {
      process.stdout.write(
        `${kind}: --version verified (${harnessRuntimeExpectedVersion(kind)})\n`,
      );
    }
    return;
  }
  if (command === undefined) {
    const releases = await engineReleases();
    if (json) {
      const states = releases.map((release) => ({
        ...release,
        state: engineReleaseState(release),
      }));
      process.stdout.write(`${JSON.stringify(states)}\n`);
      return;
    }
    for (const release of releases) {
      const state = engineReleaseState(release);
      const shown =
        state === "current"
          ? state
          : state === "behind"
            ? `behind: ${release.latest}`
            : `ahead of npm: ${release.latest}`;
      process.stdout.write(`${release.kind} ${release.npmPackage} ${release.pinned} (${shown})\n`);
    }
    return;
  }
  if (command !== "update") throw new Error(`Unknown command ${command}`);
  const updates = await updateEngines(requestedKinds(rest));
  if (json) {
    const proposals = updates.map((update) => ({ ...update, ...enginePullRequest(update) }));
    process.stdout.write(`${JSON.stringify(proposals)}\n`);
    return;
  }
  if (updates.length === 0) {
    process.stdout.write("No newer engine releases found.\n");
    return;
  }
  for (const update of updates) {
    process.stdout.write(
      `${update.kind}: ${update.npmPackage} ${update.from} → ${update.to} (${update.runtimeVersion})\n`,
    );
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
