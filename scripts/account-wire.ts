import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import * as accountProtocol from "../packages/control-plane-protocol/src/index.js";
import {
  breakingChanges,
  inlineReferences,
  json,
  same,
  type JsonSchema,
} from "../packages/protocol/src/wire-compatibility.test-support.js";

/**
 * The oldest Stable release the hosted services still serve. Everything a
 * release at or after it reads or sends must keep working, because one Account
 * answers every installed app. Raise it only past releases older than the
 * serving window; the check refuses anything sooner.
 */
export const servedSince = "0.1.808";
/** The first release with a wire record. Earlier ones were cut off before records existed. */
const recordsBegin = "0.1.808";
const servingWindowDays = 30;

const lockPath = "packages/control-plane-protocol/wire.lock.json";
const recordedPath = (tag: string) => `packages/control-plane-protocol/wire.served/${tag}.json`;
const stableTag = /^desktop-v(\d+)\.(\d+)\.(\d+)$/u;

/** Schemas a peer sends and only the hosted service reads, beyond the ones named `*Request`. */
const serviceReads = new Set(["HostNotificationPublicationSchema"]);

/**
 * Who reads a schema decides what may change. Only the service reads a
 * request, so an older sender is all that matters; only peers read a response,
 * so an older reader is; anything else may meet either.
 */
export function readers(name: string): "service" | "peers" | "both" {
  if (name.endsWith("ResponseSchema")) return "peers";
  if (name.endsWith("RequestSchema") || name.includes("Telemetry") || serviceReads.has(name))
    return "service";
  return "both";
}

/**
 * Changes one release's own readers are known to shrug off, found by reading
 * its code. Each is a fact about that release and goes when it stops being served.
 */
const shruggedOff: Readonly<Record<string, readonly string[]>> = {
  "desktop-v0.1.808": [
    // Every reader takes the error envelope through safeParse and falls back to a plain error.
    "ControlPlaneErrorResponseSchema/properties/error/properties/reason/enum changed",
    // Runtime-gated in personal-remote-account.ts: `signedInAt` is only minted once the target Host
    // has called `/v1/host/lease` (mainComputerLeaseGeneration !== null), which 0.1.808 Hosts never call.
    "AccountHostSessionGrantClaimsSchema/properties/signedInAt was added where readers refuse unknown fields",
    // The only 0.1.808 reader is deploy/home/managed-boot.sh, which validates specific fields via jq
    // and ignores unknown top-level keys; `adoptsDeploymentId` is also only set for adoption boots.
    "CloudComputerBootResponseSchema/properties/adoptsDeploymentId was added where readers refuse unknown fields",
    // Runtime-gated in cloud-computers/routes.ts: callers without `?understands=waiting-for-opensteer`
    // receive `status: "preparing"`, which parses cleanly under 0.1.808's CloudComputerViewSchema.
    "CloudComputerListResponseSchema/properties/computers/items/oneOf[status=waiting-for-opensteer] was added",
    // Nothing in 0.1.808 calls PUT /v1/host/directory/:accountId outside unit tests.
    "DirectoryProjectionRequestSchema was removed",
    "DirectoryProjectionResponseSchema was removed",
    // No 0.1.808 code calls /v1/account/profile; /v1/host/owner-profile (readHostOwner/updateHostOwner
    // in account-profiles.ts) never populates `signInProvider`.
    "UpdateAccountProfileResponseSchema/properties/profile/properties/signInProvider was added where readers refuse unknown fields",
  ],
};

export type AccountWire = Readonly<Record<string, JsonSchema>>;

const isSchema = (value: unknown): value is z.ZodType =>
  typeof value === "object" && value !== null && "_zod" in value;

/**
 * Every schema the package exports that no other exported schema contains:
 * the bodies, claims and documents that cross the wire whole. The parts inside
 * them are compared where they are used. Routes are not recorded; a removed
 * route shows here only when its schemas go with it.
 */
export function accountWire(
  exports: Readonly<Record<string, unknown>> = accountProtocol,
): AccountWire {
  const names = new Map<z.ZodType, string>();
  for (const [name, value] of Object.entries(exports))
    if (isSchema(value) && !names.has(value)) names.set(value, name);
  const contained = new Set<z.ZodType>();
  const visit = (node: unknown, seen: Set<unknown>, root: z.ZodType): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    seen.add(node);
    if (!isSchema(node)) {
      for (const value of Array.isArray(node) ? node : Object.values(node))
        visit(value, seen, root);
    } else if (node !== root && names.has(node)) contained.add(node);
    else visit(node._zod.def, seen, root);
  };
  for (const schema of names.keys()) visit(schema, new Set(), schema);
  return Object.fromEntries(
    [...names]
      .filter(([schema]) => !contained.has(schema))
      .sort(([, left], [, right]) => left.localeCompare(right))
      .map(([schema, name]) => [name, json(schema)]),
  );
}

/** What `current` does that a release recorded as `released` cannot live with. */
export function accountWireBreaks(released: AccountWire, current: AccountWire): string[] {
  return Object.entries(released).flatMap(([name, schema]) => {
    const next = current[name];
    if (!next) return [`${name} was removed`];
    const before = inlineReferences(schema);
    const after = inlineReferences(next);
    const reads = readers(name);
    return [
      ...new Set([
        ...(reads === "peers" ? [] : breakingChanges(before, after, "input", name)),
        ...(reads === "service" ? [] : breakingChanges(before, after, "output", name)),
      ]),
    ];
  });
}

type Version = readonly [number, number, number];
const version = (text: string): Version => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(text);
  if (!match) throw new Error(`"${text}" is not a release version.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};
const order = (left: Version, right: Version) =>
  left.map((part, index) => part - right[index]!).find((part) => part !== 0) ?? 0;

export interface StableRelease {
  readonly tag: string;
  readonly version: string;
  /** When it was published, in seconds since the epoch. */
  readonly at: number;
}

/**
 * The releases still served, oldest first, or why `since` cannot stand. The
 * window is measured from the newest Stable, not from today: what a change may
 * break moves only when a release ships, never because time passed.
 */
export function servedReleases(
  releases: readonly StableRelease[],
  since: string = servedSince,
): { served: StableRelease[]; refusals: string[] } {
  const sorted = [...releases].sort((left, right) =>
    order(version(left.version), version(right.version)),
  );
  const newest = sorted.at(-1);
  if (!newest)
    return { served: [], refusals: ["No Stable desktop-v* tag is here. Fetch tags first."] };
  const floor = version(since);
  const refusals = sorted
    .filter(
      (release) =>
        order(version(release.version), version(recordsBegin)) >= 0 &&
        order(version(release.version), floor) < 0 &&
        newest.at - release.at < servingWindowDays * 86_400,
    )
    .map((release) => {
      const days = Math.floor((newest.at - release.at) / 86_400);
      return `servedSince ${since} cuts off ${release.tag}, published ${days} days before ${newest.tag}. A release is served for ${servingWindowDays} days; people on it would be locked out.`;
    });
  return {
    served: sorted.filter((release) => order(version(release.version), floor) >= 0),
    refusals,
  };
}

/** What must be put right in this commit, and what it would break for a served release. */
function check(root: string): { repairs: string[]; breaks: string[] } {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  const read = (file: string) =>
    JSON.parse(readFileSync(path.join(root, file), "utf8")) as AccountWire;
  const current = accountWire();
  const releases = git("tag", "--list", "desktop-v*")
    .split("\n")
    .flatMap((tag): StableRelease[] => {
      const match = stableTag.exec(tag);
      return match
        ? [
            {
              tag,
              version: match.slice(1).join("."),
              at: Number(git("log", "-1", "--format=%ct", `refs/tags/${tag}`)),
            },
          ]
        : [];
    });
  const { served, refusals } = servedReleases(releases);
  const repairs = [
    // The next Stable tag carries the lock as its record, so it has to be true of every commit.
    ...(same(read(lockPath), current)
      ? []
      : [`${lockPath} does not match the schemas. Run: pnpm wire:lock`]),
    ...refusals,
    ...Object.keys(shruggedOff)
      .filter((tag) => !served.some((release) => release.tag === tag))
      .map((tag) => `${tag} is no longer served. Remove its entry from shruggedOff.`),
  ];
  const breaks = served.flatMap(({ tag }) => {
    // A tag carries its own record once the lock existed when it was cut.
    let record: AccountWire;
    try {
      record = JSON.parse(git("show", `refs/tags/${tag}:${lockPath}`)) as AccountWire;
    } catch {
      if (!existsSync(path.join(root, recordedPath(tag)))) {
        repairs.push(`${tag} is still served but has no wire record at ${recordedPath(tag)}.`);
        return [];
      }
      record = read(recordedPath(tag));
    }
    return accountWireBreaks(record, current)
      .filter((change) => !shruggedOff[tag]?.includes(change))
      .map((change) => `${tag}: ${change}`);
  });
  return { repairs, breaks };
}

const help = `Usage: tsx scripts/account-wire.ts [--write]

Checks that the hosted Account still serves every Stable release from
${servedSince} on. Each commit records its wire in
${lockPath}; this compares it with the record inside each served release tag.

  --write   Record the current schemas in the lock (pnpm wire:lock).`;

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = process.cwd();
  if (process.argv.includes("--help") || process.argv.includes("-h")) console.log(help);
  else if (process.argv.includes("--write"))
    writeFileSync(path.join(root, lockPath), `${JSON.stringify(accountWire(), null, 2)}\n`);
  else {
    const { repairs, breaks } = check(root);
    if (repairs.length) console.error(repairs.join("\n"));
    if (breaks.length)
      console.error(
        `${breaks.join("\n")}\n\nInstalled apps still read or send this. Keep what they use: add fields as optional, keep the ones they read, and send a new shape only to callers that ask for it. If only the service reads a schema, name it in serviceReads.`,
      );
    if (repairs.length || breaks.length) process.exitCode = 1;
    else console.log(`The Account wire serves every Stable release from ${servedSince} on.`);
  }
}
