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
 * answers every installed app. Moving it cuts off everyone on an older
 * release, so it may only name a release published a full serving window ago.
 */
export const servedSince = "0.1.808";
/** Where serving began: the first release with a wire record. Nothing older can be compared. */
const firstServed = "0.1.808";
const servingWindowDays = 30;

const lockPath = "packages/control-plane-protocol/wire.lock.json";
const recordedPath = (tag: string) => `packages/control-plane-protocol/wire.served/${tag}.json`;
const stableTag = /^desktop-v(\d+)\.(\d+)\.(\d+)$/u;

/** Schemas a peer sends and only the hosted service reads, beyond the ones named `*Request`. */
const serviceReads = new Set([
  "HostNotificationPublicationSchema",
  // Only the provisioner sends this status document, to Account. Account
  // never returns reports to older provisioners or installed apps.
  "CloudComputerReportSchema",
  // These are also one-way provisioner inputs. The only readers are
  // the Account lease, revision check and desired-state routes.
  "CloudComputerCheckSchema",
  "CloudComputerLeaseSchema",
  "CloudComputerDesiredPageSchema",
]);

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

// The browser pool, retired before any account had a Cloud Computer. No installed app reads or sends
// these: only a Cloud Computer's own Home and installer, whose release this service names, the
// provisioner deployed with it, and the pool's hosts.
const retiredBrowserPool = [
  "BrowserPoolHostBootCompleteRequestSchema",
  "BrowserPoolHostBootCompleteResponseSchema",
  "BrowserPoolHostBootRequestSchema",
  "BrowserPoolHostBootResponseSchema",
  "BrowserPoolHostCheckSchema",
  "BrowserPoolHostDesiredPageSchema",
  "BrowserPoolHostDesiredResponseSchema",
  "BrowserPoolHostReplaceUnreadyRequestSchema",
  "BrowserPoolHostReplaceUnreadyResponseSchema",
  "BrowserPoolHostReportSchema",
  "BrowserPoolHostSlotEgressRequestSchema",
  "BrowserPoolSlotBumpTermRequestSchema",
  "BrowserPoolSlotBumpTermResponseSchema",
  "BrowserPoolSlotCheckSchema",
  "BrowserPoolSlotDesiredPageSchema",
  "BrowserPoolSlotDesiredResponseSchema",
  "BrowserPoolSlotReportSchema",
  "ManagedBrowserPoolRegistrationRequestSchema",
  "ManagedBrowserPoolTargetResponseSchema",
  "CloudComputerEgressResponseSchema",
  "CloudComputerPoolNetworkResponseSchema",
  "CloudComputerBootResponseSchema/properties/egress",
  "CloudComputerBootResponseSchema/properties/browserPool",
  "CloudComputerBootResponseSchema/properties/browserPoolNetwork",
  "CloudComputerSnapshotBootSchema/properties/browserPool",
  "CloudComputerSnapshotBootSchema/properties/browserPoolNetwork",
  "CloudComputerLeaseSchema/properties/poolNetwork",
  "CloudComputerLeaseSchema/properties/poolAdminPort",
  // Now parts of the exchange a Cloud Computer's Home itself opens with its Account.
  "ManagedHomeClaimReceiptSchema",
  "ManagedHomeClaimRequestSchema",
].map((name) => `${name} was removed`);

/**
 * Changes one release's own readers are known to shrug off, found by reading
 * its code. Each is a fact about that release and goes when it stops being served.
 */
const shruggedOff: Readonly<Record<string, readonly string[]>> = {
  "desktop-v0.1.808": [
    // Every reader takes the error envelope through safeParse and falls back to a plain error.
    "ControlPlaneErrorResponseSchema/properties/error/properties/reason/enum changed",
    // Nothing in 0.1.808 calls PUT /v1/host/directory/:accountId outside unit tests.
    "DirectoryProjectionRequestSchema was removed",
    "DirectoryProjectionResponseSchema was removed",
    // Member-only route (DELETE /v1/account/deployments/:id); nobody shares a computer between two
    // accounts and 0.1.808 never calls it for owners.
    "RemoveAccountDeploymentResponseSchema was removed",
    // No account has a Cloud Computer, so no 0.1.808 app or Home ever reads or sends these.
    "CloudComputerBackupReportSchema was removed",
    "CloudComputerBootResponseSchema/properties/adoptsDeploymentId was added where readers refuse unknown fields",
    "CloudComputerListResponseSchema/properties/computers/items/oneOf[status=needs_attention]/properties/reasonCode/enum changed",
    "CloudComputerListResponseSchema/properties/computers/items/oneOf[status=suspended]/properties/reasonCode/enum changed",
    "CloudComputerListResponseSchema/properties/computers/items/oneOf[status=waiting-for-opensteer] was added",
    ...retiredBrowserPool,
  ],
  "desktop-v0.1.923": retiredBrowserPool,
  "desktop-v0.1.977": retiredBrowserPool,
  "desktop-v0.2.20": retiredBrowserPool,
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

const tagged = (tag: string) => version(tag.slice("desktop-v".length));

/** The Stable tags still served, oldest first. */
export function servedReleases(tags: readonly string[], since: string = servedSince): string[] {
  return tags
    .filter((tag) => stableTag.test(tag) && order(tagged(tag), version(since)) >= 0)
    .sort((left, right) => order(tagged(left), tagged(right)));
}

/**
 * Why `since` cannot stand, if it cannot. People on an older release need the
 * whole window to move to this one, so it must have been out that long. The
 * date is when the release was published, which is later than its commit when
 * an older build is promoted. Time passing only ever allows more, so a commit
 * that passed keeps passing.
 */
export function cutOffRefusals(input: {
  readonly since: string;
  readonly tags: readonly string[];
  /** When a tag's release was published, in milliseconds since the epoch. */
  readonly published: (tag: string) => number;
  readonly now: number;
}): string[] {
  const tag = `desktop-v${input.since}`;
  if (!input.tags.includes(tag))
    return [
      `servedSince ${input.since} is not a Stable release: no ${tag} tag is here. Fetch tags if it exists.`,
    ];
  if (input.since === firstServed) return [];
  let published: number;
  try {
    published = input.published(tag);
  } catch (error) {
    return [`Cannot tell when ${tag} was published: ${(error as Error).message}`];
  }
  const days = Math.floor((input.now - published) / 86_400_000);
  return days >= servingWindowDays
    ? []
    : [
        `servedSince ${input.since} cuts off every older release, but ${tag} was published ${days} days ago. People get ${servingWindowDays} days to update before the release they are on stops being served.`,
      ];
}

/** What must be put right in this commit, and what it would break for a served release. */
function check(root: string): { repairs: string[]; breaks: string[] } {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  const read = (file: string) =>
    JSON.parse(readFileSync(path.join(root, file), "utf8")) as AccountWire;
  const current = accountWire();
  const tags = git("tag", "--list", "desktop-v*").split("\n");
  const served = servedReleases(tags);
  const repairs = [
    // The next Stable tag carries the lock as its record, so it has to be true of every commit.
    ...(same(read(lockPath), current)
      ? []
      : [`${lockPath} does not match the schemas. Run: pnpm wire:lock`]),
    ...cutOffRefusals({
      since: servedSince,
      tags,
      // A tag points at the commit that was built; only GitHub knows when it was published.
      published: (tag) => {
        const answer = execFileSync("gh", ["release", "view", tag, "--json", "publishedAt"], {
          cwd: root,
          encoding: "utf8",
          stdio: "pipe",
          timeout: 20_000,
        });
        return Date.parse((JSON.parse(answer) as { publishedAt: string }).publishedAt);
      },
      now: Date.now(),
    }),
    ...Object.keys(shruggedOff)
      .filter((tag) => !served.includes(tag))
      .map((tag) => `${tag} is no longer served. Remove its entry from shruggedOff.`),
  ];
  const breaks = served.flatMap((tag) => {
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
